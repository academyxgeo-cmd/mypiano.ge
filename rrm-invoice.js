// RRM invoices (copied from organical-payment-proxy, uId prefix "MP-" for MyPiano).
// Contract (given by RRM, do not change):
//   1. POST <RRM_ORDER_URL>  text/plain  "Order:TakeOrganicOrder:#<ORDER_JSON>##<CITY>#"  -> "#<invoice>#"
//   2. card orders only, after the bank confirmed the payment:
//      POST <RRM_STATUS_URL> text/plain  "IOOrder:UpdateStatusFromOrganic:#<uId>#"         -> "#0#"
// RRM does not de-duplicate: one call = one invoice. So a request is repeated only after a clear
// failure (connection refused, HTTP 5xx, "error:" answer), never after a timeout.
// Everything here is pure except sendRrm(), which gets fetch passed in, so it can be tested offline.

export const PAYMENT_CASH = 1;
export const PAYMENT_CARD = 0;

// "#" separates the arguments; RRM reads "\H" back as "#".
export function escapeHashes(text) {
  return String(text).replace(/#/g, "\\H");
}

// Order time in Georgia local time (UTC+4, no daylight saving), "yyyy-MM-ddTHH:mm:ss", no offset.
export function georgiaLocalTime(value) {
  const time = new Date(value || Date.now()).getTime();
  const safe = Number.isFinite(time) ? time : Date.now();
  return new Date(safe + 4 * 60 * 60 * 1000).toISOString().slice(0, 19);
}

// Digits only, 9-digit Georgian mobile: "+995 555-12-34-56" -> "555123456".
export function rrmPhone(phone) {
  let digits = String(phone || "").replace(/\D/g, "");
  if (digits.length > 9 && digits.startsWith("995")) digits = digits.slice(3);
  return digits;
}

// Full name split at the first space; one word -> lastName "".
export function splitName(fullName) {
  const name = String(fullName || "").replace(/\s+/g, " ").trim();
  const space = name.indexOf(" ");
  return space === -1
    ? { firstName: name, lastName: "" }
    : { firstName: name.slice(0, space), lastName: name.slice(space + 1) };
}

// Second argument of TakeOrganicOrder: exactly "tbilisi", or the city in Latin letters
// (RRM files every other value as a regions delivery).
export function rrmCity(city, { isTbilisi, toLatin }) {
  if (isTbilisi(city)) return "tbilisi";
  const latin = toLatin(String(city || "").normalize("NFC").toLowerCase())
    .replace(/^(?:kalaki|k|q)[.\s]+/, "")
    .replace(/[^a-z0-9 /-]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return latin || "region";
}

const money = (value) => Math.round(Number(value || 0) * 100) / 100;

function text(value, max = 300) {
  return String(value ?? "").replace(/\s+/g, " ").trim().slice(0, max);
}

// RRM's productKey is the Shopify PRODUCT id. A package ("3 ფლაკონი · ...") is sent as that key x 3.
// Used for a variant that is not in rrm-products.json (a new product or package added in Shopify).
export function packageUnits(variantTitle) {
  const match = String(variantTitle || "").match(/(\d+)\s*(?:ფლაკონ|bottle|pcs|ცალ)/i);
  const units = match ? Number(match[1]) : 1;
  return units >= 1 && units <= 50 ? units : 1;
}

// Shopify variant -> RRM product. File format (rrm-products.json):
//   { "variants": { "<variant id>": { "key": "<RRM productKey>", "units": 1, "title": "..." } } }
// units: how many RRM items one Shopify item is (a 3-bottle pack sold under the 1-bottle key = 3).
export function readProductMap(json) {
  const map = new Map();
  for (const [variantId, entry] of Object.entries(json?.variants || {})) {
    const key = text(entry?.key, 100);
    const units = Math.floor(Number(entry?.units ?? 1));
    if (/^\d+$/.test(variantId) && key && units >= 1) map.set(variantId, { key, units });
  }
  return map;
}

// order: a Shopify order in REST / webhook shape (orders/<id>.json, orders/create).
// Returns { ok, body, uId, payload, city, missing } - ok=false when any line has no RRM key
// (not in the table and no product id, e.g. a custom line added by hand):
// RRM silently drops unknown items, and an invoice with missing items is worse than none.
export function buildTakeOrder(order, { paymentMethod, productMap, isTbilisi, toLatin, uIdPrefix = "MP" }) {
  const address = order.shipping_address || order.billing_address || {};
  const uId = `${uIdPrefix}-${order.order_number || String(order.name || "").replace(/\D/g, "") || order.id}`;
  // "-" = no last name given (see NO_LAST_NAME in server.js)
  const givenLast = String(address.last_name || "").trim() === "-" ? "" : address.last_name || "";
  const { firstName, lastName } = splitName(`${address.first_name || ""} ${givenLast}`);
  const city = text(address.city, 100);
  const deliveryAmount = Number(
    order.total_shipping_price_set?.shop_money?.amount ??
      (order.shipping_lines || []).reduce((sum, line) => sum + Number(line.price || 0), 0)
  );

  const items = [];
  const missing = [];

  for (const line of order.line_items || []) {
    const quantity = Math.max(1, Math.floor(Number(line.quantity || 1)));
    const discount = (line.discount_allocations || []).reduce((sum, d) => sum + Number(d.amount || 0), 0);
    const unitPaid = (Number(line.price || 0) * quantity - discount) / quantity;
    const product =
      productMap.get(String(line.variant_id || "")) ||
      (/^\d+$/.test(String(line.product_id || ""))
        ? { key: String(line.product_id), units: packageUnits(line.variant_title) }
        : null);

    if (!product) {
      missing.push(`${line.variant_id || "?"} (${text(line.name || line.title, 120)})`);
      continue;
    }

    items.push({
      productKey: product.key,
      qty: quantity * product.units,
      orderPrice: money(unitPaid / product.units),
    });
  }

  if (!items.length && !missing.length) missing.push("order has no lines");

  const createDate = georgiaLocalTime(order.created_at);
  const payload = {
    order: {
      uId,
      createDate,
      endDate: createDate,
      paymentMethod,
      firstName,
      lastName,
      email: /@orders\./i.test(order.email || "") ? "" : text(order.email, 200),
      phone: rrmPhone(order.phone || address.phone || order.customer?.phone),
      address1: text([address.address1, address.address2].filter(Boolean).join(", ")),
      city,
      total: money(order.current_total_price ?? order.total_price),
      deliveryPrice: Math.round(deliveryAmount),
    },
    items,
  };
  const cityArg = rrmCity(city, { isTbilisi, toLatin });
  const body = `Order:TakeOrganicOrder:#${escapeHashes(JSON.stringify(payload))}##${escapeHashes(cityArg)}#`;

  return { ok: missing.length === 0, body, uId, payload, city: cityArg, missing };
}

export function buildStatusUpdate(uId) {
  return `IOOrder:UpdateStatusFromOrganic:#${escapeHashes(uId)}#`;
}

// "#12345#" -> "12345"; anything else -> "".
export function invoiceNumber(answer) {
  const match = String(answer || "").trim().match(/^#(\d+)#$/);
  return match ? match[1] : "";
}

// Errors where the request certainly did not reach RRM, so a repeat cannot create a second invoice.
const NOT_DELIVERED = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "EHOSTUNREACH", "ENETUNREACH"]);

// One POST with RRM's repeat rules. Never throws.
// Returns { status: "ok" | "failed" | "unknown", answer, attempts, log: [..] }
//   ok      - HTTP 200 and the answer passes isGood(answer)
//   failed  - every attempt clearly failed: nothing was created (safe to try again later)
//   unknown - timeout / connection lost after sending: RRM may have created it; never repeat automatically
export async function sendRrm({ url, body, fetchImpl, isGood, timeoutMs = 15000, retryMs = 3000, maxAttempts = 3 }) {
  const log = [];
  let lastAnswer = "";

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let repeat = false;

    try {
      const response = await fetchImpl(url, {
        method: "POST",
        headers: { "Content-Type": "text/plain; charset=utf-8", "User-Agent": "mypiano-payment" },
        body,
        signal: controller.signal,
      });
      const answer = (await response.text()).trim().slice(0, 500);
      lastAnswer = answer;
      log.push(`#${attempt} HTTP ${response.status} ${answer}`);

      if (response.status === 200 && isGood(answer)) return { status: "ok", answer, attempts: attempt, log };

      // RRM answered: 5xx or "error:..." is a clear failure (contract: may be repeated);
      // anything else (4xx, an answer we do not understand) is not repeated.
      repeat = response.status >= 500 || /^error:/i.test(answer);
      if (!repeat) return { status: "failed", answer, attempts: attempt, log };
    } catch (error) {
      const code = error?.cause?.code || error?.code || "";
      const timedOut = error?.name === "AbortError" || error?.name === "TimeoutError";
      log.push(`#${attempt} ${timedOut ? "TIMEOUT" : `${error?.message || error}${code ? ` (${code})` : ""}`}`);

      if (timedOut || !NOT_DELIVERED.has(code)) {
        return { status: "unknown", answer: "", attempts: attempt, log };
      }
      repeat = true;
    } finally {
      clearTimeout(timer);
    }

    if (repeat && attempt < maxAttempts) await new Promise((resolve) => setTimeout(resolve, retryMs * attempt));
  }

  return { status: "failed", answer: lastAnswer, attempts: maxAttempts, log };
}
