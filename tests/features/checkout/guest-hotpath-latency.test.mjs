import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { PluginRouteError, createSettingsAccess } from "emdash";
import { OptionsRepository } from "emdash/internal/plugins/host";
import { saveMerchantStoreSettings } from "../../../dist/features/store-settings/kernel/index.js";

import {
  CHECKOUT_COLLECTION,
  CHECKOUT_GUEST_CAPABILITY_COLLECTION,
  GUEST_CAPABILITY_HEADER,
  GUEST_CHECKOUT_CART_ROUTE,
  GUEST_CHECKOUT_PREPARE_ROUTE,
  GUEST_CHECKOUT_START_ROUTE,
  cartGuestCheckout,
  createCheckoutPaymentAssociationPort,
  prepareGuestCheckout,
  startGuestCheckout,
  statusGuestCheckout,
} from "../../../dist/features/checkout/index.js";
import { quoteCatalogBasket } from "../../../dist/features/storefront-availability/kernel/index.js";
import {
  addCatalogVariantOption,
  createCatalogItem,
  saveCatalogProductPrices,
} from "../../../dist/features/catalog/kernel/index.js";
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
import { syntheticDelivery } from "./fixture.mjs";

const billing = {
  name: "Bill Payer",
  line1: "9 Billing Way",
  city: "Billtown",
  postalCode: "10001",
  country: "US",
};
const contact = { email: "buyer@example.test", billing };

function countingProxy(target, prefix, counts) {
  return new Proxy(target, {
    get(obj, prop) {
      const value = Reflect.get(obj, prop, obj);
      if (typeof value !== "function") return value;
      return (...args) => {
        const key = `${prefix}.${String(prop)}`;
        counts[key] = (counts[key] ?? 0) + 1;
        return value.apply(obj, args);
      };
    },
  });
}

function memoryCollection() {
  const records = new Map();
  const revisions = new Map();
  return {
    async get(id) { return structuredClone(records.get(id) ?? null); },
    async getVersioned(id) {
      const value = await this.get(id);
      return value ? { value, revision: revisions.get(id) } : null;
    },
    async put(id, value) {
      for (const [key, other] of records) {
        for (const field of ["commandId", "skuKey"]) {
          if (key !== id && value?.[field] !== undefined && value[field] === other?.[field]) {
            throw new Error(`UNIQUE constraint failed: index 'uidx_plugin_dinkus-commerce_catalogItems_${field}'`);
          }
        }
      }
      records.set(id, structuredClone(value));
      revisions.set(id, crypto.randomUUID());
    },
    async delete(id) { records.delete(id); revisions.delete(id); },
    async query({ where = {} } = {}) {
      return {
        items: [...records]
          .filter(([, v]) => Object.entries(where).every(([k, x]) => v[k] === x))
          .map(([id, data]) => ({ id, data: structuredClone(data) })),
        hasMore: false,
      };
    },
    async compareAndSet(id, revision, value) {
      if ((revisions.get(id) ?? null) !== revision) return { applied: false };
      await this.put(id, value);
      return { applied: true, revision: revisions.get(id) };
    },
    async compareAndDelete(id, revision) {
      if (revisions.get(id) !== revision) return { applied: false };
      await this.delete(id);
      return { applied: true };
    },
  };
}

async function setupCountingFixture(t, { managed = false, hostOverrides = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "guest-hotpath-"));
  const dbPath = join(dir, "commerce.sqlite");
  initializeGuestCheckoutDatabase(dbPath);
  const opened = openGuestCollections(dbPath);
  t.after(async () => {
    await opened.db.destroy();
    rmSync(dir, { recursive: true, force: true });
  });
  await seedGuestCatalog(opened.storage, { itemId: "hat", price: "250", managed });
  await seedGuestCatalog(opened.storage, { itemId: "mug", price: "900", managed });

  const counts = {};
  const reset = () => { for (const k of Object.keys(counts)) delete counts[k]; };
  const total = () => Object.values(counts).reduce((a, b) => a + b, 0);
  const synth = syntheticCheckoutHost({ managed, host: hostOverrides });
  const runtime = {
    carts: countingProxy(opened.storage[CHECKOUT_COLLECTION], "carts", counts),
    capabilities: countingProxy(opened.storage[CHECKOUT_GUEST_CAPABILITY_COLLECTION], "caps", counts),
    paymentAssociations: createCheckoutPaymentAssociationPort(
      countingProxy(opened.storage.checkoutPaymentAssociations, "assoc", counts),
    ),
    catalog: {
      catalog: countingProxy(opened.storage.catalogItems, "catalog", counts),
      prices: countingProxy(opened.storage.catalogPrices, "prices", counts),
      backorderPolicies: countingProxy(opened.storage.catalogBackorderPolicies, "backorder", counts),
      configurations: countingProxy(opened.storage.storeInventoryConfigurations, "configs", counts),
      settings: countingProxy(opened.storage.storefrontAvailabilitySettings, "settings", counts),
      listing: countingProxy(opened.storage.storefrontOutOfStockListing, "listing", counts),
      manualAvailability: countingProxy(opened.storage.catalogManualAvailability, "manual", counts),
    },
    constructorSiteUrl: TRUSTED_SITE,
    host: synth.host,
  };
  return { opened, synth, runtime, counts, reset, total };
}

