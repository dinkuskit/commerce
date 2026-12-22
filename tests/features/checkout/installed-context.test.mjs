import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";

// Optional fresh extracted owner package root; defaults to this compiled package.
const packageRoot = process.env.COMMERCE_INSTALLED_PACKAGE_ROOT;
const checkoutUrl = packageRoot
  ? pathToFileURL(resolve(packageRoot, "dist/features/checkout/index.js"))
  : new URL("../../../dist/features/checkout/index.js", import.meta.url);
const {
  COMMERCE_CHECKOUT_WAKES_TASK,
  COMMERCE_REGISTRY_RUNTIME_ID,
  GUEST_CHECKOUT_PREPARE_ROUTE,
  GUEST_CHECKOUT_START_ROUTE,
  SANDBOX_GUEST_CHECKOUT_STORAGE,
  createInstalledCheckoutHandlers,
} = await import(checkoutUrl.href);
const sandboxUrl = packageRoot
  ? pathToFileURL(resolve(packageRoot, "dist/sandbox/plugin.mjs"))
  : new URL("../../../dist/sandbox/plugin.mjs", import.meta.url);
const adminUrl = packageRoot
  ? pathToFileURL(resolve(packageRoot, "dist/admin/index.js"))
  : new URL("../../../dist/admin/index.js", import.meta.url);
const ordersUrl = packageRoot
  ? pathToFileURL(resolve(packageRoot, "dist/features/orders/index.js"))
  : new URL("../../../dist/features/orders/index.js", import.meta.url);
const manifestUrl = packageRoot
  ? pathToFileURL(resolve(packageRoot, "dist/sandbox/manifest.json"))
  : new URL("../../../dist/sandbox/manifest.json", import.meta.url);
const sandboxManifest = JSON.parse(await readFile(manifestUrl, "utf8"));
const sandboxPlugin = (await import(sandboxUrl.href)).default;
const { commerceAdmin } = await import(adminUrl.href);
const { ORDERS_COLLECTION, ORDER_NUMBERS_COLLECTION, createPaidOrderReceiver } = await import(ordersUrl.href);
import { syntheticCheckoutHost } from "./guest-dispatch.mjs";
import { ordersMemory } from "../../helpers/orders-memory.mjs";

const site = "http://store-a.test";

function collection(records = []) {
  const values = new Map(records.map(([id, value]) => [id, structuredClone(value)]));
  const revisions = new Map();
  return {
    async get(id) { return structuredClone(values.get(id) ?? null); },
    async getVersioned(id) {
      return values.has(id) ? { revision: revisions.get(id) ?? "1", value: structuredClone(values.get(id)) } : null;
    },
    async compareAndSet(id, expected, value) {
      const present = values.has(id);
      if ((!present && expected === null) ||
          (present && expected !== null && expected === (revisions.get(id) ?? "1"))) {
        values.set(id, structuredClone(value));
        revisions.set(id, String(Number(revisions.get(id) ?? "1") + 1));
        return { applied: true };
      }
      return { applied: false };
    },
    async query() { return { items: [...values].map(([id, data]) => ({ id, data: structuredClone(data) })), hasMore: false }; },
    snapshot() { return structuredClone([...values]); },
    async put(id, value) { values.set(id, structuredClone(value)); revisions.set(id, "1"); },
  };
}

function storage() {
  const catalogItems = collection([["hat", {
    recordKind: "catalog-item", itemId: "hat", name: "Hat", sku: "HAT", skuKey: "HAT", fulfillment: "digital",
    stockManagement: { mode: "unmanaged" }, state: "draft",
  }]]);
  const catalogPrices = collection([["hat", {
    recordKind: "catalog-price", recordId: "hat", catalogItemId: "hat",
    regular: { currency: "USD", minor: "250" },
  }]]);
  const empty = () => collection();
  return {
    [SANDBOX_GUEST_CHECKOUT_STORAGE.carts]: collection(),
    [SANDBOX_GUEST_CHECKOUT_STORAGE.capabilities]: collection(),
    [SANDBOX_GUEST_CHECKOUT_STORAGE.catalogItems]: catalogItems,
    [SANDBOX_GUEST_CHECKOUT_STORAGE.prices]: catalogPrices,
    [SANDBOX_GUEST_CHECKOUT_STORAGE.backorderPolicies]: empty(),
    [SANDBOX_GUEST_CHECKOUT_STORAGE.manualAvailability]: collection([["hat", {
      recordKind: "catalog-manual-availability", recordId: "hat", catalogItemId: "hat", status: "in-stock",
    }]]),
    [SANDBOX_GUEST_CHECKOUT_STORAGE.configurations]: empty(),
    [SANDBOX_GUEST_CHECKOUT_STORAGE.settings]: empty(),
    [SANDBOX_GUEST_CHECKOUT_STORAGE.listing]: empty(),
    [SANDBOX_GUEST_CHECKOUT_STORAGE.paymentAssociations]: collection(),
  };
}

