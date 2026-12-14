# mypiano-bog-payment

Render Node.js/Express server for MyPiano.ge BOG direct checkout.

## Render commands

Build command:
```bash
npm install
```

Start command:
```bash
npm start
```

## Required environment variables

- BOG_CLIENT_ID
- BOG_CLIENT_SECRET
- APP_URL
- SHOPIFY_SHOP
- SHOPIFY_CLIENT_ID
- SHOPIFY_CLIENT_SECRET

## Accounting separation

BOG external_order_id prefix:
```text
MP-
```

So MyPiano payments can be separated from FitStore payments.

## RRM (vitvli.com), 2026-12-14 — `rrm.js`

| Order | RRM gets |
|---|---|
| Card order **paid** (bank callback, then BOG's receipt re-read) | **invoice** `Order:TakeOrganicOrder` (uId `MP-<order number>`, paymentMethod 0, productKey = Shopify product id) + `IOOrder:UpdateStatusFromOrganic` |
| Card order **unpaid** 3 min after checkout (buyer left the bank page) | **lead** to `/api/shopify/contact?sourceId=11`, payment `cash`, formName `mypiano-<handle>`, product / variant / quantity / amount / items |

- One lead per buyer: other unpaid attempts of the same phone within 24 h, or of a buyer who paid, get tag `RRM-DUP`.
- Tags on the Shopify order keep it from being sent twice: `RRM-<invoice>`, `RRM-PAID`, `RRM-UNKNOWN`, `RRM-NO-KEY`, `RRM-LEAD`, `RRM-DUP`.
- Never awaited by the payment, never throws. Logs: `RRM INVOICE CREATED`, `RRM PAYMENT CONFIRMED`, `RRM LEAD SENT`, `RRM … FAILED`.
- Env (optional): `RRM_ORDER_URL`, `RRM_STATUS_URL`, `RRM_LEAD_URL` (empty = off), `RRM_UNPAID_AFTER_MIN` (3), `RRM_UNPAID_SWEEP_MIN` (1), `RRM_UNPAID_LOOKBACK_HOURS` (24), `TEST_ENDPOINTS_TOKEN` (for `GET /test-rrm-unpaid?token=`).
- `npm test` runs it offline (Shopify, BOG and RRM faked).

