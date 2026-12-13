import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { PluginRouteError } from "emdash";

import {
  CHECKOUT_COLLECTION,
  CHECKOUT_GUEST_CAPABILITY_COLLECTION,
  CHECKOUT_PRICING_SCHEMA,
  GUEST_CAPABILITY_HEADER,
  GuestCheckoutError,
  CHECKOUT_ADDONS_ROUTE,
  GUEST_CHECKOUT_CART_ROUTE,
  GUEST_CHECKOUT_PREPARE_ROUTE,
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
  injectedPluginRoutes,
  invokeGuest,
  openGuestCollections,
  prepareGuest,
  seedGuestCatalog,
  syntheticCheckoutHost,
} from "./guest-dispatch.mjs";
import { fixture, openStore, withSyntheticCheckoutContact } from "./fixture.mjs";

const contact = { email: "review-fixture@example.test", billing: { name: "Bill Payer", line1: "9 Billing Way", city: "Billtown", postalCode: "00009", country: "US" } };
const UNIT = { east: "0", west: "0", paid9: "900", hat: "250" };
const REVIEWED_CART_MISMATCH_MESSAGE = "Your cart changed. Review your cart and try checkout again.";
const HEX_A = "a".repeat(64);
const HEX_B = "b".repeat(64);
const HEX_ZERO = "0".repeat(64);
const HEX_ONE = "1".repeat(64);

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

