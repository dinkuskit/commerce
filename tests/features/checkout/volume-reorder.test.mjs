import assert from "node:assert/strict";
import test from "node:test";
import { buildReorderCart, CHECKOUT_PRICING_SCHEMA, resolveVolumePrice, startCheckout } from "../../../dist/index.js";
import { fixture, openStore, withSyntheticCheckoutContact } from "./fixture.mjs";

const usd = minor => ({ currency: "USD", minor: String(minor) });
const tier = (minQuantity, price) => ({ minQuantity, unitPrice: usd(price) });
const schedule = {
  minimumUnitPrice: usd(30),
  tiers: Object.freeze([tier(1000, 30), tier(25, 60), tier(5, 70), tier(500, 40), tier(100, 50)]),
};
const prior = (catalogItemId, quantity, price) => ({ catalogItemId, quantity, unitPrice: usd(price) });

function setup(t, managed = false) {
  const { db, store } = openStore(":memory:");
  t.after(() => db.close());
  const state = fixture(store, managed);
  state.execution.pricing = {
    volumePricing: new Map([["one", schedule]]),
    resolveShippingConfiguration: async () => ({ configurationId: "shipping", revision: 1, mode: "free" }),
    paymentPricingSchema: CHECKOUT_PRICING_SCHEMA,
  };
  state.execution.payments.pricingSchema = CHECKOUT_PRICING_SCHEMA;
  return state;
}

test("all-unit breaks are inclusive, order independent and never raise a lower sale price", () => {
  for (const [quantity, expected, threshold] of [
    [1, 75, null], [4, 75, null], [5, 70, 5], [24, 70, 5], [25, 60, 25], [99, 60, 25],
    [100, 50, 100], [499, 50, 100], [500, 40, 500], [999, 40, 500], [1000, 30, 1000], [1001, 30, 1000],
  ]) {
    const result = resolveVolumePrice(usd(75), quantity, schedule);
    assert.deepEqual(result.unitPrice, usd(expected));
    assert.equal(result.minQuantity, threshold);
    assert.deepEqual(resolveVolumePrice(usd(75), quantity, { ...schedule, tiers: schedule.tiers.toReversed() }), result);
  }
  assert.deepEqual(resolveVolumePrice(usd(45), 100, schedule).unitPrice, usd(45));
});

test("invalid money, floors, quantities and ambiguous or unsafe breaks fail even before the first break", () => {
  for (const q of [0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, "5"]) {
    assert.throws(() => resolveVolumePrice(usd(75), q, schedule));
    assert.throws(() => resolveVolumePrice(usd(75), 1, { ...schedule, tiers: [tier(q, 60)] }));
  }
  for (const tiers of [[tier(5, 60), tier(5, 50)], [tier(25, 65), tier(5, 60)], [tier(1000, 29)]]) {
    assert.throws(() => resolveVolumePrice(usd(75), 1, { ...schedule, tiers }));
  }
  for (const money of [usd(-1), usd("0.1"), usd("01"), usd("9007199254740992"), { currency: "EUR", minor: "10" }]) {
    assert.throws(() => resolveVolumePrice(usd(75), 1, { ...schedule, minimumUnitPrice: money }));
  }
  assert.throws(() => resolveVolumePrice(usd(29), 1000, schedule), /floor/);
});

test("reorder merges quantities before pricing, reports both changes and strips historical data", async t => {
  const { execution, sessions, holds } = setup(t);
  execution.catalog.manualAvailability.records.set("two", {
    recordKind: "catalog-manual-availability", recordId: "two", catalogItemId: "two", status: "out-of-stock",
  });
  const order = { lines: [
    { ...prior("one", 20, 60), name: "Old", options: "Old selection" },
    prior("two", 1, 90), prior("gone", 1, 10), prior("one", 5, 75),
  ], attributes: { source: "old" } };
  const { cart, diffs } = await buildReorderCart(execution, order, "v2");
  assert.deepEqual(cart, { version: "v2", lines: [{ catalogItemId: "one", quantity: 25 }] });
  assert.deepEqual(diffs.map(d => [d.catalogItemId, d.currentUnitPrice?.minor, d.priceChanged, d.outOfStock, d.status]), [
    ["one", "60", false, false, "in-stock"], ["two", "100", true, true, "out-of-stock"],
    ["gone", undefined, null, false, "missing"], ["one", "60", true, false, "in-stock"],
  ]);
  assert.equal(sessions.size + holds.size, 0);
  const attempt = await startCheckout(execution, "repeat", withSyntheticCheckoutContact(cart.lines));
  assert.deepEqual(attempt.payment.lines[0].unitPrice, diffs[0].currentUnitPrice);
  assert.deepEqual(attempt.payment.total, usd(1500));
  assert.equal(sessions.size, 1);
});

test("managed demand includes shared SKUs, and a provider outage is distinct from sold out", async t => {
  const { execution } = setup(t, true);
  const order = [prior("one", 5, 70), prior("two", 6, 100)];
  assert.equal((await buildReorderCart(execution, order, null)).cart.lines.length, 2);
  execution.catalog.catalog.records.get("two").stockManagement.inventorySkuId = "sku-one";
  const short = await buildReorderCart(execution, order, null);
  assert.equal(short.cart, null);
  assert.ok(short.diffs.every(diff => diff.outOfStock));
  execution.availability.resolveProvider = async () => null;
  const offline = await buildReorderCart(execution, order, null);
  assert.equal(offline.cart, null);
  assert.ok(offline.diffs.every(diff => !diff.outOfStock && diff.status === "availability-unavailable"));
});

test("rejects bad prior lines and quantities that overflow when combined", async t => {
  const { execution } = setup(t);
  for (const lines of [[], [prior("", 1, 60)], [prior("one", 1, -1)], [prior("one", 0, 60)],
    [prior("one", Number.MAX_SAFE_INTEGER, 60), prior("one", 1, 60)], Array(101).fill(prior("one", 1, 60))]) {
    await assert.rejects(buildReorderCart(execution, lines, null));
  }
});

test("aggregate discounts can reach the exact floor but one extra cent prevents reservation and payment", async t => {
  const { execution, sessions, counts } = setup(t, true);
  const input = off => withSyntheticCheckoutContact({
    lines: [{ catalogItemId: "one", quantity: 2 }, { catalogItemId: "one", quantity: 3 }],
    addons: ["100", off].map((amount, i) => ({
      from: "discount-" + i, lines: [{ item: "one", price: "70", qty: 5, off: amount }],
    })),
  });
  await assert.rejects(startCheckout(execution, "floor", input("101")), /floor/);
  assert.equal(counts().reserveCalls, 0);
  assert.equal(sessions.size, 0);
  assert.equal(await execution.store.read("floor"), null);
  const attempt = await startCheckout(execution, "floor", input("100"));
  assert.deepEqual(attempt.payment.pricing.netMerchandise, usd(150));
  assert.equal(counts().reserveCalls, 1);
  assert.equal(sessions.size, 1);
});
