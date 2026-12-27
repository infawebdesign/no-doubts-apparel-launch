import {
  queueShippingEmails,
  deliverShippingEmails,
  shippingEmail,
  trackingLink,
} from "../src/lib/shipping-email.server.ts";
import { squareWebhookHandler } from "../src/lib/square-webhook.server.ts";
import { stockLimit, stockMessage } from "../src/lib/cart-stock.ts";
/* eslint-disable @typescript-eslint/no-explicit-any -- Deliberately malformed external API fixtures exercise validation. */
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import {
  checkoutHandler,
  productsHandler,
  statusHandler,
} from "../src/lib/payment-handlers.server.ts";
import { disabledSquareConnection } from "../src/lib/square-connection.server.ts";
import {
  encryptToken,
  importEncryptionKey,
  getValidSquareAccessToken,
  type SquareEnv,
  type D1Database,
} from "../src/lib/square-oauth.server.ts";
import { parseCart, squareCheckoutUrl } from "../src/lib/payment-contract.ts";
import { checkoutAttempt } from "../src/lib/checkout-attempt.ts";
import { hasExpectedShipping } from "../src/lib/shipping.ts";
import {
  parseShipping,
  shippingOrderFields,
  PROVINCES,
  SHIPPING_METHODS,
  PICKUP_EVENTS,
  PICKUP_INSTRUCTIONS,
} from "../src/lib/shipping.ts";
import type { CatalogObject } from "../src/lib/square-store.server.ts";
import { squareJson, PaymentError } from "../src/lib/square-config.server.ts";
import { redactCheckout, verifyStoredShipping } from "../src/lib/checkout-privacy.server.ts";
import { maintainPayments } from "../src/lib/payment-maintenance.server.ts";
import { securityHeaders } from "../src/lib/security-headers.ts";
import { verifySquareWebhookSignature } from "../src/lib/square-webhook.server.ts";

let sql: DatabaseSync;
let env: SquareEnv;
const realFetch = globalThis.fetch;
let calls: { url: URL; body: Record<string, any>; authorization: string | null }[];
let objects: CatalogObject[];
let stock: { catalog_object_id: string; location_id: string; state: string; quantity: string }[];
let order: Record<string, any>;
let payment: Record<string, any>;
let loseResponse: boolean;
let apiFailure: string | null;
let locationMerchant: string;
const origin = "https://test.example";
const item = { variationId: "variation-m", quantity: 1 };
const shipping = {
  name: "Test Buyer",
  address: "1 Test Street",
  apartment: "",
  city: "Toronto",
  province: "ON",
  postalCode: "M5V 1A1",
  country: "CA",
  method: "regular",
};

test("Square webhook signature binds the notification URL and exact body", async () => {
  const url = `${origin}/api/square/webhook`;
  const body = JSON.stringify({ event_id: "event-1", type: "payment.updated" });
  const keyValue = "webhook-signature-key";
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(keyValue),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const bytes = new Uint8Array(
    await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(url + body)),
  );
  const signature = Buffer.from(bytes).toString("base64");
  assert.equal(await verifySquareWebhookSignature(url, body, signature, keyValue), true);
  assert.equal(await verifySquareWebhookSignature(url, `${body} `, signature, keyValue), false);
  assert.equal(
    await verifySquareWebhookSignature(`${origin}/wrong`, body, signature, keyValue),
    false,
  );
  assert.equal(await verifySquareWebhookSignature(url, body, "not-base64", keyValue), false);
});
const dbAdapter = (): D1Database => ({
  prepare(query) {
    let args: any[] = [];
    const statement = {
      bind(...values: unknown[]) {
        args = values;
        return statement;
      },
      async first<T>() {
        return (sql.prepare(query).get(...args) ?? null) as T | null;
      },
      async run() {
        const result = sql.prepare(query).run(...args);
        return { success: true, meta: { changes: Number(result.changes) } };
      },
    };
    return statement;
  },
});

async function addToken(
  merchant = "merchant",
  expiry = new Date(Date.now() + 29 * 86400000).toISOString(),
) {
  const key = await importEncryptionKey(env.SQUARE_TOKEN_ENCRYPTION_KEY!);
  const access = await encryptToken(key, `token-${merchant}`);
  const refresh = await encryptToken(key, "refresh-secret");
  sql
    .prepare(
      `INSERT OR REPLACE INTO square_oauth_tokens VALUES (?, ?, ?, ?, ?, ?, datetime('now'))`,
    )
    .run(merchant, access.ciphertext, access.iv, refresh.ciphertext, refresh.iv, expiry);
}

beforeEach(async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-26T12:00:00Z") });
  sql = new DatabaseSync(":memory:");
  sql.exec(
    readFileSync(new URL("../migrations/0001_payment_attempts.sql", import.meta.url), "utf8"),
  );
  sql.exec(
    readFileSync(new URL("../migrations/0002_payment_maintenance.sql", import.meta.url), "utf8"),
  );
  sql.exec(
    readFileSync(new URL("../migrations/0003_square_webhook_events.sql", import.meta.url), "utf8"),
  );
  sql.exec(
    readFileSync(new URL("../migrations/0004_shipping_emails.sql", import.meta.url), "utf8"),
  );
  sql.exec(`CREATE TABLE square_oauth_tokens (merchant_id TEXT PRIMARY KEY, access_token_ciphertext TEXT,
    access_token_iv TEXT, refresh_token_ciphertext TEXT, refresh_token_iv TEXT, expires_at TEXT, updated_at TEXT)`);
  env = {
    SQUARE_APP_ID: "test-app",
    SQUARE_APP_SECRET: "test-secret",
    SQUARE_TOKEN_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"),
    SQUARE_LOCATION_ID: "location",
    SQUARE_DB: dbAdapter(),
    SQUARE_MERCHANT_ID: "merchant",
    SQUARE_ENVIRONMENT: "sandbox",
    PUBLIC_SITE_URL: origin,
  };
  await addToken();
  calls = [];
  loseResponse = false;
  apiFailure = null;
  locationMerchant = "merchant";
  objects = [
    {
      id: "item",
      type: "ITEM",
      item_data: {
        name: "Earn Your Total",
        variations: [
          {
            id: "variation-m",
            type: "ITEM_VARIATION",
            item_variation_data: {
              item_id: "item",
              name: "M",
              track_inventory: true,
              price_money: { amount: 3000, currency: "CAD" },
            },
          },
          {
            id: "variation-3xl",
            type: "ITEM_VARIATION",
            item_variation_data: {
              item_id: "item",
              name: "3XL",
              track_inventory: false,
              price_money: { amount: 3000, currency: "CAD" },
            },
          },
        ],
      },
    },
  ];
  stock = [
    { catalog_object_id: "variation-m", location_id: "location", state: "IN_STOCK", quantity: "3" },
  ];
  order = {
    id: "order",
    location_id: "location",
    reference_id: "",
    state: "OPEN",
    total_money: { amount: 3390, currency: "CAD" },
    net_amount_due_money: { amount: 0, currency: "CAD" },
    line_items: [{ catalog_object_id: "variation-m", quantity: "1" }],
    tenders: [{ payment_id: "payment" }],
  };
  payment = {
    id: "payment",
    order_id: "order",
    location_id: "location",
    status: "COMPLETED",
    total_money: { amount: 3390, currency: "CAD" },
  };
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    calls.push({ url, body, authorization: new Headers(init?.headers).get("authorization") });
    assert.equal(
      url.origin,
      "https://connect.squareupsandbox.com",
      "tests must never contact production",
    );
    if (apiFailure && url.pathname.includes(apiFailure))
      return Response.json({ error: "simulated" }, { status: 403 });
    if (url.pathname === "/v2/locations/location")
      return Response.json({
        location: {
          id: "location",
          merchant_id: locationMerchant,
          currency: "CAD",
          status: "ACTIVE",
        },
      });
    if (url.pathname === "/v2/catalog/list") return Response.json({ objects });
    if (url.pathname === "/v2/inventory/counts/batch-retrieve") {
      assert.deepEqual(body.location_ids, ["location"]);
      return Response.json({ counts: stock });
    }
    if (url.pathname === "/v2/online-checkout/payment-links") {
      order.reference_id = body.order.reference_id;
      order.taxes = body.order.taxes;
      order.fulfillments = body.order.fulfillments;
      order.line_items = body.order.line_items.map((charge: any) => ({
        ...charge,
        total_discount_money: body.order.discounts?.find(
          (d: any) => d.uid === charge.applied_discounts?.[0]?.discount_uid,
        )?.amount_money,
        total_tax_money: {
          amount: charge.applied_taxes?.length
            ? Math.round(
                ((charge.base_price_money?.amount ?? 3000) *
                  Number(body.order.taxes[0].percentage)) /
                  100,
              )
            : 0,
          currency: "CAD",
        },
      }));
      if (loseResponse) {
        loseResponse = false;
        throw new Error("Simulated lost response after creation");
      }
      return Response.json({
        payment_link: { url: "https://sandbox.square.link/u/example", order_id: "order" },
      });
    }
    if (url.pathname === "/v2/orders/order") return Response.json({ order });
    if (url.pathname === "/v2/payments/payment") return Response.json({ payment });
    if (url.pathname === "/oauth2/token")
      return Response.json({
        access_token: "new-token",
        refresh_token: "new-refresh",
        expires_at: new Date(Date.now() + 30 * 86400000).toISOString(),
      });
    throw new Error(`Unexpected test request: ${url.pathname}`);
  };
});
afterEach(() => {
  globalThis.fetch = realFetch;
  sql.close();
});

