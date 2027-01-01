import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  CHECKOUT_COLLECTION,
  CHECKOUT_GUEST_CAPABILITY_COLLECTION,
  GUEST_CAPABILITY_HEADER,
  cartGuestCheckout,
  prepareGuestCheckout,
  startGuestCheckout,
} from "../../../dist/features/checkout/index.js";
import { addCatalogVariantOption, createCatalogItem, saveCatalogProductPrices } from "../../../dist/features/catalog/kernel/index.js";
import { completeOrder, createPaidOrderReceiver, reopenOrder } from "../../../dist/features/orders/index.js";
import {
  TRUSTED_SITE,
  initializeGuestCheckoutDatabase,
  openGuestCollections,
  seedGuestCatalog,
  syntheticCheckoutHost,
} from "./guest-dispatch.mjs";

const DAY = 86_400;
const contact = { email: "cart-fixture@example.test", billing: { name: "Bill Payer", line1: "9 Billing Way", city: "Billtown", postalCode: "00009", country: "US" } };

/** An in-memory versioned collection, for catalog records written by the catalog kernel. */
function memory() {
  const records = new Map(), revisions = new Map();
  return {
    async get(id) { return structuredClone(records.get(id) ?? null); },
    async getVersioned(id) { const value = await this.get(id); return value ? { value, revision: revisions.get(id) } : null; },
    async put(id, value) {
      // Catalog writes check that its unique indexes are live, as SQLite's are.
      for (const [key, other] of records) for (const field of ["commandId", "skuKey"]) {
        if (key !== id && value[field] !== undefined && value[field] === other[field]) throw new Error(`UNIQUE constraint failed: index 'uidx_plugin_dinkus-commerce_catalogItems_${field}'`);
      }
      records.set(id, structuredClone(value)); revisions.set(id, crypto.randomUUID());
    },
    async delete(id) { records.delete(id); revisions.delete(id); },
    async query({ where = {} } = {}) { return { items: [...records].filter(([, v]) => Object.entries(where).every(([k, x]) => v[k] === x)).map(([id, data]) => ({ id, data: structuredClone(data) })), hasMore: false }; },
    async compareAndSet(id, revision, value) { if ((revisions.get(id) ?? null) !== revision) return { applied: false }; await this.put(id, value); return { applied: true, revision: revisions.get(id) }; },
    async compareAndDelete(id, revision) { if (revisions.get(id) !== revision) return { applied: false }; await this.delete(id); return { applied: true }; },
  };
}

async function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), "server-cart-"));
  const path = join(dir, "commerce.sqlite");
  initializeGuestCheckoutDatabase(path);
  const opened = openGuestCollections(path);
  t.after(async () => { await opened.db.destroy(); rmSync(dir, { recursive: true, force: true }); });
  await seedGuestCatalog(opened.storage);
  await seedGuestCatalog(opened.storage, { itemId: "mug", price: "900" });
  const synth = syntheticCheckoutHost({ managed: false });
  const runtime = {
    carts: opened.storage[CHECKOUT_COLLECTION],
    capabilities: opened.storage[CHECKOUT_GUEST_CAPABILITY_COLLECTION],
    catalog: {
      catalog: opened.storage.catalogItems,
      prices: opened.storage.catalogPrices,
      backorderPolicies: opened.storage.catalogBackorderPolicies,
      configurations: opened.storage.storeInventoryConfigurations,
      settings: opened.storage.storefrontAvailabilitySettings,
      listing: opened.storage.storefrontOutOfStockListing,
      manualAvailability: opened.storage.catalogManualAvailability,
    },
    constructorSiteUrl: TRUSTED_SITE,
    host: synth.host,
  };
  const prepared = await prepareGuestCheckout(runtime);
  assert.equal(prepared.ok, true);
  const headers = { [GUEST_CAPABILITY_HEADER]: prepared.capability.capability };
  return {
    runtime, synth, storage: opened.storage, headers,
    cart: (input = {}, rt = runtime) => cartGuestCheckout(rt, input, headers),
    start: (input = { contact }) => startGuestCheckout(runtime, input, headers),
  };
}

test("a new cart reads empty, saves lines merged and sorted, and starts checkout from the saved cart", async (t) => {
  const f = await setup(t);
  const empty = await f.cart();
  assert.equal(empty.ok, true);
  assert.deepEqual(empty.cart, { lines: [], version: null, expiresAt: 1000 + 30 * DAY });
  assert.equal(empty.checkout.state, "pending");
  assert.equal(empty.checkout.attemptId, null);

  const saved = await f.cart({ version: null, lines: [
    { catalogItemId: "mug", quantity: 1 }, { catalogItemId: "hat", quantity: 2 }, { catalogItemId: "mug", quantity: 1 },
  ] });
  assert.equal(saved.ok, true, JSON.stringify(saved));
  assert.deepEqual(saved.cart.lines, [{ catalogItemId: "hat", quantity: 2 }, { catalogItemId: "mug", quantity: 2 }]);
  assert.equal(typeof saved.cart.version, "string");

  // The browser sends no lines (commerce-server-cart-20261113).
  const withLines = await f.start({ contact, lines: [{ catalogItemId: "hat", quantity: 1 }] });
  assert.equal(withLines.error.code, "INVALID_CART");
  const started = await f.start();
  assert.equal(started.ok, true, JSON.stringify(started));
  assert.equal(started.checkout.total.minor, String(2 * 250 + 2 * 900));
  assert.equal(f.synth.counts().paymentCreates, 1);
});

test("an empty cart cannot start checkout and makes no payment", async (t) => {
  const f = await setup(t);
  assert.equal((await f.start()).error.code, "INVALID_CART");
  const saved = await f.cart({ version: null, lines: [{ catalogItemId: "hat", quantity: 1 }] });
  assert.equal((await f.cart({ version: saved.cart.version, lines: [] })).cart.lines.length, 0);
  assert.equal((await f.start()).error.code, "INVALID_CART");
  assert.equal(f.synth.counts().paymentCreates, 0);
});

test("a stale version changes nothing; a repeated idempotency key answers the current cart", async (t) => {
  const f = await setup(t);
  const first = await f.cart({ version: null, lines: [{ catalogItemId: "hat", quantity: 1 }], key: "agent-1" });
  // The shopper changes the cart after the agent read it.
  const shopper = await f.cart({ version: first.cart.version, lines: [{ catalogItemId: "hat", quantity: 3 }] });
  const stale = await f.cart({ version: first.cart.version, lines: [{ catalogItemId: "mug", quantity: 1 }] });
  assert.equal(stale.error.code, "CONTENTION");
  assert.deepEqual((await f.cart()).cart.lines, [{ catalogItemId: "hat", quantity: 3 }]);

  const keyed = await f.cart({ version: shopper.cart.version, lines: [{ catalogItemId: "mug", quantity: 1 }], key: "agent-2" });
  // The agent's retry lost the answer and resends with the old version: same key, nothing changes.
  const retried = await f.cart({ version: shopper.cart.version, lines: [{ catalogItemId: "mug", quantity: 1 }], key: "agent-2" });
  assert.equal(retried.ok, true);
  assert.deepEqual(retried.cart, keyed.cart);
});

