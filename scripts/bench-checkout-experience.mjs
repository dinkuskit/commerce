#!/usr/bin/env node
/**
 * Deterministic virtual-clock checkout benchmark and correctness verifier
 * for @dinkuskit/commerce.
 *
 * Modes:
 *   node scripts/bench-checkout-experience.mjs [--baseline-bytes <n>]          # Emit METRIC lines + summary JSON
 *   node scripts/bench-checkout-experience.mjs --verify [--baseline-bytes <n>] # Run differential, post-#395 & randomized-schedule checks
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { performance } from "node:perf_hooks";
import {
  bindGuestCheckoutRuntime,
  cancelGuestCheckout,
  cartGuestCheckout,
  GUEST_CAPABILITY_HEADER,
  prepareGuestCheckout,
  startGuestCheckout,
  NATIVE_GUEST_CHECKOUT_STORAGE,
} from "../dist/features/checkout/index.js";
import {
  INTERNAL_TARGET_BYTES,
  REGISTRY_FILE_CEILING_BYTES,
  checkWorkerBundle,
  evaluateArtifactBudget,
  formatSignedDelta,
} from "./repo-contract.mjs";

const READ_MS = 4;
const WRITE_MS = 8;
const MAX_INFLIGHT_LIMIT = 6;
const WORKER_ARTIFACT = "dist/sandbox/plugin.mjs";
const PACKAGED_BACKEND_ARTIFACT = ".tmp/registry-bundle/extracted/backend.js";
const PACKAGED_MANIFEST_ARTIFACT = ".tmp/registry-bundle/extracted/manifest.json";
const FULL_SUPERSEDE_CAPABILITIES = {
  paymentsCancel: true,
  pinnedHolds: true,
  boundForms: true,
  acceptUi: true,
};

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

class VirtualClock {
  constructor(jitterSeed = null) {
    this.now = 0;
    this.inflight = 0;
    this.maxInflight = 0;
    this.queue = [];
    this.scheduled = false;
    this.prng = jitterSeed === null ? null : mulberry32(jitterSeed);
    this.reads = 0;
    this.writes = 0;
    this.phaseReads = new Map();
    this.duplicateReads = 0;
    this.writeLog = [];
    this.providerCalls = 0;
  }

  resetPhase() {
    this.phaseReads.clear();
  }

  recordRead(collection, key) {
    this.reads++;
    const fullKey = `${collection}:${key}`;
    const prev = this.phaseReads.get(fullKey) ?? 0;
    if (prev > 0) this.duplicateReads++;
    this.phaseReads.set(fullKey, prev + 1);
  }

  recordWrite(collection, key, op) {
    this.writes++;
    this.writeLog.push(`${op}:${collection}:${key}`);
    this.resetPhase();
  }

  schedule(kind, fn) {
    const baseCost = kind === "write" ? WRITE_MS : READ_MS;
    const cost = this.prng ? 1 + Math.floor(this.prng() * 9) : baseCost;
    this.inflight++;
    if (this.inflight > this.maxInflight) this.maxInflight = this.inflight;
    return new Promise((res, rej) => {
      this.queue.push({ finishAt: this.now + cost, res, rej, fn });
      this._arm();
    });
  }

  _arm() {
    if (this.scheduled) return;
    this.scheduled = true;
    setImmediate(() => {
      this.scheduled = false;
      if (!this.queue.length) return;
      let minAt = Infinity;
      for (const item of this.queue) {
        if (item.finishAt < minAt) minAt = item.finishAt;
      }
      this.now = minAt;
      const ready = [];
      const pending = [];
      for (const item of this.queue) {
        if (item.finishAt <= minAt) ready.push(item);
        else pending.push(item);
      }
      this.queue = pending;
      for (const item of ready) {
        this.inflight--;
        try {
          item.res(item.fn());
        } catch (err) {
          item.rej(err);
        }
      }
      if (this.queue.length) this._arm();
    });
  }
}

function makeInstrumentedCollection(name, clock, initialRecords = [], opts = {}) {
  const map = new Map();
  let rev = 1;
  for (const rec of initialRecords) {
    const id = rec.id ?? rec.recordId ?? rec.itemId;
    map.set(id, { revision: `r${rev++}`, value: structuredClone(rec.data ?? rec) });
  }
  const failOn = opts.failOn ?? new Set();

  return {
    _map: map,
    async get(id) {
      clock.recordRead(name, id);
      return clock.schedule("read", () => {
        if (failOn.has(`${name}:${id}`) || failOn.has(`${name}:*`)) {
          throw new Error(`injected-read-failure:${name}:${id}`);
        }
        const entry = map.get(id);
        return entry ? structuredClone(entry.value) : null;
      });
    },
    async getMany(ids) {
      const uniqueIds = [...new Set(ids)];
      clock.recordRead(name, `getMany:${uniqueIds.join(",")}`);
      return clock.schedule("read", () => {
        if (
          failOn.has(`${name}:*`) ||
          failOn.has(`${name}:getMany`) ||
          uniqueIds.some((id) => failOn.has(`${name}:${id}`))
        ) {
          throw new Error(`injected-batch-read-failure:${name}`);
        }
        const found = new Map();
        for (const id of uniqueIds) {
          const entry = map.get(id);
          if (entry) found.set(id, structuredClone(entry.value));
        }
        return found;
      });
    },
    async getVersioned(id) {
      clock.recordRead(name, id);
      return clock.schedule("read", () => {
        if (failOn.has(`${name}:${id}`) || failOn.has(`${name}:*`)) {
          throw new Error(`injected-read-failure:${name}:${id}`);
        }
        const entry = map.get(id);
        return entry ? { revision: entry.revision, value: structuredClone(entry.value) } : null;
      });
    },
    async compareAndSet(id, expectedRevision, value) {
      clock.recordWrite(name, id, "cas");
      return clock.schedule("write", () => {
        const entry = map.get(id);
        const currentRev = entry ? entry.revision : null;
        if (currentRev !== expectedRevision) return { applied: false };
        const nextRev = `r${rev++}`;
        map.set(id, { revision: nextRev, value: structuredClone(value) });
        return { applied: true, revision: nextRev };
      });
    },
    async compareAndDelete(id, expectedRevision) {
      clock.recordWrite(name, id, "del");
      return clock.schedule("write", () => {
        const entry = map.get(id);
        if (!entry || entry.revision !== expectedRevision) return { applied: false };
        map.delete(id);
        return { applied: true };
      });
    },
    async query(opts = {}) {
      clock.recordRead(name, `query:${JSON.stringify(opts.where ?? {})}`);
      return clock.schedule("read", () => {
        if (failOn.has(`${name}:*`)) {
          throw new Error(`injected-read-failure:${name}:query`);
        }
        const items = [...map.entries()]
          .filter(([, entry]) => {
            if (!opts.where) return true;
            return Object.entries(opts.where).every(([k, v]) => entry.value?.[k] === v);
          })
          .map(([id, entry]) => ({ id, data: structuredClone(entry.value) }));
        return { items: opts.limit ? items.slice(0, opts.limit) : items, hasMore: false };
      });
    },
    async put(id, value) {
      clock.recordWrite(name, id, "put");
      return clock.schedule("write", () => {
        map.set(id, { revision: `r${rev++}`, value: structuredClone(value) });
      });
    },
  };
}

const CONTACT = {
  email: "shopper@example.test",
  delivery: {
    name: "Ada Lovelace",
    line1: "100 Main St",
    city: "Asheville",
    region: "NC",
    postalCode: "28801",
    country: "US",
  },
  billing: {
    name: "Ada Lovelace",
    line1: "100 Main St",
    city: "Asheville",
    region: "NC",
    postalCode: "28801",
    country: "US",
  },
};

function buildWorld(lineCount, { jitterSeed = null, managed = false, withVariant = true, failOn = new Set(), failShipping = false, failContactReq = false, unpricedIndex = -1, draftIndex = -1, outOfStockIndex = -1, capabilities = null } = {}) {
  const clock = new VirtualClock(jitterSeed);
  const catalogItems = [];
  const prices = [];
  const manualAvail = [];
  const backorder = [];
  const cartLines = [];

  // Shared variant product: item-00 is default member/parent, item-01 is sibling member
  const useVariant = withVariant && lineCount >= 2;
  const variantProduct = {
    schema: "dinkuskit.commerce.product-variants/v1",
    productId: "item-00",
    revision: 1,
    defaultMemberId: "item-00",
    options: [{ optionId: "opt-size", label: "Size", values: [{ valueId: "v-s", label: "S" }, { valueId: "v-m", label: "M" }] }],
    members: [
      { catalogItemId: "item-00", fulfillment: "physical", selections: [{ optionId: "opt-size", valueId: "v-s" }] },
      { catalogItemId: "item-01", fulfillment: "physical", selections: [{ optionId: "opt-size", valueId: "v-m" }] },
    ],
  };

  for (let i = 0; i < lineCount; i++) {
    const id = `item-${String(i).padStart(2, "0")}`;
    const isVariantParent = useVariant && i === 0;
    const isVariantChild = useVariant && i === 1;
    const isDigital = i % 5 === 4;
    catalogItems.push({
      id,
      data: {
        recordKind: "catalog-item",
        itemId: id,
        name: isVariantParent ? "Field Shirt" : isVariantChild ? "Field Shirt M" : `Product ${i}`,
        ...(i === draftIndex ? { offSale: true } : {}),
        fulfillment: isDigital ? "digital" : "physical",
        ...(isVariantParent ? { variantProduct } : {}),
        ...(isVariantChild ? { variantProductId: "item-00", variantSelections: [{ optionId: "opt-size", valueId: "v-m" }] } : {}),
        stockManagement: managed
          ? { mode: "managed", status: "active", inventorySkuId: `sku-${id}` }
          : { mode: "unmanaged" },
      },
    });
    if (i !== unpricedIndex) {
      prices.push({
        id,
        data: {
          recordKind: "catalog-price",
          recordId: id,
          catalogItemId: id,
          regular: { currency: "USD", minor: String(1500 + i * 250) },
          ...(i % 3 === 0 ? { sale: { currency: "USD", minor: String(1200 + i * 250) } } : {}),
        },
      });
    }
    manualAvail.push({
      id,
      data: {
        recordKind: "catalog-manual-availability",
        recordId: id,
        catalogItemId: id,
        status: i === outOfStockIndex ? "out-of-stock" : "in-stock",
      },
    });
    cartLines.push({ catalogItemId: id, quantity: (i % 3) + 1 });
  }

  const storage = {
    [NATIVE_GUEST_CHECKOUT_STORAGE.carts]: makeInstrumentedCollection("checkoutCarts", clock, [], { failOn }),
    [NATIVE_GUEST_CHECKOUT_STORAGE.capabilities]: makeInstrumentedCollection("checkoutGuestCapabilities", clock, [], { failOn }),
    [NATIVE_GUEST_CHECKOUT_STORAGE.catalogItems]: makeInstrumentedCollection("catalogItems", clock, catalogItems, { failOn }),
    [NATIVE_GUEST_CHECKOUT_STORAGE.prices]: makeInstrumentedCollection("catalogPrices", clock, prices, { failOn }),
    [NATIVE_GUEST_CHECKOUT_STORAGE.backorderPolicies]: makeInstrumentedCollection("catalogBackorderPolicies", clock, backorder, { failOn }),
    [NATIVE_GUEST_CHECKOUT_STORAGE.manualAvailability]: makeInstrumentedCollection("catalogManualAvailability", clock, manualAvail, { failOn }),
    [NATIVE_GUEST_CHECKOUT_STORAGE.configurations]: makeInstrumentedCollection("storeInventoryConfigurations", clock, [{
      id: "config",
      data: {
        recordKind: "store-inventory-configuration",
        recordId: "config",
        configurationKey: "active",
        siteId: "site-bench",
        binding: { providerRef: "inventory-bench", poolId: "pool-bench", defaultFulfillmentLocationId: "loc-bench" },
        configuredAt: "2026-01-01",
        updatedAt: "2026-01-01",
      },
    }], { failOn }),
    [NATIVE_GUEST_CHECKOUT_STORAGE.settings]: makeInstrumentedCollection("storefrontAvailabilitySettings", clock, [], { failOn }),
    [NATIVE_GUEST_CHECKOUT_STORAGE.listing]: makeInstrumentedCollection("storefrontOutOfStockListing", clock, [], { failOn }),
    [NATIVE_GUEST_CHECKOUT_STORAGE.paymentAssociations]: makeInstrumentedCollection("checkoutPaymentAssociations", clock, [], { failOn }),
  };

  let nowSec = 1000;
  let attemptCounter = 1;
  let dynFailShipping = failShipping;
  let dynFailContactReq = failContactReq;
  const setFlags = (f) => {
    if ("failShipping" in f) dynFailShipping = f.failShipping;
    if ("failContactReq" in f) dynFailContactReq = f.failContactReq;
  };
  const sessions = new Map();
  const holds = new Map();
  let paymentLookups = 0;

  const payments = {
    pricingSchema: "dinkuskit.commerce.checkout-pricing/v1",
    async ensureSession(req) {
      let s = sessions.get(req.attemptId);
      if (!s) {
        s = {
          request: structuredClone(req),
          session: {
            sessionId: `cs_test_${req.attemptId}`,
            redirectUrl: `https://checkout.stripe.com/c/pay/cs_test_${req.attemptId}`,
            createdAt: nowSec,
            expiresAt: nowSec + 1800,
          },
        };
        sessions.set(req.attemptId, s);
      }
      return { outcome: "open", attemptId: req.attemptId, total: s.request.total, session: s.session };
    },
    async lookup(req) {
      paymentLookups++;
      const s = sessions.get(req.attemptId);
      return s
        ? { outcome: "open", attemptId: req.attemptId, total: s.request.total, session: s.session }
        : { outcome: "not-created", attemptId: req.attemptId };
    },
  };

  const inventory = {
    async reserve(req) {
      holds.set(req.operationId, structuredClone(req));
      return "reserved";
    },
    async release(req) {
      holds.delete(req.operationId);
      return "released";
    },
  };

  const shippingConfig = {
    configurationId: "ship-flat-us",
    revision: 1,
    mode: "flat",
    amount: { currency: "USD", minor: "700" },
    freeOver: { currency: "USD", minor: "15000" },
  };

  const runtime = bindGuestCheckoutRuntime(storage, NATIVE_GUEST_CHECKOUT_STORAGE, {
    constructorSiteUrl: "https://bench.example.test",
    siteUrl: "https://bench.example.test",
    host: {
      paymentBindingRef: "stripe-bench-binding",
      paymentMode: "test",
      ...(capabilities ? { capabilities } : {}),
      resolvePayments: async (ref) => (ref === "stripe-bench-binding" ? payments : null),
      resolveInventory: async () => inventory,
      resolveAvailabilityProvider: async () => {
        clock.providerCalls++;
        return {
          async readSkuStock(input) {
            clock.recordRead("inventoryProvider", input.skuId);
            return clock.schedule("read", () => {
              const stock = Object.fromEntries(
                ["onHand", "reserved", "outgoingTransferCommitted", "available", "expected", "inTransit"]
                  .map((k) => [k, { value: k === "available" || k === "onHand" ? "25" : "0", unit: "each" }]),
              );
              return {
                schema: "dinkuskit.inventory.sku-stock-read-result/v1",
                outcome: "found",
                ...input,
                stock,
                locations: [{ locationId: input.scope.locationId, name: "Main", stock }],
              };
            });
          },
        };
      },
      createAttemptId: () => `att-${String(attemptCounter++).padStart(4, "0")}`,
      now: () => nowSec,
      loadCheckoutContactRequirements: async () => {
        clock.recordRead("settings", "checkoutContactRequirements");
        return clock.schedule("read", () => {
          if (dynFailContactReq) throw new Error("contact-requirements-unavailable");
          return { requirePhoneNumber: false, shippingCountries: ["US"], revision: "1" };
        });
      },
      pricing: {
        paymentPricingSchema: "dinkuskit.commerce.checkout-pricing/v1",
        resolveShippingConfiguration: async () => {
          clock.recordRead("settings", "shippingConfiguration");
          return clock.schedule("read", () => {
            if (dynFailShipping) return null;
            return structuredClone(shippingConfig);
          });
        },
      },
    },
  });

  function buildAddons() {
    const sorted = [...cartLines].sort((a, b) => a.catalogItemId.localeCompare(b.catalogItemId));
    const priceOf = (id) => {
      const i = Number(id.slice(5));
      return String((i % 3 === 0 ? 1200 : 1500) + i * 250);
    };
    const coupon = {
      from: "dinkus-coupons",
      ref: "hold_bench_1",
      codes: ["SAVE10"],
      lines: sorted.map((l) => ({
        item: l.catalogItemId,
        price: priceOf(l.catalogItemId),
        qty: l.quantity,
        off: "100",
      })),
    };
    const tax = {
      from: "dinkus-tax",
      ref: "tax_bench_1",
      to: [CONTACT.delivery.line1, CONTACT.delivery.line2, CONTACT.delivery.city, CONTACT.delivery.region, CONTACT.delivery.postalCode, CONTACT.delivery.country].join("\n"),
      shipRate: "70000",
      lines: sorted.map((l) => ({
        item: l.catalogItemId,
        price: priceOf(l.catalogItemId),
        qty: l.quantity,
        off: "0",
        rate: "70000",
      })),
    };
    return [coupon, tax];
  }

  return { clock, storage, runtime, cartLines, sessions, buildAddons, setFlags, failOn, getPaymentLookups: () => paymentLookups };
}

async function runJourney(lineCount, withAddons, opts = {}) {
  const world = buildWorld(lineCount, opts);
  const { clock, runtime, cartLines } = world;

  // Setup: prepare capability & populate cart (excluded from review+start scalar)
  const prep = await prepareGuestCheckout(runtime, {});
  assert.equal(prep.ok, true, "prepare must succeed");
  const headers = { [GUEST_CAPABILITY_HEADER]: prep.capability.capability };
  const putRes = await cartGuestCheckout(runtime, { version: null, lines: cartLines }, headers);
  assert.equal(putRes.ok, true, `cart seed must succeed: ${JSON.stringify(putRes)}`);

  // Stage 1: Cart review read
  const reviewClockStart = clock.now;
  const reviewReadsStart = clock.reads;
  const reviewDupsStart = clock.duplicateReads;
  clock.maxInflight = 0;
  clock.resetPhase();
  const review = await cartGuestCheckout(runtime, {}, headers);
  assert.equal(review.ok, true, "cart review must succeed");
  assert.ok(review.reviewToken, "cart review must mint reviewToken");
  const reviewMs = clock.now - reviewClockStart;
  const reviewReads = clock.reads - reviewReadsStart;
  const reviewDups = clock.duplicateReads - reviewDupsStart;
  const reviewMaxInflight = clock.maxInflight;

  // Stage 2: Checkout start through verified payment handoff
  const startClockStart = clock.now;
  const startReadsStart = clock.reads;
  const startDupsStart = clock.duplicateReads;
  clock.maxInflight = 0;
  clock.resetPhase();
  const startInput = {
    contact: CONTACT,
    reviewToken: review.reviewToken,
    ...(withAddons ? { addons: world.buildAddons() } : {}),
  };
  const started = await startGuestCheckout(runtime, startInput, headers, withAddons);
  assert.equal(started.ok, true, `startCheckout must succeed: ${JSON.stringify(started)}`);
  assert.equal(started.checkout.state, "pending", `expected pending got ${JSON.stringify(started.checkout)}`);
  assert.ok(started.checkout.redirectUrl?.startsWith("https://checkout.stripe.com/"));
  const startMs = clock.now - startClockStart;
  const startReads = clock.reads - startReadsStart;
  const startDups = clock.duplicateReads - startDupsStart;
  const startMaxInflight = clock.maxInflight;

  const session = world.sessions.get(started.checkout.attemptId);
  return {
    reviewMs,
    startMs,
    totalMs: reviewMs + startMs,
    reads: reviewReads + startReads,
    duplicateReads: reviewDups + startDups,
    maxInflight: Math.max(reviewMaxInflight, startMaxInflight),
    reviewToken: review.reviewToken,
    totalMinor: session.request.total.minor,
    pricing: session.request.pricing,
  };
}

async function runVerification() {
  // 1. Differential & randomized-schedule equivalence across 1, 5, 20 lines (plain + addons)
  for (const [lines, withAddons, managed] of [
    [1, false, false],
    [1, true, false],
    [5, false, false],
    [5, true, false],
    [5, true, true],
    [20, false, false],
    [20, true, false],
  ]) {
    const det = await runJourney(lines, withAddons, { managed });
    assert.ok(det.maxInflight <= MAX_INFLIGHT_LIMIT, `maxInflight ${det.maxInflight} > ${MAX_INFLIGHT_LIMIT}`);
    for (let s = 1; s <= 15; s++) {
      const rnd = await runJourney(lines, withAddons, { managed, jitterSeed: s * 997 + lines });
      assert.ok(rnd.maxInflight <= MAX_INFLIGHT_LIMIT, `jitter maxInflight ${rnd.maxInflight} > ${MAX_INFLIGHT_LIMIT}`);
      assert.equal(rnd.reviewToken, det.reviewToken, `reviewToken mismatch lines=${lines} seed=${s}`);
      assert.equal(rnd.totalMinor, det.totalMinor, `totalMinor mismatch lines=${lines} seed=${s}`);
      assert.deepEqual(rnd.pricing, det.pricing, `pricing mismatch lines=${lines} seed=${s}`);
    }
  }

  // 2. Simultaneous error precedence invariance across randomized schedules (quote -> shipping -> contact; lowest-index line wins)
  const faultCases = [
    { name: "unpriced-and-shipping-fail", mutate: (w) => { w.storage[NATIVE_GUEST_CHECKOUT_STORAGE.prices]._map.delete("item-01"); w.setFlags({ failShipping: true, failContactReq: true }); }, expectedCode: "PRODUCT_UNAVAILABLE" },
    { name: "draft-only", mutate: (w) => { w.storage[NATIVE_GUEST_CHECKOUT_STORAGE.catalogItems]._map.get("item-00").value.offSale = true; }, expectedCode: "PRODUCT_UNAVAILABLE" },
    { name: "line-2-read-error-only", mutate: (w) => { w.failOn.add("catalogItems:item-02"); }, expectedCode: "UNAVAILABLE" },
    { name: "draft-line-0-beats-line-2-read-error", mutate: (w) => { w.storage[NATIVE_GUEST_CHECKOUT_STORAGE.catalogItems]._map.get("item-00").value.offSale = true; w.failOn.add("catalogItems:item-02"); }, expectedCode: "PRODUCT_UNAVAILABLE" },
    { name: "line-0-read-error-beats-draft-line-2", mutate: (w) => { w.failOn.add("catalogItems:item-00"); w.storage[NATIVE_GUEST_CHECKOUT_STORAGE.catalogItems]._map.get("item-02").value.offSale = true; }, expectedCode: "UNAVAILABLE" },
    { name: "oos-line-0-and-unpriced-line-3", mutate: (w) => { w.storage[NATIVE_GUEST_CHECKOUT_STORAGE.manualAvailability]._map.get("item-00").value.status = "out-of-stock"; w.storage[NATIVE_GUEST_CHECKOUT_STORAGE.prices]._map.delete("item-03"); }, expectedCode: "PRODUCT_UNAVAILABLE" },
    { name: "shipping-fail-and-contact-fail", mutate: (w) => { w.setFlags({ failShipping: true, failContactReq: true }); }, expectedCode: "UNAVAILABLE" },
    { name: "contact-fail-only", mutate: (w) => { w.setFlags({ failContactReq: true }); }, expectedCode: "UNAVAILABLE" },
  ];
  for (const fc of faultCases) {
    for (let s = 0; s < 10; s++) {
      const world = buildWorld(5, { jitterSeed: s === 0 ? null : s * 313 });
      const prep = await prepareGuestCheckout(world.runtime, {});
      assert.equal(prep.ok, true);
      const headers = { [GUEST_CAPABILITY_HEADER]: prep.capability.capability };
      const seeded = await cartGuestCheckout(world.runtime, { version: null, lines: world.cartLines }, headers);
      assert.equal(seeded.ok, true);
      fc.mutate(world);
      const started = await startGuestCheckout(world.runtime, { contact: CONTACT }, headers);
      assert.equal(started.ok, false, `${fc.name} must fail`);
      assert.equal(started.error.code, fc.expectedCode, `${fc.name} seed=${s} expected ${fc.expectedCode} got ${started.error.code}`);
    }
  }

  // 3. Batched getMany failure falls back to single reads with identical pricing and reviewToken
  {
    const batched = await runJourney(5, false);
    const fallback = await runJourney(5, false, {
      failOn: new Set(["catalogItems:getMany", "catalogPrices:getMany", "catalogManualAvailability:getMany"]),
    });
    assert.equal(fallback.reviewToken, batched.reviewToken, "getMany fallback must keep reviewToken");
    assert.equal(fallback.totalMinor, batched.totalMinor, "getMany fallback must keep totalMinor");
    assert.deepEqual(fallback.pricing, batched.pricing, "getMany fallback must keep pricing");
  }

  // 4. Stale reviewToken rejection
  {
    const world = buildWorld(3);
    const prep = await prepareGuestCheckout(world.runtime, {});
    const headers = { [GUEST_CAPABILITY_HEADER]: prep.capability.capability };
    await cartGuestCheckout(world.runtime, { version: null, lines: world.cartLines }, headers);
    const fakeToken = `review:${"0".repeat(64)}:3`;
    const bad = await startGuestCheckout(world.runtime, { contact: CONTACT, reviewToken: fakeToken }, headers);
    assert.equal(bad.ok, false);
    assert.equal(bad.error.code, "REVIEWED_CART_MISMATCH");
  }

  // 5. Warm-isolate price mutation isolation (zero cross-request cache bleed!)
  {
    const world = buildWorld(3);
    const prep = await prepareGuestCheckout(world.runtime, {});
    const headers = { [GUEST_CAPABILITY_HEADER]: prep.capability.capability };
    await cartGuestCheckout(world.runtime, { version: null, lines: world.cartLines }, headers);
    const r1 = await cartGuestCheckout(world.runtime, {}, headers);
    assert.equal(r1.ok, true);
    // Mutate item-01 price directly in backing store
    const pCol = world.storage[NATIVE_GUEST_CHECKOUT_STORAGE.prices];
    const entry = pCol._map.get("item-01");
    entry.value.regular.minor = "9999";
    const r2 = await cartGuestCheckout(world.runtime, {}, headers);
    assert.equal(r2.ok, true);
    assert.notEqual(r2.reviewToken, r1.reviewToken, "price mutation must invalidate reviewToken (no module-scope cache bleed)");
  }

  // 6. Racing concurrent starts -> 1 CAS winner, 1 session
  {
    const world = buildWorld(5, { jitterSeed: 42 });
    const prep = await prepareGuestCheckout(world.runtime, {});
    const headers = { [GUEST_CAPABILITY_HEADER]: prep.capability.capability };
    await cartGuestCheckout(world.runtime, { version: null, lines: world.cartLines }, headers);
    const [a, b, c] = await Promise.all([
      startGuestCheckout(world.runtime, { contact: CONTACT }, headers),
      startGuestCheckout(world.runtime, { contact: CONTACT }, headers),
      startGuestCheckout(world.runtime, { contact: CONTACT }, headers),
    ]);
    assert.equal(a.ok, true);
    assert.equal(b.ok, true);
    assert.equal(c.ok, true);
    assert.equal(world.sessions.size, 1, "racing starts must create exactly one provider session");
    assert.equal(a.checkout.attemptId, b.checkout.attemptId);
    assert.equal(b.checkout.attemptId, c.checkout.attemptId);
  }

  // 7. Post-#395 readOnly cart read and host-gated unlocked checkout cancel/supersede
  {
    // Legacy host keeps cancel closed
    const legacyWorld = buildWorld(2, { capabilities: null });
    const legacyPrep = await prepareGuestCheckout(legacyWorld.runtime, {});
    const legacyHeaders = { [GUEST_CAPABILITY_HEADER]: legacyPrep.capability.capability };
    const legacySeeded = await cartGuestCheckout(legacyWorld.runtime, { version: null, lines: legacyWorld.cartLines }, legacyHeaders);
    assert.equal(legacySeeded.ok, true);
    const legacyStarted = await startGuestCheckout(
      legacyWorld.runtime,
      { contact: CONTACT, reviewToken: legacySeeded.reviewToken },
      legacyHeaders,
    );
    assert.equal(legacyStarted.ok, true);
    const writesBeforeRo = legacyWorld.clock.writes;
    const lookupsBeforeRo = legacyWorld.getPaymentLookups();
    const legacyReadOnly = await cartGuestCheckout(legacyWorld.runtime, { readOnly: true }, legacyHeaders);
    assert.equal(legacyReadOnly.ok, true);
    assert.equal(legacyWorld.clock.writes, writesBeforeRo, "readOnly cart read must perform zero writes");
    assert.equal(legacyWorld.getPaymentLookups(), lookupsBeforeRo, "readOnly cart read must perform zero payment lookups");
    assert.deepEqual(legacyReadOnly.checkout.permittedActions, ["continue_payment"]);
    const legacyCancel = await cancelGuestCheckout(
      legacyWorld.runtime,
      {
        expectedAttemptId: legacyStarted.checkout.attemptId,
        expectedCartVersion: legacyReadOnly.cart.version,
        idempotencyKey: "bench-cancel-legacy-1",
      },
      legacyHeaders,
    );
    assert.equal(legacyCancel.ok, false);
    assert.equal(legacyCancel.error.code, "CHECKOUT_FROZEN");

    // Supersede-enabled host supports bound start, readOnly projection, idempotent cancel begin, and cart fencing
    const world = buildWorld(2, { capabilities: FULL_SUPERSEDE_CAPABILITIES });
    const prep = await prepareGuestCheckout(world.runtime, {});
    const headers = { [GUEST_CAPABILITY_HEADER]: prep.capability.capability };
    const seeded = await cartGuestCheckout(world.runtime, { version: null, lines: world.cartLines }, headers);
    assert.equal(seeded.ok, true);
    assert.equal(seeded.checkout.lifecyclePhase, "editable");
    assert.deepEqual(seeded.checkout.permittedActions, ["edit_cart", "start_checkout"]);
    assert.ok(seeded.checkout.liveEstimateTotal?.minor, "cart review must include liveEstimateTotal");
    const started = await startGuestCheckout(
      world.runtime,
      {
        contact: CONTACT,
        reviewToken: seeded.reviewToken,
        expectedAttemptId: null,
        expectedCartVersion: seeded.cart.version,
        idempotencyKey: "bench-start-bound-1",
      },
      headers,
      true,
    );
    assert.equal(started.ok, true, `bound start must succeed: ${JSON.stringify(started)}`);
    assert.deepEqual(started.checkout.permittedActions, ["continue_payment", "cancel_checkout"]);
    assert.equal(started.checkout.lifecyclePhase, "open");
    assert.ok(started.checkout.frozenTotal?.minor);

    const writesBeforeActiveRo = world.clock.writes;
    const lookupsBeforeActiveRo = world.getPaymentLookups();
    const activeRo = await cartGuestCheckout(world.runtime, { readOnly: true }, headers);
    assert.equal(activeRo.ok, true);
    assert.equal(world.clock.writes, writesBeforeActiveRo, "active readOnly cart read must perform zero writes");
    assert.equal(world.getPaymentLookups(), lookupsBeforeActiveRo, "active readOnly cart read must perform zero payment lookups");
    assert.deepEqual(activeRo.checkout.permittedActions, ["continue_payment", "cancel_checkout"]);

    const begun = await cancelGuestCheckout(
      world.runtime,
      {
        expectedAttemptId: started.checkout.attemptId,
        expectedCartVersion: activeRo.cart.version,
        idempotencyKey: "bench-cancel-supersede-1",
      },
      headers,
    );
    assert.equal(begun.ok, true, `cancel begin must succeed: ${JSON.stringify(begun)}`);
    assert.equal(begun.cancel.phase, "cancelling");
    assert.equal(begun.cancel.generation, 1);
    assert.equal(begun.checkout.lifecyclePhase, "cancelling");
    assert.deepEqual(begun.checkout.permittedActions, ["view_status"]);

    const writesBeforeReplay = world.clock.writes;
    const replay = await cancelGuestCheckout(
      world.runtime,
      {
        expectedAttemptId: started.checkout.attemptId,
        expectedCartVersion: begun.cancel.cartVersion,
        idempotencyKey: "bench-cancel-supersede-1",
      },
      headers,
    );
    assert.equal(replay.ok, true, `cancel idempotent replay must succeed: ${JSON.stringify(replay)}`);
    assert.equal(replay.cancel.generation, 1);
    assert.equal(world.clock.writes, writesBeforeReplay, "idempotent cancel replay must perform zero writes");

    const blockedCartEdit = await cartGuestCheckout(
      world.runtime,
      { version: begun.cancel.cartVersion, lines: world.cartLines.slice(0, 1) },
      headers,
    );
    assert.equal(blockedCartEdit.ok, false);
    assert.equal(blockedCartEdit.error.code, "CANCEL_IN_PROGRESS");
  }

  // 8. Reconciled artifact budget check: label dist/sandbox/plugin.mjs separately and enforce against packaged backend.js
  const artifacts = await measureArtifacts(baselineBytes);
  console.log([
    "BENCH_VERIFY=PASS",
    `worker_artifact=${artifacts.workerArtifact}`,
    `worker_bytes=${artifacts.workerBytes}`,
    `packaged_artifact=${artifacts.packagedArtifact}`,
    `backend_bytes=${artifacts.evaluation.bytes}`,
    ...(artifacts.evaluation.baselineBytes !== null
      ? [`baseline_backend_bytes=${artifacts.evaluation.baselineBytes}`, `delta_backend_bytes=${formatSignedDelta(artifacts.evaluation.deltaBytes)}`]
      : []),
    `internal_budget_bytes=${artifacts.evaluation.internalBudgetBytes}`,
    `internal_budget_remaining_bytes=${artifacts.evaluation.internalBudgetRemainingBytes}`,
    `registry_ceiling_bytes=${artifacts.evaluation.registryCeilingBytes}`,
    `registry_capacity_remaining_bytes=${artifacts.evaluation.registryCapacityRemainingBytes}`,
  ].join(" "));
}

async function measureArtifacts(baselineBytes) {
  const workerBuffer = await checkWorkerBundle(resolve(WORKER_ARTIFACT), REGISTRY_FILE_CEILING_BYTES);
  let backendBuffer;
  try {
    backendBuffer = await readFile(resolve(PACKAGED_BACKEND_ARTIFACT));
  } catch (error) {
    if (error && error.code === "ENOENT") {
      throw new Error(
        `Packaged backend.js missing at ${PACKAGED_BACKEND_ARTIFACT}; run "npm run build:sandbox" before running the checkout benchmark`,
      );
    }
    throw error;
  }
  let manifest = null;
  try {
    manifest = JSON.parse(await readFile(resolve(PACKAGED_MANIFEST_ARTIFACT), "utf8"));
  } catch (error) {
    if (!error || error.code !== "ENOENT") throw error;
  }
  const backendSha256 = createHash("sha256").update(backendBuffer).digest("hex");
  const evaluation = evaluateArtifactBudget({
    artifact: "backend.js",
    bytes: backendBuffer.byteLength,
    sha256: backendSha256,
    plugin: manifest?.id ?? null,
    release: manifest?.version ?? null,
    baselineBytes,
    targetBytes: INTERNAL_TARGET_BYTES,
    registryCeilingBytes: REGISTRY_FILE_CEILING_BYTES,
  });
  assert.equal(evaluation.ok, true, evaluation.errors.join("; "));
  return {
    workerArtifact: WORKER_ARTIFACT,
    workerBytes: workerBuffer.byteLength,
    packagedArtifact: PACKAGED_BACKEND_ARTIFACT,
    evaluation,
  };
}

function parseBaselineBytes(argv) {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--baseline-bytes") {
      const raw = argv[i + 1];
      if (!raw || !/^\d+$/.test(raw)) throw new Error(`Invalid --baseline-bytes value: ${raw}`);
      return Number(raw);
    }
  }
  if (process.env.COMMERCE_BUNDLE_BASELINE_BYTES) {
    const raw = process.env.COMMERCE_BUNDLE_BASELINE_BYTES.trim();
    if (!/^\d+$/.test(raw)) throw new Error(`Invalid COMMERCE_BUNDLE_BASELINE_BYTES value: ${raw}`);
    return Number(raw);
  }
  return null;
}

const baselineBytes = parseBaselineBytes(process.argv.slice(2));

async function runBenchmark() {
  const scenarios = [
    { lines: 1, weight: 0.3 },
    { lines: 5, weight: 0.5 },
    { lines: 20, weight: 0.2 },
  ];

  let weightedMs = 0;
  let totalReadsAll = 0;
  let totalDupsAll = 0;
  let worstInflight = 0;
  let fiveLinePlainReads = 0;
  let fiveLinePlainMs = 0;
  const breakdown = [];

  for (const { lines, weight } of scenarios) {
    const plain = await runJourney(lines, false);
    const withAddons = await runJourney(lines, true);
    const avgMs = (plain.totalMs + withAddons.totalMs) / 2;
    weightedMs += weight * avgMs;
    totalReadsAll += plain.reads + withAddons.reads;
    totalDupsAll += plain.duplicateReads + withAddons.duplicateReads;
    worstInflight = Math.max(worstInflight, plain.maxInflight, withAddons.maxInflight);
    if (lines === 5) {
      fiveLinePlainReads = plain.reads;
      fiveLinePlainMs = plain.totalMs;
    }
    breakdown.push({
      lines,
      plain_ms: plain.totalMs,
      plain_reads: plain.reads,
      plain_dups: plain.duplicateReads,
      addons_ms: withAddons.totalMs,
      addons_reads: withAddons.reads,
      addons_dups: withAddons.duplicateReads,
    });
  }

  assert.ok(worstInflight <= MAX_INFLIGHT_LIMIT, `Hard guard failed: max_inflight=${worstInflight} > ${MAX_INFLIGHT_LIMIT}`);

  // Wall-clock median over 25 runs of 5-line plain journey (monitor CPU overhead)
  const samples = [];
  for (let i = 0; i < 25; i++) {
    const t0 = performance.now();
    await runJourney(5, false);
    samples.push(performance.now() - t0);
  }
  samples.sort((a, b) => a - b);
  const wallMedianMs = samples[Math.floor(samples.length / 2)];
  const artifacts = await measureArtifacts(baselineBytes);

  console.log(`METRIC virtual_critical_path_ms=${weightedMs.toFixed(2)}`);
  console.log(`METRIC total_storage_reads=${totalReadsAll}`);
  console.log(`METRIC duplicate_storage_reads=${totalDupsAll}`);
  console.log(`METRIC five_line_reads=${fiveLinePlainReads}`);
  console.log(`METRIC five_line_vc_ms=${fiveLinePlainMs.toFixed(2)}`);
  console.log(`METRIC max_inflight=${worstInflight}`);
  console.log(`METRIC wall_median_ms=${wallMedianMs.toFixed(3)}`);
  console.log(`METRIC worker_artifact=${artifacts.workerArtifact}`);
  console.log(`METRIC worker_bytes=${artifacts.workerBytes}`);
  console.log(`METRIC packaged_artifact=${artifacts.packagedArtifact}`);
  console.log(`METRIC backend_bytes=${artifacts.evaluation.bytes}`);
  if (artifacts.evaluation.baselineBytes !== null) {
    console.log(`METRIC baseline_backend_bytes=${artifacts.evaluation.baselineBytes}`);
    console.log(`METRIC delta_backend_bytes=${formatSignedDelta(artifacts.evaluation.deltaBytes)}`);
  }
  console.log(`METRIC internal_budget_bytes=${artifacts.evaluation.internalBudgetBytes}`);
  console.log(`METRIC internal_budget_remaining_bytes=${artifacts.evaluation.internalBudgetRemainingBytes}`);
  console.log(`METRIC registry_ceiling_bytes=${artifacts.evaluation.registryCeilingBytes}`);
  console.log(`METRIC registry_capacity_remaining_bytes=${artifacts.evaluation.registryCapacityRemainingBytes}`);
  console.log(`BREAKDOWN ${JSON.stringify(breakdown)}`);
}

if (process.argv.includes("--verify")) {
  await runVerification();
} else {
  await runBenchmark();
}