function checkout(
  attemptId = crypto.randomUUID(),
  items: unknown[] = [item],
  extra = {},
  requestOrigin = origin,
) {
  return checkoutHandler(
    new Request(`${origin}/api/square/checkout`, {
      method: "POST",
      headers: { origin: requestOrigin, "content-type": "application/json" },
      body: JSON.stringify({ attemptId, items, shipping, ...extra }),
    }),
    env,
  );
}
function status(id: string) {
  return statusHandler(new Request(`${origin}/api/square/status?attempt=${id}`), env);
}
const created = () => calls.filter((call) => call.url.pathname.endsWith("payment-links"));

test("public OAuth endpoints are disabled and do not call Square", () => {
  assert.equal(disabledSquareConnection().status, 410);
  assert.equal(calls.length, 0);
});
test("prices come from catalog references; injected totals are ignored", async () => {
  const response = await checkout(undefined, [{ ...item, priceAmount: 1 }], { total: 1 });
  assert.equal(response.status, 200);
  assert.deepEqual(
    created()[0]!.body.order.line_items.filter((line: any) => line.uid !== "shipping"),
    [
      {
        catalog_object_id: "variation-m",
        quantity: "1",
        applied_taxes: [{ tax_uid: "destination-tax" }],
      },
    ],
  );
  assert.equal(created()[0]!.body.order.pricing_options.auto_apply_taxes, false);
});

test("shipping is charged once at a tax-inclusive flat rate", async () => {
  for (const method of ["regular", "xpresspost"] as const) {
    assert.equal(
      (
        await checkout(undefined, [item], {
          shipping: { ...shipping, method },
          shippingAmount: 1,
          taxRate: 0,
        })
      ).status,
      200,
    );
    const request = created().at(-1)!.body;
    const charge = request.order.line_items.find((line: any) => line.uid === "shipping");
    assert.equal(charge.base_price_money.amount, SHIPPING_METHODS[method].amount);
    assert.equal(charge.quantity, "1");
    assert.equal(request.order.service_charges, undefined);
    assert.equal(request.order.taxes[0].percentage, "13");
    assert.equal(request.order.taxes[0].scope, "LINE_ITEM");
    assert.deepEqual(request.order.line_items[0].applied_taxes, [{ tax_uid: "destination-tax" }]);
    assert.equal(charge.applied_taxes, undefined);
    assert.equal(request.checkout_options.ask_for_shipping_address, false);
    assert.equal(request.checkout_options.shipping_fee, undefined);
    assert.equal(request.order.fulfillments[0].type, "SHIPMENT");
    assert.equal(request.order.fulfillments[0].shipment_details.recipient.address.country, "CA");
  }
});

test("both event pickups require no address, charge no shipping, and use Ontario HST", async (t) => {
  t.mock.timers.setTime(Date.parse("2026-10-10T12:00:00Z"));
  for (const [method, event] of Object.entries(PICKUP_EVENTS)) {
    const id = crypto.randomUUID();
    const input = { name: "Pickup Buyer", email: "buyer@example.com", method, province: "AB" };
    const response = await checkout(id, [item], {
      shipping: input,
      shippingAmount: 1500,
      taxRate: 0,
    });
    assert.equal(response.status, 200, await response.text());
    const request = created().at(-1)!.body;
    assert.equal(request.order.line_items.length, 1);
    assert.equal(request.order.line_items[0].catalog_object_id, item.variationId);
    assert.equal(request.order.taxes[0].percentage, "13");
    assert.equal(request.checkout_options.shipping_fee, undefined);
    assert.equal(request.checkout_options.ask_for_shipping_address, false);
    assert.equal(request.order.fulfillments[0].type, "PICKUP");
    const details = request.order.fulfillments[0].pickup_details;
    assert.equal(details.pickup_at, event.pickupAt);
    assert.ok(details.note.includes(event.name));
    assert.ok(details.note.includes(PICKUP_INSTRUCTIONS));
    assert.equal(details.recipient.address, undefined);
    assert.equal(parseShipping(input)!.province, "ON");
    assert.deepEqual(await (await status(id)).json(), { status: "paid", cart: [item] });
    const snapshot = sql
      .prepare("SELECT request_json FROM checkout_attempts WHERE attempt_id=?")
      .get(id)!.request_json as string;
    assert.ok(!snapshot.includes("Pickup Buyer"));
    assert.ok(!snapshot.includes("buyer@example.com"));
    assert.equal(await verifyStoredShipping(order, snapshot, env), true);
    assert.equal((await checkout(id, [item], { shipping: input })).status, 200);
  }
});

test("pickup rejects expired events and missing contact details", () => {
  for (const [method, event] of Object.entries(PICKUP_EVENTS)) {
    const input = { name: "Buyer", email: "buyer@example.com", method };
    const closes = Date.parse(event.closesAt);
    assert.ok(parseShipping(input, closes - 1));
    assert.equal(parseShipping(input, closes), null);
    assert.equal(parseShipping(input, closes + 1), null);
    assert.equal(parseShipping({ ...input, email: "" }, closes - 1), null);
    assert.equal(parseShipping({ ...input, name: "" }, closes - 1), null);
  }
});

