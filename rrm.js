// MyPiano -> RRM (https://vitvli.com), 2026-12-14. Owner: "paid orders go to RRM as INVOICES,
// abandoned checkouts as LEADS".
//
//   Paid card order (bank confirmed, receipt re-read from BOG)
//       -> RRM invoice  Order:TakeOrganicOrder  (paymentMethod 0, uId MP-<order number>)
//       -> marked paid  IOOrder:UpdateStatusFromOrganic
//   Card order still unpaid RRM_UNPAID_AFTER_MIN minutes after checkout (buyer left the bank page)
//       -> ONE RRM lead (source 11, payment "cash"), with product, variant, quantity, amount.
//          The same buyer often presses "pay" several times: one lead per phone; an order whose buyer
//          paid (or already got a lead) within 24 hours of it is skipped (tag RRM-DUP).
//
// What was sent is written on the Shopify order as tags, so nothing is sent twice, even after a restart:
//   RRM-<invoice>, RRM-PAID, RRM-UNKNOWN (sent, answer lost: check RRM by hand), RRM-NO-KEY, RRM-LEAD, RRM-DUP.
// Nothing here ever throws into the payment flow and nothing is awaited by it.
//
// Env (all optional):
//   RRM_ORDER_URL   default https://vitvli.com/process       (empty = invoices off)
//   RRM_STATUS_URL  default https://vitvli.com/api/process   (empty = invoices off)
//   RRM_LEAD_URL    default https://vitvli.com/api/shopify/contact?sourceId=11  (empty = leads off)
//   RRM_SOURCE_ID   default 11
//   RRM_UNPAID_AFTER_MIN default 3, RRM_UNPAID_SWEEP_MIN default 1 (0 = no automatic look),
//   RRM_UNPAID_LOOKBACK_HOURS default 24 (older unpaid orders are never sent)
import crypto from "crypto";
import { PAYMENT_CARD, buildTakeOrder, buildStatusUpdate, invoiceNumber, sendRrm } from "./rrm-invoice.js";

const env = (name, fallback) => String(process.env[name] ?? fallback).trim();

export const RRM_ORDER_URL = env("RRM_ORDER_URL", "https://vitvli.com/process");
export const RRM_STATUS_URL = env("RRM_STATUS_URL", "https://vitvli.com/api/process");
export const RRM_LEAD_URL = env("RRM_LEAD_URL", "https://vitvli.com/api/shopify/contact?sourceId=11");
export const RRM_SOURCE_ID = Number(env("RRM_SOURCE_ID", "11")) || 11;
const RRM_RETRY_MS = Number(env("RRM_RETRY_MS", "3000"));
const UNPAID_AFTER_MS = Number(env("RRM_UNPAID_AFTER_MIN", "3")) * 60 * 1000;
// How far back the look goes (also the backfill on the first start): orders older than this are left alone.
const LOOKBACK_MS = Number(env("RRM_UNPAID_LOOKBACK_HOURS", "24")) * 60 * 60 * 1000;
// A buyer who paid, or already got a lead, within this time of an unpaid order: that order is a duplicate attempt.
const SAME_BUYER_MS = 24 * 60 * 60 * 1000;
export const UNPAID_SWEEP_MS = Number(env("RRM_UNPAID_SWEEP_MIN", "1")) * 60 * 1000;
const ORDER_TAG_CARD = "BOG Direct Checkout";
const BOG_RECEIPT_URL = "https://api.bog.ge/payments/v1/receipt/";
const STORE = "mypiano.ge";

const TBILISI_RE =
  /^(?:(?:ქ|q|г)(?:\.\s*|\s+)|(?:ქალაქი|город|city(?:\s+of)?)\s+)?(?:თბილის|tbilis|тбилис|tiflis)/;