test("unknown, unpriced and malformed lines are refused and nothing changes", async (t) => {
  const f = await setup(t);
  const saved = await f.cart({ version: null, lines: [{ catalogItemId: "hat", quantity: 1 }] });
  for (const [lines, code] of [
    [[{ catalogItemId: "nope", quantity: 1 }], "PRODUCT_UNAVAILABLE"],
    [[{ catalogItemId: "hat", quantity: 0 }], "INVALID_CART"],
    [[{ catalogItemId: "hat", quantity: 1, price: "1" }], "INVALID_CART"],
    [[{ productId: "hat", options: { Size: "M" }, quantity: 1 }], "PRODUCT_UNAVAILABLE"],
    ["hat", "INVALID_CART"],
  ]) {
    const refused = await f.cart({ version: saved.cart.version, lines });
    assert.equal(refused.ok, false, JSON.stringify(lines));
    assert.equal(refused.error.code, code, JSON.stringify(lines));
  }
  assert.equal((await f.cart({ lines: [] })).error.code, "INVALID_CART");
  assert.equal((await f.cart({ version: saved.cart.version, lines: [], extra: 1 })).error.code, "INVALID_CART");
  assert.deepEqual((await f.cart()).cart, saved.cart);
});

test("Commerce picks the variant from the chosen option labels and refuses a sold-out size", async (t) => {
  const f = await setup(t);
  const catalog = memory(), prices = memory(), availability = memory();
  const writes = { catalog, prices, availability, claims: memory() };
  await createCatalogItem(catalog, { commandId: "shirt", name: "Shirt", sku: "SHIRT-S", fulfillment: "digital" }, { createId: () => "small" });
  await addCatalogVariantOption(writes, { productId: "small", optionId: "size", optionLabel: "Size", values: [
    { valueId: "s", label: "Small", member: { catalogItemId: "small", fulfillment: "digital" } },
    { valueId: "l", label: "Large", member: { commandId: "large", name: "Shirt", sku: "SHIRT-L", fulfillment: "digital" } },
  ] }, { createId: () => "large" });
  await saveCatalogProductPrices(writes, { catalogItemId: "small", regular: "20", sale: "", stockStatus: "out-of-stock", expectedRevision: null });
  await saveCatalogProductPrices(writes, { catalogItemId: "large", regular: "24", sale: "", stockStatus: "in-stock", expectedRevision: null });
  const runtime = { ...f.runtime, catalog: { ...f.runtime.catalog, catalog, prices, manualAvailability: availability } };

  const large = await f.cart({ version: null, lines: [{ productId: "small", options: { Size: "Large" }, quantity: 2 }] }, runtime);
  assert.equal(large.ok, true, JSON.stringify(large));
  assert.deepEqual(large.cart.lines, [{ catalogItemId: "large", quantity: 2 }]);
  const small = await f.cart({ version: large.cart.version, lines: [{ productId: "small", options: { Size: "Small" }, quantity: 1 }] }, runtime);
  assert.equal(small.error.code, "PRODUCT_UNAVAILABLE");
  for (const options of [{ Size: "Huge" }, { Colour: "Large" }, { Size: "Large", Colour: "Red" }, {}]) {
    const missing = await f.cart({ version: large.cart.version, lines: [{ productId: "small", options, quantity: 1 }] }, runtime);
    assert.equal(missing.error.code, "PRODUCT_UNAVAILABLE", JSON.stringify(options));
  }
});

test("a cart lasts 30 days from its last change, and every change restarts the clock", async (t) => {
  const f = await setup(t);
  const saved = await f.cart({ version: null, lines: [{ catalogItemId: "hat", quantity: 1 }] });
  assert.equal(saved.cart.expiresAt, 1000 + 30 * DAY);
  f.synth.setNow(1000 + 29 * DAY);
  const changed = await f.cart({ version: saved.cart.version, lines: [{ catalogItemId: "hat", quantity: 2 }] });
  assert.equal(changed.cart.expiresAt, 1000 + 59 * DAY);
  f.synth.setNow(1000 + 58 * DAY);
  assert.deepEqual((await f.cart()).cart.lines, [{ catalogItemId: "hat", quantity: 2 }]);
  // Past those 30 days the cart's key goes with it (commerce-cart-key-expiry-20261125); the storefront asks for a new one.
  f.synth.setNow(1000 + 59 * DAY);
  assert.equal((await f.cart()).error.code, "CAPABILITY_DENIED");
  assert.equal((await f.start()).ok, false);
});

test("an open checkout freezes the cart, a read is the status check, and a paid cart reads empty", async (t) => {
  const f = await setup(t);
  const saved = await f.cart({ version: null, lines: [{ catalogItemId: "hat", quantity: 1 }] });
  const started = await f.start();
  assert.equal(started.checkout.state, "pending");
  const open = await f.cart();
  assert.equal(open.checkout.attemptId, started.checkout.attemptId);
  assert.deepEqual(open.cart.lines, [{ catalogItemId: "hat", quantity: 1 }]);
  const frozen = await f.cart({ version: open.cart.version, lines: [{ catalogItemId: "hat", quantity: 5 }] });
  assert.equal(frozen.error.code, "CHECKOUT_FROZEN");
  assert.notEqual(saved.cart.version, open.cart.version);

  f.synth.setPayment("paid");
  const paid = await f.cart();
  assert.equal(paid.checkout.state, "paid");
  assert.ok(paid.checkout.order.orderId);
  assert.deepEqual(paid.cart.lines, []);
  // A lost start answer replays the paid purchase rather than buying again.
  const replay = await f.start();
  assert.equal(replay.checkout.attemptId, started.checkout.attemptId);
  assert.equal(replay.checkout.state, "paid");
  assert.equal(f.synth.counts().paymentCreates, 1);
  const after = await f.cart({ version: paid.cart.version, lines: [{ catalogItemId: "hat", quantity: 1 }] });
  assert.equal(after.error.code, "CHECKOUT_FROZEN");
});

