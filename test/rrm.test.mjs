// Offline test of MyPiano -> RRM (rrm.js): paid card order -> RRM invoice + marked paid (only after BOG's receipt
// confirms it); abandoned card order -> one lead per buyer. Everything outside is a fake. Run: node test/rrm.test.mjs
import assert from "node:assert/strict";

process.env.PORT = "39481";
process.env.APP_URL = "https://pay.test";
process.env.BOG_CLIENT_ID = "bog-id";
process.env.BOG_CLIENT_SECRET = "bog-secret-for-tests";
process.env.SHOPIFY_SHOP = "shop.test";
process.env.SHOPIFY_CLIENT_ID = "sid";
process.env.SHOPIFY_CLIENT_SECRET = "ssecret";
process.env.META_PIXEL_ID = "111";
process.env.META_ACCESS_TOKEN = "meta-token";
process.env.TEST_ENDPOINTS_TOKEN = "test-token-0123456789";
process.env.RRM_RETRY_MS = "5";
process.env.RRM_UNPAID_SWEEP_MIN = "0";
process.env.RRM_ORDER_URL = "https://rrm.test/process";
process.env.RRM_STATUS_URL = "https://rrm.test/api/process";
process.env.RRM_LEAD_URL = "https://rrm.test/api/shopify/contact?sourceId=11";

const BASE = `http://127.0.0.1:${process.env.PORT}`;
const realFetch = globalThis.fetch;
const PRODUCTS = {
  7678665916493: { handle: "elektronuli-pianino-nocturne", title: "Nocturne — ციფრული პიანინო 88 დამძიმებული კლავიშით" },
};
const db = { orders: new Map(), nextOrder: 9000000000001, invoices: [], statuses: [], leads: [], receipts: new Map(), nextInvoice: 700 };
const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });
const total = (o) => o.price * o.quantity + o.shipping;

function addOrder({ phone = "+995555123456", minutesAgo = 10, paid = false, tags = ["BOG Direct Checkout", "MyPiano"] } = {}) {
  const id = db.nextOrder++;
  const number = 1400 + db.orders.size;
  const order = {
    id, number, name: `#${number}`, phone, paid, tags: [...tags], shipping: 100, price: 3499, quantity: 1,
    createdAt: new Date(Date.now() - minutesAgo * 60 * 1000).toISOString(),
    productId: 7678665916493, variantId: 43189629845581, variantTitle: "შავი",
  };
  db.orders.set(String(id), order);
  return order;
}

function rest(o) {
  return {
    id: o.id, name: o.name, order_number: o.number, created_at: o.createdAt, tags: o.tags.join(", "), email: "",
    phone: o.phone, financial_status: o.paid ? "paid" : "pending", current_total_price: total(o).toFixed(2),
    total_shipping_price_set: { shop_money: { amount: o.shipping.toFixed(2) } },
    shipping_address: { first_name: "ნინო", last_name: "ბერიძე", phone: o.phone, address1: "ჭავჭავაძის 12", city: "თბილისი" },
    line_items: [{
      product_id: o.productId, variant_id: o.variantId, variant_title: o.variantTitle, title: "Nocturne", name: "Nocturne - შავი",
      quantity: o.quantity, price: o.price.toFixed(2), discount_allocations: [],
    }],
  };
}