test("pickup cannot be switched on retry and altered fees, taxes or event fail verification", async (t) => {
  t.mock.timers.setTime(Date.parse("2026-10-10T12:00:00Z"));
  const id = crypto.randomUUID();
  const input = { name: "Buyer", email: "buyer@example.com", method: "wrpf-2026" };
  assert.equal((await checkout(id, [item], { shipping: input })).status, 200);
  assert.equal(
    (await checkout(id, [item], { shipping: { ...input, method: "coldfront-2026" } })).status,
    409,
  );
  assert.equal((await checkout(id)).status, 409);
  const expected = shippingOrderFields(parseShipping(input)!);
  for (const mutate of [
    (o: any) => {
      o.fulfillments[0].type = "SHIPMENT";
    },
    (o: any) => {
      o.fulfillments[0].pickup_details.pickup_at = PICKUP_EVENTS["coldfront-2026"].pickupAt;
    },
    (o: any) => {
      o.fulfillments[0].pickup_details.note = "Other event";
    },
    (o: any) => {
      o.taxes[0].percentage = "5";
    },
    (o: any) => {
      o.line_items.push({
        uid: "shipping",
        quantity: "1",
        base_price_money: { amount: 1500, currency: "CAD" },
      });
    },
    (o: any) => {
      o.line_items.push({ name: "Hidden fee", applied_taxes: [{ tax_uid: "destination-tax" }] });
    },
    (o: any) => {
      o.service_charges = [
        { name: "Shipping included in order", amount_money: { amount: 1500, currency: "CAD" } },
      ];
    },
  ]) {
    const changed = structuredClone(order);
    mutate(changed);
    assert.equal(hasExpectedShipping(changed, expected), false);
  }
  order.fulfillments[0].pickup_details.note = "Wrong event";
  assert.equal((await status(id)).status, 503);
});

test("GST/HST rates cover all destinations while shipping remains tax-inclusive", () => {
  const expected = {
    AB: 5,
    BC: 5,
    MB: 5,
    NB: 15,
    NL: 15,
    NS: 14,
    NT: 5,
    NU: 5,
    ON: 13,
    PE: 15,
    QC: 5,
    SK: 5,
    YT: 5,
  };
  for (const [province, rate] of Object.entries(expected)) {
    assert.equal(PROVINCES[province as keyof typeof PROVINCES][1], rate);
    const fields = shippingOrderFields({ ...shipping, province } as any);
    assert.equal(fields.taxes[0]!.percentage, String(rate));
    assert.equal(fields.taxes.length, 1);
  }
  assert.equal(6000 + 1500 + Math.round(6000 * 0.13), 8280);
  assert.equal(6000 + 2000 + Math.round(6000 * 0.13), 8780);
});

test("invalid, foreign, or mismatched destinations cannot create payment links", async () => {
  for (const invalid of [
    undefined,
    {},
    { ...shipping, country: "US" },
    { ...shipping, province: "XX" },
    { ...shipping, province: "BC" },
    { ...shipping, postalCode: "12345" },
    { ...shipping, method: "free" },
    { ...shipping, name: "" },
  ]) {
    assert.equal((await checkout(undefined, [item], { shipping: invalid })).status, 400);
  }
  assert.equal(calls.length, 0);
  assert.equal(parseShipping({ ...shipping, postalCode: "m5v1a1" })?.postalCode, "M5V 1A1");
});

test("retry cannot reuse an order after its shipping method or address changes", async () => {
  const id = crypto.randomUUID();
  assert.equal((await checkout(id)).status, 200);
  assert.equal(
    (await checkout(id, [item], { shipping: { ...shipping, method: "xpresspost" } })).status,
    409,
  );
  assert.equal(
    (await checkout(id, [item], { shipping: { ...shipping, address: "2 Test Street" } })).status,
    409,
  );
  assert.equal(created().length, 1);
});
test("shipping verification rejects added shipping tax, duplicate fees and changed destination", async () => {
  const id = crypto.randomUUID();
  await checkout(id);
  const expected = shippingOrderFields(parseShipping(shipping)!);
  assert.equal(hasExpectedShipping(order, expected), true);
  const contactEdit = structuredClone(order);
  contactEdit.fulfillments[0].shipment_details.recipient.display_name = "Updated contact";
  assert.equal(hasExpectedShipping(contactEdit, expected), true);
  for (const mutate of [
    (o: any) => {
      o.line_items.find((l: any) => l.uid === "shipping").total_tax_money.amount = 1;
    },
    (o: any) => {
      o.line_items.find((l: any) => l.uid === "shipping").quantity = "2";
    },
    (o: any) => {
      o.service_charges = [{ amount_money: { amount: 1500, currency: "CAD" } }];
    },
    (o: any) => {
      o.fulfillments[0].shipment_details.recipient.address.country = "US";
    },
    (o: any) => {
      o.fulfillments[0].shipment_details.shipping_type = "Different method";
    },
    (o: any) => {
      o.taxes[0].percentage = "5";
    },
  ]) {
    const modified = structuredClone(order);
    mutate(modified);
    assert.equal(hasExpectedShipping(modified, expected), false);
  }
  order.line_items.find((l: any) => l.uid === "shipping").total_tax_money.amount = 1;
  assert.equal((await status(id)).status, 503);
});

test("hosted checkout accepts only the single zero CAD included-shipping fee", async () => {
  await checkout(crypto.randomUUID());
  const expected = shippingOrderFields(parseShipping(shipping)!);
  const zero = { amount: 0, currency: "CAD" };
  const fee = {
    name: "Shipping included in order",
    amount_money: zero,
    applied_money: zero,
    total_money: zero,
    total_tax_money: zero,
  };
  order.service_charges = [structuredClone(fee)];
  assert.equal(hasExpectedShipping(order, expected), true);
  for (const field of ["amount_money", "applied_money", "total_money", "total_tax_money"]) {
    const changed = structuredClone(order);
    changed.service_charges[0][field].amount = 1;
    assert.equal(hasExpectedShipping(changed, expected), false);
    changed.service_charges[0][field] = { amount: 0, currency: "USD" };
    assert.equal(hasExpectedShipping(changed, expected), false);
    delete changed.service_charges[0][field];
    assert.equal(hasExpectedShipping(changed, expected), false);
  }
  order.service_charges = [fee, fee];
  assert.equal(hasExpectedShipping(order, expected), false);
  order.service_charges = [{ ...fee, name: "Unexpected fee" }];
  assert.equal(hasExpectedShipping(order, expected), false);
});

test("browser retries bind to address and shipping without storing the raw address", () => {
  const values = new Map<string, string>();
  const storage = {
    getItem: (k: string) => values.get(k) ?? null,
    setItem: (k: string, v: string) => {
      values.set(k, v);
    },
  };
  const a = checkoutAttempt([item], storage, "address-digest-a");
  assert.equal(checkoutAttempt([item], storage, "address-digest-a").attemptId, a.attemptId);
  assert.notEqual(checkoutAttempt([item], storage, "address-digest-b").attemptId, a.attemptId);
  assert.equal([...values.values()].join("").includes(shipping.address), false);
});