test("a paid cart reads where Orders has the order now: Processing, Completed with tracking, and Processing again after reopening", async (t) => {
  const f = await setup(t);
  const orders = memory();
  const rt = { ...f.runtime, paidOrders: createPaidOrderReceiver(orders) };
  await f.cart({ version: null, lines: [{ catalogItemId: "hat", quantity: 1 }] }, rt);
  await f.start();
  f.synth.setPayment("paid");
  const paid = await f.cart({}, rt);
  assert.equal(paid.checkout.state, "paid");
  const { orderId } = paid.checkout.order;
  assert.ok(await orders.get(orderId), "Orders keeps the paid order");
  assert.equal(paid.checkout.order.status, "processing");
  assert.equal(paid.checkout.order.completed, null);

  assert.equal(await completeOrder(orders, orderId, 1, { carrier: "USPS", tracking: "9400 1000" }, "2026-11-15T12:00:00.000Z"), "saved");
  const shipped = (await f.cart({}, rt)).checkout.order;
  assert.equal(shipped.status, "completed");
  assert.deepEqual(shipped.completed, { at: "2026-11-15T12:00:00.000Z", carrier: "USPS", tracking: "9400 1000" });
  // The frozen receipt is unchanged by the later status.
  assert.equal(shipped.receiptId, paid.checkout.order.receiptId);
  assert.deepEqual(shipped.total, paid.checkout.order.total);

  assert.equal(await reopenOrder(orders, orderId, 2), "saved");
  const reopened = (await f.cart({}, rt)).checkout.order;
  assert.equal(reopened.status, "processing");
  assert.equal(reopened.completed, null, "a reopened order shows no cleared tracking");

  // Orders failing to answer never costs the shopper the receipt; the status and number are just left out,
  // while the frozen test mark stays.
  const broken = { ...rt, paidOrders: { receive: rt.paidOrders.receive, status: async () => { throw new Error("storage down"); } } };
  const still = await f.cart({}, broken);
  assert.equal(still.checkout.state, "paid");
  assert.equal(still.checkout.order.orderId, orderId);
  assert.equal(still.checkout.order.test, true);
  assert.equal("status" in still.checkout.order, false);
  assert.equal("number" in still.checkout.order, false);
  // Without a status port (no Orders bound), the receipt carries no status or number, and keeps its frozen test mark.
  const unbound = await f.cart();
  assert.equal(unbound.checkout.order.test, true);
  assert.equal("status" in unbound.checkout.order, false);
  assert.equal("number" in unbound.checkout.order, false);
});

test("authorized paid cart reads expose canonical Orders short number and frozen test/live fact without renumbering or leaking", async (t) => {
  // 1. Numbered TEST order: stays test even if host mode later changes to live.
  const fTest = await setup(t);
  const testOrders = memory(), testNumbers = memory();
  const testRt = { ...fTest.runtime, paidOrders: createPaidOrderReceiver(testOrders, testNumbers) };
  await fTest.cart({ version: null, lines: [{ catalogItemId: "hat", quantity: 1 }] }, testRt);
  await startGuestCheckout(testRt, { contact }, fTest.headers);
  fTest.synth.setPayment("paid");
  const testPaid = await fTest.cart({}, testRt);
  assert.equal(testPaid.checkout.state, "paid");
  assert.equal(testPaid.checkout.order.number, 1001);
  assert.equal(testPaid.checkout.order.test, true);
  assert.equal(Object.hasOwn(testPaid.checkout.order, "mode"), false);
  assert.deepEqual(testPaid.checkout.order.contact, contact);
  // Switching host mode after payment never alters the paid order's test fact.
  const flippedToLiveRt = { ...testRt, host: { ...testRt.host, paymentMode: "live" } };
  const afterFlip = await fTest.cart({}, flippedToLiveRt);
  assert.equal(afterFlip.checkout.order.test, true);
  assert.equal(afterFlip.checkout.order.number, 1001);

  // Forged, missing, and another shopper's capability keys expose no order, number, or test fact.
  for (const headers of [{}, { [GUEST_CAPABILITY_HEADER]: "forged.secret" }]) {
    const denied = await cartGuestCheckout(testRt, {}, headers);
    assert.equal(denied.ok, false);
    assert.equal(denied.error.code, "CAPABILITY_DENIED");
    assert.equal(denied.checkout, undefined);
  }
  const otherPrepared = await prepareGuestCheckout(testRt);
  const otherRead = await cartGuestCheckout(testRt, {}, { [GUEST_CAPABILITY_HEADER]: otherPrepared.capability.capability });
  assert.equal(otherRead.ok, true);
  assert.equal(otherRead.checkout.order, null);

  // 2. Numbered LIVE order: test is false, and stays false even if host mode later switches to test.
  const fLive = await setup(t);
  const liveOrders = memory(), liveNumbers = memory();
  const liveHost = { ...fLive.runtime.host, paymentMode: "live" };
  const liveRt = { ...fLive.runtime, host: liveHost, paidOrders: createPaidOrderReceiver(liveOrders, liveNumbers) };
  await fLive.cart({ version: null, lines: [{ catalogItemId: "hat", quantity: 1 }] }, liveRt);
  await startGuestCheckout(liveRt, { contact }, fLive.headers);
  fLive.synth.setPayment("paid");
  const livePaid = await fLive.cart({}, liveRt);
  assert.equal(livePaid.checkout.state, "paid");
  assert.equal(livePaid.checkout.order.number, 1001);
  assert.equal(livePaid.checkout.order.test, false);
  assert.equal(Object.hasOwn(livePaid.checkout.order, "mode"), false);
  const flippedToTestRt = { ...liveRt, host: { ...liveHost, paymentMode: "test" } };
  const liveAfterFlip = await fLive.cart({}, flippedToTestRt);
  assert.equal(liveAfterFlip.checkout.order.test, false);
  assert.equal(liveAfterFlip.checkout.order.number, 1001);

  // 3. Missing-number fallback (historical unnumbered order and absent mode): keeps valid receipt, never parses UUID digits or renumbers.
  const fHist = await setup(t);
  const histOrders = memory(), histNumbers = memory();
  await histNumbers.compareAndSet("next", null, { next: 1005 });
  const histRt = { ...fHist.runtime, paidOrders: createPaidOrderReceiver(histOrders) };
  await fHist.cart({ version: null, lines: [{ catalogItemId: "hat", quantity: 1 }] }, histRt);
  await startGuestCheckout(histRt, { contact }, fHist.headers);
  fHist.synth.setPayment("paid");
  // Simulate a historical unnumbered order in Orders with digits in its orderId and omitted mode.
  const paidHist = await fHist.cart({}, histRt);
  const { orderId } = paidHist.checkout.order;
  const keptRecord = await histOrders.getVersioned(orderId);
  const { mode: _omittedMode, ...legacyPaidOrder } = keptRecord.value.paidOrder;
  await histOrders.compareAndSet(orderId, keptRecord.revision, { ...keptRecord.value, paidOrder: legacyPaidOrder, number: undefined });
  // Also omit mode from Checkout's stored attempt order to mirror pre-mode-field historical records.
  const carts = fHist.storage[CHECKOUT_COLLECTION];
  const [{ id: cartId, data: cartRecord }] = (await carts.query()).items;
  const legacyAttemptOrder = { ...cartRecord.attempts[0].order };
  delete legacyAttemptOrder.mode;
  await carts.put(cartId, { ...cartRecord, attempts: [{ ...cartRecord.attempts[0], order: legacyAttemptOrder }] });
  const histRead = await fHist.cart({}, { ...histRt, paidOrders: createPaidOrderReceiver(histOrders, histNumbers) });
  assert.equal(histRead.ok, true);
  assert.equal(histRead.checkout.state, "paid");
  assert.equal(histRead.checkout.order.orderId, orderId);
  assert.equal(histRead.checkout.order.receiptId, paidHist.checkout.order.receiptId);
  assert.deepEqual(histRead.checkout.order.total, paidHist.checkout.order.total);
  assert.deepEqual(histRead.checkout.order.contact, contact);
  assert.equal(histRead.checkout.order.number, null);
  assert.equal(histRead.checkout.order.test, true);
  assert.equal((await histNumbers.getVersioned("next")).value.next, 1005, "guest read must never renumber order_numbers");
});