globalThis.fetch = async (input, init = {}) => {
  const url = String(input);
  if (url.startsWith(BASE)) return realFetch(input, init);
  if (url === "https://shop.test/admin/oauth/access_token") return json({ access_token: "shop-token" });

  const r = url.match(/\/admin\/api\/[\d-]+\/orders\/(\d+)\.json/);
  if (r) {
    const o = db.orders.get(r[1]);
    return o ? json({ order: rest(o) }) : json({ errors: "Not Found" }, 404);
  }

  if (url.endsWith("/graphql.json")) {
    const { query, variables } = JSON.parse(init.body);
    if (query.includes("MyPianoCardOrders")) {
      const nodes = [...db.orders.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).map((o) => ({
        id: `gid://shopify/Order/${o.id}`, name: o.name, createdAt: o.createdAt, cancelledAt: null, tags: [...o.tags],
        displayFinancialStatus: o.paid ? "PAID" : "PENDING", phone: o.phone, shippingAddress: { phone: o.phone },
      }));
      return json({ data: { orders: { nodes } } });
    }
    if (query.includes("ProductHandles")) {
      return json({ data: { nodes: variables.ids.map((gid) => {
        const id = gid.split("/").pop();
        return PRODUCTS[id] ? { legacyResourceId: id, ...PRODUCTS[id] } : null;
      }) } });
    }
    if (query.includes("tagsAdd")) {
      const o = db.orders.get(variables.id.split("/").pop());
      for (const t of variables.tags) if (!o.tags.includes(t)) o.tags.push(t);
      return json({ data: { tagsAdd: { userErrors: [] } } });
    }
    if (query.includes("orderMarkAsPaid")) {
      const o = db.orders.get(variables.input.id.split("/").pop());
      o.paid = true;
      return json({ data: { orderMarkAsPaid: { userErrors: [], order: { id: variables.input.id, name: o.name, displayFinancialStatus: "PAID" } } } });
    }
    const o = db.orders.get(String(variables.id).split("/").pop());
    const money = (a) => ({ shopMoney: { amount: String(a), currencyCode: "GEL" } });
    return json({ data: { node: o ? {
      id: `gid://shopify/Order/${o.id}`, name: o.name, displayFinancialStatus: o.paid ? "PAID" : "PENDING", email: "",
      phone: o.phone, shippingAddress: { phone: o.phone }, totalOutstandingSet: money(o.paid ? 0 : total(o)),
      currentSubtotalPriceSet: money(o.price), currentShippingPriceSet: money(o.shipping), currentTotalPriceSet: money(total(o)),
    } : null } });
  }

  if (url.startsWith("https://oauth2.bog.ge/")) return json({ access_token: "bog-token", expires_in: 3600 });
  if (url.startsWith("https://api.bog.ge/payments/v1/receipt/")) {
    const rec = db.receipts.get(url.split("/").pop());
    return rec ? json(rec) : json({ error: "not found" }, 404);
  }

  if (url === "https://rrm.test/process") {
    const m = init.body.match(/^Order:TakeOrganicOrder:#(.*)##([^#]*)#$/s);
    assert.ok(m, `bad body ${init.body}`);
    const invoice = db.nextInvoice++;
    db.invoices.push({ invoice, data: JSON.parse(m[1].replace(/\\H/g, "#")), city: m[2] });
    return new Response(`#${invoice}#`, { status: 200 });
  }
  if (url === "https://rrm.test/api/process") {
    db.statuses.push(init.body.match(/^IOOrder:UpdateStatusFromOrganic:#(.*)#$/)[1]);
    return new Response("#0#", { status: 200 });
  }
  if (url === "https://rrm.test/api/shopify/contact?sourceId=11") {
    db.leads.push(JSON.parse(init.body));
    return new Response("#1#", { status: 200 });
  }
  if (url.startsWith("https://graph.facebook.com/")) return json({ events_received: 1 });
  throw new Error(`unexpected outbound request in test: ${url}`);
};

await import("../server.js");
await new Promise((r) => setTimeout(r, 300));

const callback = (bogId, orderId) =>
  realFetch(`${BASE}/api/bog/callback`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ event: "order_payment", body: { order_id: bogId, external_order_id: `MP-${orderId}`, order_status: { key: "completed" } } }),
  });
const sweep = async () => (await realFetch(`${BASE}/test-rrm-unpaid?token=${process.env.TEST_ENDPOINTS_TOKEN}`)).json();
const settle = async (check, ms = 2000) => {
  for (const end = Date.now() + ms; Date.now() < end; ) {
    if (check()) return true;
    await new Promise((r) => setTimeout(r, 15));
  }
  return check();
};
const quiet = () => new Promise((r) => setTimeout(r, 200));

let passed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log(`ok   ${name}`); }
  catch (error) { console.error(`FAIL ${name}\n     ${error.message}`); process.exitCode = 1; }
}