test("invalid quantities and duplicate merged quantity limits fail before any API call", async () => {
  for (const quantity of [0, -1, 1.5, 11, "1", null])
    assert.equal(
      (await checkout(undefined, [{ variationId: "variation-m", quantity }])).status,
      400,
    );
  assert.equal(
    (
      await checkout(undefined, [
        { ...item, quantity: 6 },
        { ...item, quantity: 5 },
      ])
    ).status,
    400,
  );
  assert.equal(calls.length, 0);
});
test("empty or oversized carts and malformed IDs are rejected", () => {
  assert.equal(parseCart({ items: [] }), null);
  assert.equal(parseCart({ items: Array(21).fill(item) }), null);
  assert.equal(parseCart({ items: [{ variationId: "../secret", quantity: 1 }] }), null);
});
test("cross-origin checkout is rejected", async () => {
  assert.equal((await checkout(undefined, [item], {}, "https://attacker.example")).status, 403);
  assert.equal(calls.length, 0);
});
test("preview host cannot call production or refresh its credentials", async () => {
  const response = await checkoutHandler(
    new Request("https://preview.example/api/square/checkout", { method: "POST" }),
    env,
  );
  assert.equal(response.status, 403);
  assert.equal(calls.length, 0);
});
test("missing environment fails closed with no production fallback", async () => {
  env.SQUARE_ENVIRONMENT = undefined;
  assert.equal((await checkout()).status, 503);
  assert.equal(calls.length, 0);
});
test("missing token does not use another merchant's latest token", async () => {
  sql.exec("DELETE FROM square_oauth_tokens");
  await addToken("other");
  assert.equal((await checkout()).status, 503);
  assert.equal(calls.length, 0);
});
test("configured merchant is selected even if another row is newer", async () => {
  await addToken("other");
  sql
    .prepare("UPDATE square_oauth_tokens SET updated_at='2099-01-01' WHERE merchant_id='other'")
    .run();
  assert.equal((await checkout()).status, 200);
  assert.ok(calls.every((call) => call.authorization === "Bearer token-merchant"));
});
test("wrong merchant/location pairing blocks checkout", async () => {
  locationMerchant = "other";
  assert.equal((await checkout()).status, 503);
  assert.equal(created().length, 0);
});
test("expired credentials refresh and updated encrypted token is persisted", async () => {
  await addToken("merchant", new Date(Date.now() - 1000).toISOString());
  const result = await getValidSquareAccessToken(env);
  assert.equal(result.ok, true);
  assert.equal(calls.filter((c) => c.url.pathname === "/oauth2/token").length, 1);
  const again = await getValidSquareAccessToken(env);
  assert.deepEqual(again, result);
  assert.equal(calls.length, 1);
});
test("refresh failure never returns an expired token", async () => {
  await addToken("merchant", new Date(Date.now() - 1000).toISOString());
  apiFailure = "/oauth2/token";
  assert.equal((await checkout()).status, 503);
  assert.equal(created().length, 0);
});
test("concurrent refresh lease prevents a second expired-token refresh", async () => {
  await addToken("merchant", new Date(Date.now() - 1000).toISOString());
  sql
    .prepare("INSERT INTO square_refresh_locks VALUES (?, ?, ?)")
    .run("merchant", "someone-else", Date.now() + 60000);
  assert.equal((await getValidSquareAccessToken(env)).ok, false);
  assert.equal(calls.length, 0);
});
test("unknown variations and unpublished catalog items cannot be purchased", async () => {
  objects.push({
    id: "private",
    type: "ITEM",
    item_data: {
      name: "Private item",
      variations: [
        {
          id: "private-variation",
          item_variation_data: { name: "M", price_money: { amount: 1, currency: "CAD" } },
        },
      ],
    },
  });
  for (const id of ["unknown", "private-variation"])
    assert.equal((await checkout(undefined, [{ variationId: id, quantity: 1 }])).status, 409);
  assert.equal(created().length, 0);
});
test("duplicate approved product names fail closed", async () => {
  objects.push({ ...objects[0]!, id: "ambiguous" });
  assert.equal((await checkout()).status, 503);
});
test("tracked missing inventory and insufficient inventory reject checkout", async () => {
  stock = [];
  assert.equal((await checkout()).status, 409);
  stock = [
    { catalog_object_id: "variation-m", location_id: "location", state: "IN_STOCK", quantity: "1" },
  ];
  assert.equal((await checkout(undefined, [{ ...item, quantity: 2 }])).status, 409);
});
test("other-location inventory cannot override the configured location", async () => {
  stock.push({
    catalog_object_id: "variation-m",
    location_id: "other",
    state: "IN_STOCK",
    quantity: "99",
  });
  const response = await productsHandler(new Request(`${origin}/api/square/products`), env);
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.equal(data.items[0].variations.length, 2);
  assert.equal(data.items[0].variations[0].availableQuantity, 3);
  assert.equal(data.items[0].variations[0].inventoryQuantity, undefined);
  assert.equal(data.items[0].variations[0].inStock, true);
});
test("parent location restrictions and sold-out overrides are enforced", async () => {
  objects[0]!.absent_at_location_ids = ["location"];
  assert.equal((await checkout()).status, 409);
  delete objects[0]!.absent_at_location_ids;
  objects[0]!.item_data!.variations![0]!.item_variation_data!.location_overrides = [
    { location_id: "location", sold_out: true },
  ];
  assert.equal((await checkout()).status, 409);
});
test("repeated request returns the same link without creating another order", async () => {
  const id = crypto.randomUUID();
  const first = await checkout(id);
  const second = await checkout(id);
  assert.deepEqual(await first.json(), await second.json());
  assert.equal(created().length, 1);
});
test("lost response retry reuses exact stored Square request and key", async () => {
  const id = crypto.randomUUID();
  loseResponse = true;
  assert.equal((await checkout(id)).status, 503);
  assert.equal((await checkout(id)).status, 200);
  assert.equal(created().length, 2);
  assert.deepEqual(created()[0]!.body, created()[1]!.body);
  assert.equal(created()[0]!.body.idempotency_key, id);
});
test("concurrent same-attempt calls use the same Square idempotency request", async () => {
  const id = crypto.randomUUID();
  const responses = await Promise.all([checkout(id), checkout(id)]);
  assert.ok(responses.every((r) => r.status === 200));
  assert.ok(created().every((c) => JSON.stringify(c.body) === JSON.stringify(created()[0]!.body)));
  assert.equal(sql.prepare("SELECT count(*) AS count FROM checkout_attempts").get()!.count, 1);
});
test("reusing an attempt ID with a modified cart is rejected", async () => {
  const id = crypto.randomUUID();
  await checkout(id);
  assert.equal((await checkout(id, [{ ...item, quantity: 2 }])).status, 409);
  assert.equal(created().length, 1);
});
test("rate limits bound repeated link creation", async () => {
  for (let i = 0; i < 12; i++) assert.equal((await checkout()).status, 200);
  assert.equal((await checkout()).status, 429);
  assert.equal(created().length, 12);
});
test("large bodies are rejected even without content-length", async () => {
  const response = await checkoutHandler(
    new Request(`${origin}/api/square/checkout`, {
      method: "POST",
      headers: { origin, "content-type": "application/json" },
      body: JSON.stringify({ junk: "x".repeat(9000) }),
    }),
    env,
  );
  assert.equal(response.status, 413);
  assert.equal(calls.length, 0);
});
test("direct confirmation without a known attempt never confirms a payment", async () => {
  assert.equal((await status("invalid")).status, 404);
  assert.equal((await status(crypto.randomUUID())).status, 404);
});
test("fully captured matching payment confirms even while fulfillment order is OPEN", async () => {
  const id = crypto.randomUUID();
  await checkout(id);
  const response = await status(id);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { status: "paid", cart: [item] });
});
test("authorized but uncaptured payment is not confirmed", async () => {
  const id = crypto.randomUUID();
  await checkout(id);
  payment.status = "APPROVED";
  assert.equal((await (await status(id)).json()).status, "pending");
});
test("missing permission or Square outage does not become success", async () => {
  const id = crypto.randomUUID();
  await checkout(id);
  apiFailure = "/payments/";
  assert.equal((await status(id)).status, 503);
});
test("mismatched amount, currency or payment order cannot confirm", async () => {
  const id = crypto.randomUUID();
  await checkout(id);
  payment.total_money.amount = 1;
  assert.equal((await (await status(id)).json()).status, "pending");
  payment.total_money.amount = 3390;
  payment.total_money.currency = "USD";
  assert.equal((await (await status(id)).json()).status, "pending");
  payment.total_money.currency = "CAD";
  payment.order_id = "other";
  assert.equal((await (await status(id)).json()).status, "pending");
});
test("tampered order reference or item cannot confirm", async () => {
  const id = crypto.randomUUID();
  await checkout(id);
  order.reference_id = "other";
  assert.equal((await status(id)).status, 503);
  order.reference_id = id;
  order.line_items[0].quantity = "2";
  assert.equal((await status(id)).status, 503);
});
test("refunds are shown as refunded rather than paid", async () => {
  const id = crypto.randomUUID();
  await checkout(id);
  payment.refunded_money = { amount: 100, currency: "CAD" };
  assert.equal((await (await status(id)).json()).status, "refunded");
});
test("canceled and unpaid orders are not confirmed", async () => {
  const id = crypto.randomUUID();
  await checkout(id);
  order.state = "CANCELED";
  assert.equal((await (await status(id)).json()).status, "canceled");
  order.state = "OPEN";
  order.net_amount_due_money.amount = 3390;
  assert.equal((await (await status(id)).json()).status, "pending");
});
test("client attempt survives retry and changes with cart", () => {
  const data = new Map<string, string>();
  const storage = {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => {
      data.set(key, value);
    },
  };
  const first = checkoutAttempt([item], storage);
  assert.deepEqual(checkoutAttempt([item], storage), first);
  assert.notEqual(checkoutAttempt([{ ...item, quantity: 2 }], storage).attemptId, first.attemptId);
});
test("redirect URLs are limited to exact Square HTTPS hosts", () => {
  assert.equal(squareCheckoutUrl("https://checkout.square.site/merchant/order"), true);
  for (const value of [
    "javascript:alert(1)",
    "http://square.link/u/a",
    "https://square.link.attacker.example/a",
    "https://attacker@square.link/a",
    "https://square.link:999/a",
  ])
    assert.equal(squareCheckoutUrl(value), false);
});