export function isTbilisi(city = "") {
  return TBILISI_RE.test(String(city).trim().toLowerCase());
}
const GEORGIAN_TO_LATIN = {
  ა: "a", ბ: "b", გ: "g", დ: "d", ე: "e", ვ: "v", ზ: "z", თ: "t", ი: "i", კ: "k", ლ: "l",
  მ: "m", ნ: "n", ო: "o", პ: "p", ჟ: "zh", რ: "r", ს: "s", ტ: "t", უ: "u", ფ: "p", ქ: "k",
  ღ: "gh", ყ: "q", შ: "sh", ჩ: "ch", ც: "ts", ძ: "dz", წ: "ts", ჭ: "ch", ხ: "kh", ჯ: "j", ჰ: "h",
};
function georgianToLatin(text = "") {
  return String(text).replace(/[ა-ჰ]/g, (letter) => GEORGIAN_TO_LATIN[letter] || "");
}

const r2 = (n) => Math.round(Number(n || 0) * 100) / 100;
const phoneKey = (phone) => {
  let digits = String(phone || "").replace(/\D/g, "");
  if (digits.length > 9 && digits.startsWith("995")) digits = digits.slice(3);
  return digits;
};
function tagList(tags) {
  return (Array.isArray(tags) ? tags : String(tags || "").split(",")).map((t) => String(t).trim()).filter(Boolean);
}

