import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  CHECKOUT_COLLECTION,
  CHECKOUT_GUEST_CAPABILITY_COLLECTION,
  GUEST_CAPABILITY_HEADER,
  GuestCheckoutError,
  CHECKOUT_ADDONS_ROUTE,
  GUEST_CHECKOUT_START_ROUTE,
  REVIEW_TOKEN_PATTERN,
  admitGuestCheckoutStartInput,
  cartGuestCheckout,
  computeReviewedCartToken,
  prepareGuestCheckout,
  startGuestCheckout,
  startCheckout,
} from "../../../dist/features/checkout/index.js";
import {
  TRUSTED_SITE,
  initializeGuestCheckoutDatabase,
  openGuestCollections,
  seedGuestCatalog,
  syntheticCheckoutHost,
} from "./guest-dispatch.mjs";
import { fixture, openStore, withSyntheticCheckoutContact } from "./fixture.mjs";

const contact = { email: "review-fixture@example.test", billing: { name: "Bill Payer", line1: "9 Billing Way", city: "Billtown", postalCode: "00009", country: "US" } };
const UNIT = { east: "0", west: "0", paid9: "900", hat: "250" };
const REVIEWED_CART_MISMATCH_MESSAGE = "Your cart changed. Review your cart and try checkout again.";

function tokenFor(version, lines) {
  return computeReviewedCartToken(version, lines, lines.map((line) => UNIT[line.catalogItemId]));
}

async function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), "reviewed-cart-"));
  const path = join(dir, "commerce.sqlite");
  initializeGuestCheckoutDatabase(path);
  const opened = openGuestCollections(path);
  t.after(async () => { await opened.db.destroy(); rmSync(dir, { recursive: true, force: true }); });
  await seedGuestCatalog(opened.storage, { itemId: "east", price: "0" });
  await seedGuestCatalog(opened.storage, { itemId: "west", price: "0" });
  await seedGuestCatalog(opened.storage, { itemId: "paid9", price: "900" });
  await seedGuestCatalog(opened.storage, { itemId: "hat", price: "250" });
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
    start: (input = { contact }, door) => startGuestCheckout(runtime, input, headers, door),
  };
}

async function attempts(f) {
  const carts = (await f.storage[CHECKOUT_COLLECTION].query({ limit: 50 })).items;
  const all = carts.flatMap((item) => item.data.attempts ?? []);
  return { carts, all, orders: all.filter((attempt) => attempt.order) };
}

test("review token admission allows omitted and well-formed, refuses malformed before freeze", () => {
  assert.doesNotThrow(() => admitGuestCheckoutStartInput({ contact }));
  assert.doesNotThrow(() => admitGuestCheckoutStartInput({ contact, reviewToken: "review:0123abcd:2" }));
  assert.doesNotThrow(() => admitGuestCheckoutStartInput({ contact, addons: [], reviewToken: "review:deadbeef:1" }, true));
  assert.doesNotThrow(() => admitGuestCheckoutStartInput({ news: true, contact, reviewToken: "review:00000000:1" }));
  const malformed = ["", " ", "review:123", "review:ZZZZZZZZ:1", "review:12345678", "review:12345678:abc", "review:12345678:1:2", " review:0123abcd:1", "review:0123ABCD:1", "review:0123abcd:", 123, null, true, {}];
  for (const reviewToken of malformed) {
    assert.throws(
      () => admitGuestCheckoutStartInput({ contact, reviewToken }),
      (error) => error instanceof GuestCheckoutError && error.code === "INVALID_CART" && error.status === 400,
    );
    assert.throws(
      () => admitGuestCheckoutStartInput({ contact, reviewToken }, true),
      (error) => error instanceof GuestCheckoutError && error.code === "INVALID_CART",
    );
  }
  assert.doesNotThrow(() => admitGuestCheckoutStartInput({ contact, reviewToken: undefined }));
});