function context(storageValue = storage()) {
  return {
    plugin: { id: COMMERCE_REGISTRY_RUNTIME_ID, version: "0.0.0" },
    storage: storageValue,
    settings: { async get() { return null; }, async getVersioned() { return null; } },
    site: { url: site, name: "Synthetic test site", locale: "en" },
  };
}

/** Checkout starts from the saved cart (commerce-server-cart-20261113): save one hat first. */
async function saveCart(handlers, ctx, capability) {
  const input = { lines: [{ catalogItemId: "hat", quantity: 1 }], version: null };
  const saved = await handlers.cart({ input, request: request(input, capability), requestMeta: {} }, ctx);
  assert.equal(saved.ok, true, JSON.stringify(saved));
  return saved;
}

function request(input, capability, origin = site) {
  return new Request(`${site}/checkout`, {
    method: "POST",
    headers: {
      origin,
      "sec-fetch-site": "same-origin",
      ...(capability ? { "x-commerce-guest-capability": capability } : {}),
    },
    body: JSON.stringify(input),
  });
}

test("compiled installed export and sandbox metadata expose fixed public seam", async () => {
  assert.equal(typeof createInstalledCheckoutHandlers, "function");
  assert.equal(sandboxManifest.id, "dinkus-commerce");
  // Commerce never reads or changes the editor's unsaved draft: and it asks for no network access, so EmDash never warns
  // that content may leave the site. Content read names a new product from its saved page and hears EmDash publish
  // a scheduled product page (scheduled-sale-in-commerce-20261122).
  // Email events refuse a cart email at send time when the shopper stopped, the cart is paid or empty, or the cart cannot be read (cart-email-stop-at-send-20261123).
  assert.deepEqual(sandboxManifest.capabilities, ["content:read", "hooks.content-policy:register", "media:read", "hooks.email-events:register"]);
  assert.deepEqual(sandboxManifest.allowedHosts, []);
  assert.equal(typeof sandboxPlugin.routes[GUEST_CHECKOUT_PREPARE_ROUTE].handler, "function");
});

test("invalid origin is denied before trusted service resolution", async () => {
  let resolved = false;
  const handlers = createInstalledCheckoutHandlers(async () => {
    resolved = true;
    throw new Error("resolver must not run");
  });
  const ctx = context();
  const result = await handlers.prepare({
    input: {},
    request: request({}, undefined, "https://evil.test"),
    requestMeta: {},
  }, ctx);
  assert.equal(result.ok, false);
  assert.equal(result.error.code, "ORIGIN_DENIED");
  assert.equal(resolved, false);
});

test("wrong owner and missing fixed storage fail closed before resolver", async () => {
  let calls = 0;
  const handlers = createInstalledCheckoutHandlers(async () => {
    calls += 1;
    return { host: {} };
  });
  const badOwner = { ...context(), plugin: { id: "other-plugin", version: "1.0.0" } };
  const incomplete = storage();
  delete incomplete[SANDBOX_GUEST_CHECKOUT_STORAGE.paymentAssociations];
  const missing = { ...context(), storage: incomplete };
  for (const ctx of [badOwner, missing]) {
    const result = await handlers.prepare({
      input: {}, request: request({}), requestMeta: {},
    }, ctx);
    assert.equal(result.ok, false);
    assert.equal(result.error.code, "UNAVAILABLE");
  }
  assert.equal(calls, 0);
});