test("review token admission allows omitted and well-formed SHA-256 tokens, refuses malformed before freeze", () => {
  assert.doesNotThrow(() => admitGuestCheckoutStartInput({ contact }));
  assert.doesNotThrow(() => admitGuestCheckoutStartInput({ contact, reviewToken: `review:${HEX_A}:2` }));
  assert.doesNotThrow(() => admitGuestCheckoutStartInput({ contact, addons: [], reviewToken: `review:${HEX_B}:1` }, true));
  assert.doesNotThrow(() => admitGuestCheckoutStartInput({ news: true, contact, reviewToken: `review:${HEX_ZERO}:1` }));
  const malformed = [
    "",
    " ",
    "review:123",
    "review:0123abcd:2",
    `review:${"a".repeat(63)}:1`,
    `review:${"a".repeat(65)}:1`,
    `review:${"Z".repeat(64)}:1`,
    `review:${"A".repeat(64)}:1`,
    `review:${HEX_A}`,
    `review:${HEX_A}:abc`,
    `review:${HEX_A}:1:2`,
    ` review:${HEX_A}:1`,
    `review:${HEX_A}:`,
    123,
    null,
    true,
    {},
  ];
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

test("SHA-256 fingerprint matches fixed canonical vectors and deterministic code-unit sort", async () => {
  assert.equal(REVIEW_TOKEN_PATTERN.test(`review:${HEX_A}:3`), true);
  assert.equal(REVIEW_TOKEN_PATTERN.test(`review:${HEX_ZERO}:0`), true);
  assert.equal(REVIEW_TOKEN_PATTERN.test("review:0123abcd:3"), false);

  // Shared cross-repo vector: v2|1|USD|a:2:0|b:1:900|900
  const sharedVector = "review:55d663d8d6c631b95a6a7570060a5bbf95aabcb356c76a8ca815e0960931d308:2";
  assert.equal(
    await computeReviewedCartToken(1, [{ catalogItemId: "b", quantity: 1 }, { catalogItemId: "a", quantity: 2 }], ["900", "0"]),
    sharedVector,
  );
  assert.equal(
    await computeReviewedCartToken("1", [{ catalogItemId: "a", quantity: 2 }, { catalogItemId: "b", quantity: 1 }], ["0", "900"]),
    sharedVector,
  );

  // Code-unit sort: "B" (0x42) < "a" (0x61), unlike localeCompare where "a" < "B".
  // v2|v-1|USD|B:1:20|a:1:10|30
  const codeUnitVector = "review:b47fd94327562dc739ee046fb19fd589d4f20c7374bc8114542976f4375d90d4:2";
  assert.equal(
    await computeReviewedCartToken("v-1", [{ catalogItemId: "a", quantity: 1 }, { catalogItemId: "B", quantity: 1 }], ["10", "20"]),
    codeUnitVector,
  );
  assert.equal(
    await computeReviewedCartToken("v-1", [{ catalogItemId: "B", quantity: 1 }, { catalogItemId: "a", quantity: 1 }], ["20", "10"]),
    codeUnitVector,
  );

  // v2|v-1|USD|east:2:0|west:1:0|0
  assert.equal(
    await computeReviewedCartToken("v-1", [{ catalogItemId: "west", quantity: 1 }, { catalogItemId: "east", quantity: 2 }], ["0", "0"]),
    "review:aeb957e85c1dc853272cbb88a642ee92b43d2f6ef1c59353cf67f7550ca0b791:2",
  );
  // v2|null|USD|hat:2:250|500
  assert.equal(
    await computeReviewedCartToken(null, [{ catalogItemId: "hat", quantity: 2 }], ["250"]),
    "review:0aa1ed8d14b26a4c886f59452d94c6a17c35d668e98c1745d813f9bba8d7ff4d:1",
  );
  // v2|v-1|USD|hat:1:unpriced|unpriced
  assert.equal(
    await computeReviewedCartToken("v-1", [{ catalogItemId: "hat", quantity: 1 }], [undefined]),
    "review:55b6f9226a23127cbe21af5f4ec264bf55c6306b153fb719eda16466f420ad76:1",
  );
  // v2|v-1|USD|east:1:0|0
  assert.equal(
    await computeReviewedCartToken("v-1", [{ catalogItemId: "east", quantity: 1 }], ["0"]),
    "review:df9cbf47a59185fea6b2d8a21f330662e293310812147a623c26a444ff48400c:1",
  );
  // v2|v-1|USD|west:1:0|0
  assert.equal(
    await computeReviewedCartToken("v-1", [{ catalogItemId: "west", quantity: 1 }], ["0"]),
    "review:e65e1d2d1403d8ace22013ad39ba87dde9c7f5fe63099dacff533d6122bd878a:1",
  );
  // v2|v-A|USD|east:1:0|0
  assert.equal(
    await computeReviewedCartToken("v-A", [{ catalogItemId: "east", quantity: 1 }], ["0"]),
    "review:10db6dfffdf88b026ddd47581a174059f45666cf3690d08845f88cf4dd31f1cb:1",
  );
  // v2|v-B|USD|east:1:0|0
  assert.equal(
    await computeReviewedCartToken("v-B", [{ catalogItemId: "east", quantity: 1 }], ["0"]),
    "review:60e6e51c64ba4d2d524ab646038cbe1e3eeda534f9b9c31c00af238cb17e782d:1",
  );
  // v2|v-1|USD|a:1:20|b:1:10|30
  assert.equal(
    await computeReviewedCartToken("v-1", [{ catalogItemId: "b", quantity: 1 }, { catalogItemId: "a", quantity: 1 }], ["10", "20"]),
    "review:dec9a917d51cbf858333815dedadefdf85941dc11f9f51b02d49d787e28ea29f:2",
  );
  assert.equal(
    await computeReviewedCartToken("v-1", [{ catalogItemId: "a", quantity: 1 }, { catalogItemId: "b", quantity: 1 }], ["20", "10"]),
    "review:dec9a917d51cbf858333815dedadefdf85941dc11f9f51b02d49d787e28ea29f:2",
  );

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
    const paidToken = await tokenFor(paidSaved.cart.version, paidSaved.cart.lines);
    assert.equal(REVIEW_TOKEN_PATTERN.test(paidToken), true);
    const paid = await f.start({ contact, reviewToken: paidToken }, door);
    assert.equal(paid.ok, true, JSON.stringify(paid));
    assert.equal(paid.checkout.total.minor, "900");
    assert.equal(f.synth.counts().paymentCreates, 1);

    const g = await setup(t);
    const freeSaved = await g.cart({ version: null, lines: [{ catalogItemId: "east", quantity: 1 }] });
    const freeToken = await tokenFor(freeSaved.cart.version, freeSaved.cart.lines);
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
    const stale = await tokenFor(saved.cart.version, saved.cart.lines);
    const updated = await f.cart({ version: saved.cart.version, lines: [{ catalogItemId: "east", quantity: 1 }] });
    assert.equal(updated.ok, true);
    const rejected = await f.start({ contact, reviewToken: stale }, door);
    assert.equal(rejected.ok, false);
    assert.equal(rejected.error.code, "REVIEWED_CART_MISMATCH");
    assert.equal(rejected.error.message, REVIEWED_CART_MISMATCH_MESSAGE);
    assert.equal(new GuestCheckoutError(rejected.error.code).status, 409);
    const seen = await attempts(f);
    assert.equal(seen.all.length, 0);
    assert.equal(seen.orders.length, 0);
    assert.equal(f.synth.counts().paymentCreates, 0);
    const reread = await f.cart();
    assert.deepEqual(reread.cart.lines, [{ catalogItemId: "east", quantity: 1 }]);
    const fresh = await tokenFor(updated.cart.version, updated.cart.lines);
    const resumed = await f.start({ contact, reviewToken: fresh }, door);
    assert.equal(resumed.ok, true, JSON.stringify(resumed));
    assert.equal(resumed.checkout.total.minor, "0");
  });

  test(`stale token after $0 East to $0 West swap fails closed on ${doorLabel}`, async (t) => {
    const f = await setup(t);
    const saved = await f.cart({ version: null, lines: [{ catalogItemId: "east", quantity: 1 }] });
    assert.equal(saved.ok, true);
    const stale = await tokenFor(saved.cart.version, saved.cart.lines);
    const updated = await f.cart({ version: saved.cart.version, lines: [{ catalogItemId: "west", quantity: 1 }] });
    assert.equal(updated.ok, true);
    const rejected = await f.start({ contact, reviewToken: stale }, door);
    assert.equal(rejected.ok, false);
    assert.equal(rejected.error.code, "REVIEWED_CART_MISMATCH");
    assert.equal(rejected.error.message, REVIEWED_CART_MISMATCH_MESSAGE);
    assert.equal(new GuestCheckoutError(rejected.error.code).status, 409);
    const seen = await attempts(f);
    assert.equal(seen.all.length, 0);
    assert.equal(seen.orders.length, 0);
    assert.equal(f.synth.counts().paymentCreates, 0);
    const fresh = await tokenFor(updated.cart.version, updated.cart.lines);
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
    for (const reviewToken of ["", " ", "review:123", "review:0123abcd:1", `review:${"Z".repeat(64)}:1`, 42, null]) {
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

test("native checkout/guest/start route rejects stale reviewToken with HTTP 409 REVIEWED_CART_MISMATCH then succeeds on refresh", async (t) => {
  const f = await setup(t);
  const plugin = injectedPluginRoutes(f.synth.host);
  const prepared = await prepareGuest(plugin.routes[GUEST_CHECKOUT_PREPARE_ROUTE], f.storage);
  const capability = prepared.capability.capability;
  const saved = await invokeGuest(
    plugin.routes[GUEST_CHECKOUT_CART_ROUTE],
    f.storage,
    { version: null, lines: [{ catalogItemId: "paid9", quantity: 1 }, { catalogItemId: "east", quantity: 1 }] },
    { capability, route: GUEST_CHECKOUT_CART_ROUTE },
  );
  const stale = await tokenFor(saved.cart.version, saved.cart.lines);
  const updated = await invokeGuest(
    plugin.routes[GUEST_CHECKOUT_CART_ROUTE],
    f.storage,
    { version: saved.cart.version, lines: [{ catalogItemId: "east", quantity: 1 }] },
    { capability, route: GUEST_CHECKOUT_CART_ROUTE },
  );
  await assert.rejects(
    invokeGuest(
      plugin.routes[GUEST_CHECKOUT_START_ROUTE],
      f.storage,
      { contact, reviewToken: stale },
      { capability, route: GUEST_CHECKOUT_START_ROUTE },
    ),
    (error) => error instanceof PluginRouteError
      && error.status === 409
      && error.code === "REVIEWED_CART_MISMATCH"
      && error.message === REVIEWED_CART_MISMATCH_MESSAGE,
  );
  const seen = await attempts(f);
  assert.equal(seen.all.length, 0);
  assert.equal(seen.orders.length, 0);
  assert.equal(f.synth.counts().paymentCreates, 0);

  const fresh = await tokenFor(updated.cart.version, updated.cart.lines);
  const started = await invokeGuest(
    plugin.routes[GUEST_CHECKOUT_START_ROUTE],
    f.storage,
    { contact, reviewToken: fresh },
    { capability, route: GUEST_CHECKOUT_START_ROUTE },
  );
  assert.equal(started.ok, true);
  assert.equal(started.checkout.total.minor, "0");
  assert.equal((await attempts(f)).orders.length, 1);
});

test("addons door checks the fingerprint before add-on pricing", async (t) => {
  const f = await setup(t);
  const saved = await f.cart({ version: null, lines: [{ catalogItemId: "paid9", quantity: 1 }] });
  assert.equal(saved.ok, true);
  const matching = await tokenFor(saved.cart.version, saved.cart.lines);
  const stale = matching === `review:${HEX_ZERO}:1` ? `review:${HEX_ONE}:1` : `review:${HEX_ZERO}:1`;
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
  // v2|null|USD|one:1:75|75
  const matching = "review:f116a27c6a0a0fae3533d7eedbe0bab2fcebf297a62ced6e9b6067b0e962cd75:1";
  const stale = `review:${HEX_ZERO}:1`;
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

const physicalContact = {
  ...contact,
  delivery: { name: "Ship Receiver", line1: "1 Main St", city: "Shiptown", region: "CA", postalCode: "90001", country: "US" },
};

async function setupPriced(t, initialShipping) {
  const f = await setup(t);
  // Mark "paid9" as physical so shipping applies; "hat" stays digital from seedGuestCatalog.
  const paidItem = await f.storage.catalogItems.get("paid9");
  await f.storage.catalogItems.put("paid9", { ...paidItem, fulfillment: "physical" });
  let shipping = initialShipping;
  let shippingReads = 0;
  const baseResolvePayments = f.synth.host.resolvePayments;
  f.runtime.host = {
    ...f.synth.host,
    resolvePayments: async (ref) => {
      const port = await baseResolvePayments(ref);
      return port ? { ...port, pricingSchema: CHECKOUT_PRICING_SCHEMA } : null;
    },
  };
  f.runtime.pricing = {
    paymentPricingSchema: CHECKOUT_PRICING_SCHEMA,
    resolveShippingConfiguration: async () => {
      shippingReads += 1;
      return shipping ? structuredClone(shipping) : null;
    },
  };
  return {
    ...f,
    setShipping: (next) => { shipping = next; },
    shippingReads: () => shippingReads,
    resetShippingReads: () => { shippingReads = 0; },
  };
}

test("computeReviewedCartToken hashes shipping policy fields deterministically and rejects policy drift", async () => {
  const lines = [{ catalogItemId: "paid9", quantity: 1 }];
  const prices = ["900"];
  const flat5 = { configurationId: "ship-1", revision: 1, mode: "flat", amount: { currency: "USD", minor: "500" } };
  const flat15 = { ...flat5, amount: { currency: "USD", minor: "1500" } };
  const freeImplicit = { configurationId: "ship-1", revision: 1, mode: "free" };
  const freeExplicit = { ...freeImplicit, amount: { currency: "USD", minor: "0" } };
  const flatZero = { configurationId: "ship-1", revision: 1, mode: "flat", amount: { currency: "USD", minor: "0" } };
  const freeOver50 = { ...flat5, freeOver: { currency: "USD", minor: "5000" } };
  const freeOver100 = { ...flat5, freeOver: { currency: "USD", minor: "10000" } };
  const rev2 = { ...flat5, revision: 2 };
  const otherId = { ...flat5, configurationId: "ship-2" };

  const withoutShip = await computeReviewedCartToken("v-1", lines, prices);
  const withFlat5 = await computeReviewedCartToken("v-1", lines, prices, flat5);
  assert.equal(REVIEW_TOKEN_PATTERN.test(withFlat5), true);
  assert.notEqual(withFlat5, withoutShip);
  assert.equal(await computeReviewedCartToken("v-1", lines, prices, freeImplicit), await computeReviewedCartToken("v-1", lines, prices, freeExplicit));
  assert.notEqual(await computeReviewedCartToken("v-1", lines, prices, freeImplicit), await computeReviewedCartToken("v-1", lines, prices, flatZero));
  assert.notEqual(withFlat5, await computeReviewedCartToken("v-1", lines, prices, flat15));
  assert.notEqual(withFlat5, await computeReviewedCartToken("v-1", lines, prices, freeImplicit));
  assert.notEqual(withFlat5, await computeReviewedCartToken("v-1", lines, prices, freeOver50));
  assert.notEqual(await computeReviewedCartToken("v-1", lines, prices, freeOver50), await computeReviewedCartToken("v-1", lines, prices, freeOver100));
  assert.notEqual(withFlat5, await computeReviewedCartToken("v-1", lines, prices, rev2));
  assert.notEqual(withFlat5, await computeReviewedCartToken("v-1", lines, prices, otherId));
});

for (const [door, doorLabel] of [[false, GUEST_CHECKOUT_START_ROUTE], [true, CHECKOUT_ADDONS_ROUTE]]) {
  test(`unchanged shipping config: cart reviewToken matches and freezes verified shipping on ${doorLabel}`, async (t) => {
    const shipping = { configurationId: "ship-1", revision: 1, mode: "flat", amount: { currency: "USD", minor: "500" } };
    const f = await setupPriced(t, shipping);
    const saved = await f.cart({ version: null, lines: [{ catalogItemId: "paid9", quantity: 1 }] });
    assert.equal(saved.ok, true);
    assert.equal(REVIEW_TOKEN_PATTERN.test(saved.reviewToken), true);
    const expected = await computeReviewedCartToken(saved.cart.version, saved.cart.lines, ["900"], shipping);
    assert.equal(saved.reviewToken, expected);
    const reread = await f.cart();
    assert.equal(reread.reviewToken, saved.reviewToken);

    // Verify start reads shipping once and freezes that exact verified snapshot (no TOCTOU double-read).
    f.resetShippingReads();
    const baseResolve = f.runtime.pricing.resolveShippingConfiguration;
    let calls = 0;
    f.runtime.pricing.resolveShippingConfiguration = async () => {
      calls += 1;
      return calls === 1 ? baseResolve() : { ...shipping, revision: 9, amount: { currency: "USD", minor: "9900" } };
    };
    const started = await f.start({ contact: physicalContact, reviewToken: saved.reviewToken }, door);
    assert.equal(started.ok, true, JSON.stringify(started));
    assert.equal(calls, 1);
    assert.equal(started.checkout.pricing.shipping.charge.minor, "500");
    assert.equal(started.checkout.total.minor, "1400");
    assert.equal(f.synth.counts().paymentCreates, 1);
  });

  test(`shipping fee, mode, freeOver, or revision change between review and start fails closed with 0 Payments calls on ${doorLabel}`, async (t) => {
    const cases = [
      [
        "flat shipping raised $5 -> $15",
        { configurationId: "ship-1", revision: 1, mode: "flat", amount: { currency: "USD", minor: "500" } },
        { configurationId: "ship-1", revision: 1, mode: "flat", amount: { currency: "USD", minor: "1500" } },
        "2400",
      ],
      [
        "shipping mode changed free -> flat $5",
        { configurationId: "ship-1", revision: 1, mode: "free" },
        { configurationId: "ship-1", revision: 1, mode: "flat", amount: { currency: "USD", minor: "500" } },
        "1400",
      ],
      [
        "freeOver threshold raised $5 -> $50",
        { configurationId: "ship-1", revision: 1, mode: "flat", amount: { currency: "USD", minor: "500" }, freeOver: { currency: "USD", minor: "500" } },
        { configurationId: "ship-1", revision: 1, mode: "flat", amount: { currency: "USD", minor: "500" }, freeOver: { currency: "USD", minor: "5000" } },
        "1400",
      ],
      [
        "shipping revision bumped 1 -> 2",
        { configurationId: "ship-1", revision: 1, mode: "flat", amount: { currency: "USD", minor: "500" } },
        { configurationId: "ship-1", revision: 2, mode: "flat", amount: { currency: "USD", minor: "500" } },
        "1400",
      ],
    ];
    for (const [label, before, after, expectedTotal] of cases) {
      const f = await setupPriced(t, before);
      const saved = await f.cart({ version: null, lines: [{ catalogItemId: "paid9", quantity: 1 }] });
      assert.equal(saved.ok, true, label);
      const staleToken = saved.reviewToken;
      assert.equal(REVIEW_TOKEN_PATTERN.test(staleToken), true, label);

      f.setShipping(after);
      const rejected = await f.start({ contact: physicalContact, reviewToken: staleToken }, door);
      assert.equal(rejected.ok, false, label);
      assert.equal(rejected.error.code, "REVIEWED_CART_MISMATCH", label);
      assert.equal(rejected.error.message, REVIEWED_CART_MISMATCH_MESSAGE, label);
      assert.equal(new GuestCheckoutError(rejected.error.code).status, 409, label);
      assert.equal(f.synth.counts().paymentCreates, 0, label);
      assert.equal((await attempts(f)).all.length, 0, label);

      // Re-reading the cart mints a fresh token for the updated shipping policy and start succeeds.
      const refreshed = await f.cart();
      assert.equal(refreshed.ok, true, label);
      assert.notEqual(refreshed.reviewToken, staleToken, label);
      const resumed = await f.start({ contact: physicalContact, reviewToken: refreshed.reviewToken }, door);
      assert.equal(resumed.ok, true, `${label}: ${JSON.stringify(resumed)}`);
      assert.equal(resumed.checkout.total.minor, expectedTotal, label);
      assert.equal(f.synth.counts().paymentCreates, 1, label);
    }
  });
}

test("pre-upgrade v2 reviewToken without shipping fails closed cleanly on physical cart with pricing configured", async (t) => {
  const shipping = { configurationId: "ship-1", revision: 1, mode: "flat", amount: { currency: "USD", minor: "500" } };
  const f = await setupPriced(t, shipping);
  const saved = await f.cart({ version: null, lines: [{ catalogItemId: "paid9", quantity: 1 }] });
  assert.equal(saved.ok, true);
  // Pre-upgrade v2 token omits shipping.
  const legacyV2Token = await computeReviewedCartToken(saved.cart.version, saved.cart.lines, ["900"]);
  assert.notEqual(legacyV2Token, saved.reviewToken);
  const rejected = await f.start({ contact: physicalContact, reviewToken: legacyV2Token });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.error.code, "REVIEWED_CART_MISMATCH");
  assert.equal(rejected.error.message, REVIEWED_CART_MISMATCH_MESSAGE);
  assert.equal(f.synth.counts().paymentCreates, 0);
  assert.equal((await attempts(f)).all.length, 0);

  const resumed = await f.start({ contact: physicalContact, reviewToken: saved.reviewToken });
  assert.equal(resumed.ok, true, JSON.stringify(resumed));
  assert.equal(resumed.checkout.total.minor, "1400");
  assert.equal(f.synth.counts().paymentCreates, 1);
});

test("digital-only cart skips shipping config and does not fail when store shipping fee changes", async (t) => {
  const f = await setupPriced(t, { configurationId: "ship-1", revision: 1, mode: "flat", amount: { currency: "USD", minor: "500" } });
  const saved = await f.cart({ version: null, lines: [{ catalogItemId: "hat", quantity: 1 }] });
  assert.equal(saved.ok, true);
  assert.equal(REVIEW_TOKEN_PATTERN.test(saved.reviewToken), true);
  assert.equal(f.shippingReads(), 0);

  // Merchant raises flat shipping and even removes shipping config; digital-only checkout never reads it.
  f.setShipping({ configurationId: "ship-1", revision: 2, mode: "flat", amount: { currency: "USD", minor: "1500" } });
  const started = await f.start({ contact, reviewToken: saved.reviewToken });
  assert.equal(started.ok, true, JSON.stringify(started));
  assert.equal(f.shippingReads(), 0);
  assert.equal(started.checkout.pricing.shipping.mode, "free");
  assert.equal(started.checkout.pricing.shipping.charge.minor, "0");
  assert.equal(started.checkout.total.minor, "250");
  assert.equal(f.synth.counts().paymentCreates, 1);
});

test("missing shipping config on a physical cart omits cart reviewToken and refuses start before Payments", async (t) => {
  const f = await setupPriced(t, null);
  const saved = await f.cart({ version: null, lines: [{ catalogItemId: "paid9", quantity: 1 }] });
  assert.equal(saved.ok, true);
  assert.equal(saved.reviewToken, undefined);
  const fakeToken = `review:${HEX_A}:1`;
  const rejected = await f.start({ contact: physicalContact, reviewToken: fakeToken });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.error.code, "UNAVAILABLE");
  assert.equal(f.synth.counts().paymentCreates, 0);
  assert.equal((await attempts(f)).all.length, 0);
});