test("fingerprint matches fixed canonical vectors", () => {
  assert.equal(REVIEW_TOKEN_PATTERN.test("review:0123abcd:3"), true);
  assert.equal(REVIEW_TOKEN_PATTERN.test("review:0123abcd:0"), true);
  // v1|v-1|USD|east:2:0|west:1:0|0
  assert.equal(computeReviewedCartToken("v-1", [{ catalogItemId: "west", quantity: 1 }, { catalogItemId: "east", quantity: 2 }], ["0", "0"]), "review:9fd84ad5:2");
  // v1|null|USD|hat:2:250|500
  assert.equal(computeReviewedCartToken(null, [{ catalogItemId: "hat", quantity: 2 }], ["250"]), "review:4f0dddc2:1");
  // v1|v-1|USD|hat:1:unpriced|unpriced
  assert.equal(computeReviewedCartToken("v-1", [{ catalogItemId: "hat", quantity: 1 }], [undefined]), "review:958ce39a:1");
  // v1|v-1|USD|east:1:0|0
  assert.equal(computeReviewedCartToken("v-1", [{ catalogItemId: "east", quantity: 1 }], ["0"]), "review:1de41922:1");
  // v1|v-1|USD|west:1:0|0
  assert.equal(computeReviewedCartToken("v-1", [{ catalogItemId: "west", quantity: 1 }], ["0"]), "review:d45aabcc:1");
  // v1|v-A|USD|east:1:0|0
  assert.equal(computeReviewedCartToken("v-A", [{ catalogItemId: "east", quantity: 1 }], ["0"]), "review:30cd2ab2:1");
  // v1|v-B|USD|east:1:0|0
  assert.equal(computeReviewedCartToken("v-B", [{ catalogItemId: "east", quantity: 1 }], ["0"]), "review:ffc276ad:1");
  // v1|v-1|USD|a:1:20|b:1:10|30
  assert.equal(computeReviewedCartToken("v-1", [{ catalogItemId: "b", quantity: 1 }, { catalogItemId: "a", quantity: 1 }], ["10", "20"]), "review:e7ffba8f:2");
  assert.equal(computeReviewedCartToken("v-1", [{ catalogItemId: "a", quantity: 1 }, { catalogItemId: "b", quantity: 1 }], ["20", "10"]), "review:e7ffba8f:2");
  const mismatch = new GuestCheckoutError("REVIEWED_CART_MISMATCH");
  assert.equal(mismatch.status, 409);
  assert.equal(mismatch.message, REVIEWED_CART_MISMATCH_MESSAGE);
});

// Shipped start routes. door false is checkout/guest/start; door true is checkout/addons/start.
for (const [door, doorLabel] of [[false, GUEST_CHECKOUT_START_ROUTE], [true, CHECKOUT_ADDONS_ROUTE]]) {
  test(`matching token succeeds for paid and $0 checkout on ${doorLabel}`, async (t) => {
    const f = await setup(t);
    const paidSaved = await f.cart({ version: null, lines: [{ catalogItemId: "paid9", quantity: 1 }] });
    assert.equal(paidSaved.ok, true);
    const paidToken = tokenFor(paidSaved.cart.version, paidSaved.cart.lines);
    assert.equal(REVIEW_TOKEN_PATTERN.test(paidToken), true);
    const paid = await f.start({ contact, reviewToken: paidToken }, door);
    assert.equal(paid.ok, true, JSON.stringify(paid));
    assert.equal(paid.checkout.total.minor, "900");
    assert.equal(f.synth.counts().paymentCreates, 1);

    const g = await setup(t);
    const freeSaved = await g.cart({ version: null, lines: [{ catalogItemId: "east", quantity: 1 }] });
    const freeToken = tokenFor(freeSaved.cart.version, freeSaved.cart.lines);
    const free = await g.start({ contact, reviewToken: freeToken }, door);
    assert.equal(free.ok, true, JSON.stringify(free));
    assert.equal(free.checkout.total.minor, "0");
    assert.equal(free.checkout.order !== null, true);
    assert.equal(g.synth.counts().paymentCreates, 0);
    const seen = await attempts(g);
    assert.equal(seen.all.length, 1);
    assert.equal(seen.orders.length, 1);
  });

  test(`stale token after removing $9 item to $0 cart fails closed on ${doorLabel}`, async (t) => {
    const f = await setup(t);
    const saved = await f.cart({ version: null, lines: [{ catalogItemId: "paid9", quantity: 1 }, { catalogItemId: "east", quantity: 1 }] });
    assert.equal(saved.ok, true);
    const stale = tokenFor(saved.cart.version, saved.cart.lines);
    const updated = await f.cart({ version: saved.cart.version, lines: [{ catalogItemId: "east", quantity: 1 }] });
    assert.equal(updated.ok, true);
    const rejected = await f.start({ contact, reviewToken: stale }, door);
    assert.equal(rejected.ok, false);
    assert.equal(rejected.error.code, "REVIEWED_CART_MISMATCH");
    assert.equal(rejected.error.message, REVIEWED_CART_MISMATCH_MESSAGE);
    const seen = await attempts(f);
    assert.equal(seen.all.length, 0);
    assert.equal(seen.orders.length, 0);
    assert.equal(f.synth.counts().paymentCreates, 0);
    const reread = await f.cart();
    assert.deepEqual(reread.cart.lines, [{ catalogItemId: "east", quantity: 1 }]);
    const fresh = tokenFor(updated.cart.version, updated.cart.lines);
    const resumed = await f.start({ contact, reviewToken: fresh }, door);
    assert.equal(resumed.ok, true, JSON.stringify(resumed));
    assert.equal(resumed.checkout.total.minor, "0");
  });

  test(`stale token after $0 East to $0 West swap fails closed on ${doorLabel}`, async (t) => {
    const f = await setup(t);
    const saved = await f.cart({ version: null, lines: [{ catalogItemId: "east", quantity: 1 }] });
    assert.equal(saved.ok, true);
    const stale = tokenFor(saved.cart.version, saved.cart.lines);
    const updated = await f.cart({ version: saved.cart.version, lines: [{ catalogItemId: "west", quantity: 1 }] });
    assert.equal(updated.ok, true);
    const rejected = await f.start({ contact, reviewToken: stale }, door);
    assert.equal(rejected.ok, false);
    assert.equal(rejected.error.code, "REVIEWED_CART_MISMATCH");
    assert.equal(rejected.error.message, REVIEWED_CART_MISMATCH_MESSAGE);
    const seen = await attempts(f);
    assert.equal(seen.all.length, 0);
    assert.equal(seen.orders.length, 0);
    assert.equal(f.synth.counts().paymentCreates, 0);
    const fresh = tokenFor(updated.cart.version, updated.cart.lines);
    assert.notEqual(fresh, stale);
    const resumed = await f.start({ contact, reviewToken: fresh }, door);
    assert.equal(resumed.ok, true, JSON.stringify(resumed));
    assert.equal(resumed.checkout.total.minor, "0");
  });

  test(`omitted token keeps pre-upgrade storefront behavior on ${doorLabel}`, async (t) => {
    const f = await setup(t);
    assert.equal((await f.cart({ version: null, lines: [{ catalogItemId: "paid9", quantity: 1 }] })).ok, true);
    const started = await f.start({ contact }, door);
    assert.equal(started.ok, true, JSON.stringify(started));
    assert.equal(f.synth.counts().paymentCreates, 1);
    const g = await setup(t);
    assert.equal((await g.cart({ version: null, lines: [{ catalogItemId: "east", quantity: 1 }] })).ok, true);
    const free = await g.start({ contact }, door);
    assert.equal(free.ok, true, JSON.stringify(free));
    assert.equal(free.checkout.total.minor, "0");
    assert.equal(g.synth.counts().paymentCreates, 0);
  });

  test(`malformed token is rejected before freeze on ${doorLabel}`, async (t) => {
    for (const reviewToken of ["", " ", "review:123", "review:ZZZZZZZZ:1", 42, null]) {
      const f = await setup(t);
      const saved = await f.cart({ version: null, lines: [{ catalogItemId: "paid9", quantity: 1 }] });
      assert.equal(saved.ok, true);
      const rejected = await f.start({ contact, reviewToken }, door);
      assert.equal(rejected.ok, false);
      assert.equal(rejected.error.code, "INVALID_CART");
      const seen = await attempts(f);
      assert.equal(seen.all.length, 0);
      assert.equal(seen.orders.length, 0);
      assert.equal(f.synth.counts().paymentCreates, 0);
      const reread = await f.cart();
      assert.deepEqual(reread.cart.lines, [{ catalogItemId: "paid9", quantity: 1 }]);
    }
  });
}