test("guest checkout hot path stays within tightened storage round-trip budgets end to end", async (t) => {
  const f = await setupCountingFixture(t, { managed: false });

  f.reset();
  const prepared = await prepareGuestCheckout(f.runtime);
  assert.equal(prepared.ok, true);
  assert.equal(f.counts["caps.compareAndSet"], 1);
  assert.equal(f.total(), 1);
  const headers = { [GUEST_CAPABILITY_HEADER]: prepared.capability.capability };

  // Cart write commits via CAS and re-reads to observe any concurrent checkout started after commit.
  f.reset();
  const wrote = await cartGuestCheckout(
    f.runtime,
    { version: null, lines: [{ catalogItemId: "hat", quantity: 1 }, { catalogItemId: "mug", quantity: 2 }], key: "k-1" },
    headers,
  );
  assert.equal(wrote.ok, true);
  assert.equal(typeof wrote.cart.version, "string");
  assert.equal(f.counts["carts.getVersioned"], 2);
  assert.equal(f.counts["carts.compareAndSet"], 1);
  assert.equal(f.total(), 10);

  // Idempotent key replay skips both compareAndSet and a second getVersioned.
  f.reset();
  const replay = await cartGuestCheckout(
    f.runtime,
    { version: null, lines: [{ catalogItemId: "hat", quantity: 1 }, { catalogItemId: "mug", quantity: 2 }], key: "k-1" },
    headers,
  );
  assert.equal(replay.ok, true);
  assert.deepEqual(replay.cart, wrote.cart);
  assert.equal(f.counts["carts.getVersioned"], 1);
  assert.equal(f.counts["carts.compareAndSet"] ?? 0, 0);

  // Pre-checkout cart read does 1 getVersioned instead of 2.
  f.reset();
  const readPre = await cartGuestCheckout(f.runtime, {}, headers);
  assert.equal(readPre.ok, true);
  assert.equal(readPre.reviewToken, wrote.reviewToken);
  assert.equal(f.counts["carts.getVersioned"], 1);
  assert.equal(f.total(), 8);

  // Unmanaged startCheckout claims directly (0 assoc.get) and commits paying+session in 1 drive CAS.
  f.reset();
  const started = await startGuestCheckout(
    f.runtime,
    { contact, reviewToken: readPre.reviewToken },
    headers,
  );
  assert.equal(started.ok, true, JSON.stringify(started));
  assert.equal(started.checkout.state, "pending");
  assert.equal(started.checkout.total.minor, "2050");
  assert.equal(f.counts["assoc.get"] ?? 0, 0);
  assert.equal(f.counts["assoc.compareAndSet"], 1);
  assert.equal(f.counts["carts.compareAndSet"], 2);
  assert.equal(f.counts["carts.getVersioned"], 3);
  assert.equal(f.total(), 13);

  // Open status poll seeds drive with the initial read (2 getVersioned total: initial + unchanged check).
  f.reset();
  const openStatus = await statusGuestCheckout(f.runtime, {}, headers);
  assert.equal(openStatus.ok, true);
  assert.equal(openStatus.checkout.state, "pending");
  assert.equal(f.counts["carts.getVersioned"], 2);
  assert.equal(f.total(), 3);

  // Settling paid through status uses 1 getVersioned + 1 compareAndSet.
  f.synth.setPayment("paid");
  f.reset();
  const paidStatus = await statusGuestCheckout(f.runtime, {}, headers);
  assert.equal(paidStatus.ok, true);
  assert.equal(paidStatus.checkout.state, "paid");
  assert.equal(f.counts["carts.getVersioned"], 1);
  assert.equal(f.counts["carts.compareAndSet"], 1);
  assert.equal(f.total(), 3);

  // Paid cart read does 1 getVersioned (no redundant reconcile/post-read fetches).
  f.reset();
  const paidCart = await cartGuestCheckout(f.runtime, {}, headers);
  assert.equal(paidCart.ok, true);
  assert.equal(paidCart.checkout.state, "paid");
  assert.deepEqual(paidCart.cart.lines, []);
  assert.equal(f.counts["carts.getVersioned"], 1);
  assert.equal(f.total(), 2);
});