test("created checkout snapshots redact PII and still verify payment and destination", async () => {
  const id = crypto.randomUUID();
  await checkout(id);
  const snapshot = (
    sql.prepare("SELECT request_json FROM checkout_attempts WHERE attempt_id = ?").get(id) as any
  ).request_json;
  assert.equal(snapshot.includes(shipping.address), false);
  assert.equal(snapshot.includes(shipping.name), false);
  assert.equal(snapshot.includes(shipping.postalCode), false);
  assert.equal(await verifyStoredShipping(order, snapshot, env), true);
  assert.equal((await (await status(id)).json()).status, "paid");
  order.fulfillments[0].shipment_details.recipient.address.address_line_1 = "2 Other Street";
  assert.equal(await verifyStoredShipping(order, snapshot, env), false);
  assert.equal((await status(id)).status, 503);
  assert.equal((await checkout(id)).status, 503);
});

test("redaction is idempotent and keyed verification cannot be transplanted", async () => {
  await checkout();
  const raw = JSON.stringify(created()[0]!.body);
  const redacted = await redactCheckout(raw, env);
  assert.equal(await redactCheckout(redacted, env), redacted);
  assert.equal(
    await verifyStoredShipping(order, redacted, {
      ...env,
      SQUARE_TOKEN_ENCRYPTION_KEY: Buffer.alloc(32, 8).toString("base64"),
    }),
    false,
  );
});

test("maintenance reconciles without buyer return and bounds address retention", async () => {
  const id = crypto.randomUUID();
  await checkout(id);
  sql
    .prepare("UPDATE checkout_attempts SET request_json = ? WHERE attempt_id = ?")
    .run(JSON.stringify(created()[0]!.body), id);
  await maintainPayments(env);
  const row = sql.prepare("SELECT * FROM checkout_attempts WHERE attempt_id = ?").get(id) as any;
  assert.equal(row.verified_status, "paid");
  assert.ok(row.paid_at);
  assert.equal(row.request_json.includes(shipping.address), false);
  sql
    .prepare(
      "UPDATE checkout_attempts SET order_id = NULL, request_json = ?, created_at = ? WHERE attempt_id = ?",
    )
    .run(JSON.stringify(created()[0]!.body), Date.now() - 2 * 86400000, id);
  await maintainPayments(env);
  assert.equal(
    (sql.prepare("SELECT request_json FROM checkout_attempts WHERE attempt_id = ?").get(id) as any)
      .request_json,
    "{}",
  );
  assert.equal((await checkout(id)).status, 409);
  await maintainPayments(env, Date.now() + 91 * 86400000);
  assert.equal(
    sql.prepare("SELECT * FROM checkout_attempts WHERE attempt_id = ?").get(id),
    undefined,
  );
});

test("stale display prices never silently create a different-price checkout", async () => {
  const extra = { expectedPrices: [{ variationId: item.variationId, amount: 1 }] };
  assert.equal((await checkout(undefined, [item], extra)).status, 409);
  assert.equal(created().length, 0);
  assert.equal(
    (
      await checkout(undefined, [item], {
        expectedPrices: [{ variationId: item.variationId, amount: 3000 }],
      })
    ).status,
    200,
  );
});

test("security headers protect HTML without caching CSP nonces", async () => {
  const response = securityHeaders(
    new Response("ok", { headers: { "content-type": "text/html" } }),
    "unique-nonce",
  );
  assert.equal(response.headers.get("x-frame-options"), "DENY");
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.match(response.headers.get("content-security-policy")!, /nonce-unique-nonce/);
  assert.match(response.headers.get("content-security-policy")!, /frame-ancestors 'none'/);
  assert.equal(await response.text(), "ok");
});

test("Square API redirects are not followed with merchant credentials", async () => {
  let requests = 0;
  globalThis.fetch = async (_input, init) => {
    requests += 1;
    assert.equal(init?.redirect, "manual");
    return new Response(null, { status: 302, headers: { location: "https://attacker.example" } });
  };
  await assert.rejects(squareJson(env, "test-token", "/v2/locations/location"), PaymentError);
  assert.equal(requests, 1);
});