test("a paid checkout keeps one order through cart reads and the background check", async () => {
  const synth = syntheticCheckoutHost({ managed: false });
  const ctx = context(), received = [];
  const handlers = createInstalledCheckoutHandlers(async () => ({ host: synth.host }),
    () => ({ async receive(order) { received.push(order); return "stored"; } }));
  const prepared = await handlers.prepare({ input: {}, request: request({}), requestMeta: {} }, ctx);
  assert.equal(prepared.ok, true, JSON.stringify(prepared));
  const capability = prepared.capability.capability;
  await saveCart(handlers, ctx, capability);
  const started = await handlers.start({
    input: { contact: { email: 'installed-fixture@example.test', billing: { name: 'Bill Payer', line1: '9 Billing Way', city: 'Billtown', postalCode: '00009', country: 'US' } } },
    request: request({}, capability), requestMeta: {},
  }, ctx);
  assert.equal(started.ok, true, JSON.stringify(started));
  // Only the add-ons door answers with a lock.
  assert.equal("lock" in started, false);
  synth.setPayment("paid");
  const read = () => handlers.cart({ input: {}, request: request({}, capability), requestMeta: {} }, ctx);
  const status = await read();
  assert.equal(status.checkout.state, "paid");
  assert.equal(received[0].schema, "dinkuskit.commerce.paid-order/v1");
  assert.equal(received[0].attemptId, started.checkout.attemptId);
  // The fixture clock sits in 1970, so the cleanup sees this paid cart as expired; compare the attempts only.
  const attempts = () => ctx.storage[SANDBOX_GUEST_CHECKOUT_STORAGE.carts].snapshot().map(([id, record]) => [id, record.attempts]);
  const before = attempts();
  await handlers.cron({ name: COMMERCE_CHECKOUT_WAKES_TASK, scheduledAt: new Date().toISOString() }, ctx);
  assert.deepEqual(attempts(), before);
  assert.equal((await read()).checkout.order.orderId, status.checkout.order.orderId);
});

// These contexts and HTTP outcomes are synthetic behavior proof, not Registry installation.
test("exact Registry owner ID is derived from manifest and other Registry owners are rejected", async () => {
  const manifest = JSON.parse(await readFile(new URL("../../../emdash-plugin.jsonc", import.meta.url), "utf8"));
  const hash = createHash("sha256").update(`${manifest.publisher}\n${manifest.slug}`).digest();
  let bits = 0, value = 0, encoded = "";
  for (const byte of hash) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) { bits -= 5; encoded += "abcdefghijklmnopqrstuvwxyz234567"[(value >>> bits) & 31]; }
  }
  assert.equal(COMMERCE_REGISTRY_RUNTIME_ID, "r_" + encoded.slice(0, 16));
  const other = { ...context(), plugin: { id: "r_aaaaaaaaaaaaaaaa", version: "0.0.0" } };
  const result = await createInstalledCheckoutHandlers().prepare({ input: {}, request: request({}) }, other);
  assert.equal(result.ok, false);
  assert.equal(result.error.code, "UNAVAILABLE");
});

test("compiled default sandbox entry preserves prepare and unavailable Payments without configuration", async () => {
  const ctx = context();
  const prepared = await sandboxPlugin.routes[GUEST_CHECKOUT_PREPARE_ROUTE].handler({ input: {}, request: request({}) }, ctx);
  assert.equal(prepared.ok, true);
  const started = await sandboxPlugin.routes[GUEST_CHECKOUT_START_ROUTE].handler({
    input: { contact: { email: 'installed-fixture@example.test', billing: { name: 'Bill Payer', line1: '9 Billing Way', city: 'Billtown', postalCode: '00009', country: 'US' } } },
    request: request({}, prepared.capability.capability),
  }, ctx);
  assert.equal(started.ok, false);
  assert.equal(started.error.code, "PAYMENTS_UNAVAILABLE");
  assert.deepEqual(ctx.storage[SANDBOX_GUEST_CHECKOUT_STORAGE.carts].snapshot(), []);
});