test("the cart needs the shopper's own key", async (t) => {
  const f = await setup(t);
  for (const headers of [{}, { [GUEST_CAPABILITY_HEADER]: "guessed.secret" }]) {
    const denied = await cartGuestCheckout(f.runtime, {}, headers);
    assert.equal(denied.error.code, "CAPABILITY_DENIED");
  }
  const denied = await cartGuestCheckout(f.runtime, { version: null, lines: [{ catalogItemId: "hat", quantity: 1 }] }, {});
  assert.equal(denied.error.code, "CAPABILITY_DENIED");
  assert.deepEqual((await f.storage[CHECKOUT_COLLECTION].query()).items, []);
});

test("the background check deletes carts past their 30 days and keeps paid orders", async (t) => {
  const { clearExpiredCarts } = await import("../../../dist/features/checkout/storage.js");
  const f = await setup(t);
  const carts = f.storage[CHECKOUT_COLLECTION];
  const paidAttempt = { attemptId: "paid-1", phase: "paid", cart: [{ catalogItemId: "hat", quantity: 1 }], order: { orderId: "o-1" } };
  await carts.put("old-empty", { attempts: [], cart: { lines: [{ catalogItemId: "hat", quantity: 1 }] }, cartExpires: "2000" });
  await carts.put("old-released", { attempts: [{ attemptId: "r-1", phase: "released" }], cart: { lines: [] }, cartExpires: "2000" });
  await carts.put("old-paid", { attempts: [paidAttempt], cart: { lines: [{ catalogItemId: "hat", quantity: 1 }] }, cartExpires: "2000" });
  await carts.put("old-paying", { attempts: [{ attemptId: "p-1", phase: "paying" }], cart: { lines: [{ catalogItemId: "hat", quantity: 1 }] }, cartExpires: "2000" });
  await carts.put("fresh", { attempts: [], cart: { lines: [{ catalogItemId: "hat", quantity: 1 }] }, cartExpires: "9000" });
  await clearExpiredCarts(carts, 5000, f.storage[CHECKOUT_GUEST_CAPABILITY_COLLECTION], 10);
  assert.equal(await carts.get("old-empty"), null);
  assert.equal(await carts.get("old-released"), null);
  assert.deepEqual(await carts.get("old-paid"), { attempts: [paidAttempt] });
  // A cart mid-checkout keeps its attempt but not its expired lines (they never come back), and is looked
  // at again a day on, so the next run's batch never stalls behind it.
  assert.deepEqual(await carts.get("old-paying"), { attempts: [{ attemptId: "p-1", phase: "paying" }], cartExpires: String(5000 + DAY) });
  assert.ok((await carts.get("fresh")).cart);
});

// commerce-cart-key-expiry-20261125: a cart key lives as long as its cart, and the background check deletes it after.
test("a cart key works only while its cart lives, and before the cart is made only for its own 30 days", async (t) => {
  const f = await setup(t);
  const at = (now) => ({ ...f.runtime, host: { ...f.runtime.host, now: () => now } });
  const keyId = f.headers[GUEST_CAPABILITY_HEADER].split(".")[0];
  assert.equal((await f.runtime.capabilities.get(keyId)).expiresAt, String(1000 + 30 * DAY));
  // No cart yet: the key's own 30 days from minting.
  assert.equal((await f.cart({}, at(1000 + 30 * DAY - 1))).ok, true);
  assert.equal((await f.cart({}, at(1000 + 30 * DAY))).error.code, "CAPABILITY_DENIED");
  // A cart made on day 20 lives 30 days from that change, and the key with it, past the key's own date.
  const made = await f.cart({ version: null, lines: [{ catalogItemId: "hat", quantity: 1 }] }, at(1000 + 20 * DAY));
  assert.equal(made.ok, true, JSON.stringify(made));
  assert.equal((await f.cart({}, at(1000 + 50 * DAY - 1))).ok, true);
  assert.equal((await f.cart({}, at(1000 + 50 * DAY))).error.code, "CAPABILITY_DENIED");
  // Start has nothing to buy once the cart is gone, so it refuses too, before any payment.
  assert.equal((await startGuestCheckout(at(1000 + 50 * DAY), { contact }, f.headers)).ok, false);
  assert.equal(f.synth.counts().paymentCreates, 0);
});

test("the background check deletes keys past their date whose cart is gone, and moves a living cart's key to the cart's date", async (t) => {
  const { clearExpiredCarts } = await import("../../../dist/features/checkout/storage.js");
  const f = await setup(t);
  const keys = f.storage[CHECKOUT_GUEST_CAPABILITY_COLLECTION], carts = f.storage[CHECKOUT_COLLECTION];
  const key = (cartId, expiresAt) => ({ recordKind: "guest-checkout-capability", capabilityId: cartId, cartId, verifier: "v", siteBinding: TRUSTED_SITE, createdAt: "2026-01-01T00:00:00.000Z", expiresAt });
  await keys.put("never-used", key("cart-never-made", "4000"));
  await keys.put("old-cart", key("cart-old", "4000"));
  await keys.put("live-cart", key("cart-live", "4000"));
  await keys.put("fresh", key("cart-fresh", "9000"));
  await carts.put("cart-old", { attempts: [{ attemptId: "r-1", phase: "released" }], cart: { lines: [] }, cartExpires: "3000" });
  await carts.put("cart-live", { attempts: [], cart: { lines: [{ catalogItemId: "hat", quantity: 1 }] }, cartExpires: "8000" });
  await clearExpiredCarts(carts, 5000, keys, 10);
  assert.equal(await keys.get("never-used"), null);
  assert.equal(await keys.get("old-cart"), null);
  assert.equal((await keys.get("live-cart")).expiresAt, "8000", "a living cart's key moves to the cart's date");
  assert.equal((await keys.get("fresh")).expiresAt, "9000");
  // The moved key is not picked up again until the cart's date passes.
  await clearExpiredCarts(carts, 7000, keys);
  assert.ok(await keys.get("live-cart"));
});