test("variant cart write deduplicates shared parent catalog reads across option lookup and basket quote", async (t) => {
  const f = await setupCountingFixture(t, { managed: false });
  const rawCatalog = memoryCollection();
  const rawPrices = memoryCollection();
  const rawAvailability = memoryCollection();
  const writes = { catalog: rawCatalog, prices: rawPrices, availability: rawAvailability, claims: memoryCollection() };
  await createCatalogItem(rawCatalog, { commandId: "tee", name: "Tee", sku: "TEE-S", fulfillment: "digital" }, { createId: () => "tee-s" });
  await addCatalogVariantOption(writes, {
    productId: "tee-s",
    optionId: "size",
    optionLabel: "Size",
    values: [
      { valueId: "s", label: "Small", member: { catalogItemId: "tee-s", fulfillment: "digital" } },
      { valueId: "m", label: "Medium", member: { commandId: "tee-m", name: "Tee", sku: "TEE-M", fulfillment: "digital" } },
      { valueId: "l", label: "Large", member: { commandId: "tee-l", name: "Tee", sku: "TEE-L", fulfillment: "digital" } },
    ],
  }, {
    createId: (() => {
      const ids = ["tee-m", "tee-l"];
      return () => ids.shift();
    })(),
  });
  for (const id of ["tee-s", "tee-m", "tee-l"]) {
    await saveCatalogProductPrices(writes, { catalogItemId: id, regular: "20", sale: "", stockStatus: "in-stock", expectedRevision: null });
  }

  const catalogReads = new Map();
  const countedCatalog = {
    async get(id) {
      catalogReads.set(id, (catalogReads.get(id) ?? 0) + 1);
      return rawCatalog.get(id);
    },
  };
  const runtime = {
    ...f.runtime,
    catalog: { ...f.runtime.catalog, catalog: countedCatalog, prices: rawPrices, manualAvailability: rawAvailability },
  };
  const prepared = await prepareGuestCheckout(runtime);
  const headers = { [GUEST_CAPABILITY_HEADER]: prepared.capability.capability };

  const wrote = await cartGuestCheckout(runtime, {
    version: null,
    lines: [
      { productId: "tee-s", options: { Size: "Small" }, quantity: 1 },
      { productId: "tee-s", options: { Size: "Medium" }, quantity: 2 },
      { productId: "tee-s", options: { Size: "Large" }, quantity: 1 },
    ],
  }, headers);
  assert.equal(wrote.ok, true, JSON.stringify(wrote));
  assert.equal(wrote.cart.lines.length, 3);
  // Parent product "tee-s" is read once across all 3 variant option resolutions + quoteCatalogBasket.
  assert.equal(catalogReads.get("tee-s"), 1);
  assert.equal(catalogReads.get("tee-m"), 1);
  assert.equal(catalogReads.get("tee-l"), 1);
});

test("unmanaged payment failure on initial start still commits paying phase once and recovers cleanly", async (t) => {
  const f = await setupCountingFixture(t, { managed: false });
  const prepared = await prepareGuestCheckout(f.runtime);
  const headers = { [GUEST_CAPABILITY_HEADER]: prepared.capability.capability };
  const wrote = await cartGuestCheckout(f.runtime, { version: null, lines: [{ catalogItemId: "hat", quantity: 1 }] }, headers);
  assert.equal(wrote.ok, true);

  let ensureCalls = 0;
  const baseResolve = f.synth.host.resolvePayments;
  f.runtime.host = {
    ...f.synth.host,
    resolvePayments: async (ref) => {
      const port = await baseResolve(ref);
      return {
        ...port,
        async ensureSession(req) {
          ensureCalls += 1;
          if (ensureCalls === 1) return { outcome: "unknown" };
          return port.ensureSession(req);
        },
      };
    },
  };

  const first = await startGuestCheckout(f.runtime, { contact }, headers);
  assert.equal(first.ok, true);
  assert.equal(first.checkout.state, "recoverable-failure");
  assert.equal(first.checkout.unavailable?.code, "PAYMENTS_UNAVAILABLE");
  assert.equal(ensureCalls, 1, "unknown outcome must not re-invoke ensureSession in the same call");

  const storedAfterFailure = (await f.opened.storage[CHECKOUT_COLLECTION].query()).items[0].data;
  assert.equal(storedAfterFailure.attempts[0].phase, "paying");

  // Retry resumes the exact same attempt and opens the payment session.
  const recovered = await startGuestCheckout(f.runtime, { contact }, headers);
  assert.equal(recovered.ok, true);
  assert.equal(recovered.checkout.attemptId, first.checkout.attemptId);
  assert.equal(recovered.checkout.state, "pending");
  assert.equal(typeof recovered.checkout.redirectUrl, "string");
  assert.equal(ensureCalls, 2);
});