test("addons door checks the fingerprint before add-on pricing", async (t) => {
  const f = await setup(t);
  const saved = await f.cart({ version: null, lines: [{ catalogItemId: "paid9", quantity: 1 }] });
  assert.equal(saved.ok, true);
  const matching = tokenFor(saved.cart.version, saved.cart.lines);
  const stale = matching === "review:00000000:1" ? "review:11111111:1" : "review:00000000:1";
  const addons = [{ from: "dinkus-coupons", lines: [{ item: "paid9", price: "900", qty: 1, off: "0" }] }];
  const rejected = await f.start({ contact, reviewToken: stale, addons }, true);
  assert.equal(rejected.ok, false);
  assert.equal(rejected.error.code, "REVIEWED_CART_MISMATCH");
  assert.equal(rejected.error.message, REVIEWED_CART_MISMATCH_MESSAGE);
  assert.equal(f.synth.counts().paymentCreates, 0);
  assert.equal((await attempts(f)).all.length, 0);
});

test("orchestrate freeze rejects a stale token before any payment session", async (t) => {
  const opened = openStore(":memory:");
  t.after(() => opened.db.close());
  const state = fixture(opened.store, false);
  const cart = [{ catalogItemId: "one", quantity: 1 }];
  // v1|null|USD|one:1:75|75
  const matching = "review:1e091282:1";
  const stale = "review:00000000:1";
  await assert.rejects(
    startCheckout(state.execution, "review-cart", withSyntheticCheckoutContact({ lines: cart }), undefined, false, undefined, undefined, stale),
    /Reviewed cart mismatch/,
  );
  assert.equal(state.sessions.size, 0);
  assert.equal((await state.execution.store.read("review-cart")) ?? null, null);
  const started = await startCheckout(state.execution, "review-cart", withSyntheticCheckoutContact({ lines: cart }), undefined, false, undefined, undefined, matching);
  assert.equal(started.phase, "paying");
  assert.equal(state.sessions.size, 1);
});