test("a cart cleared mid-checkout never renews its key: the cleanup's retry date is for payments, not for the shopper", async (t) => {
  const { clearExpiredCarts } = await import("../../../dist/features/checkout/storage.js");
  const f = await setup(t);
  const at = (now) => ({ ...f.runtime, host: { ...f.runtime.host, now: () => now } });
  const keys = f.storage[CHECKOUT_GUEST_CAPABILITY_COLLECTION], carts = f.storage[CHECKOUT_COLLECTION];
  const keyId = f.headers[GUEST_CAPABILITY_HEADER].split(".")[0];
  const end = 1000 + 50 * DAY;
  assert.equal((await f.cart({ version: null, lines: [{ catalogItemId: "hat", quantity: 1 }] }, at(1000 + 20 * DAY))).ok, true);
  assert.equal((await startGuestCheckout(at(1000 + 21 * DAY), { contact }, f.headers)).ok, true);
  // The key's own date passed while the cart lived, so the background check moved it to the cart's date.
  await clearExpiredCarts(carts, end - 1, keys);
  assert.equal((await keys.get(keyId)).expiresAt, String(end));
  const key = await keys.get(keyId);
  // Past the cart's date the cart is cleared but its unfinished payment is kept and looked at again a day on.
  await clearExpiredCarts(carts, end + 1, keys);
  const [{ data: kept }] = (await carts.query()).items;
  assert.equal(kept.cart, undefined);
  assert.equal(kept.cartExpires, String(end + 1 + DAY));
  assert.equal(await keys.get(keyId), null, "the key is deleted, not moved to the payment retry date");
  // Even a key the check has not reached yet stays refused before any payment lookup.
  await keys.put(keyId, key);
  const lookups = f.synth.counts().paymentLookups;
  assert.equal((await f.cart({}, at(end + 2))).error.code, "CAPABILITY_DENIED");
  assert.equal((await startGuestCheckout(at(end + 2), { contact }, f.headers)).error.code, "CAPABILITY_DENIED");
  assert.equal(f.synth.counts().paymentLookups, lookups);
});

test("a key made before keys had a date counts its 30 days from when it was made", async (t) => {
  const f = await setup(t);
  const at = (now) => ({ ...f.runtime, host: { ...f.runtime.host, now: () => now } });
  const keys = f.storage[CHECKOUT_GUEST_CAPABILITY_COLLECTION];
  const keyId = f.headers[GUEST_CAPABILITY_HEADER].split(".")[0];
  const { expiresAt: _dropped, ...legacy } = await keys.get(keyId);
  await keys.put(keyId, legacy);
  assert.equal(legacy.createdAt, new Date(1000 * 1000).toISOString());
  assert.equal((await f.cart({}, at(1000 + DAY))).ok, true);
  assert.equal((await f.cart({}, at(1000 + 30 * DAY - 1))).ok, true);
  assert.equal((await f.cart({}, at(1000 + 30 * DAY))).error.code, "CAPABILITY_DENIED");
});

test("a cart of more than 100 lines is refused before any catalog read", async (t) => {
  const f = await setup(t);
  let reads = 0;
  const catalog = new Proxy(f.runtime.catalog.catalog, { get(target, name) {
    const value = Reflect.get(target, name, target);
    if (typeof value !== "function") return value;
    return (...args) => { reads++; return value.apply(target, args); };
  } });
  const rt = { ...f.runtime, catalog: { ...f.runtime.catalog, catalog } };
  const lines = Array.from({ length: 101 }, () => ({ productId: "hat", options: {}, quantity: 1 }));
  const refused = await f.cart({ version: null, lines }, rt);
  assert.equal(refused.error.code, "INVALID_CART");
  assert.equal(reads, 0);
});

test("a cart changed while checkout starts is contention, never a purchase of the old lines", async (t) => {
  const f = await setup(t);
  const saved = await f.cart({ version: null, lines: [{ catalogItemId: "hat", quantity: 1 }] });
  // The shopper changes the cart in another tab after start has read it but before the attempt is saved.
  let reads = 0;
  const carts = new Proxy(f.runtime.carts, { get(target, name) {
    const value = Reflect.get(target, name, target);
    if (name !== "getVersioned") return typeof value === "function" ? value.bind(target) : value;
    return async (...args) => {
      if (++reads === 2) assert.equal((await f.cart({ version: saved.cart.version, lines: [{ catalogItemId: "hat", quantity: 3 }] })).ok, true);
      return value.apply(target, args);
    };
  } });
  const raced = await startGuestCheckout({ ...f.runtime, carts }, { contact }, f.headers);
  assert.ok(reads >= 2, "start read the cart twice");
  assert.equal(raced.error?.code, "CONTENTION", JSON.stringify(raced));
  assert.equal(f.synth.counts().paymentCreates, 0);
  const started = await f.start();
  assert.equal(started.ok, true, JSON.stringify(started));
  assert.equal(started.checkout.total.minor, String(3 * 250));
});

test("a cart deleted by expiry cleanup while checkout starts is contention, never a purchase", async (t) => {
  const { clearExpiredCarts } = await import("../../../dist/features/checkout/storage.js");
  const f = await setup(t);
  await f.cart({ version: null, lines: [{ catalogItemId: "hat", quantity: 1 }] });
  // Start has read the live cart; then the background check finds it past its time and deletes it.
  let reads = 0;
  const carts = new Proxy(f.runtime.carts, { get(target, name) {
    const value = Reflect.get(target, name, target);
    if (name !== "getVersioned") return typeof value === "function" ? value.bind(target) : value;
    return async (...args) => {
      if (++reads === 2) await clearExpiredCarts(f.storage[CHECKOUT_COLLECTION], 9_999_999_999, f.storage[CHECKOUT_GUEST_CAPABILITY_COLLECTION]);
      return value.apply(target, args);
    };
  } });
  const raced = await startGuestCheckout({ ...f.runtime, carts }, { contact }, f.headers);
  assert.ok(reads >= 2, "start read the cart twice");
  assert.equal(raced.error?.code, "CONTENTION", JSON.stringify(raced));
  assert.equal(f.synth.counts().paymentCreates, 0);
  assert.deepEqual((await f.storage[CHECKOUT_COLLECTION].query()).items, [], "the deleted cart is not recreated");
});