await test("paid card order: BOG receipt confirms -> RRM invoice (MP-, card, product id) + marked paid, once; no lead", async () => {
  const o = addOrder({ minutesAgo: 1 });
  db.receipts.set("bog-1", { order_status: { key: "completed" }, external_order_id: `MP-${o.id}` });
  assert.equal((await callback("bog-1", o.id)).status, 200);
  assert.ok(await settle(() => o.tags.includes("RRM-PAID")));
  assert.equal(db.invoices.length, 1);
  const { data, city } = db.invoices[0];
  assert.equal(data.order.uId, `MP-${o.number}`);
  assert.equal(data.order.paymentMethod, 0);
  assert.equal(data.order.phone, "555123456");
  assert.equal(data.order.total, 3599);
  assert.equal(data.order.deliveryPrice, 100);
  assert.deepEqual(data.items, [{ productKey: "7678665916493", qty: 1, orderPrice: 3499 }]);
  assert.equal(city, "tbilisi");
  assert.deepEqual(db.statuses, [`MP-${o.number}`]);
  assert.ok(o.tags.some((t) => /^RRM-\d+$/.test(t)));
  await callback("bog-1", o.id);
  await quiet();
  assert.equal(db.invoices.length, 1);
  assert.equal(db.statuses.length, 1);
  assert.equal(db.leads.length, 0);
});

await test("forged callback (BOG receipt does not confirm) -> no invoice", async () => {
  const o = addOrder({ minutesAgo: 1, phone: "+995599000111" });
  db.receipts.set("bog-2", { order_status: { key: "rejected" }, external_order_id: `MP-${o.id}` });
  await callback("bog-2", o.id);
  await quiet();
  assert.equal(db.invoices.length, 1);
  assert.ok(!o.tags.some((t) => t.startsWith("RRM-")));
  o.paid = false;
  o.tags.push("RRM-DUP"); // keep it out of the later tests
});

await test("abandoned card orders: one lead per buyer (newest attempt), cash, product data; fresh one waits; repeat sends nothing", async () => {
  const a1 = addOrder({ phone: "+995577111222", minutesAgo: 30 });
  const a2 = addOrder({ phone: "577 11 12 22", minutesAgo: 20 });
  const a3 = addOrder({ phone: "+995577111222", minutesAgo: 10 });
  const b = addOrder({ phone: "+995511333444", minutesAgo: 15 });
  const fresh = addOrder({ phone: "+995522555666", minutesAgo: 1 });
  const old = addOrder({ phone: "+995533777888", minutesAgo: 60 * 30 }); // 30 hours: outside the look-back
  const result = await sweep();
  assert.deepEqual(result.sent.sort(), [a3.name, b.name].sort());
  assert.deepEqual(result.skipped.sort(), [a1.name, a2.name].sort());
  assert.ok(a3.tags.includes("RRM-LEAD") && b.tags.includes("RRM-LEAD"));
  assert.ok(a1.tags.includes("RRM-DUP") && a2.tags.includes("RRM-DUP"));
  assert.ok(!fresh.tags.some((t) => t.startsWith("RRM-")));
  assert.ok(!old.tags.some((t) => t.startsWith("RRM-")));
  assert.equal(db.leads.length, 2);
  assert.equal(db.invoices.length, 1); // abandoned orders never become invoices
  const lead = db.leads.find((l) => l.phone === "577111222");
  assert.equal(lead.sourceId, 11);
  assert.equal(lead.formName, "mypiano-elektronuli-pianino-nocturne");
  assert.equal(lead.firstName, "ნინო");
  assert.equal(lead.productKey, "7678665916493");
  assert.equal(lead.variantId, "43189629845581");
  assert.equal(lead.quantity, 1);
  assert.equal(lead.amount, 3599);
  assert.equal(lead.deliveryFee, 100);
  assert.equal(lead.message, "Nocturne — შავი × 1 | ბარათით გადახდა არ დასრულდა");
  assert.equal(lead.fields.find((f) => f.key === "payment").value, "cash");
  assert.equal(lead.items[0].name, "Nocturne");
  const again = await sweep();
  assert.deepEqual(again.sent, []);
  assert.equal(db.leads.length, 2);
  fresh.tags.push("RRM-DUP");
});

await test("abandoned order of a buyer who paid the same day -> no lead (duplicate attempt)", async () => {
  const paid = addOrder({ phone: "+995544999000", minutesAgo: 5 });
  paid.paid = true;
  const left = addOrder({ phone: "+995544999000", minutesAgo: 8 });
  const result = await sweep();
  assert.deepEqual(result.sent, []);
  assert.ok(left.tags.includes("RRM-DUP"));
  assert.equal(db.leads.length, 2);
});

console.log(`\n${passed} passed${process.exitCode ? ", some FAILED" : ""}`);
process.exit(process.exitCode || 0);