test("catalog exposes sellable quantities, including untracked and sold-out stock", async () => {
  const catalog = async () =>
    (await (await productsHandler(new Request(origin + "/api/square/products"), env)).json())
      .items[0].variations[0];
  stock[0].quantity = "2";
  assert.equal((await catalog()).availableQuantity, 2);
  objects[0].item_data!.variations![0].item_variation_data!.track_inventory = false;
  assert.equal((await catalog()).availableQuantity, null);
  objects[0].item_data!.variations![0].item_variation_data!.location_overrides = [
    { location_id: "location", sold_out: true },
  ];
  assert.equal((await catalog()).availableQuantity, 0);
});

test("three requested with two available identifies the exact variation and correction", async () => {
  stock[0].quantity = "2";
  const response = await checkout(undefined, [{ ...item, quantity: 3 }]);
  assert.equal(response.status, 409);
  const data = await response.json();
  assert.ok(data.error.includes("Earn Your Total / M"));
  assert.match(data.error, /Reduce your quantity from 3 to 2/);
  assert.equal(data.stockIssues[0].variationId, item.variationId);
  assert.equal(data.stockIssues[0].availableQuantity, 2);
  assert.equal(created().length, 0);
  assert.equal((await checkout(undefined, [{ ...item, quantity: 2 }])).status, 200);
});

test("saved checkout links recheck stock before returning a redirect", async () => {
  const id = crypto.randomUUID();
  assert.equal((await checkout(id, [{ ...item, quantity: 3 }])).status, 200);
  stock[0].quantity = "2";
  const response = await checkout(id, [{ ...item, quantity: 3 }]);
  assert.equal(response.status, 409);
  assert.equal((await response.json()).stockIssues[0].availableQuantity, 2);
  assert.equal(created().length, 1);
});

test("cart stock limits fail closed until refreshed and retain untracked item limits", () => {
  assert.equal(stockMessage("Shirt", "M", 1, 5), "");
  assert.equal(stockMessage("Shirt", "M", 1, 20), "");
  assert.match(stockMessage("Shirt", "M", 1, 4), /Only 4/);
  assert.match(stockMessage("Shirt", "M", 6, 5), /exceeds current stock/);
  assert.doesNotMatch(stockMessage("Shirt", "M", 6, 5), /5/);
  assert.equal(stockLimit(undefined), 0);
  assert.equal(stockLimit(null), 10);
  assert.equal(stockLimit(2), 2);
  assert.equal(stockLimit(0), 0);
  assert.equal(stockLimit(-2), 0);
  assert.equal(stockLimit(2.5), 2);
  assert.equal(stockLimit(NaN), 0);
  assert.match(stockMessage("Shirt", "M", 3, 2), /Reduce your quantity from 3 to 2/);
  assert.match(stockMessage("Shirt", "M", 1, 0), /remove it from your bag/);
});

async function shippedOrder() {
  const id = crypto.randomUUID();
  const response = await checkout(id, [item], {
    shipping: { ...shipping, email: "buyer@example.com" },
  });
  assert.equal(response.status, 200);
  assert.equal((await (await status(id)).json()).status, "paid");
  sql.prepare("UPDATE checkout_attempts SET verified_status='paid' WHERE attempt_id=?").run(id);
  env.RESEND_API_KEY = "test-resend";
  env.SHIPPING_EMAIL_FROM = "orders@nodoubts.ca";
  env.SHIPPING_EMAILS_ENABLED = "true";
  env.SHIPPING_EMAILS_START_AT = new Date(Date.now() - 60_000).toISOString();
  order.fulfillments[0].uid = "shipment-1";
  order.fulfillments[0].state = "COMPLETED";
  Object.assign(order.fulfillments[0].shipment_details, {
    shipped_at: new Date().toISOString(),
    carrier: "Canada Post",
    tracking_number: "123456789",
  });
  return id;
}
function mockResend(handler: (init: RequestInit) => Promise<Response>) {
  const squareFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    if (String(input) === "https://api.resend.com/emails") return handler(init!);
    return squareFetch(input, init);
  };
}

test("shipment emails use verified orders, encrypted payloads, and one send per fulfillment", async () => {
  const id = await shippedOrder();
  let sends = 0;
  mockResend(async (init) => {
    sends++;
    const mail = JSON.parse(String(init.body));
    assert.deepEqual(mail.to, ["buyer@example.com"]);
    assert.equal(mail.reply_to, "nodoubts.ca@gmail.com");
    assert.match(mail.text, /123456789/);
    assert.match(new Headers(init.headers).get("Idempotency-Key")!, /^shipment[/]/);
    return Response.json({ id: "resend-1" });
  });
  await Promise.all([queueShippingEmails(env, id), queueShippingEmails(env, id)]);
  const queued = sql.prepare("SELECT * FROM shipping_emails").get()!;
  assert.equal(queued.state, "queued");
  assert.ok(!JSON.stringify(queued).includes("buyer@example.com"));
  const snapshot = sql.prepare("SELECT request_json FROM checkout_attempts").get()!;
  assert.ok(!String(snapshot.request_json).includes("buyer@example.com"));
  await Promise.all([deliverShippingEmails(env), deliverShippingEmails(env)]);
  await queueShippingEmails(env, id);
  await deliverShippingEmails(env);
  assert.equal(sends, 1);
  const sent = sql.prepare("SELECT * FROM shipping_emails").get()!;
  assert.equal(sent.state, "sent");
  assert.equal(sent.payload_ciphertext, null);
});

test("email request options work in workerd and provider redirects remain queued", async () => {
  const id = await shippedOrder();
  let captured: RequestInit | undefined;
  mockResend(async (init) => {
    captured = init;
    return new Response(null, {
      status: 307,
      headers: { Location: "https://untrusted.example/emails" },
    });
  });
  await queueShippingEmails(env, id);
  await deliverShippingEmails(env);
  assert.ok(captured);
  const row = sql.prepare("SELECT state, problem FROM shipping_emails").get()!;
  assert.equal(row.state, "queued");
  assert.equal(row.problem, "resend_http_307");
  // Validate the actual production options in Cloudflare's runtime, not Node's fetch.
  globalThis.fetch = realFetch;
  const { Miniflare, convertV4MiniflareOptions } = await import("miniflare");
  const { signal: _signal, ...options } = captured;
  const mf = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      compatibilityDate: "2026-09-01",
      script: `export default { fetch() {
      const request = new Request("https://api.resend.com/emails", {
        ...${JSON.stringify(options)}, signal: AbortSignal.timeout(15000)
      });
      return Response.json({redirect: request.redirect, method: request.method});
    } }`,
    }),
  );
  try {
    const response = await mf.dispatchFetch("http://localhost");
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { redirect: "manual", method: "POST" });
  } finally {
    await mf.dispose();
  }
});

test("a lost Resend response retries the identical payload and idempotency key", async () => {
  const id = await shippedOrder();
  const now = Date.now();
  let requests = 0;
  const bodies: string[] = [];
  const keys: string[] = [];
  mockResend(async (init) => {
    bodies.push(String(init.body));
    keys.push(new Headers(init.headers).get("Idempotency-Key")!);
    if (++requests === 1) throw new Error("response lost after acceptance");
    return Response.json({ id: "original-message" });
  });
  await queueShippingEmails(env, id, now);
  await deliverShippingEmails(env, now);
  assert.equal(sql.prepare("SELECT state FROM shipping_emails").get()!.state, "queued");
  await deliverShippingEmails(env, now + 300_000);
  assert.equal(requests, 2);
  assert.equal(bodies[0], bodies[1]);
  assert.equal(keys[0], keys[1]);
  assert.equal(sql.prepare("SELECT state FROM shipping_emails").get()!.state, "sent");
});