test("a checkout saved before the server cart (attempts only) still reads, replays and pays", async (t) => {
  const { clearExpiredCarts } = await import("../../../dist/features/checkout/storage.js");
  const f = await setup(t);
  await f.cart({ version: null, lines: [{ catalogItemId: "hat", quantity: 1 }] });
  const started = await f.start();
  const carts = f.storage[CHECKOUT_COLLECTION];
  const [{ id, data }] = (await carts.query()).items;
  // Commerce 0.8.0 stored each checkout as { attempts } with no cart and no expiry.
  await carts.put(id, { attempts: data.attempts });
  const read = await f.cart();
  assert.equal(read.ok, true, JSON.stringify(read));
  assert.equal(read.checkout.attemptId, started.checkout.attemptId);
  assert.deepEqual(read.cart.lines, []);
  const replay = await f.start();
  // Start replays the saved attempt's own frozen purchase; it prices nothing new.
  assert.equal(replay.checkout.attemptId, started.checkout.attemptId, JSON.stringify(replay));
  assert.equal(replay.checkout.total.minor, started.checkout.total.minor);
  await clearExpiredCarts(carts, 10 ** 12, f.storage[CHECKOUT_GUEST_CAPABILITY_COLLECTION]);
  assert.ok(await carts.get(id), "cleanup never touches a record with no cart expiry");
  f.synth.setPayment("paid");
  const paid = await f.cart();
  assert.equal(paid.checkout.state, "paid");
  assert.ok(paid.checkout.order.orderId);
});

// commerce-cart-attributes-order-paid-20261123: the store's own facts ride on the cart and are frozen onto its order.
test("a cart keeps the store's attributes within their limits, and checkout freezes them onto the paid order, never onto the payment", async (t) => {
  const f = await setup(t);
  const orders = memory();
  const rt = { ...f.runtime, paidOrders: createPaidOrderReceiver(orders) };
  const lines = [{ catalogItemId: "hat", quantity: 1 }];
  const attributes = { account_id: "acct_42", "credit.sku": "compute-100" };

  // Anything outside the limits refuses the whole write, and nothing is saved.
  const many = Object.fromEntries(Array.from({ length: 11 }, (_, i) => ["k" + i, "v"]));
  // Four full values are just over the 1,000 bytes a bag may take as JSON.
  const heavy = Object.fromEntries(Array.from({ length: 4 }, (_, i) => ["k" + i, "x".repeat(255)]));
  const refused = [many, heavy, { dinkus_site: "x" }, { _hidden: "x" }, { Account: "x" }, { "a b": "x" }, { ["k".repeat(41)]: "x" }, { "": "x" },
    { count: 3 }, { nested: { a: "b" } }, { note: "x".repeat(256) }, ["account_id"], "account_id", null];
  for (const bad of refused) {
    const answer = await f.cart({ version: null, lines, attributes: bad }, rt);
    assert.equal(answer.error?.code, "INVALID_CART", JSON.stringify(bad));
  }
  assert.equal((await f.cart({ attributes }, rt)).error.code, "INVALID_CART", "attributes ride only on a cart replace");
  assert.equal((await f.cart({ stop: true, attributes }, rt)).error.code, "INVALID_CART");
  assert.deepEqual((await f.storage[CHECKOUT_COLLECTION].query()).items, []);

  // The largest bag allowed: 10 attributes, a 40-character key, a 255-character value.
  const widest = { ...Object.fromEntries(Array.from({ length: 9 }, (_, i) => ["k" + i, "v"])), ["k".repeat(40)]: "x".repeat(255) };
  const wide = await f.cart({ version: null, lines, attributes: widest }, rt);
  assert.deepEqual(wide.cart.attributes, widest);

  // A named bag replaces the last one whole; a write that names none keeps it; {} leaves none.
  const set = await f.cart({ version: wide.cart.version, lines, attributes, key: "agent-1" }, rt);
  assert.deepEqual(set.cart.attributes, attributes);
  const more = await f.cart({ version: set.cart.version, lines: [{ catalogItemId: "hat", quantity: 2 }] }, rt);
  assert.deepEqual(more.cart.attributes, attributes);
  assert.deepEqual((await f.cart({}, rt)).cart.attributes, attributes);
  const cleared = await f.cart({ version: more.cart.version, lines, attributes: {} }, rt);
  assert.deepEqual(cleared.cart.attributes, {});
  const again = await f.cart({ version: cleared.cart.version, lines, attributes }, rt);

  // Checkout start freezes them; the payment request carries none of them.
  const started = await startGuestCheckout(rt, { contact }, f.headers);
  assert.equal(started.ok, true, JSON.stringify(started));
  assert.equal((await f.cart({ version: again.cart.version, lines, attributes: { account_id: "acct_99" } }, rt)).error.code, "CHECKOUT_FROZEN");
  const [{ data: record }] = (await f.storage[CHECKOUT_COLLECTION].query()).items;
  assert.deepEqual(record.attempts[0].attributes, attributes);
  assert.equal(JSON.stringify(record.attempts[0].payment).includes("acct_42"), false);

  f.synth.setPayment("paid");
  const paid = await f.cart({}, rt);
  assert.equal(paid.checkout.state, "paid");
  assert.equal(JSON.stringify(paid.checkout).includes("acct_42"), false, "the guest receipt does not repeat them");
  assert.deepEqual((await orders.get(paid.checkout.order.orderId)).paidOrder.attributes, attributes);
});

test("a cart with no attributes, or with them cleared, makes an order with none", async (t) => {
  const f = await setup(t);
  const orders = memory();
  const rt = { ...f.runtime, paidOrders: createPaidOrderReceiver(orders) };
  const lines = [{ catalogItemId: "hat", quantity: 1 }];
  const set = await f.cart({ version: null, lines, attributes: { account_id: "acct_42" } }, rt);
  await f.cart({ version: set.cart.version, lines, attributes: {} }, rt);
  assert.equal((await startGuestCheckout(rt, { contact }, f.headers)).ok, true);
  f.synth.setPayment("paid");
  const paid = await f.cart({}, rt);
  const kept = (await orders.get(paid.checkout.order.orderId)).paidOrder;
  assert.equal("attributes" in kept, false);
});