test("unmanaged expired-unpaid checkout releases in a single CAS write", async (t) => {
  const f = await setupCountingFixture(t, { managed: false });
  const prepared = await prepareGuestCheckout(f.runtime);
  const headers = { [GUEST_CAPABILITY_HEADER]: prepared.capability.capability };
  await cartGuestCheckout(f.runtime, { version: null, lines: [{ catalogItemId: "hat", quantity: 1 }] }, headers);
  const started = await startGuestCheckout(f.runtime, { contact }, headers);
  assert.equal(started.ok, true);

  f.synth.setPayment("expired-unpaid");
  f.reset();
  const released = await statusGuestCheckout(f.runtime, {}, headers);
  assert.equal(released.ok, true);
  assert.equal(released.checkout.state, "released-retry");
  assert.equal(released.checkout.retryAfter, started.checkout.attemptId);
  assert.equal(f.counts["carts.compareAndSet"], 1);
  assert.equal(f.counts["carts.getVersioned"], 1);
});

test("managed quoteCatalogBasket deduplicates backorder policy reads and provider resolution", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "managed-quote-"));
  const dbPath = join(dir, "commerce.sqlite");
  initializeGuestCheckoutDatabase(dbPath);
  const opened = openGuestCollections(dbPath);
  t.after(async () => {
    await opened.db.destroy();
    rmSync(dir, { recursive: true, force: true });
  });
  for (const id of ["m1", "m2", "m3", "m4"]) {
    await seedGuestCatalog(opened.storage, { itemId: id, price: "500", managed: true });
  }
  const synth = syntheticCheckoutHost({ managed: true });
  const counts = {};
  let providerResolves = 0;
  const storage = {
    catalog: countingProxy(opened.storage.catalogItems, "catalog", counts),
    prices: countingProxy(opened.storage.catalogPrices, "prices", counts),
    backorderPolicies: countingProxy(opened.storage.catalogBackorderPolicies, "backorder", counts),
    configurations: countingProxy(opened.storage.storeInventoryConfigurations, "configs", counts),
    settings: countingProxy(opened.storage.storefrontAvailabilitySettings, "settings", counts),
    listing: countingProxy(opened.storage.storefrontOutOfStockListing, "listing", counts),
    manualAvailability: countingProxy(opened.storage.catalogManualAvailability, "manual", counts),
  };

  // Empty basket short-circuits with zero storage reads.
  const empty = await quoteCatalogBasket(storage, [], {
    resolveProvider: async (...args) => { providerResolves += 1; return synth.host.resolveAvailabilityProvider(...args); },
  });
  assert.deepEqual(empty, { ok: true, lines: [] });
  assert.equal(Object.keys(counts).length, 0);
  assert.equal(providerResolves, 0);

  const quoted = await quoteCatalogBasket(storage, ["m1", "m2", "m3", "m4"], {
    resolveProvider: async (...args) => { providerResolves += 1; return synth.host.resolveAvailabilityProvider(...args); },
  });
  assert.equal(quoted.ok, true);
  assert.equal(quoted.lines.length, 4);
  assert.equal(counts["backorder.get"], 4, "each managed item reads its backorder policy once, not twice");
  assert.equal(counts["configs.query"], 1);
  assert.equal(counts["settings.get"], 1);
  assert.equal(providerResolves, 1, "provider is resolved once per basket, not once per line");
});