test("uncertain delivery stops before provider idempotency expires", async () => {
  const id = await shippedOrder();
  const now = Date.now();
  let sends = 0;
  mockResend(async () => {
    sends++;
    return Response.json({}, { status: 500 });
  });
  await queueShippingEmails(env, id, now);
  await deliverShippingEmails(env, now);
  await deliverShippingEmails(env, now + 24 * 3_600_000);
  assert.equal(sends, 1);
  const row = sql.prepare("SELECT * FROM shipping_emails").get()!;
  assert.equal(row.state, "review");
  assert.equal(row.payload_ciphertext, null);
});

test("missing tracking or email waits and can recover after a Square correction", async () => {
  const id = await shippedOrder();
  delete order.fulfillments[0].shipment_details.tracking_number;
  await queueShippingEmails(env, id);
  assert.equal(
    sql.prepare("SELECT problem FROM shipping_emails").get()!.problem,
    "missing_tracking",
  );
  delete order.fulfillments[0].shipment_details.recipient.email_address;
  order.fulfillments[0].shipment_details.tracking_number = "TRACK123";
  await queueShippingEmails(env, id);
  assert.equal(sql.prepare("SELECT problem FROM shipping_emails").get()!.problem, "missing_email");
  payment.buyer_email_address = "legacy@example.com";
  await queueShippingEmails(env, id);
  assert.equal(sql.prepare("SELECT state FROM shipping_emails").get()!.state, "queued");
});

test("unpaid, unrelated, historical and unshipped orders cannot queue email", async () => {
  const id = await shippedOrder();
  for (const state of ["PROPOSED", "RESERVED", "PREPARED", "CANCELED"]) {
    order.fulfillments[0].state = state;
    await queueShippingEmails(env, id);
  }
  order.fulfillments[0].state = "COMPLETED";
  order.fulfillments[0].shipment_details.shipped_at = "2020-01-01T00:00:00Z";
  await queueShippingEmails(env, id);
  order.fulfillments[0].shipment_details.shipped_at = new Date().toISOString();
  order.reference_id = "other-order";
  await queueShippingEmails(env, id);
  order.reference_id = id;
  sql.prepare("UPDATE checkout_attempts SET paid_at=NULL").run();
  await queueShippingEmails(env, id);
  assert.equal(sql.prepare("SELECT count(*) AS n FROM shipping_emails").get()!.n, 0);
});

test("a canceled shipment does not send an already queued notification", async () => {
  const id = await shippedOrder();
  await queueShippingEmails(env, id);
  order.fulfillments[0].state = "CANCELED";
  mockResend(async () => {
    assert.fail("must not send");
  });
  await deliverShippingEmails(env);
  assert.equal(sql.prepare("SELECT state FROM shipping_emails").get()!.state, "canceled");
});

test("email content escapes HTML and rejects unsafe tracking URL schemes", () => {
  const details = {
    carrier: "<img src=x>",
    tracking_number: "<script>",
    tracking_url: "javascript:alert(1)",
  };
  const mail = shippingEmail("orders@nodoubts.ca", "buyer@example.com", "abcdefgh", details);
  assert.ok(!mail.html.includes("<script>"));
  assert.ok(!mail.html.includes("<img"));
  assert.ok(!mail.html.includes("javascript:"));
  assert.equal(trackingLink({ ...details, tracking_url: "https://user:pass@example.com" }), null);
});

test("shipping email checkout field rejects invalid values and reaches Square", async () => {
  env.SHIPPING_EMAILS_ENABLED = "true";
  assert.equal((await checkout()).status, 400);
  assert.equal(
    (await checkout(undefined, [item], { shipping: { ...shipping, email: "bad-email" } })).status,
    400,
  );
  assert.equal(
    (await checkout(undefined, [item], { shipping: { ...shipping, email: "buyer@example.com" } }))
      .status,
    200,
  );
  assert.equal(
    created()[0].body.order.fulfillments[0].shipment_details.recipient.email_address,
    "buyer@example.com",
  );
});

async function shipmentWebhook(id: string, eventId: string, type = "order.updated", valid = true) {
  env.SQUARE_WEBHOOK_SIGNATURE_KEY = "test-signing-key";
  const body = JSON.stringify({
    event_id: eventId,
    merchant_id: "merchant",
    type,
    data: {
      object: {
        [type === "order.updated" ? "order_updated" : "order_fulfillment_updated"]: {
          order_id: id,
        },
      },
    },
  });
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(env.SQUARE_WEBHOOK_SIGNATURE_KEY),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = Buffer.from(
    await crypto.subtle.sign(
      "HMAC",
      key,
      new TextEncoder().encode(origin + "/api/square/webhook" + body),
    ),
  ).toString("base64");
  return squareWebhookHandler(
    new Request(origin + "/api/square/webhook", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-square-hmacsha256-signature": valid ? signature : "invalid",
      },
      body,
    }),
    env,
  );
}

test("signed order webhooks deliver once across duplicate and different event IDs", async () => {
  await shippedOrder();
  let sends = 0;
  mockResend(async () => {
    sends++;
    return Response.json({ id: "message" });
  });
  assert.equal(
    (await shipmentWebhook("order", "event-invalid", "order.updated", false)).status,
    403,
  );
  assert.equal(sends, 0);
  assert.equal((await shipmentWebhook("order", "event-one")).status, 200);
  assert.equal((await shipmentWebhook("order", "event-one")).status, 200);
  assert.equal(
    (await shipmentWebhook("order", "event-two", "order.fulfillment.updated")).status,
    200,
  );
  assert.equal(sends, 1);
});

test("scheduled reconciliation recovers a missing shipping webhook", async () => {
  await shippedOrder();
  let sends = 0;
  const now = Date.now();
  mockResend(async () => {
    sends++;
    return Response.json({ id: "scheduled-message" });
  });
  await maintainPayments(env, now);
  assert.equal(sql.prepare("SELECT state FROM shipping_emails").get()!.state, "queued");
  await maintainPayments(env, now + 300_000);
  assert.equal(sends, 1);
});

test("disabled shipping emails never send or queue", async () => {
  const id = await shippedOrder();
  env.SHIPPING_EMAILS_ENABLED = "false";
  mockResend(async () => {
    assert.fail("must not send");
  });
  await queueShippingEmails(env, id);
  await deliverShippingEmails(env);
  assert.equal(sql.prepare("SELECT count(*) AS n FROM shipping_emails").get()!.n, 0);
});

test("refunds prevent a pending shipment email", async () => {
  const id = await shippedOrder();
  await queueShippingEmails(env, id);
  sql.prepare("UPDATE checkout_attempts SET verified_status='refunded'").run();
  mockResend(async () => {
    assert.fail("must not send");
  });
  await deliverShippingEmails(env);
  assert.equal(sql.prepare("SELECT state FROM shipping_emails").get()!.state, "canceled");
});