test("expired cart cleanup bounds storage calls per tick and drains a large backlog across ticks", async (t) => {
  const { EXPIRED_CART_CLEANUP_LIMIT, clearExpiredCarts } = await import("../../../dist/features/checkout/storage.js");
  const f = await setup(t);
  const rawCarts = f.storage[CHECKOUT_COLLECTION];
  const rawKeys = f.storage[CHECKOUT_GUEST_CAPABILITY_COLLECTION];
  await rawKeys.delete(f.headers[GUEST_CAPABILITY_HEADER].split(".")[0]);
  const keyRecord = (cartId, expiresAt) => ({
    recordKind: "guest-checkout-capability", capabilityId: cartId, cartId, verifier: "v",
    siteBinding: TRUSTED_SITE, createdAt: "2026-01-01T00:00:00.000Z", expiresAt,
  });

  // Seed 30 expired carts (25 empty/released, 3 paid, 2 mid-checkout) + 1 fresh cart.
  for (let i = 0; i < 25; i++) {
    await rawCarts.put(`old-rel-${String(i).padStart(2, "0")}`, {
      attempts: i % 2 ? [{ attemptId: `r-${i}`, phase: "released" }] : [],
      cart: { lines: [{ catalogItemId: "hat", quantity: 1 }] },
      cartExpires: "2000",
    });
  }
  for (let i = 0; i < 3; i++) {
    await rawCarts.put(`old-paid-${i}`, {
      attempts: [{ attemptId: `paid-${i}`, phase: "paid", cart: [{ catalogItemId: "hat", quantity: 1 }], order: { orderId: `o-${i}` } }],
      cart: { lines: [{ catalogItemId: "hat", quantity: 1 }] },
      cartExpires: "2000",
    });
  }
  for (let i = 0; i < 2; i++) {
    await rawCarts.put(`old-paying-${i}`, {
      attempts: [{ attemptId: `paying-${i}`, phase: "paying" }],
      cart: { lines: [{ catalogItemId: "hat", quantity: 1 }] },
      cartExpires: "2000",
    });
  }
  await rawCarts.put("fresh-cart", { attempts: [], cart: { lines: [{ catalogItemId: "hat", quantity: 1 }] }, cartExpires: "9000" });

  // Seed 30 expired keys (28 orphaned / for expired carts, 2 for the live cart) + 1 fresh key.
  for (let i = 0; i < 28; i++) {
    await rawKeys.put(`old-key-${String(i).padStart(2, "0")}`, keyRecord(`old-rel-${String(i).padStart(2, "0")}`, "4000"));
  }
  await rawKeys.put("live-key-0", keyRecord("fresh-cart", "4000"));
  await rawKeys.put("live-key-1", keyRecord("fresh-cart", "4000"));
  await rawKeys.put("fresh-key", keyRecord("fresh-cart", "9000"));

  let storageCalls = 0;
  const queryLimits = [];
  const count = (target) => new Proxy(target, {
    get(obj, prop) {
      const value = Reflect.get(obj, prop, obj);
      if (typeof value !== "function") return value;
      return (...args) => {
        storageCalls++;
        if (prop === "query" && args[0]?.limit !== undefined) queryLimits.push(args[0].limit);
        return value.apply(obj, args);
      };
    },
  });
  const carts = count(rawCarts);
  const keys = count(rawKeys);

  // Zero limit makes no storage calls.
  await clearExpiredCarts(carts, 5000, keys, 0);
  assert.equal(storageCalls, 0);

  // One default tick stays strictly within the bounded subrequest budget (<= 14 calls).
  const maxCallsPerTick = 2 + 4 * EXPIRED_CART_CLEANUP_LIMIT;
  assert.ok(maxCallsPerTick <= 16, `expected <= 16 calls per tick, got ${maxCallsPerTick}`);

  let ticks = 0;
  for (; ticks < 20; ticks++) {
    storageCalls = 0;
    queryLimits.length = 0;
    await clearExpiredCarts(carts, 5000, keys);
    assert.ok(storageCalls <= maxCallsPerTick, `tick ${ticks + 1} made ${storageCalls} calls (cap ${maxCallsPerTick})`);
    assert.deepEqual(queryLimits, [EXPIRED_CART_CLEANUP_LIMIT, EXPIRED_CART_CLEANUP_LIMIT]);
    const remCarts = (await rawCarts.query({ where: { cartExpires: { lt: "5000" } }, limit: 100 })).items.length;
    const remKeys = (await rawKeys.query({ where: { expiresAt: { lt: "5000" } }, limit: 100 })).items.length;
    if (ticks === 0) {
      assert.equal(storageCalls, maxCallsPerTick);
      assert.equal(remCarts, 30 - EXPIRED_CART_CLEANUP_LIMIT);
      assert.equal(remKeys, 30 - EXPIRED_CART_CLEANUP_LIMIT);
    }
    if (remCarts === 0 && remKeys === 0) break;
  }
  assert.equal(ticks + 1, Math.ceil(30 / EXPIRED_CART_CLEANUP_LIMIT));

  // Verify zero orphans and 100% preserved semantics across every cart and key category.
  for (let i = 0; i < 25; i++) assert.equal(await rawCarts.get(`old-rel-${String(i).padStart(2, "0")}`), null);
  for (let i = 0; i < 3; i++) {
    const paid = await rawCarts.get(`old-paid-${i}`);
    assert.equal(paid.cart, undefined);
    assert.equal(paid.cartExpires, undefined);
    assert.equal(paid.attempts[0].order.orderId, `o-${i}`);
  }
  for (let i = 0; i < 2; i++) {
    const paying = await rawCarts.get(`old-paying-${i}`);
    assert.equal(paying.cart, undefined);
    assert.equal(paying.cartExpires, String(5000 + DAY));
    assert.equal(paying.attempts[0].phase, "paying");
  }
  assert.ok((await rawCarts.get("fresh-cart")).cart);
  for (let i = 0; i < 28; i++) assert.equal(await rawKeys.get(`old-key-${String(i).padStart(2, "0")}`), null);
  assert.equal((await rawKeys.get("live-key-0")).expiresAt, "9000");
  assert.equal((await rawKeys.get("live-key-1")).expiresAt, "9000");
  assert.equal((await rawKeys.get("fresh-key")).expiresAt, "9000");
});