test("payment association claim uses 1 CAS on fresh attempt and resolves races via fallback get", async () => {
  const counts = {};
  const col = countingProxy(memoryCollection(), "assoc", counts);
  const port = createCheckoutPaymentAssociationPort(col);
  const first = {
    recordKind: "checkout-payment-association",
    attemptId: "att-1",
    cartId: "cart-1",
    bindingRef: "bind-1",
  };

  assert.equal(await port.claim(first), true);
  assert.equal(counts["assoc.compareAndSet"], 1);
  assert.equal(counts["assoc.get"] ?? 0, 0);

  // Duplicate same-owner claim succeeds via fallback get.
  assert.equal(await port.claim(first), true);
  assert.equal(counts["assoc.get"], 1);

  // Conflicting foreign claim is refused.
  assert.equal(await port.claim({ ...first, cartId: "other-cart" }), false);
  assert.equal(counts["assoc.get"], 2);
});

test("guest checkout start returns deterministic field-level contact validation messages with zero side effects", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "guest-validation-"));
  const dbPath = join(dir, "commerce.sqlite");
  initializeGuestCheckoutDatabase(dbPath);
  const opened = openGuestCollections(dbPath);
  t.after(async () => {
    await opened.db.destroy();
    rmSync(dir, { recursive: true, force: true });
  });
  await seedGuestCatalog(opened.storage, { itemId: "hat", price: "250", managed: false });
  const item = await opened.storage.catalogItems.get("hat");
  await opened.storage.catalogItems.put("hat", { ...item, fulfillment: "physical" });

  await opened.db.schema
    .createTable("options")
    .addColumn("name", "text", (c) => c.primaryKey())
    .addColumn("value", "text", (c) => c.notNull())
    .addColumn("revision", "text", (c) => c.notNull())
    .execute();
  const settings = createSettingsAccess(new OptionsRepository(opened.db), "dinkus-commerce", {});
  await saveMerchantStoreSettings(settings, {
    expectedRevision: null,
    storeCountry: "US",
    shippingCountries: ["US"],
    requirePhoneNumber: true,
  });
  const synth = syntheticCheckoutHost({ managed: false });
  const routes = injectedPluginRoutes(synth.host).routes;
  const prepared = await prepareGuest(routes[GUEST_CHECKOUT_PREPARE_ROUTE], opened.storage, { settings });
  const token = prepared.capability.capability;
  await invokeGuest(
    routes[GUEST_CHECKOUT_CART_ROUTE],
    opened.storage,
    { version: null, lines: [{ catalogItemId: "hat", quantity: 1 }] },
    { capability: token, route: GUEST_CHECKOUT_CART_ROUTE, settings },
  );

  const cases = [
    ["missing email", { email: "", phone: "555-0100", delivery: syntheticDelivery, billing }, "Checkout email is required"],
    ["malformed email", { email: "bad@", phone: "555-0100", delivery: syntheticDelivery, billing }, "Checkout email is invalid"],
    ["unknown contact field", { email: "buyer@example.test", extra: "nope", phone: "555-0100", delivery: syntheticDelivery, billing }, "Checkout contact is invalid"],
    ["missing required phone", { email: "buyer@example.test", delivery: syntheticDelivery, billing }, "Checkout phone number is required"],
    ["missing delivery address", { email: "buyer@example.test", phone: "555-0100", billing }, "Delivery address is required"],
    ["unsupported shipping country", { email: "buyer@example.test", phone: "555-0100", delivery: { ...syntheticDelivery, country: "CA" }, billing }, "The store does not ship to this country"],
    ["invalid US delivery region", { email: "buyer@example.test", phone: "555-0100", delivery: { ...syntheticDelivery, region: "XX" }, billing }, "Delivery address is invalid"],
    ["missing billing address", { email: "buyer@example.test", phone: "555-0100", delivery: syntheticDelivery }, "Billing address is missing or invalid"],
  ];

  for (const [label, badContact, expectedMessage] of cases) {
    await assert.rejects(
      () => invokeGuest(
        routes[GUEST_CHECKOUT_START_ROUTE],
        opened.storage,
        { contact: badContact },
        { capability: token, settings },
      ),
      (error) => {
        assert.ok(error instanceof PluginRouteError, label);
        assert.equal(error.code, "INVALID_CART", label);
        assert.equal(error.status, 400, label);
        assert.equal(error.message, expectedMessage, label);
        assert.equal(error.message.includes("buyer@example.test"), false, `${label} must not leak PII`);
        return true;
      },
    );
  }
  assert.equal(synth.counts().paymentCreates, 0);
  assert.deepEqual((await opened.storage[CHECKOUT_COLLECTION].query()).items.flatMap((i) => i.data.attempts), []);
});