test("route input cannot overwrite the original trusted resolver context or host site", async () => {
  const ctx = context();
  let calls = 0;
  const handlers = createInstalledCheckoutHandlers(original => {
    calls++;
    assert.equal(original, ctx);
    assert.equal(original.input, undefined);
    return { host: { siteUrl: "https://other-site.test" } };
  });
  const result = await handlers.prepare({ input: { siteId: "forged", paymentBindingRef: "forged" },
    plugin: { id: "other-plugin" }, storage: {}, request: request({}),
  }, ctx);
  assert.equal(result.ok, false);
  assert.equal(result.error.code, "UNAVAILABLE");
  assert.equal(calls, 1);
  assert.deepEqual(ctx.storage[SANDBOX_GUEST_CHECKOUT_STORAGE.capabilities].snapshot(), []);
});

test("capability from one owner namespace does not authorize another context's cart", async () => {
  const one = context(), two = context();
  const synth = syntheticCheckoutHost({ managed: false });
  const handlers = createInstalledCheckoutHandlers(() => ({ host: synth.host }));
  const prepared = await handlers.prepare({ input: {}, request: request({}) }, one);
  const denied = await handlers.start({ input: { contact: { email: 'installed-fixture@example.test', billing: { name: 'Bill Payer', line1: '9 Billing Way', city: 'Billtown', postalCode: '00009', country: 'US' } } }, request: request({}, prepared.capability.capability) }, two);
  assert.equal(denied.ok, false);
  assert.equal(synth.counts().paymentCreates, 0);
  assert.deepEqual(two.storage[SANDBOX_GUEST_CHECKOUT_STORAGE.carts].snapshot(), []);
});

test('installed handlers override supplied contact policy with original context settings and deny required-phone capture before provider', async () => {
  const ctx=context();
  ctx.settings={async getVersioned(){return {revision:'merchant-require-phone',value:{recordKind:'merchant-store-settings',storeCountry:null,sellingCountries:[],shippingCountries:[],requirePhoneNumber:true}};}};
  const synth=syntheticCheckoutHost({managed:false,host:{loadCheckoutContactRequirements:async()=>({requirePhoneNumber:false, shippingCountries: ['US'],revision:'forged-host'})}});
  const handlers=createInstalledCheckoutHandlers(async()=>({host:synth.host}));
  const prepared=await handlers.prepare({input:{},request:request({})},ctx);
  assert.equal(prepared.ok,true);
  assert.deepEqual(prepared.contactRequirements,{requirePhoneNumber:true});
  assert.equal('contactRequirements' in prepared.checkout,false);
  const capability=prepared.capability.capability;
  await saveCart(handlers,ctx,capability);
  const input={contact:{email:'installed@example.test',billing:{name:'Bill Payer',line1:'9 Billing Way',city:'Billtown',postalCode:'00009',country:'US'}}};
  const denied=await handlers.start({input,request:request(input,capability)},ctx);
  assert.equal(denied.ok,false);
  assert.equal(denied.error.code,'INVALID_CART');
  assert.equal(synth.counts().paymentCreates,0);
  assert.deepEqual(ctx.storage[SANDBOX_GUEST_CHECKOUT_STORAGE.carts].snapshot().flatMap(([, record]) => record.attempts),[]);
});

test("cron ignores unrelated tasks, resolves no payment services, and reminds before a bounded cleanup", async () => {
  let resolved = 0;
  const events = [], limits = [];
  const handlers = createInstalledCheckoutHandlers(() => { resolved++; return { host: {} }; });
  const base = storage(), watch = name => {
    const kept = base[SANDBOX_GUEST_CHECKOUT_STORAGE[name]];
    base[SANDBOX_GUEST_CHECKOUT_STORAGE[name]] = { ...kept, async query(options) {
      events.push(`${name}:${Object.keys(options.where)[0]}`); limits.push(options.limit); return { items: [], hasMore: false };
    } };
  };
  watch("carts"); watch("capabilities");
  await handlers.cron({ name: "unrelated", scheduledAt: "2026-10-05T00:00:00Z" }, context(base));
  assert.deepEqual(events, []);
  await handlers.cron({ name: COMMERCE_CHECKOUT_WAKES_TASK, scheduledAt: "2026-10-05T00:00:00Z" }, context(base));
  assert.deepEqual(events, ["carts:remindAt", "carts:cartExpires", "capabilities:expiresAt"]);
  assert.deepEqual(limits, [5, 3, 3]);
  assert.equal(resolved, 0);
});
