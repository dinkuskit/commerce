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
  REGISTRY_CHECKOUT_CONFIG_SCHEMA,
  REGISTRY_CHECKOUT_SETTINGS_KEY,
  SANDBOX_GUEST_CHECKOUT_STORAGE,
  createInstalledCheckoutHandlers,
  createInstalledCheckoutWakeHook,
  createTrustedTestPaymentsCheckoutHost,
  resolveRegistryCheckoutServices,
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
    settings: { async getVersioned() { return null; } },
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
  // The product page panel reads only the page's title and never changes the page; Commerce holds the link. The
  // Product category panel patches only the page's product_category, with matches from catalog.dinkuskit.com
  // (product-category-box-20261125). Content
  // read is only for hearing EmDash publish a scheduled product page (scheduled-sale-in-commerce-20261122).
  // Email events refuse a cart email at send time when the shopper stopped, the cart is paid or empty, or the cart cannot be read (cart-email-stop-at-send-20261123).
  assert.deepEqual(sandboxManifest.capabilities, ["content:read", "admin.editor-draft:read", "admin.editor-draft:patch", "hooks.content-policy:register", "media:read", "network:request", "hooks.email-events:register"]);
  assert.deepEqual(sandboxManifest.allowedHosts, ['payments.dinkuskit.com', 'ship.dinkuskit.com', 'dinkuskit.com', 'catalog.dinkuskit.com']);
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

test("guest and wake handlers share the durable association and produce one order", async () => {
  const synth = syntheticCheckoutHost({ managed: false });
  const wakes = [{
    eventId: "wake-1", attemptId: "", bindingRef: "stripe-test-binding",
    deliveryGeneration: 1, wokeAt: 1000,
  }];
  const ctx = context();
  const handlers = createInstalledCheckoutHandlers(async () => ({ host: synth.host, wakes: {
    async list() { return wakes; },
    async acknowledge(wake) {
      if (wake.eventId !== "wake-1") return false;
      wakes.splice(0, 1);
      return true;
    },
  } }));
  const prepared = await handlers.prepare({
    input: {}, request: request({}), requestMeta: {},
  }, ctx);
  assert.equal(prepared.ok, true, JSON.stringify(prepared));
  const capability = prepared.capability.capability;
  await saveCart(handlers, ctx, capability);
  const started = await handlers.start({
    input: { contact: { email: 'installed-fixture@example.test', billing: { name: 'Bill Payer', line1: '9 Billing Way', city: 'Billtown', postalCode: '00009', country: 'US' } } },
    request: request({}, capability), requestMeta: {},
  }, ctx);
  assert.equal(started.ok, true, JSON.stringify(started));
  wakes[0].attemptId = started.checkout.attemptId;
  synth.setPayment("paid");
  await handlers.cron({ name: COMMERCE_CHECKOUT_WAKES_TASK, scheduledAt: new Date().toISOString() }, ctx);
  const status = await handlers.cart({
    input: {}, request: request({}, capability), requestMeta: {},
  }, ctx);
  assert.equal(status.checkout.state, "paid");
  assert.ok(status.checkout.order.orderId);
  assert.equal(wakes.length, 0);
  // The fixture clock sits in 1970, so the cleanup sees this paid cart as expired; compare the attempts only.
  const attempts = () => ctx.storage[SANDBOX_GUEST_CHECKOUT_STORAGE.carts].snapshot().map(([id, record]) => [id, record.attempts]);
  const before = attempts();
  wakes.push({ eventId: "wake-1", attemptId: started.checkout.attemptId, bindingRef: "stripe-test-binding", deliveryGeneration: 1, wokeAt: 1000 });
  await handlers.cron({ name: COMMERCE_CHECKOUT_WAKES_TASK, scheduledAt: new Date().toISOString() }, ctx);
  assert.deepEqual(attempts(), before);
  assert.equal(wakes.length, 0);
});