test("merchant alerts send once for a paid new website order before shipping", async () => {
  const id = await shippedOrder();
  env.MERCHANT_ORDER_EMAIL_TO = "nodoubts.ca@gmail.com";
  env.MERCHANT_ORDER_EMAILS_START_AT = new Date(Date.now() - 60000).toISOString();
  order.created_at = new Date().toISOString();
  order.fulfillments[0].state = "PROPOSED";
  const messages: any[] = [];
  mockResend(async (init) => {
    messages.push(JSON.parse(String(init.body)));
    return Response.json({ id: "merchant-message" });
  });
  await Promise.all([queueShippingEmails(env, id), queueShippingEmails(env, id)]);
  await deliverShippingEmails(env);
  await queueShippingEmails(env, id);
  await deliverShippingEmails(env);
  assert.equal(messages.length, 1);
  assert.deepEqual(messages[0].to, ["nodoubts.ca@gmail.com"]);
  assert.match(messages[0].subject, /New paid website order/);
  assert.ok(!messages[0].text.includes("buyer@example.com"));
});

test("merchant alerts exclude historical and unpaid orders", async () => {
  const id = await shippedOrder();
  env.MERCHANT_ORDER_EMAIL_TO = "nodoubts.ca@gmail.com";
  env.MERCHANT_ORDER_EMAILS_START_AT = new Date(Date.now() - 60000).toISOString();
  order.created_at = "2020-01-01T00:00:00Z";
  order.fulfillments[0].state = "PROPOSED";
  await queueShippingEmails(env, id);
  order.created_at = new Date().toISOString();
  sql.prepare("UPDATE checkout_attempts SET verified_status='pending'").run();
  await queueShippingEmails(env, id);
  assert.equal(sql.prepare("SELECT count(*) AS n FROM shipping_emails").get()!.n, 0);
});

test("paid pickup queues one merchant alert with event details and no shipping email", async (t) => {
  t.mock.timers.setTime(Date.parse("2026-10-10T12:00:00Z"));
  const id = crypto.randomUUID();
  assert.equal(
    (
      await checkout(id, [item], {
        shipping: { name: "Buyer", email: "buyer@example.com", method: "coldfront-2026" },
      })
    ).status,
    200,
  );
  assert.equal((await (await status(id)).json()).status, "paid");
  sql.prepare("UPDATE checkout_attempts SET verified_status='paid' WHERE attempt_id=?").run(id);
  env.RESEND_API_KEY = "test-resend";
  env.SHIPPING_EMAIL_FROM = "orders@nodoubts.ca";
  env.SHIPPING_EMAILS_ENABLED = "true";
  env.SHIPPING_EMAILS_START_AT = new Date(Date.now() - 60000).toISOString();
  env.MERCHANT_ORDER_EMAIL_TO = "nodoubts.ca@gmail.com";
  env.MERCHANT_ORDER_EMAILS_START_AT = env.SHIPPING_EMAILS_START_AT;
  order.created_at = new Date().toISOString();
  order.fulfillments[0].state = "COMPLETED";
  const messages: any[] = [];
  mockResend(async (init) => {
    messages.push(JSON.parse(String(init.body)));
    return Response.json({ id: "pickup-merchant-message" });
  });
  await queueShippingEmails(env, id);
  await deliverShippingEmails(env);
  await queueShippingEmails(env, id);
  await deliverShippingEmails(env);
  assert.equal(messages.length, 1);
  assert.deepEqual(messages[0].to, ["nodoubts.ca@gmail.com"]);
  assert.match(messages[0].text, /COLDFRONT 2/);
  assert.match(messages[0].text, /No Doubts vendor booth/);
});

test("provider authentication failures are diagnosed without storing secrets or response data", async () => {
  const id = await shippedOrder();
  mockResend(async () =>
    Response.json({ message: "sensitive provider response" }, { status: 401 }),
  );
  await queueShippingEmails(env, id);
  await deliverShippingEmails(env);
  const row = sql.prepare("SELECT * FROM shipping_emails").get()!;
  assert.equal(row.problem, "resend_http_401");
  assert.equal(row.state, "queued");
  assert.ok(!JSON.stringify(row).includes("sensitive provider response"));
});

test("temporary order verification failures retain a queued notification for retry", async () => {
  const id = await shippedOrder();
  const now = Date.now();
  await queueShippingEmails(env, id, now);
  sql.prepare("UPDATE checkout_attempts SET verified_status='unavailable'").run();
  let sends = 0;
  mockResend(async () => {
    sends++;
    return Response.json({ id: "recovered" });
  });
  await deliverShippingEmails(env, now);
  assert.equal(sends, 0);
  assert.equal(sql.prepare("SELECT state FROM shipping_emails").get()!.state, "queued");
  sql.prepare("UPDATE checkout_attempts SET verified_status='paid'").run();
  await deliverShippingEmails(env, now + 300000);
  assert.equal(sends, 1);
});

for (const [name, amount] of [
  ["Heavy Strike Black", 3500],
  ["Heavy Strike White", 3500],
  ["Varsity Hoodie", 4000],
] as const) {
  test(`${name} uses live Square stock and can reach checkout`, async () => {
    objects[0].item_data.name = name;
    objects[0].item_data.variations[0].item_variation_data.price_money.amount = amount;
    const response = await productsHandler(new Request(origin + "/api/square/products"), env);
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.items[0].name, name);
    assert.equal(body.items[0].variations[0].priceAmount, amount);
    assert.equal(body.items[0].variations[0].availableQuantity, 3);
    assert.equal(
      (await checkout(undefined, [{ variationId: "variation-m", quantity: 1 }])).status,
      200,
    );
    assert.equal(
      (await checkout(undefined, [{ variationId: "variation-m", quantity: 4 }])).status,
      409,
    );
  });
}

test("Square-added 3XL is listed and can reach checkout", async () => {
  const response = await productsHandler(new Request(origin + "/api/square/products"), env);
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.ok(body.items[0].variations.some((v: any) => v.name === "3XL" && v.inStock));
  assert.equal(
    (await checkout(undefined, [{ variationId: "variation-3xl", quantity: 1 }])).status,
    200,
  );
});

test("Toronto sale discounts every unit, excludes shipping and rejects a wrong discount", async (t) => {
  t.mock.timers.setTime(Date.parse("2026-12-28T05:00:00Z"));
  const id = crypto.randomUUID();
  const items = [{ ...item, quantity: 2 }];
  const prices = { expectedPrices: [{ variationId: item.variationId, amount: 2500 }] };
  assert.equal((await checkout(id, items, prices)).status, 200);
  const request = created()[0]!.body.order;
  assert.equal(request.discounts[0].amount_money.amount, 1000);
  assert.equal(
    request.line_items.find((l: any) => l.uid === "shipping").applied_discounts,
    undefined,
  );
  order.line_items[0].total_discount_money.amount = 500;
  assert.equal((await checkout(id, items, prices)).status, 503);
  t.mock.timers.tick(14 * 86400000);
  assert.equal((await checkout(undefined, items, prices)).status, 409);
});
test("sale runs from Dec 27 afternoon through Jan 10 in Toronto", async () => {
  const { onSale } = await import("../src/lib/sale.ts");
  assert.equal(onSale(Date.parse("2026-12-27T20:13:59Z")), false);
  assert.equal(onSale(Date.parse("2026-12-27T20:14:00Z")), true);
  assert.equal(onSale(Date.parse("2027-01-11T04:59:59Z")), true);
  assert.equal(onSale(Date.parse("2027-01-11T05:00:00Z")), false);
});