test("cart save checks sellability only for newly added or quantity-increased lines while keeping full-cart checkout start enforcement", async (t) => {
  const f = await setup(t);
  await seedGuestCatalog(f.storage, { itemId: "scarf", price: "500" });
  await f.storage.catalogManualAvailability.put("scarf", {
    recordKind: "catalog-manual-availability",
    recordId: "scarf",
    catalogItemId: "scarf",
    status: "out-of-stock",
  });

  // Save hat (qty 2) while in-stock, then mark hat out-of-stock.
  const initial = await f.cart({ version: null, lines: [{ catalogItemId: "hat", quantity: 2 }] });
  assert.equal(initial.ok, true);
  assert.ok(initial.reviewToken);
  assert.equal(initial.checkout.liveEstimateTotal.minor, "500");

  await f.storage.catalogManualAvailability.put("hat", {
    recordKind: "catalog-manual-availability",
    recordId: "hat",
    catalogItemId: "hat",
    status: "out-of-stock",
  });

  // (a) Cart has sold-out item A (hat) -> adding in-stock item B (mug) succeeds; both saved, liveEstimateTotal: null, no reviewToken.
  const addedMug = await f.cart({
    version: initial.cart.version,
    lines: [{ catalogItemId: "hat", quantity: 2 }, { catalogItemId: "mug", quantity: 1 }],
  });
  assert.equal(addedMug.ok, true, JSON.stringify(addedMug));
  assert.deepEqual(addedMug.cart.lines, [{ catalogItemId: "hat", quantity: 2 }, { catalogItemId: "mug", quantity: 1 }]);
  assert.equal(addedMug.checkout.liveEstimateTotal, null);
  assert.equal(addedMug.reviewToken, undefined);

  // (b) Cart has sold-out item A -> increasing A's quantity still fails PRODUCT_UNAVAILABLE.
  const incHat = await f.cart({
    version: addedMug.cart.version,
    lines: [{ catalogItemId: "hat", quantity: 3 }, { catalogItemId: "mug", quantity: 1 }],
  });
  assert.equal(incHat.ok, false);
  assert.equal(incHat.error.code, "PRODUCT_UNAVAILABLE");
  assert.deepEqual((await f.cart()).cart.lines, addedMug.cart.lines);

  // (c) Cart has sold-out item A -> adding another sold-out item C (scarf) or unknown ID still fails PRODUCT_UNAVAILABLE.
  for (const extra of [{ catalogItemId: "scarf", quantity: 1 }, { catalogItemId: "nope", quantity: 1 }]) {
    const addBad = await f.cart({
      version: addedMug.cart.version,
      lines: [{ catalogItemId: "hat", quantity: 2 }, { catalogItemId: "mug", quantity: 1 }, extra],
    });
    assert.equal(addBad.ok, false);
    assert.equal(addBad.error.code, "PRODUCT_UNAVAILABLE");
  }
  assert.deepEqual((await f.cart()).cart.lines, addedMug.cart.lines);

  // (e) Cart has sold-out item A + in-stock item B -> checkout/guest/start still fails PRODUCT_UNAVAILABLE.
  const blockedStart = await f.start();
  assert.equal(blockedStart.ok, false);
  assert.equal(blockedStart.error.code, "PRODUCT_UNAVAILABLE");
  assert.equal(f.synth.counts().paymentCreates, 0);

  // (d) Decreasing sold-out item A (hat 2 -> 1) succeeds (still unavailable -> liveEstimateTotal: null, no reviewToken).
  const decHat = await f.cart({
    version: addedMug.cart.version,
    lines: [{ catalogItemId: "hat", quantity: 1 }, { catalogItemId: "mug", quantity: 1 }],
  });
  assert.equal(decHat.ok, true, JSON.stringify(decHat));
  assert.deepEqual(decHat.cart.lines, [{ catalogItemId: "hat", quantity: 1 }, { catalogItemId: "mug", quantity: 1 }]);
  assert.equal(decHat.checkout.liveEstimateTotal, null);
  assert.equal(decHat.reviewToken, undefined);

  // (d) Removing sold-out item A succeeds and restores quotable liveEstimateTotal + reviewToken for B.
  const removedHat = await f.cart({
    version: decHat.cart.version,
    lines: [{ catalogItemId: "mug", quantity: 1 }],
  });
  assert.equal(removedHat.ok, true, JSON.stringify(removedHat));
  assert.deepEqual(removedHat.cart.lines, [{ catalogItemId: "mug", quantity: 1 }]);
  assert.equal(removedHat.checkout.liveEstimateTotal.minor, "900");
  assert.ok(removedHat.reviewToken);
});

test("cart save allows keeping or decreasing an archived or deleted existing catalogItemId line while still blocking increases and unknown IDs", async (t) => {
  const f = await setup(t);
  await seedGuestCatalog(f.storage, { itemId: "pin", price: "400" });

  const initial = await f.cart({ version: null, lines: [{ catalogItemId: "hat", quantity: 2 }] });
  assert.equal(initial.ok, true);

  // Archive (offSale: true) hat after saving it to the cart.
  const hatRecord = await f.storage.catalogItems.get("hat");
  await f.storage.catalogItems.put("hat", { ...hatRecord, offSale: true });

  const addMugWhileArchived = await f.cart({
    version: initial.cart.version,
    lines: [{ catalogItemId: "hat", quantity: 2 }, { catalogItemId: "mug", quantity: 1 }],
  });
  assert.equal(addMugWhileArchived.ok, true, JSON.stringify(addMugWhileArchived));
  assert.equal(addMugWhileArchived.checkout.liveEstimateTotal, null);
  assert.equal(addMugWhileArchived.reviewToken, undefined);

  const incArchived = await f.cart({
    version: addMugWhileArchived.cart.version,
    lines: [{ catalogItemId: "hat", quantity: 3 }, { catalogItemId: "mug", quantity: 1 }],
  });
  assert.equal(incArchived.ok, false);
  assert.equal(incArchived.error.code, "PRODUCT_UNAVAILABLE");

  // Delete hat from catalog after saving it to the cart.
  await f.storage.catalogItems.delete("hat");

  const decDeletedAndAddPin = await f.cart({
    version: addMugWhileArchived.cart.version,
    lines: [{ catalogItemId: "hat", quantity: 1 }, { catalogItemId: "mug", quantity: 1 }, { catalogItemId: "pin", quantity: 1 }],
  });
  assert.equal(decDeletedAndAddPin.ok, true, JSON.stringify(decDeletedAndAddPin));
  assert.deepEqual(decDeletedAndAddPin.cart.lines, [
    { catalogItemId: "hat", quantity: 1 },
    { catalogItemId: "mug", quantity: 1 },
    { catalogItemId: "pin", quantity: 1 },
  ]);
  assert.equal(decDeletedAndAddPin.checkout.liveEstimateTotal, null);
  assert.equal(decDeletedAndAddPin.reviewToken, undefined);

  const incDeleted = await f.cart({
    version: decDeletedAndAddPin.cart.version,
    lines: [{ catalogItemId: "hat", quantity: 2 }, { catalogItemId: "mug", quantity: 1 }, { catalogItemId: "pin", quantity: 1 }],
  });
  assert.equal(incDeleted.ok, false);
  assert.equal(incDeleted.error.code, "PRODUCT_UNAVAILABLE");

  const blockedStart = await f.start();
  assert.equal(blockedStart.ok, false);
  assert.equal(blockedStart.error.code, "PRODUCT_UNAVAILABLE");
});