// deps: { shopifyGraphQL, getShopifyToken, getBogToken, requiredEnv, fetchImpl }
export function createRrm(deps) {
  const fetchImpl = deps.fetchImpl || ((...args) => fetch(...args));
  const jobs = new Map();
  const once = (key, run) => {
    if (jobs.has(key)) return jobs.get(key);
    const job = run().finally(() => jobs.delete(key));
    jobs.set(key, job);
    return job;
  };

  async function getOrderRest(orderId) {
    const shop = deps.requiredEnv("SHOPIFY_SHOP");
    const token = await deps.getShopifyToken();
    const fields = [
      "id", "name", "order_number", "created_at", "tags", "email", "phone", "shipping_address",
      "billing_address", "current_total_price", "total_price", "total_shipping_price_set",
      "shipping_lines", "line_items", "financial_status",
    ].join(",");
    const response = await fetchImpl(
      `https://${shop}/admin/api/2026-04/orders/${encodeURIComponent(orderId)}.json?fields=${fields}`,
      { headers: { "X-Shopify-Access-Token": token, Accept: "application/json" } }
    );
    const text = await response.text();
    if (!response.ok) throw new Error(`Shopify order read failed (${response.status}): ${text.slice(0, 300)}`);
    return JSON.parse(text).order;
  }

  async function addTags(orderId, tags) {
    try {
      const data = await deps.shopifyGraphQL(
        `mutation AddOrderTags($id: ID!, $tags: [String!]!) {
          tagsAdd(id: $id, tags: $tags) { userErrors { field message } }
        }`,
        { id: `gid://shopify/Order/${orderId}`, tags }
      );
      const errors = data.tagsAdd?.userErrors || [];
      if (errors.length) throw new Error(JSON.stringify(errors));
    } catch (error) {
      console.error(`RRM TAG NOT SAVED | order ${orderId} | ${tags.join(",")} | ${error.message}`);
    }
  }

  // The bank's own word (the callback body itself is not trusted).
  async function bogSaysPaid(bogOrderId, shopifyOrderId) {
    if (!bogOrderId) return false;
    const tokenData = await deps.getBogToken();
    const response = await fetchImpl(`${BOG_RECEIPT_URL}${encodeURIComponent(bogOrderId)}`, {
      headers: { Authorization: `Bearer ${tokenData.access_token}`, Accept: "application/json" },
    });
    const receipt = await response.json().catch(() => ({}));
    return (
      response.ok &&
      receipt?.order_status?.key === "completed" &&
      String(receipt?.external_order_id || "") === `MP-${shopifyOrderId}`
    );
  }

  // ---- invoice (paid orders) ----
  async function createInvoice(orderId) {
    if (!RRM_ORDER_URL) return { status: "off" };
    let label = `order ${orderId}`;
    try {
      const order = await getOrderRest(orderId);
      label = order.name || label;
      const tags = tagList(order.tags);
      const paid = tags.includes("RRM-PAID");
      const existing = tags.map((tag) => tag.match(/^RRM-(\d+)$/)).find(Boolean);
      const uId = `MP-${order.order_number || String(order.name || "").replace(/\D/g, "")}`;
      if (existing) return { status: "ok", invoice: existing[1], uId, paid };
      if (tags.includes("RRM-UNKNOWN")) {
        console.warn(`RRM INVOICE SKIPPED | ${label} | an earlier send got no answer: check RRM by hand`);
        return { status: "unknown", uId, paid };
      }

      const built = buildTakeOrder(order, {
        paymentMethod: PAYMENT_CARD,
        productMap: new Map(),
        isTbilisi,
        toLatin: georgianToLatin,
        uIdPrefix: "MP",
      });
      if (!built.ok) {
        console.error(`RRM INVOICE NOT SENT | ${label} | ${built.uId} | no product key for: ${built.missing.join("; ")}`);
        await addTags(orderId, ["RRM-NO-KEY"]);
        return { status: "no-key", uId: built.uId, paid };
      }

      const result = await sendRrm({
        url: RRM_ORDER_URL,
        body: built.body,
        fetchImpl,
        isGood: (answer) => Boolean(invoiceNumber(answer)),
        retryMs: RRM_RETRY_MS,
      });
      if (result.status === "ok") {
        const invoice = invoiceNumber(result.answer);
        console.log(`RRM INVOICE CREATED | ${label} | ${built.uId} | invoice=${invoice} | card | city=${built.city} | total=${built.payload.order.total}`);
        await addTags(orderId, [`RRM-${invoice}`]);
        return { status: "ok", invoice, uId: built.uId, paid };
      }
      if (result.status === "unknown") {
        await addTags(orderId, ["RRM-UNKNOWN"]);
        console.error(`RRM INVOICE UNKNOWN - check RRM by hand | ${label} | ${built.uId} | ${result.log.join(" | ")} | body=${built.body}`);
        return { status: "unknown", uId: built.uId, paid };
      }
      console.error(`RRM INVOICE FAILED | ${label} | ${built.uId} | ${result.log.join(" | ")} | body=${built.body}`);
      return { status: "failed", uId: built.uId, paid };
    } catch (error) {
      console.error(`RRM INVOICE FAILED | ${label} | ${error.message}`);
      return { status: "failed" };
    }
  }

  // Called from the bank callback once the order is marked paid. Never throws; not awaited by the callback.
  function onPaid(orderId, bogOrderId) {
    return once(`paid:${orderId}`, async () => {
      try {
        if (!RRM_ORDER_URL || !RRM_STATUS_URL) return { status: "off" };
        if (!(await bogSaysPaid(bogOrderId, orderId))) {
          console.warn(`RRM INVOICE NOT SENT | order ${orderId} | BOG receipt does not confirm the payment`);
          return { status: "not-paid" };
        }
        const invoice = await createInvoice(String(orderId));
        if (invoice.paid) return { status: "ok" };
        if (invoice.status !== "ok") {
          console.error(`RRM PAYMENT NOT CONFIRMED | order ${orderId} | invoice is ${invoice.status}: mark it paid in RRM by hand`);
          return { status: invoice.status };
        }
        const result = await sendRrm({
          url: RRM_STATUS_URL,
          body: buildStatusUpdate(invoice.uId),
          fetchImpl,
          isGood: (answer) => answer === "#0#",
          retryMs: RRM_RETRY_MS,
        });
        if (result.status === "ok") {
          console.log(`RRM PAYMENT CONFIRMED | ${invoice.uId} | invoice=${invoice.invoice}`);
          await addTags(orderId, ["RRM-PAID"]);
          return { status: "ok" };
        }
        console.error(`RRM PAYMENT NOT CONFIRMED | ${invoice.uId} | invoice=${invoice.invoice} | ${result.log.join(" | ")}`);
        return { status: result.status };
      } catch (error) {
        console.error(`RRM PAID ORDER FAILED | order ${orderId} | ${error.message}`);
        return { status: "failed" };
      }
    });
  }

  // ---- lead (abandoned checkouts) ----
  async function productHandles(productIds) {
    const ids = [...new Set(productIds.filter((id) => /^\d+$/.test(String(id))))];
    if (!ids.length) return {};
    try {
      const data = await deps.shopifyGraphQL(
        `query ProductHandles($ids: [ID!]!) { nodes(ids: $ids) { ... on Product { legacyResourceId handle title } } }`,
        { ids: ids.map((id) => `gid://shopify/Product/${id}`) }
      );
      return Object.fromEntries((data.nodes || []).filter(Boolean).map((p) => [String(p.legacyResourceId), p]));
    } catch {
      return {};
    }
  }

  async function buildLead(order) {
    const address = order.shipping_address || order.billing_address || {};
    const lines = Array.isArray(order.line_items) ? order.line_items : [];
    const products = await productHandles(lines.map((l) => l.product_id));
    const items = lines.map((line) => {
      const p = products[String(line.product_id)] || {};
      const quantity = Math.max(1, Number(line.quantity || 1));
      const unitPrice = r2(line.price);
      const variant = line.variant_title && line.variant_title !== "Default Title" ? line.variant_title : "";
      return {
        productKey: String(line.product_id || ""),
        productId: String(line.product_id || ""),
        variantId: String(line.variant_id || ""),
        sku: line.sku || "",
        handle: p.handle || "",
        name: String(p.title || line.title || line.name || "").split(" — ")[0].trim(),
        variant,
        quantity,
        unitPrice,
        lineTotal: r2(unitPrice * quantity),
      };
    });
    const text = items.map((i) => `${i.name}${i.variant ? ` — ${i.variant}` : ""} × ${i.quantity}`).join(" | ");
    const delivery = r2(order.total_shipping_price_set?.shop_money?.amount);
    const total = r2(order.current_total_price ?? order.total_price);
    const subtotal = r2(items.reduce((s, i) => s + i.lineTotal, 0));
    const fields = [
      ["შეკვეთის ნომერი", order.name],
      ["შეკვეთა", text],
      ["payment", "cash"],
      ["სტატუსი", "ბარათით გადახდა დაიწყო და არ დასრულდა"],
      ["ქალაქი", address.city],
      ["მისამართი", address.address1],
      ["მიწოდება", delivery ? `${delivery.toFixed(2)} ₾` : ""],
      ["სულ", `${total.toFixed(2)} ₾`],
      ["product", text],
      ["quantity", String(items.reduce((s, i) => s + i.quantity, 0))],
      ["productKey", items[0]?.productKey || ""],
      ["variantId", items[0]?.variantId || ""],
      ["amount", total.toFixed(2)],
      ["items", JSON.stringify(items)],
      ["page", `https://${STORE}/`],
    ]
      .filter(([, v]) => String(v || "").trim())
      .map(([key, value]) => ({ key, value: String(value).slice(0, 2000) }));

    return {
      sourceId: RRM_SOURCE_ID,
      id: crypto.createHash("md5").update(`${STORE}:order:${order.id}`).digest("hex"),
      formName: items[0]?.handle ? `mypiano-${items[0].handle}` : "mypiano-card-unpaid",
      createdAt: new Date().toISOString(),
      firstName: String(address.first_name || "").trim(),
      lastName: String(address.last_name || "").trim(),
      phone: phoneKey(order.phone || address.phone),
      email: String(order.email || ""),
      message: `${text} | ბარათით გადახდა არ დასრულდა`.slice(0, 1000),
      fields,
      productKey: items[0]?.productKey || "",
      productId: items[0]?.productId || "",
      variantId: items[0]?.variantId || "",
      quantity: items.reduce((s, i) => s + i.quantity, 0),
      amount: total,
      subtotal,
      deliveryFee: delivery,
      city: String(address.city || ""),
      currency: "GEL",
      items,
    };
  }

  async function sendLead(orderId) {
    if (!RRM_LEAD_URL) return { status: "off" };
    let label = `order ${orderId}`;
    try {
      const order = await getOrderRest(orderId);
      label = order.name || label;
      const lead = await buildLead(order);
      let lastError = "";
      for (let attempt = 1; attempt <= 3; attempt++) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 10000);
        try {
          const response = await fetchImpl(RRM_LEAD_URL, {
            method: "POST",
            headers: { "Content-Type": "application/json", Accept: "application/json, text/plain, */*" },
            body: JSON.stringify(lead),
            signal: controller.signal,
          });
          const answer = (await response.text()).slice(0, 200);
          if (response.ok) {
            console.log(`RRM LEAD SENT | ${label} | cash (unpaid card) | id=${lead.id} | answer=${answer}`);
            await addTags(orderId, ["RRM-LEAD"]);
            return { status: "ok" };
          }
          lastError = `HTTP ${response.status}: ${answer}`;
        } catch (error) {
          lastError = error.message;
        } finally {
          clearTimeout(timer);
        }
        if (attempt < 3) await new Promise((r) => setTimeout(r, RRM_RETRY_MS * attempt));
      }
      console.error(`RRM LEAD FAILED | ${label} | ${lastError}`);
      return { status: "failed" };
    } catch (error) {
      console.error(`RRM LEAD FAILED | ${label} | ${error.message}`);
      return { status: "failed" };
    }
  }

  // One look for abandoned card orders. Never throws. Returns { sent: [names], skipped: [names] }.
  let sweeping = false;
  async function sweepUnpaid(now = Date.now()) {
    if (!RRM_LEAD_URL || sweeping) return { sent: [], skipped: [] };
    sweeping = true;
    const sent = [];
    const skipped = [];
    try {
      const since = new Date(now - LOOKBACK_MS - SAME_BUYER_MS).toISOString();
      const data = await deps.shopifyGraphQL(
        `query MyPianoCardOrders($query: String!) {
          orders(first: 100, query: $query, sortKey: CREATED_AT, reverse: true) {
            nodes { id name createdAt cancelledAt tags displayFinancialStatus phone shippingAddress { phone } }
          }
        }`,
        { query: `tag:'${ORDER_TAG_CARD}' AND created_at:>='${since}'` }
      );
      const nodes = data.orders?.nodes || [];
      // Phones that are already handled: a paid order, or a lead / invoice already sent.
      const done = new Map(); // phone -> [times]
      const mark = (key, time) => done.set(key, [...(done.get(key) || []), time]);
      const handled = (key, time) => (done.get(key) || []).some((t) => Math.abs(t - time) <= SAME_BUYER_MS);
      for (const n of nodes) {
        const tags = tagList(n.tags);
        const key = phoneKey(n.phone || n.shippingAddress?.phone);
        if (!key) continue;
        if (n.displayFinancialStatus === "PAID" || tags.some((t) => /^RRM-(LEAD|\d+)$/.test(t))) mark(key, Date.parse(n.createdAt));
      }
      // newest first: the latest attempt of a buyer is the one that gets the lead
      for (const n of nodes) {
        const tags = tagList(n.tags);
        if (!tags.includes(ORDER_TAG_CARD) || n.cancelledAt || n.displayFinancialStatus !== "PENDING") continue;
        if (tags.some((t) => t.startsWith("RRM-"))) continue;
        const created = Date.parse(n.createdAt);
        if (!(now - created >= UNPAID_AFTER_MS) || now - created > LOOKBACK_MS) continue;
        const orderId = String(n.id).split("/").pop();
        const key = phoneKey(n.phone || n.shippingAddress?.phone);
        if (key && handled(key, created)) {
          await addTags(orderId, ["RRM-DUP"]);
          console.log(`RRM UNPAID CARD ORDER skipped | ${n.name} | same buyer already paid or got a lead`);
          skipped.push(n.name);
          continue;
        }
        const result = await sendLead(orderId);
        console.log(`RRM UNPAID CARD ORDER -> lead | ${n.name} | ${result.status}`);
        if (result.status === "ok") {
          sent.push(n.name);
          if (key) mark(key, created);
        }
      }
    } catch (error) {
      console.error(`RRM UNPAID CARD ORDERS NOT CHECKED | ${error.message}`);
    } finally {
      sweeping = false;
    }
    return { sent, skipped };
  }

  function start() {
    if (!RRM_LEAD_URL || !(UNPAID_SWEEP_MS > 0)) return;
    const look = () => sweepUnpaid();
    setTimeout(look, 60 * 1000).unref();
    setInterval(look, UNPAID_SWEEP_MS).unref();
  }

  return { onPaid, sweepUnpaid, sendLead, createInvoice, start, buildLead };
}