test("the exported wake hook hands a paid wake's order to Orders", async () => {
  const synth = syntheticCheckoutHost({ managed: false });
  const wakes = [];
  const services = async () => ({ host: synth.host, wakes: {
    async list() { return wakes; },
    async acknowledge(wake) { wakes.splice(wakes.indexOf(wake), 1); return true; },
  } });
  const received = [];
  const ctx = context();
  const handlers = createInstalledCheckoutHandlers(services);
  const prepared = await handlers.prepare({ input: {}, request: request({}), requestMeta: {} }, ctx);
  const capability = prepared.capability.capability;
  await saveCart(handlers, ctx, capability);
  const started = await handlers.start({
    input: { contact: { email: 'installed-fixture@example.test', billing: { name: 'Bill Payer', line1: '9 Billing Way', city: 'Billtown', postalCode: '00009', country: 'US' } } },
    request: request({}, capability), requestMeta: {},
  }, ctx);
  assert.equal(started.ok, true, JSON.stringify(started));
  synth.setPayment("paid");
  wakes.push({ eventId: "wake-orders", attemptId: started.checkout.attemptId, bindingRef: "stripe-test-binding", deliveryGeneration: 1, wokeAt: 1000 });
  const hook = createInstalledCheckoutWakeHook(services, () => ({ async receive(order) { received.push(order); return "stored"; } }));
  await hook({ name: COMMERCE_CHECKOUT_WAKES_TASK, scheduledAt: new Date().toISOString() }, ctx);
  assert.equal(wakes.length, 0);
  assert.equal(received.length, 1);
  assert.equal(received[0].schema, "dinkuskit.commerce.paid-order/v1");
  assert.equal(received[0].attemptId, started.checkout.attemptId);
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
  assert.deepEqual(await createInstalledCheckoutHandlers().reconcileWakes(ctx), { executed: false, reason: "not-configured" });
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

test("cron ignores unrelated tasks and denies invalid site before trusted resolution", async () => {
  let calls = 0;
  const handlers = createInstalledCheckoutHandlers(() => { calls++; return { host: {} }; });
  await handlers.cron({ name: "unrelated", scheduledAt: "2026-10-05T00:00:00Z" }, context());
  assert.equal(calls, 0);
  const invalid = { ...context(), site: { url: "" } };
  assert.deepEqual(await handlers.reconcileWakes(invalid), { executed: false, reason: "unavailable" });
  assert.equal(calls, 0);
});

function paymentTransport() {
  let mode = "open", requestBody, canceled = 0;
  const calls = [];
  const config = {
    paymentsOrigin: "https://payments.example.test", siteId: "synthetic-site",
    commerceOrigin: site, bindingRef: "stripe-test-binding", providerId: "stripe",
    stripeAccountId: "acct_synthetic", credentialResolver: async () => "synthetic-test-only",
    async fetch(url, init) {
      const path = new URL(url).pathname;
      calls.push(path);
      if (path.endsWith("binding")) return Response.json({
        bindingRef: config.bindingRef, providerId: "stripe", stripeAccountId: config.stripeAccountId,
        mode: "test", ready: true,
      });
      const body = JSON.parse(init.body);
      if (path.endsWith("session")) requestBody = structuredClone(body);
      if (path.endsWith("lookup") && mode === "oversize") {
        const bytes = new TextEncoder().encode(JSON.stringify({ outcome: "unknown", padding: "x".repeat(131073) }));
        return new Response(new ReadableStream({
          pull(controller) { controller.enqueue(bytes); },
          cancel() { canceled++; },
        }, { highWaterMark: 0 }));
      }
      if (mode === "unknown") return Response.json({ outcome: "unknown" });
      return Response.json({ outcome: mode, attemptId: body.attemptId, total: body.total,
        session: { sessionId: "cs_test_SYNTHETIC", redirectUrl: "https://checkout.stripe.com/test",
          createdAt: 1000, expiresAt: 2800 },
        ...(mode === "paid" ? { paymentId: "pi_SYNTHETIC" } : {}),
      });
    },
  };
  return { host: createTrustedTestPaymentsCheckoutHost(config), calls,
    setMode(value) { mode = value; }, snapshot: () => structuredClone(requestBody), cancellations: () => canceled };
}

for (const mode of ["unknown", "oversize"]) {
  test(`installed guest and wake use actual canonical transport; ${mode} retains attempt without ACK or order`, async () => {
    const ctx = context();
    const synth = syntheticCheckoutHost({ managed: false });
    const transport = paymentTransport();
    let ack = 0;
    const wake = { eventId: "evt_SYNTHETIC", attemptId: "", bindingRef: "stripe-test-binding", deliveryGeneration: 1, wokeAt: 1000 };
    const handlers = createInstalledCheckoutHandlers(() => ({
      host: { ...synth.host, ...transport.host },
      wakes: { async list() { return [wake]; }, async acknowledge() { ack++; return true; } },
    }));
    const prepared = await handlers.prepare({ input: {}, request: request({}) }, ctx);
    assert.equal(prepared.ok, true);
    const capability = prepared.capability.capability;
    await saveCart(handlers, ctx, capability);
    const started = await handlers.start({ input: { contact: { email: 'installed-fixture@example.test', billing: { name: 'Bill Payer', line1: '9 Billing Way', city: 'Billtown', postalCode: '00009', country: 'US' } } }, request: request({}, capability) }, ctx);
    assert.equal(started.ok, true, JSON.stringify(started));
    wake.attemptId = started.checkout.attemptId;
    const storedBefore = ctx.storage[SANDBOX_GUEST_CHECKOUT_STORAGE.carts].snapshot()[0][1].attempts[0];
    assert.equal(storedBefore.phase, "paying");
    assert.ok(storedBefore.session);
    transport.setMode(mode);
    const result = await handlers.reconcileWakes(ctx);
    assert.equal(result.executed, true);
    assert.equal(result.results[0].status, "retained");
    assert.equal(ack, 0);
    assert.equal(synth.counts().releaseCalls, 0);
    const stored = ctx.storage[SANDBOX_GUEST_CHECKOUT_STORAGE.carts].snapshot()[0][1].attempts[0];
    assert.equal(stored.order, undefined);
    assert.equal(stored.attemptId, storedBefore.attemptId);
    assert.deepEqual(stored.payment, storedBefore.payment);
    assert.deepEqual(stored.session, storedBefore.session);
    assert.deepEqual(transport.snapshot(), storedBefore.payment);
    assert.ok(transport.calls.includes("/v1/checkout/lookup"));
    assert.equal(transport.cancellations(), mode === "oversize" ? 1 : 0);
  });
}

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

test("paid checkout return reconciles its own wakes immediately and stays resilient when wakes fail", async () => {
  const synth = syntheticCheckoutHost({ managed: false });
  const contact = { email: "installed-fixture@example.test", billing: { name: "Bill Payer", line1: "9 Billing Way", city: "Billtown", postalCode: "00009", country: "US" } };
  let listCalls = 0;
  let failList = false;
  let failAck = false;
  const acked = [];
  const wakes = [];
  const ctx = context();
  const handlers = createInstalledCheckoutHandlers(async () => ({
    host: synth.host,
    wakes: {
      async list() {
        listCalls++;
        if (failList) throw new Error("wakes list offline");
        return [...wakes];
      },
      async acknowledge(wake) {
        if (failAck) throw new Error("wakes ack offline");
        acked.push(wake.eventId);
        const index = wakes.findIndex(item => item.eventId === wake.eventId);
        if (index >= 0) wakes.splice(index, 1);
        return true;
      },
    },
  }));
  const prepared = await handlers.prepare({ input: {}, request: request({}), requestMeta: {} }, ctx);
  assert.equal(prepared.ok, true);
  const capability = prepared.capability.capability;
  await saveCart(handlers, ctx, capability);
  const started = await handlers.start({ input: { contact }, request: request({ contact }, capability), requestMeta: {} }, ctx);
  assert.equal(started.ok, true);
  assert.equal(listCalls, 0);

  // Open checkout read is non-paid and must not poll wakes.
  const pendingRead = await handlers.cart({ input: {}, request: request({}, capability), requestMeta: {} }, ctx);
  assert.equal(pendingRead.ok, true);
  assert.equal(pendingRead.checkout.state, "pending");
  assert.equal(listCalls, 0);

  // Once paid, the cart return settles this attempt's wake immediately without touching unrelated wakes.
  wakes.push(
    { eventId: "wake-other", attemptId: "unrelated-attempt", bindingRef: "stripe-test-binding", deliveryGeneration: 1, wokeAt: 1000 },
    { eventId: "wake-this", attemptId: started.checkout.attemptId, bindingRef: "stripe-test-binding", deliveryGeneration: 1, wokeAt: 1000 },
  );
  synth.setPayment("paid");
  const paidRead = await handlers.cart({ input: {}, request: request({}, capability), requestMeta: {} }, ctx);
  assert.equal(paidRead.ok, true);
  assert.equal(paidRead.checkout.state, "paid");
  assert.ok(paidRead.checkout.order.orderId);
  assert.equal(listCalls, 1);
  assert.deepEqual(acked, ["wake-this"]);
  assert.deepEqual(wakes.map(w => w.eventId), ["wake-other"]);

  // Replaying start on a paid order also reconciles a late-arriving wake for that attempt.
  wakes.push({ eventId: "wake-replay", attemptId: started.checkout.attemptId, bindingRef: "stripe-test-binding", deliveryGeneration: 2, wokeAt: 1001 });
  const paidStart = await handlers.start({ input: { contact }, request: request({ contact }, capability), requestMeta: {} }, ctx);
  assert.equal(paidStart.ok, true);
  assert.equal(paidStart.checkout.state, "paid");
  assert.deepEqual(acked, ["wake-this", "wake-replay"]);

  // Wake list/ack errors never fail the paid checkout response.
  failList = true;
  const listDown = await handlers.cart({ input: {}, request: request({}, capability), requestMeta: {} }, ctx);
  assert.equal(listDown.ok, true);
  assert.equal(listDown.checkout.state, "paid");
  assert.equal(listDown.checkout.order.orderId, paidRead.checkout.order.orderId);
  // The background pass reports the same outage as unavailable, never as a pass that found nothing waiting.
  assert.deepEqual(await handlers.reconcileWakes(ctx), { executed: false, reason: "unavailable" });
  assert.deepEqual(await handlers.reconcileWakes(ctx, 2), { executed: false, reason: "unavailable" });

  failList = false;
  assert.equal((await handlers.reconcileWakes(ctx)).executed, true);
  failAck = true;
  wakes.push({ eventId: "wake-ack-fail", attemptId: started.checkout.attemptId, bindingRef: "stripe-test-binding", deliveryGeneration: 3, wokeAt: 1002 });
  const ackDown = await handlers.cart({ input: {}, request: request({}, capability), requestMeta: {} }, ctx);
  assert.equal(ackDown.ok, true);
  assert.equal(ackDown.checkout.state, "paid");
  assert.equal(ackDown.checkout.order.orderId, paidRead.checkout.order.orderId);
});

test("non-paid cart reads and writes do not spam wake reconciliation", async () => {
  const synth = syntheticCheckoutHost({ managed: false });
  const contact = { email: "installed-fixture@example.test", billing: { name: "Bill Payer", line1: "9 Billing Way", city: "Billtown", postalCode: "00009", country: "US" } };
  let listCalls = 0;
  const ctx = context();
  const handlers = createInstalledCheckoutHandlers(async () => ({
    host: synth.host,
    wakes: {
      async list() { listCalls++; return []; },
      async acknowledge() { return true; },
    },
  }));
  const prepared = await handlers.prepare({ input: {}, request: request({}), requestMeta: {} }, ctx);
  const capability = prepared.capability.capability;
  // Empty cart read.
  assert.equal((await handlers.cart({ input: {}, request: request({}, capability), requestMeta: {} }, ctx)).checkout.state, "pending");
  // Cart write + pre-start read.
  await saveCart(handlers, ctx, capability);
  assert.equal((await handlers.cart({ input: {}, request: request({}, capability), requestMeta: {} }, ctx)).checkout.state, "pending");
  // Start open checkout + read open checkout.
  const started = await handlers.start({ input: { contact }, request: request({ contact }, capability), requestMeta: {} }, ctx);
  assert.equal(started.checkout.state, "pending");
  assert.equal((await handlers.cart({ input: {}, request: request({}, capability), requestMeta: {} }, ctx)).checkout.state, "pending");
  // Expired unpaid checkout read -> released-retry.
  synth.setPayment("expired-unpaid");
  const released = await handlers.cart({ input: {}, request: request({}, capability), requestMeta: {} }, ctx);
  assert.equal(released.ok, true);
  assert.equal(released.checkout.state, "released-retry");
  assert.equal(listCalls, 0);
});

test("bounded reconcileWakes caps inline wakes while cron drains the rest, and Orders page_load leaves wakes to cron", async () => {
  const synth = syntheticCheckoutHost({ managed: false });
  const contact = { email: "installed-fixture@example.test", billing: { name: "Bill Payer", line1: "9 Billing Way", city: "Billtown", postalCode: "00009", country: "US" } };
  const ordersStore = collection();
  ordersStore.count = async () => ordersStore.snapshot().length;
  const ctx = context({ ...storage(), [ORDERS_COLLECTION]: ordersStore });
  const wakes = [];
  const acked = [];
  const handlers = createInstalledCheckoutHandlers(async () => ({
    host: synth.host,
    wakes: {
      async list() { return [...wakes]; },
      async acknowledge(wake) {
        acked.push(wake.eventId);
        const index = wakes.findIndex(item => item.eventId === wake.eventId);
        if (index >= 0) wakes.splice(index, 1);
        return true;
      },
    },
  }), c => createPaidOrderReceiver(c.storage[ORDERS_COLLECTION]));

  // Start three checkouts, then mark Payments paid so only wakes reconcile them.
  const attemptIds = [];
  for (let i = 0; i < 3; i++) {
    const prep = await handlers.prepare({ input: {}, request: request({}), requestMeta: {} }, ctx);
    const cap = prep.capability.capability;
    await saveCart(handlers, ctx, cap);
    const started = await handlers.start({ input: { contact }, request: request({ contact }, cap), requestMeta: {} }, ctx);
    assert.equal(started.ok, true);
    attemptIds.push(started.checkout.attemptId);
  }
  synth.setPayment("paid");
  for (const [index, attemptId] of attemptIds.entries()) {
    wakes.push({ eventId: `wake-${index}`, attemptId, bindingRef: "stripe-test-binding", deliveryGeneration: 1, wokeAt: 1000 + index });
  }

  // Opening Store > Orders does not invoke wakes inline (keeps page_load inside Cloudflare's 30-subrequest cap).
  const beforeCronPage = await commerceAdmin(
    { user: { role: 50 }, ui: { surface: "admin-page" }, input: { type: "page_load", page: "/orders" } },
    ctx,
  );
  assert.doesNotMatch(JSON.stringify(beforeCronPage), /Orders unavailable/);
  assert.deepEqual(acked, []);
  assert.equal(wakes.length, 3);

  // Bounded reconcileWakes reconciles at most its limit.
  const bounded = await handlers.reconcileWakes(ctx, 2);
  assert.equal(bounded.executed, true);
  assert.deepEqual(acked, ["wake-0", "wake-1"]);
  assert.equal(wakes.length, 1);

  // Cron remains unbounded and drains the remaining wake, after which Orders renders all three.
  await handlers.cron({ name: COMMERCE_CHECKOUT_WAKES_TASK, scheduledAt: new Date().toISOString() }, ctx);
  assert.deepEqual(acked, ["wake-0", "wake-1", "wake-2"]);
  assert.equal(wakes.length, 0);
  const adminPage = await commerceAdmin(
    { user: { role: 50 }, ui: { surface: "admin-page" }, input: { type: "page_load", page: "/orders" } },
    ctx,
  );
  const rendered = JSON.stringify(adminPage);
  for (const attemptId of attemptIds) assert.match(rendered, new RegExp(`order:${attemptId}`));
});

test("stalled wake transport aborts within inline budget on paid checkout return and bounded reconcileWakes, leaving wakes for cron", async () => {
  const b64 = value => Buffer.from(JSON.stringify(value)).toString("base64url");
  const now = Math.floor(Date.now() / 1000);
  const jwt = `${b64({ alg: "RS256" })}.${b64({
    iss: "https://dinkuskit.com/account", aud: "synthetic-payments", sub: "store-pass",
    site_id: "synthetic-site", scope: "payments:checkout", iat: now - 5, exp: now + 300,
  })}.synthetic`;
  const config = {
    schema: REGISTRY_CHECKOUT_CONFIG_SCHEMA,
    enabled: true,
    siteId: "synthetic-site",
    commerceOrigin: site,
    paymentsOrigin: "https://payments.example.test",
    bindingRef: "stripe-test-binding",
    providerId: "stripe",
    stripeAccountId: "acct_synthetic",
    pricingSchema: "dinkuskit.commerce.checkout-pricing/v1",
    issuer: "https://dinkuskit.com/account",
    audience: "synthetic-payments",
    mode: "test",
    shipping: { configurationId: "ship-1", revision: 1, mode: "free" },
  };
  const contact = { email: "installed-fixture@example.test", billing: { name: "Bill Payer", line1: "9 Billing Way", city: "Billtown", postalCode: "00009", country: "US" } };

  let paymentMode = "open";
  let stallTarget = "none";
  const aborted = [];
  const acked = [];
  const wakes = [];

  const ordersStore = collection();
  ordersStore.count = async () => ordersStore.snapshot().length;
  const ctx = {
    ...context({ ...storage(), [ORDERS_COLLECTION]: ordersStore }),
    settings: {
      async get(key) {
        if (key === "connection") return JSON.stringify({ siteId: "synthetic-site", storeKey: "dk_store_" + "s".repeat(43) });
        return null;
      },
      async getVersioned(key) {
        if (key === REGISTRY_CHECKOUT_SETTINGS_KEY) return { revision: "rev-1", value: JSON.stringify(config) };
        if (key === "connection") return { revision: "conn-1", value: JSON.stringify({ siteId: "synthetic-site", storeKey: "dk_store_" + "s".repeat(43) }) };
        return null;
      },
    },
    http: {
      async fetch(url, init = {}) {
        const path = new URL(url).pathname;
        if (stallTarget === path) {
          return new Promise((_resolve, reject) => {
            const onAbort = () => { aborted.push(path); reject(new Error("aborted")); };
            if (init.signal?.aborted) onAbort();
            else init.signal?.addEventListener("abort", onAbort, { once: true });
          });
        }
        if (path === "/api/store-passes") return Response.json({ access_token: jwt });
        if (path.endsWith("binding")) {
          return Response.json({ bindingRef: config.bindingRef, providerId: "stripe", stripeAccountId: config.stripeAccountId, mode: "test", ready: true });
        }
        if (path === "/v1/checkout/wakes") return Response.json([...wakes]);
        if (path === "/v1/checkout/wakes/ack") {
          const body = JSON.parse(init.body);
          acked.push(body.eventId);
          const idx = wakes.findIndex(w => w.eventId === body.eventId);
          if (idx >= 0) wakes.splice(idx, 1);
          return Response.json({ acknowledged: true });
        }
        const body = JSON.parse(init.body);
        return Response.json({
          outcome: paymentMode,
          attemptId: body.attemptId,
          total: body.total,
          session: { sessionId: "cs_test_SYNTHETIC", redirectUrl: "https://checkout.stripe.com/test", createdAt: now - 10, expiresAt: now + 1800 },
          ...(paymentMode === "paid" ? { paymentId: "pi_SYNTHETIC" } : {}),
        });
      },
    },
  };

  const handlers = createInstalledCheckoutHandlers(
    resolveRegistryCheckoutServices,
    c => createPaidOrderReceiver(c.storage[ORDERS_COLLECTION]),
    40,
  );
  const prepared = await handlers.prepare({ input: {}, request: request({}), requestMeta: {} }, ctx);
  assert.equal(prepared.ok, true);
  const capability = prepared.capability.capability;
  await saveCart(handlers, ctx, capability);
  const started = await handlers.start({ input: { contact }, request: request({ contact }, capability), requestMeta: {} }, ctx);
  assert.equal(started.ok, true, JSON.stringify(started));

  // 1. Stalled /v1/checkout/wakes on paid checkout return aborts via AbortSignal and still returns paid promptly.
  paymentMode = "paid";
  wakes.push({ eventId: "evt_stalled1", attemptId: started.checkout.attemptId, bindingRef: config.bindingRef, deliveryGeneration: 1, wokeAt: now });
  stallTarget = "/v1/checkout/wakes";
  const t0 = Date.now();
  const paidRead = await handlers.cart({ input: {}, request: request({}, capability), requestMeta: {} }, ctx);
  assert.equal(paidRead.ok, true);
  assert.equal(paidRead.checkout.state, "paid");
  assert.ok(paidRead.checkout.order.orderId);
  assert.ok(Date.now() - t0 < 1000, "paid return must not hang on stalled wakes");
  assert.deepEqual(aborted, ["/v1/checkout/wakes"]);
  assert.equal(acked.length, 0);

  // 2. Stalled /v1/checkout/wakes/ack on paid checkout return also aborts via AbortSignal and returns paid promptly.
  stallTarget = "/v1/checkout/wakes/ack";
  const t1 = Date.now();
  const paidAckStall = await handlers.cart({ input: {}, request: request({}, capability), requestMeta: {} }, ctx);
  assert.equal(paidAckStall.ok, true);
  assert.equal(paidAckStall.checkout.state, "paid");
  assert.ok(Date.now() - t1 < 1000, "paid return must not hang on stalled wake ack");
  assert.deepEqual(aborted, ["/v1/checkout/wakes", "/v1/checkout/wakes/ack"]);
  assert.equal(acked.length, 0);

  // 3. Stalled /v1/checkout/wakes and stalled /api/store-passes on bounded reconcileWakes abort promptly,
  // and Orders page_load renders existing orders without calling Payments or wakes.
  for (const target of ["/v1/checkout/wakes", "/api/store-passes"]) {
    stallTarget = target;
    const t2 = Date.now();
    const res = await handlers.reconcileWakes(ctx, 5);
    assert.ok(Date.now() - t2 < 1000, `bounded reconcileWakes must not hang on stalled ${target}`);
    assert.deepEqual(res, { executed: false, reason: "unavailable" });
    const page = JSON.stringify(await commerceAdmin(
      { user: { role: 50 }, ui: { surface: "admin-page" }, input: { type: "page_load", page: "/orders" } },
      ctx,
    ));
    assert.doesNotMatch(page, /Orders unavailable/);
    assert.match(page, new RegExp(paidRead.checkout.order.orderId));
  }
  assert.deepEqual(aborted, ["/v1/checkout/wakes", "/v1/checkout/wakes/ack", "/v1/checkout/wakes", "/api/store-passes"]);

  // 4. Once wakes recover, the unchanged cron fallback reconciles and acknowledges the unfinished wake.
  stallTarget = "none";
  await handlers.cron({ name: COMMERCE_CHECKOUT_WAKES_TASK, scheduledAt: new Date().toISOString() }, ctx);
  assert.deepEqual(acked, ["evt_stalled1"]);
  assert.equal(wakes.length, 0);
});

test("pending wake on bounded reconcileWakes aborts stalled binding/lookup fetches, prevents post-abort canonical writes, and drains on cron", async () => {
  const b64 = value => Buffer.from(JSON.stringify(value)).toString("base64url");
  const now = Math.floor(Date.now() / 1000);
  const jwt = `${b64({ alg: "RS256" })}.${b64({
    iss: "https://dinkuskit.com/account", aud: "synthetic-payments", sub: "store-pass",
    site_id: "synthetic-site", scope: "payments:checkout", iat: now - 5, exp: now + 300,
  })}.synthetic`;
  const config = {
    schema: REGISTRY_CHECKOUT_CONFIG_SCHEMA,
    enabled: true,
    siteId: "synthetic-site",
    commerceOrigin: site,
    paymentsOrigin: "https://payments.example.test",
    bindingRef: "stripe-test-binding",
    providerId: "stripe",
    stripeAccountId: "acct_synthetic",
    pricingSchema: "dinkuskit.commerce.checkout-pricing/v1",
    issuer: "https://dinkuskit.com/account",
    audience: "synthetic-payments",
    mode: "test",
    shipping: { configurationId: "ship-1", revision: 1, mode: "free" },
  };
  const contact = { email: "installed-fixture@example.test", billing: { name: "Bill Payer", line1: "9 Billing Way", city: "Billtown", postalCode: "00009", country: "US" } };

  let paymentMode = "open";
  let stallMode = "none";
  let releaseLateLookup;
  const aborted = [];
  const acked = [];
  const wakes = [];

  const ordersStore = collection();
  ordersStore.count = async () => ordersStore.snapshot().length;
  const ctx = {
    ...context({ ...storage(), [ORDERS_COLLECTION]: ordersStore }),
    settings: {
      async get(key) {
        if (key === "connection") return JSON.stringify({ siteId: "synthetic-site", storeKey: "dk_store_" + "s".repeat(43) });
        return null;
      },
      async getVersioned(key) {
        if (key === REGISTRY_CHECKOUT_SETTINGS_KEY) return { revision: "rev-1", value: JSON.stringify(config) };
        if (key === "connection") return { revision: "conn-1", value: JSON.stringify({ siteId: "synthetic-site", storeKey: "dk_store_" + "s".repeat(43) }) };
        return null;
      },
    },
    http: {
      async fetch(url, init = {}) {
        const path = new URL(url).pathname;
        if (stallMode === path) {
          return new Promise((_resolve, reject) => {
            const onAbort = () => { aborted.push(path); reject(new Error("aborted")); };
            if (init.signal?.aborted) onAbort();
            else init.signal?.addEventListener("abort", onAbort, { once: true });
          });
        }
        if (stallMode === "late-lookup" && path === "/v1/checkout/lookup") {
          const body = JSON.parse(init.body);
          return new Promise(resolve => {
            releaseLateLookup = () => resolve(Response.json({
              outcome: "paid",
              attemptId: body.attemptId,
              total: body.total,
              session: { sessionId: "cs_test_SYNTHETIC", redirectUrl: "https://checkout.stripe.com/test", createdAt: now - 10, expiresAt: now + 1800 },
              paymentId: "pi_LATE_IGNORED",
            }));
          });
        }
        if (path === "/api/store-passes") return Response.json({ access_token: jwt });
        if (path.endsWith("binding")) {
          return Response.json({ bindingRef: config.bindingRef, providerId: "stripe", stripeAccountId: config.stripeAccountId, mode: "test", ready: true });
        }
        if (path === "/v1/checkout/wakes") return Response.json([...wakes]);
        if (path === "/v1/checkout/wakes/ack") {
          const body = JSON.parse(init.body);
          acked.push(body.eventId);
          const idx = wakes.findIndex(w => w.eventId === body.eventId);
          if (idx >= 0) wakes.splice(idx, 1);
          return Response.json({ acknowledged: true });
        }
        const body = JSON.parse(init.body);
        return Response.json({
          outcome: paymentMode,
          attemptId: body.attemptId,
          total: body.total,
          session: { sessionId: "cs_test_SYNTHETIC", redirectUrl: "https://checkout.stripe.com/test", createdAt: now - 10, expiresAt: now + 1800 },
          ...(paymentMode === "paid" ? { paymentId: "pi_SYNTHETIC" } : {}),
        });
      },
    },
  };

  const handlers = createInstalledCheckoutHandlers(
    resolveRegistryCheckoutServices,
    c => createPaidOrderReceiver(c.storage[ORDERS_COLLECTION]),
    40,
  );
  // Start a checkout and leave it unsettled (phase: "paying") — shopper never returned yet.
  const prepared = await handlers.prepare({ input: {}, request: request({}), requestMeta: {} }, ctx);
  assert.equal(prepared.ok, true);
  const capability = prepared.capability.capability;
  await saveCart(handlers, ctx, capability);
  const started = await handlers.start({ input: { contact }, request: request({ contact }, capability), requestMeta: {} }, ctx);
  assert.equal(started.ok, true);
  assert.equal(started.checkout.state, "pending");

  paymentMode = "paid";
  wakes.push({ eventId: "evt_pending1", attemptId: started.checkout.attemptId, bindingRef: config.bindingRef, deliveryGeneration: 1, wokeAt: now });

  // 1 & 2. Stalled /v1/existing-binding and /v1/checkout/lookup abort via signal and leave no canonical writes.
  for (const target of ["/v1/existing-binding", "/v1/checkout/lookup"]) {
    stallMode = target;
    const t0 = Date.now();
    const res = await handlers.reconcileWakes(ctx, 5);
    assert.ok(Date.now() - t0 < 1000, `bounded reconcileWakes must not hang on stalled ${target}`);
    assert.deepEqual(res, { executed: false, reason: "unavailable" });
    assert.equal(ordersStore.snapshot().length, 0);
    assert.equal(ctx.storage[SANDBOX_GUEST_CHECKOUT_STORAGE.carts].snapshot()[0][1].attempts[0].phase, "paying");
    assert.equal(acked.length, 0);
  }
  assert.deepEqual(aborted, ["/v1/existing-binding", "/v1/checkout/lookup"]);

  // 3. Even if a lookup ignores AbortSignal and resolves "paid" after the inline budget aborts,
  // no late canonical cart/order write or wake ack may occur.
  stallMode = "late-lookup";
  const resAfterLate = await handlers.reconcileWakes(ctx, 5);
  assert.deepEqual(resAfterLate, { executed: false, reason: "unavailable" });
  assert.equal(typeof releaseLateLookup, "function");
  releaseLateLookup();
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(ctx.storage[SANDBOX_GUEST_CHECKOUT_STORAGE.carts].snapshot()[0][1].attempts[0].phase, "paying");
  assert.equal(ordersStore.snapshot().length, 0);
  assert.equal(acked.length, 0);

  // 4. Once Payments recovers, cron drains the pending wake, settles the order, and acknowledges it.
  stallMode = "none";
  await handlers.cron({ name: COMMERCE_CHECKOUT_WAKES_TASK, scheduledAt: new Date().toISOString() }, ctx);
  assert.equal(ctx.storage[SANDBOX_GUEST_CHECKOUT_STORAGE.carts].snapshot()[0][1].attempts[0].phase, "paid");
  assert.equal(ordersStore.snapshot().length, 1);
  assert.deepEqual(acked, ["evt_pending1"]);
  assert.equal(wakes.length, 0);
});

test("Orders page_load and paid checkout return stay strictly under Cloudflare's 30-subrequest sandbox limit", async () => {
  const CLOUDFLARE_SUBREQUEST_LIMIT = 30;
  const b64 = value => Buffer.from(JSON.stringify(value)).toString("base64url");
  const now = Math.floor(Date.now() / 1000);
  const makeJwt = (scope, aud) => `${b64({ alg: "RS256" })}.${b64({
    iss: "https://dinkuskit.com/account", aud, sub: "store-pass",
    site_id: "synthetic-site", scope, iat: now - 5, exp: now + 300,
  })}.synthetic`;
  const config = {
    schema: REGISTRY_CHECKOUT_CONFIG_SCHEMA,
    enabled: true,
    siteId: "synthetic-site",
    commerceOrigin: site,
    paymentsOrigin: "https://payments.example.test",
    bindingRef: "stripe-test-binding",
    providerId: "stripe",
    stripeAccountId: "acct_synthetic",
    pricingSchema: "dinkuskit.commerce.checkout-pricing/v1",
    issuer: "https://dinkuskit.com/account",
    audience: "synthetic-payments",
    mode: "test",
    shipping: { configurationId: "ship-1", revision: 1, mode: "free" },
    ship: { origin: "https://ship.example.test", audience: "synthetic-ship" },
  };
  const delivery = { name: "Fixture Shopper", line1: "1 Example Way", city: "Testville", region: "CA", postalCode: "12345", country: "US" };
  const contact = { email: "budget-shopper@example.test", delivery, billing: { ...delivery } };

  const baseStorage = storage();
  await baseStorage[SANDBOX_GUEST_CHECKOUT_STORAGE.catalogItems].put("hat", {
    recordKind: "catalog-item", itemId: "hat", name: "Hat", sku: "HAT", skuKey: "HAT", fulfillment: "physical",
    weightOz: 4.5, stockManagement: { mode: "unmanaged" }, state: "draft",
  });
  const ordersStore = ordersMemory();
  const orderNumbers = ordersMemory();
  const allStorage = { ...baseStorage, [ORDERS_COLLECTION]: ordersStore, [ORDER_NUMBERS_COLLECTION]: orderNumbers };

  let paymentMode = "open";
  const wakes = [];
  const acked = [];
  const shipOrders = [];
  const fetchPaths = [];
  let bridgeCalls = { settings: 0, storage: 0, http: 0, cron: 0, total: 0, enforceCap: false };
  const resetBudget = (enforceCap = true) => {
    bridgeCalls = { settings: 0, storage: 0, http: 0, cron: 0, total: 0, enforceCap };
    fetchPaths.length = 0;
  };
  const charge = (kind) => {
    bridgeCalls[kind]++;
    bridgeCalls.total++;
    if (bridgeCalls.enforceCap && bridgeCalls.total > CLOUDFLARE_SUBREQUEST_LIMIT) {
      throw new Error(`Too many subrequests (${bridgeCalls.total} > ${CLOUDFLARE_SUBREQUEST_LIMIT})`);
    }
  };
  const wrapCollection = (col) => new Proxy(col, {
    get(target, prop, receiver) {
      const val = Reflect.get(target, prop, receiver);
      if (typeof val !== "function" || prop === "snapshot") return val;
      return (...args) => { charge("storage"); return val.apply(target, args); };
    },
  });
  const countedStorage = Object.fromEntries(Object.entries(allStorage).map(([name, col]) => [name, wrapCollection(col)]));

  const rawSettings = {
    async get(key) {
      if (key === "connection") return JSON.stringify({ siteId: "synthetic-site", storeKey: "dk_store_" + "s".repeat(43) });
      return null;
    },
    async getVersioned(key) {
      if (key === REGISTRY_CHECKOUT_SETTINGS_KEY) return { revision: "rev-1", value: JSON.stringify(config) };
      if (key === "connection") return { revision: "conn-1", value: JSON.stringify({ siteId: "synthetic-site", storeKey: "dk_store_" + "s".repeat(43) }) };
      if (key === "merchantStoreSettings") {
        return { revision: "ms-1", value: { recordKind: "merchant-store-settings", storeCountry: "US", sellingCountries: ["US"], shippingCountries: ["US"], requirePhoneNumber: false } };
      }
      return null;
    },
  };
  const countedSettings = new Proxy(rawSettings, {
    get(target, prop, receiver) {
      const val = Reflect.get(target, prop, receiver);
      if (typeof val !== "function") return val;
      return (...args) => { charge("settings"); return val.apply(target, args); };
    },
  });

  const countedCron = {
    async list() { charge("cron"); return [{ name: COMMERCE_CHECKOUT_WAKES_TASK, schedule: "*/5 * * * *" }]; },
    async schedule() { charge("cron"); },
  };

  const ctx = {
    plugin: { id: COMMERCE_REGISTRY_RUNTIME_ID, version: "0.0.0" },
    storage: countedStorage,
    settings: countedSettings,
    cron: countedCron,
    site: { url: site, name: "Budget Test Store", locale: "en" },
    log: { warn() {}, info() {}, error() {} },
    http: {
      async fetch(url, init = {}) {
        charge("http");
        const parsed = new URL(url);
        fetchPaths.push(`${parsed.origin}${parsed.pathname}`);
        if (parsed.pathname === "/api/store-passes") {
          const body = JSON.parse(init.body);
          return Response.json({ access_token: makeJwt(body.scope, body.audience) });
        }
        if (parsed.origin === "https://ship.example.test") {
          if (parsed.pathname === "/v1/labels") return Response.json([]);
          if (parsed.pathname === "/v1/orders") {
            shipOrders.push(JSON.parse(init.body));
            return Response.json({ ok: true });
          }
        }
        if (parsed.pathname.endsWith("binding")) {
          return Response.json({ bindingRef: config.bindingRef, providerId: "stripe", stripeAccountId: config.stripeAccountId, mode: "test", ready: true });
        }
        if (parsed.pathname === "/v1/checkout/wakes") return Response.json([...wakes]);
        if (parsed.pathname === "/v1/checkout/wakes/ack") {
          const body = JSON.parse(init.body);
          acked.push(body.eventId);
          const idx = wakes.findIndex(w => w.eventId === body.eventId);
          if (idx >= 0) wakes.splice(idx, 1);
          return Response.json({ acknowledged: true });
        }
        const body = JSON.parse(init.body);
        return Response.json({
          outcome: paymentMode,
          attemptId: body.attemptId,
          total: body.total,
          session: { sessionId: "cs_test_SYNTHETIC", redirectUrl: "https://checkout.stripe.com/test", createdAt: now - 10, expiresAt: now + 1800 },
          ...(paymentMode === "paid" ? { paymentId: "pi_SYNTHETIC" } : {}),
        });
      },
    },
  };

  const handlers = createInstalledCheckoutHandlers(
    resolveRegistryCheckoutServices,
    c => createPaidOrderReceiver(c.storage[ORDERS_COLLECTION], c.storage[ORDER_NUMBERS_COLLECTION]),
  );

  // Setup: start checkout (uncapped setup), then mark paid with pending wake(s).
  resetBudget(false);
  const prep1 = await handlers.prepare({ input: {}, request: request({}), requestMeta: {} }, ctx);
  const cap1 = prep1.capability.capability;
  await saveCart(handlers, ctx, cap1);
  const start1 = await handlers.start({ input: { contact }, request: request({ contact }, cap1), requestMeta: {} }, ctx);
  assert.equal(start1.ok, true, JSON.stringify(start1));

  // Also create a second unsettled checkout whose shopper closed the tab (pending wake waits for cron).
  const prep2 = await handlers.prepare({ input: {}, request: request({}), requestMeta: {} }, ctx);
  const cap2 = prep2.capability.capability;
  await saveCart(handlers, ctx, cap2);
  const start2 = await handlers.start({ input: { contact }, request: request({ contact }, cap2), requestMeta: {} }, ctx);
  assert.equal(start2.ok, true, JSON.stringify(start2));

  // 1. Paid checkout return with pending wakes (including duplicate deliveries > MAX_INLINE_WAKES) stays strictly < 30 subrequests.
  paymentMode = "paid";
  wakes.push(
    { eventId: "evt_ret1", attemptId: start1.checkout.attemptId, bindingRef: config.bindingRef, deliveryGeneration: 1, wokeAt: now },
    { eventId: "evt_ret2", attemptId: start1.checkout.attemptId, bindingRef: config.bindingRef, deliveryGeneration: 2, wokeAt: now + 1 },
    { eventId: "evt_ret3", attemptId: start1.checkout.attemptId, bindingRef: config.bindingRef, deliveryGeneration: 3, wokeAt: now + 2 },
    { eventId: "evt_closedtab", attemptId: start2.checkout.attemptId, bindingRef: config.bindingRef, deliveryGeneration: 1, wokeAt: now + 3 },
  );
  resetBudget(true);
  const paidReturn = await handlers.cart({ input: {}, request: request({}, cap1), requestMeta: {} }, ctx);
  assert.equal(paidReturn.ok, true, JSON.stringify(paidReturn));
  assert.equal(paidReturn.checkout.state, "paid");
  assert.ok(paidReturn.checkout.order.orderId);
  assert.deepEqual(acked, ["evt_ret1", "evt_ret2"]);
  assert.ok(
    bridgeCalls.total < CLOUDFLARE_SUBREQUEST_LIMIT,
    `paid checkout return exceeded ${CLOUDFLARE_SUBREQUEST_LIMIT} subrequests: ${JSON.stringify(bridgeCalls)}`,
  );

  // 2. Orders page_load (via built sandbox admin route) with Ship connected + unsynced order + pending closed-tab wakes stays strictly < 30 subrequests.
  resetBudget(true);
  const adminRoute = sandboxPlugin.routes.admin;
  const firstOrdersLoad = await adminRoute.handler(
    { user: { role: 50 }, ui: { surface: "admin-page" }, input: { type: "page_load", page: "/orders" } },
    ctx,
  );
  const firstRendered = JSON.stringify(firstOrdersLoad);
  assert.doesNotMatch(firstRendered, /Orders unavailable/);
  assert.match(firstRendered, /#1001/);
  assert.equal(shipOrders.length, 1);
  assert.equal(fetchPaths.some(p => p.includes("payments.example.test")), false, `Orders page_load must not call Payments: ${JSON.stringify(fetchPaths)}`);
  assert.ok(
    bridgeCalls.total < CLOUDFLARE_SUBREQUEST_LIMIT,
    `Orders page_load (unsynced Ship order) exceeded ${CLOUDFLARE_SUBREQUEST_LIMIT} subrequests: ${JSON.stringify(bridgeCalls)}`,
  );

  // 3. Subsequent Orders page_load (order already synced to Ship) is even leaner.
  resetBudget(true);
  const secondOrdersLoad = await adminRoute.handler(
    { user: { role: 50 }, ui: { surface: "admin-page" }, input: { type: "page_load", page: "/orders" } },
    ctx,
  );
  assert.doesNotMatch(JSON.stringify(secondOrdersLoad), /Orders unavailable/);
  assert.match(JSON.stringify(secondOrdersLoad), /#1001/);
  assert.ok(
    bridgeCalls.total < CLOUDFLARE_SUBREQUEST_LIMIT,
    `Orders page_load (synced Ship order) exceeded ${CLOUDFLARE_SUBREQUEST_LIMIT} subrequests: ${JSON.stringify(bridgeCalls)}`,
  );
});

test("cron runs reconcileWakes before bounded clearExpiredCarts and still settles paid orders if cleanup throws", async () => {
  const synth = syntheticCheckoutHost({ managed: false });
  const contact = { email: "cron-order@example.test", billing: { name: "Bill Payer", line1: "9 Billing Way", city: "Billtown", postalCode: "00009", country: "US" } };
  const ordersStore = collection();
  const baseStorage = storage();
  const events = [];
  const cleanupLimits = [];
  let failCleanup = false;

  const wrapQuery = (col, kind) => ({
    ...col,
    async query(q) {
      if (kind === "carts" && q?.where?.remindAt) events.push("remind:query");
      if (kind === "carts" && q?.where?.cartExpires) {
        events.push("cleanup:carts:query");
        cleanupLimits.push(q.limit);
        if (failCleanup) throw new Error("Subrequest limit exceeded");
      }
      if (kind === "capabilities" && q?.where?.expiresAt) {
        events.push("cleanup:keys:query");
        cleanupLimits.push(q.limit);
      }
      return col.query(q);
    },
    async compareAndDelete(id, expected) { return col.compareAndSet(id, expected, { deleted: true }); },
    async delete() {},
  });

  const ctx = context({
    ...baseStorage,
    [SANDBOX_GUEST_CHECKOUT_STORAGE.carts]: wrapQuery(baseStorage[SANDBOX_GUEST_CHECKOUT_STORAGE.carts], "carts"),
    [SANDBOX_GUEST_CHECKOUT_STORAGE.capabilities]: wrapQuery(baseStorage[SANDBOX_GUEST_CHECKOUT_STORAGE.capabilities], "capabilities"),
    [ORDERS_COLLECTION]: ordersStore,
  });

  const wakes = [];
  const handlers = createInstalledCheckoutHandlers(async () => ({
    host: synth.host,
    wakes: {
      async list() { events.push("wake:list"); return [...wakes]; },
      async acknowledge(wake) {
        events.push(`wake:ack:${wake.eventId}`);
        const idx = wakes.findIndex(item => item.eventId === wake.eventId);
        if (idx >= 0) wakes.splice(idx, 1);
        return true;
      },
    },
  }), c => createPaidOrderReceiver(c.storage[ORDERS_COLLECTION]));

  // Start a checkout, mark Payments paid, and queue a wake.
  const prep1 = await handlers.prepare({ input: {}, request: request({}), requestMeta: {} }, ctx);
  await saveCart(handlers, ctx, prep1.capability.capability);
  const start1 = await handlers.start({ input: { contact }, request: request({ contact }, prep1.capability.capability), requestMeta: {} }, ctx);
  assert.equal(start1.ok, true);
  synth.setPayment("paid");
  wakes.push({ eventId: "wake-order-1", attemptId: start1.checkout.attemptId, bindingRef: "stripe-test-binding", deliveryGeneration: 1, wokeAt: 1000 });

  // Normal tick: wakes reconcile strictly before remindCarts and bounded clearExpiredCarts.
  events.length = 0;
  cleanupLimits.length = 0;
  await handlers.cron({ name: COMMERCE_CHECKOUT_WAKES_TASK, scheduledAt: new Date().toISOString() }, ctx);
  assert.equal(wakes.length, 0);
  assert.equal(ordersStore.snapshot().length, 1);
  assert.deepEqual(cleanupLimits, [3, 3]);
  assert.ok(events.indexOf("wake:ack:wake-order-1") >= 0);
  assert.ok(events.indexOf("wake:ack:wake-order-1") < events.indexOf("remind:query"));
  assert.ok(events.indexOf("remind:query") < events.indexOf("cleanup:carts:query"));

  // Budget-exhaustion failure in clearExpiredCarts: reconcileWakes still settles the paid order cleanly.
  synth.setPayment("open");
  const prep2 = await handlers.prepare({ input: {}, request: request({}), requestMeta: {} }, ctx);
  await saveCart(handlers, ctx, prep2.capability.capability);
  const start2 = await handlers.start({ input: { contact }, request: request({ contact }, prep2.capability.capability), requestMeta: {} }, ctx);
  assert.equal(start2.ok, true);
  synth.setPayment("paid");
  wakes.push({ eventId: "wake-order-2", attemptId: start2.checkout.attemptId, bindingRef: "stripe-test-binding", deliveryGeneration: 1, wokeAt: 2000 });

  events.length = 0;
  failCleanup = true;
  await handlers.cron({ name: COMMERCE_CHECKOUT_WAKES_TASK, scheduledAt: new Date().toISOString() }, ctx);
  assert.equal(wakes.length, 0);
  assert.equal(ordersStore.snapshot().length, 2);
  assert.ok(events.includes("wake:ack:wake-order-2"));
  assert.ok(events.includes("cleanup:carts:query"));
  assert.ok(events.indexOf("wake:ack:wake-order-2") < events.indexOf("cleanup:carts:query"));
});
