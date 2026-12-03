import assert from "node:assert/strict";
import test from "node:test";
import { PluginRouteError } from "emdash";

import {
  CatalogError,
  StorefrontAvailabilityError,
  STOREFRONT_AVAILABILITY_RESULT_SCHEMA,
  loadCatalogItemBackorderPolicy,
  loadOutOfStockListing,
  resolveManagedStorefrontAvailability,
  resolveStorefrontAvailability,
  setManageStock,
  setCatalogItemBackorders,
  setOutOfStockListing,
  setStorefrontAvailabilityPolicy,
} from "../../../dist/index.js";
import registryPlugin from "../../../dist/sandbox/plugin.mjs";

class MemoryCollection {
  constructor(records = []) {
    this.records = new Map(records.map((record) => [record.recordId ?? record.itemId, structuredClone(record)]));
    this.puts = [];
    this.gets = [];
    this.queries = [];
  }

  async get(id) {
    this.gets.push(id);
    const record = this.records.get(id);
    return record === undefined ? null : structuredClone(record);
  }

  async put(id, record) {
    this.records.set(id, structuredClone(record));
    this.puts.push({ id, record: structuredClone(record) });
  }

  async query(options = {}) {
    this.queries.push(structuredClone(options));
    const records = [...this.records.entries()].filter(([, record]) =>
      Object.entries(options.where ?? {}).every(([field, value]) => record[field] === value),
    );
    const limit = options.limit ?? 50;
    return {
      items: records.slice(0, limit).map(([id, data]) => ({ id, data: structuredClone(data) })),
      hasMore: records.length > limit,
    };
  }
}

function catalogItem(overrides = {}) {
  return {
    recordKind: "catalog-item",
    itemId: "item-grill",
    commandId: "catalog:create:grill",
    creationIntent: { manageStock: true },
    kind: "simple-product",
    name: "Smoky Grill",
    sku: "SMOKY-GRILL",
    skuKey: "SMOKY-GRILL",
    stockManagement: {
      mode: "managed",
      status: "active",
      inventorySkuId: "inventory-sku-grill",
    },
    state: "draft",
    createdAt: "2026-08-30T00:00:00.000Z",
    ...overrides,
  };
}

function storeConfiguration(overrides = {}) {
  return {
    recordKind: "store-inventory-configuration",
    recordId: "store-configuration",
    configurationKey: "active",
    siteId: "site-smokyclub",
    binding: {
      providerRef: "dinkuskit.inventory",
      poolId: "pool-smoky",
      defaultFulfillmentLocationId: "murphy-nc",
    },
    configuredAt: "2026-08-30T00:00:00.000Z",
    updatedAt: "2026-08-30T00:00:00.000Z",
    ...overrides,
  };
}

function backorderPolicy(allowBackorders = false) {
  return {
    recordKind: "catalog-backorder-policy",
    recordId: "item-grill",
    catalogItemId: "item-grill",
    allowBackorders,
  };
}

function availabilitySettings(policy = { mode: "status" }) {
  return {
    recordKind: "storefront-availability-settings",
    recordId: "active",
    policy,
    updatedAt: "2026-08-30T00:00:00.000Z",
  };
}

function manualAvailabilityRecord(status) {
  return {
    recordKind: "catalog-manual-availability",
    recordId: "item-grill",
    catalogItemId: "item-grill",
    status,
  };
}

function catalogPrice(overrides = {}) {
  return {
    recordKind: "catalog-price",
    recordId: "item-grill",
    catalogItemId: "item-grill",
    regular: { currency: "USD", minor: "1200" },
    ...overrides,
  };
}

function foundStock(value, input, unit = "each") {
  const zero = { value: "0", unit };
  return {
    schema: "dinkuskit.inventory.sku-stock-read-result/v1",
    outcome: "found",
    poolId: input.poolId,
    skuId: input.skuId,
    scope: input.scope,
    stock: {
      onHand: { value, unit },
      reserved: zero,
      outgoingTransferCommitted: zero,
      available: { value, unit },
      expected: zero,
      inTransit: zero,
    },
    locations: [
      {
        locationId: input.scope.locationId,
        name: "Murphy, NC",
        stock: {
          onHand: { value, unit },
          reserved: zero,
          outgoingTransferCommitted: zero,
          available: { value, unit },
          expected: zero,
          inTransit: zero,
        },
      },
    ],
  };
}

async function resolve({
  item = catalogItem(),
  configuration = storeConfiguration(),
  policy,
  allowBackorders,
  prices: priceRecords = [catalogPrice()],
  read,
}) {
  const catalog = new MemoryCollection([item]);
  const configurations = new MemoryCollection([configuration]);
  const settings = new MemoryCollection(
    policy === undefined ? [] : [availabilitySettings(policy)],
  );
  const backorderPolicies = new MemoryCollection(
    allowBackorders === undefined ? [] : [backorderPolicy(allowBackorders)],
  );
  const reads = [];
  const prices = new MemoryCollection(priceRecords);
  const result = await resolveManagedStorefrontAvailability(
    { backorderPolicies, catalog, configurations, prices, settings },
    { catalogItemId: item.itemId },
    {
      resolveProvider: async () => ({
        readSkuStock: async (input) => {
          reads.push(structuredClone(input));
          return read(input);
        },
      }),
    },
  );
  return { result, reads };
}

test("status-only availability uses Inventory available at the default fulfillment location", async () => {
  const { result, reads } = await resolve({ read: (input) => foundStock("8", input) });

  assert.deepEqual(reads, [
    {
      poolId: "pool-smoky",
      skuId: "inventory-sku-grill",
      scope: { kind: "location", locationId: "murphy-nc" },
    },
  ]);
  assert.deepEqual(result, {
    schema: STOREFRONT_AVAILABILITY_RESULT_SCHEMA,
    catalogItemId: "item-grill",
    status: "in-stock",
    sellable: true,
    listable: true,
  });
});

test("exact and threshold policies expose quantity only when the policy permits it", async () => {
  const exact = await resolve({
    policy: { mode: "exact" },
    read: (input) => foundStock("8", input),
  });
  const low = await resolve({
    policy: { mode: "threshold", threshold: 5 },
    read: (input) => foundStock("5", input),
  });
  const above = await resolve({
    policy: { mode: "threshold", threshold: 5 },
    read: (input) => foundStock("5.5", input),
  });

  assert.deepEqual(exact.result, {
    schema: STOREFRONT_AVAILABILITY_RESULT_SCHEMA,
    catalogItemId: "item-grill",
    status: "in-stock",
    sellable: true,
    listable: true,
    displayQuantity: { value: "8", unit: "each" },
  });
  assert.deepEqual(low.result, {
    schema: STOREFRONT_AVAILABILITY_RESULT_SCHEMA,
    catalogItemId: "item-grill",
    status: "low-stock",
    sellable: true,
    listable: true,
    displayQuantity: { value: "5", unit: "each" },
  });
  assert.deepEqual(above.result, {
    schema: STOREFRONT_AVAILABILITY_RESULT_SCHEMA,
    catalogItemId: "item-grill",
    status: "in-stock",
    sellable: true,
    listable: true,
  });
});

test("zero stock is out of stock unless the product deliberately allows backorders", async () => {
  const unavailable = await resolve({ read: (input) => foundStock("0", input) });
  const backorder = await resolve({
    allowBackorders: true,
    read: (input) => foundStock("0", input),
  });

  assert.equal(unavailable.result.status, "out-of-stock");
  assert.equal(unavailable.result.sellable, false);
  assert.equal(backorder.result.status, "available-on-backorder");
  assert.equal(backorder.result.sellable, true);
  assert.equal("displayQuantity" in backorder.result, false);
});

test("non-active managed setup fails closed without contacting Inventory", async () => {
  let providerResolved = false;
  const catalog = new MemoryCollection([
    catalogItem({ stockManagement: { mode: "managed", status: "setup-pending" } }),
  ]);
  const configurations = new MemoryCollection([storeConfiguration()]);
  const settings = new MemoryCollection();
  const backorderPolicies = new MemoryCollection();

  const prices = new MemoryCollection([catalogPrice()]);
  const result = await resolveManagedStorefrontAvailability(
    { backorderPolicies, catalog, configurations, prices, settings },
    { catalogItemId: "item-grill" },
    {
      resolveProvider: async () => {
        providerResolved = true;
        throw new Error("must not resolve provider");
      },
    },
  );

  assert.equal(providerResolved, false);
  assert.deepEqual(result, {
    schema: STOREFRONT_AVAILABILITY_RESULT_SCHEMA,
    catalogItemId: "item-grill",
    status: "availability-unavailable",
    sellable: false,
    listable: true,
  });
});

test("provider failure, not-found, and malformed stock all fail closed even for backorders", async () => {
  const cases = [
    async () => {
      throw new Error("provider is down");
    },
    async (input) => ({
      schema: "dinkuskit.inventory.sku-stock-read-result/v1",
      outcome: "not_found",
      poolId: input.poolId,
      skuId: input.skuId,
      scope: input.scope,
    }),
    async (input) => foundStock("not-a-quantity", input),
    async (input) => ({ ...foundStock("3", input), poolId: "wrong-pool" }),
    async (input) => ({
      ...foundStock("3", input),
      scope: { kind: "location", locationId: "wrong-location" },
    }),
    async (input) => ({ ...foundStock("3", input), locations: [] }),
    async (input) => {
      const result = foundStock("3", input);
      result.locations[0].stock.available = { value: "2", unit: "each" };
      return result;
    },
    async (input) => {
      const result = foundStock("3", input);
      result.stock.expected = { value: "invalid", unit: "each" };
      return result;
    },
  ];

  for (const read of cases) {
    const { result } = await resolve({
      allowBackorders: true,
      read,
    });
    assert.equal(result.status, "availability-unavailable");
    assert.equal(result.sellable, false);
    assert.equal("displayQuantity" in result, false);
  }
});

test("unmanaged products map all three manual states without contacting Inventory", async () => {
  const cases = [
    ["in-stock", true],
    ["out-of-stock", false],
    ["available-on-backorder", true],
  ];

  for (const [status, sellable] of cases) {
    const catalog = new MemoryCollection([
      catalogItem({
        creationIntent: { manageStock: false },
        stockManagement: { mode: "unmanaged" },
      }),
    ]);
    const manualAvailability = new MemoryCollection([
      manualAvailabilityRecord(status),
    ]);
    const configurations = new MemoryCollection([storeConfiguration()]);
    const settings = new MemoryCollection([
      availabilitySettings({ mode: "exact" }),
    ]);
    const backorderPolicies = new MemoryCollection([backorderPolicy(true)]);
    let providerResolved = false;

    const result = await resolveStorefrontAvailability(
      {
        backorderPolicies,
        catalog,
        configurations,
        manualAvailability,
        prices: new MemoryCollection([catalogPrice()]),
        settings,
      },
      { catalogItemId: "item-grill" },
      {
        resolveProvider: async () => {
          providerResolved = true;
          throw new Error("must not resolve Inventory for unmanaged products");
        },
      },
    );

    assert.deepEqual(result, {
      schema: STOREFRONT_AVAILABILITY_RESULT_SCHEMA,
      catalogItemId: "item-grill",
      status,
      sellable,
      listable: true,
    });
    assert.equal(providerResolved, false);
    assert.deepEqual(configurations.gets, []);
    assert.deepEqual(settings.gets, []);
    assert.deepEqual(backorderPolicies.gets, []);
    assert.deepEqual(manualAvailability.gets, ["item-grill"]);
    assert.equal("displayQuantity" in result, false);
  }
});

test("missing unmanaged state defaults to In stock and ignores exact or threshold display policy", async () => {
  for (const policy of [
    { mode: "exact" },
    { mode: "threshold", threshold: 5 },
  ]) {
    const catalog = new MemoryCollection([
      catalogItem({
        creationIntent: { manageStock: false },
        stockManagement: { mode: "unmanaged" },
      }),
    ]);
    const manualAvailability = new MemoryCollection();
    const settings = new MemoryCollection([availabilitySettings(policy)]);
    const result = await resolveStorefrontAvailability(
      {
        backorderPolicies: new MemoryCollection([backorderPolicy(true)]),
        catalog,
        configurations: new MemoryCollection([storeConfiguration()]),
        manualAvailability,
        prices: new MemoryCollection([catalogPrice()]),
        settings,
      },
      { catalogItemId: "item-grill" },
    );

    assert.deepEqual(result, {
      schema: STOREFRONT_AVAILABILITY_RESULT_SCHEMA,
      catalogItemId: "item-grill",
      status: "in-stock",
      sellable: true,
      listable: true,
    });
    assert.deepEqual(settings.gets, []);
    assert.equal(manualAvailability.puts.length, 0);
  }
});

test("a dormant manual state returns after Manage Stock is disabled", async () => {
  const active = {
    mode: "managed",
    status: "active",
    inventorySkuId: "inventory-sku-grill",
  };
  const catalog = new MemoryCollection([
    catalogItem({ stockManagement: { mode: "unmanaged" } }),
  ]);
  const manualAvailability = new MemoryCollection([
    manualAvailabilityRecord("out-of-stock"),
  ]);
  const storage = {
    backorderPolicies: new MemoryCollection(),
    catalog,
    configurations: new MemoryCollection([storeConfiguration()]),
    manualAvailability,
    prices: new MemoryCollection([catalogPrice()]),
    settings: new MemoryCollection(),
  };
  let inventoryReads = 0;
  const execution = {
    resolveProvider: async () => ({
      readSkuStock: async (input) => {
        inventoryReads += 1;
        return foundStock("7", input);
      },
    }),
  };

  const before = await resolveStorefrontAvailability(
    storage,
    { catalogItemId: "item-grill" },
    execution,
  );
  catalog.records.set("item-grill", catalogItem({ stockManagement: active }));
  const managed = await resolveStorefrontAvailability(
    storage,
    { catalogItemId: "item-grill" },
    execution,
  );
  catalog.records.set(
    "item-grill",
    catalogItem({ stockManagement: setManageStock(active, false) }),
  );
  const restored = await resolveStorefrontAvailability(
    storage,
    { catalogItemId: "item-grill" },
    execution,
  );

  assert.equal(before.status, "out-of-stock");
  assert.equal(managed.status, "in-stock");
  assert.equal(restored.status, "out-of-stock");
  assert.equal(inventoryReads, 1);
  assert.equal(manualAvailability.records.get("item-grill").status, "out-of-stock");
  assert.equal(manualAvailability.puts.length, 0);
});

test("manual storage failure fails closed for unmanaged products but is never read for managed products", async () => {
  const catalog = new MemoryCollection([
    catalogItem({ stockManagement: { mode: "unmanaged" } }),
  ]);
  const manualAvailability = new MemoryCollection();
  manualAvailability.get = async () => {
    throw new Error("manual storage unavailable");
  };
  const storage = {
    backorderPolicies: new MemoryCollection(),
    catalog,
    configurations: new MemoryCollection([storeConfiguration()]),
    manualAvailability,
    prices: new MemoryCollection([catalogPrice()]),
    settings: new MemoryCollection(),
  };
  const execution = {
    resolveProvider: async () => ({
      readSkuStock: async (input) => foundStock("2", input),
    }),
  };

  const unmanaged = await resolveStorefrontAvailability(
    storage,
    { catalogItemId: "item-grill" },
    execution,
  );
  catalog.records.set(
    "item-grill",
    catalogItem({
      stockManagement: {
        mode: "managed",
        status: "active",
        inventorySkuId: "inventory-sku-grill",
      },
    }),
  );
  const managed = await resolveStorefrontAvailability(
    storage,
    { catalogItemId: "item-grill" },
    execution,
  );

  assert.deepEqual(unmanaged, {
    schema: STOREFRONT_AVAILABILITY_RESULT_SCHEMA,
    catalogItemId: "item-grill",
    status: "availability-unavailable",
    sellable: false,
    listable: true,
  });
  assert.equal(managed.status, "in-stock");
  assert.equal(managed.sellable, true);
});

test("non-active managed setup never falls back to dormant manual availability", async () => {
  const manualAvailability = new MemoryCollection([
    manualAvailabilityRecord("available-on-backorder"),
  ]);
  let providerResolved = false;

  const result = await resolveStorefrontAvailability(
    {
      backorderPolicies: new MemoryCollection([backorderPolicy(true)]),
      catalog: new MemoryCollection([
        catalogItem({
          stockManagement: { mode: "managed", status: "setup-required" },
        }),
      ]),
      configurations: new MemoryCollection([storeConfiguration()]),
      manualAvailability,
      prices: new MemoryCollection([catalogPrice()]),
      settings: new MemoryCollection(),
    },
    { catalogItemId: "item-grill" },
    {
      resolveProvider: async () => {
        providerResolved = true;
        throw new Error("must not resolve provider");
      },
    },
  );

  assert.deepEqual(result, {
    schema: STOREFRONT_AVAILABILITY_RESULT_SCHEMA,
    catalogItemId: "item-grill",
    status: "availability-unavailable",
    sellable: false,
    listable: true,
  });
  assert.equal(providerResolved, false);
  assert.deepEqual(manualAvailability.gets, []);
});

test("the managed-only compatibility resolver still rejects unmanaged products", async () => {
  const catalog = new MemoryCollection([
    catalogItem({ stockManagement: { mode: "unmanaged" } }),
  ]);

  await assert.rejects(
    resolveManagedStorefrontAvailability(
      {
        backorderPolicies: new MemoryCollection(),
        catalog,
        configurations: new MemoryCollection(),
        prices: new MemoryCollection([catalogPrice()]),
        settings: new MemoryCollection(),
      },
      { catalogItemId: "item-grill" },
      { resolveProvider: async () => null },
    ),
    (error) =>
      error instanceof StorefrontAvailabilityError &&
      error.code === "MANAGE_STOCK_REQUIRED",
  );
});

test("admin actions persist strict store display and product backorder settings", async () => {
  const catalog = new MemoryCollection([catalogItem()]);
  const configurations = new MemoryCollection([storeConfiguration()]);
  const settings = new MemoryCollection();
  const backorderPolicies = versionedPolicies(new MemoryCollection());

  const policy = await setStorefrontAvailabilityPolicy(
    settings,
    { mode: "threshold", threshold: 5 },
    { now: () => new Date("2026-08-30T03:00:00.000Z") },
  );
  const backorders = await setCatalogItemBackorders(
    { catalog, policies: backorderPolicies },
    { catalogItemId: "item-grill", allowBackorders: true },
  );

  assert.deepEqual(policy.settings.policy, {
    mode: "threshold",
    threshold: 5,
  });
  assert.equal(policy.settings.updatedAt, "2026-08-30T03:00:00.000Z");
  assert.equal(backorders.policy.allowBackorders, true);
  assert.equal(settings.puts.length, 1);
  assert.equal(backorderPolicies.puts.length, 1);
  assert.equal(configurations.puts.length, 0);
  assert.equal(catalog.puts.length, 0);
});

test("legacy persisted records normalize to safe status-only and no-backorder defaults", async () => {
  const legacyItem = catalogItem();
  const legacyConfiguration = storeConfiguration();

  const { result } = await resolve({
    item: legacyItem,
    configuration: legacyConfiguration,
    read: (input) => foundStock("4", input),
  });
  const catalog = new MemoryCollection([legacyItem]);
  const backorderPolicies = versionedPolicies(new MemoryCollection());
  const updated = await setCatalogItemBackorders(
    { catalog, policies: backorderPolicies },
    { catalogItemId: "item-grill", allowBackorders: false },
  );

  assert.deepEqual(result, {
    schema: STOREFRONT_AVAILABILITY_RESULT_SCHEMA,
    catalogItemId: "item-grill",
    status: "in-stock",
    sellable: true,
    listable: true,
  });
  assert.equal(updated.changed, false);
  assert.equal(updated.policy.allowBackorders, false);
  assert.equal(backorderPolicies.puts.length, 0);
});

test("admin settings reject malformed values and caller-controlled fields", async () => {
  const catalog = new MemoryCollection([catalogItem()]);
  const settings = new MemoryCollection();
  const backorderPolicies = versionedPolicies(new MemoryCollection());
  for (const policy of [
    { mode: "threshold", threshold: 0 },
    { mode: "threshold", threshold: 1.5 },
    { mode: "threshold", threshold: "5" },
    { mode: "status", threshold: 5 },
    { mode: "hidden" },
  ]) {
    await assert.rejects(
      setStorefrontAvailabilityPolicy(settings, policy),
      (error) =>
        error instanceof StorefrontAvailabilityError && error.code === "INVALID_INPUT",
    );
  }
  for (const input of [
    { catalogItemId: "item-grill", allowBackorders: null },
    { catalogItemId: "item-grill", allowBackorders: true, sku: "OTHER" },
    { catalogItemId: "", allowBackorders: true },
  ]) {
    await assert.rejects(
      setCatalogItemBackorders({ catalog, policies: backorderPolicies }, input),
      (error) => error instanceof CatalogError && error.code === "INVALID_INPUT",
    );
  }
  assert.equal(settings.puts.length, 0);
  assert.equal(backorderPolicies.puts.length, 0);
  assert.equal(catalog.puts.length, 0);
});

test("unpriced products are not listable and never contact Inventory", async () => {
  let providerResolved = false;
  const catalog = new MemoryCollection([
    catalogItem({
      creationIntent: { manageStock: false },
      stockManagement: { mode: "unmanaged" },
    }),
  ]);
  const manualAvailability = new MemoryCollection([
    manualAvailabilityRecord("in-stock"),
  ]);
  const result = await resolveStorefrontAvailability(
    {
      backorderPolicies: new MemoryCollection(),
      catalog,
      configurations: new MemoryCollection([storeConfiguration()]),
      manualAvailability,
      prices: new MemoryCollection(),
      settings: new MemoryCollection(),
    },
    { catalogItemId: "item-grill" },
    {
      resolveProvider: async () => {
        providerResolved = true;
        throw new Error("must not resolve Inventory for unpriced products");
      },
    },
  );

  assert.deepEqual(result, {
    schema: STOREFRONT_AVAILABILITY_RESULT_SCHEMA,
    catalogItemId: "item-grill",
    status: "availability-unavailable",
    sellable: false,
    listable: false,
  });
  assert.equal(providerResolved, false);
  assert.deepEqual(manualAvailability.gets, []);
});

test("a free Regular remains listable", async () => {
  const { result } = await resolve({
    prices: [catalogPrice({ regular: { currency: "USD", minor: "0" } })],
    read: (input) => foundStock("8", input),
  });
  assert.equal(result.listable, true);
  assert.equal(result.sellable, true);
  assert.equal(result.status, "in-stock");
});

function listingRecord(hideOutOfStock = false) {
  return {
    recordKind: "storefront-out-of-stock-listing",
    recordId: "active",
    hideOutOfStock,
    updatedAt: "2026-09-26T00:00:00.000Z",
  };
}

test("hide out-of-stock unlist clerk Out of stock and Inventory-at-zero, and leaves On backorder visible", async () => {
  const listing = new MemoryCollection([listingRecord(true)]);
  const unmanaged = catalogItem({
    creationIntent: { manageStock: false },
    stockManagement: { mode: "unmanaged" },
  });
  const out = await resolveStorefrontAvailability(
    {
      backorderPolicies: new MemoryCollection(),
      catalog: new MemoryCollection([unmanaged]),
      configurations: new MemoryCollection(),
      listing,
      manualAvailability: new MemoryCollection([manualAvailabilityRecord("out-of-stock")]),
      prices: new MemoryCollection([catalogPrice()]),
      settings: new MemoryCollection(),
    },
    { catalogItemId: "item-grill" },
  );
  assert.equal(out.status, "out-of-stock");
  assert.equal(out.sellable, false);
  assert.equal(out.listable, false);

  const backorder = await resolveStorefrontAvailability(
    {
      backorderPolicies: new MemoryCollection(),
      catalog: new MemoryCollection([unmanaged]),
      configurations: new MemoryCollection(),
      listing,
      manualAvailability: new MemoryCollection([
        manualAvailabilityRecord("available-on-backorder"),
      ]),
      prices: new MemoryCollection([catalogPrice()]),
      settings: new MemoryCollection(),
    },
    { catalogItemId: "item-grill" },
  );
  assert.equal(backorder.status, "available-on-backorder");
  assert.equal(backorder.sellable, true);
  assert.equal(backorder.listable, true);

  const { result: zero } = await resolve({
    allowBackorders: false,
    read: (input) => foundStock("0", input),
  });
  const hiddenZero = await resolveStorefrontAvailability(
    {
      backorderPolicies: new MemoryCollection([backorderPolicy(false)]),
      catalog: new MemoryCollection([catalogItem()]),
      configurations: new MemoryCollection([storeConfiguration()]),
      listing,
      manualAvailability: new MemoryCollection(),
      prices: new MemoryCollection([catalogPrice()]),
      settings: new MemoryCollection([availabilitySettings()]),
    },
    { catalogItemId: "item-grill" },
    {
      resolveProvider: async () => ({
        readSkuStock: async (input) => foundStock("0", input),
      }),
    },
  );
  assert.equal(zero.listable, true);
  assert.equal(hiddenZero.status, "out-of-stock");
  assert.equal(hiddenZero.listable, false);
});

test("a listing lookup or malformed record does not re-list out-of-stock products", async () => {
  const unmanaged = catalogItem({
    creationIntent: { manageStock: false },
    stockManagement: { mode: "unmanaged" },
  });
  const failing = new MemoryCollection([listingRecord(true)]);
  failing.get = async () => {
    throw new Error("disk full");
  };
  const lookupFailed = await resolveStorefrontAvailability(
    {
      backorderPolicies: new MemoryCollection(),
      catalog: new MemoryCollection([unmanaged]),
      configurations: new MemoryCollection(),
      listing: failing,
      manualAvailability: new MemoryCollection([manualAvailabilityRecord("out-of-stock")]),
      prices: new MemoryCollection([catalogPrice()]),
      settings: new MemoryCollection(),
    },
    { catalogItemId: "item-grill" },
  );
  assert.equal(lookupFailed.status, "out-of-stock");
  assert.equal(lookupFailed.listable, false);

  const malformed = await resolveStorefrontAvailability(
    {
      backorderPolicies: new MemoryCollection(),
      catalog: new MemoryCollection([unmanaged]),
      configurations: new MemoryCollection(),
      listing: new MemoryCollection([
        {
          recordKind: "storefront-out-of-stock-listing",
          recordId: "active",
          hideOutOfStock: "yes",
          updatedAt: "2026-09-26T00:00:00.000Z",
        },
      ]),
      manualAvailability: new MemoryCollection([manualAvailabilityRecord("out-of-stock")]),
      prices: new MemoryCollection([catalogPrice()]),
      settings: new MemoryCollection(),
    },
    { catalogItemId: "item-grill" },
  );
  assert.equal(malformed.status, "out-of-stock");
  assert.equal(malformed.listable, false);
});

test("a missing listing collection keeps out-of-stock products on the shop", async () => {
  const unmanaged = catalogItem({
    creationIntent: { manageStock: false },
    stockManagement: { mode: "unmanaged" },
  });
  const shown = await resolveStorefrontAvailability(
    {
      backorderPolicies: new MemoryCollection(),
      catalog: new MemoryCollection([unmanaged]),
      configurations: new MemoryCollection(),
      listing: new MemoryCollection(),
      manualAvailability: new MemoryCollection([manualAvailabilityRecord("out-of-stock")]),
      prices: new MemoryCollection([catalogPrice()]),
      settings: new MemoryCollection(),
    },
    { catalogItemId: "item-grill" },
  );
  assert.equal(shown.status, "out-of-stock");
  assert.equal(shown.listable, true);
});

test("the store listing defaults to show out-of-stock and persists hide", async () => {
  const listing = new MemoryCollection();
  const loaded = await setOutOfStockListing(listing, { hideOutOfStock: false });
  assert.equal(loaded.changed, false);
  assert.equal(loaded.listing.hideOutOfStock, false);
  const hidden = await setOutOfStockListing(listing, { hideOutOfStock: true });
  assert.equal(hidden.changed, true);
  assert.equal(hidden.listing.hideOutOfStock, true);
  assert.equal((await loadOutOfStockListing(listing)).hideOutOfStock, true);
  // The catalog switch rides on the same record: off is stored, on leaves no field, and a save that omits it keeps it.
  assert.equal(hidden.listing.offCatalog, undefined);
  const off = await setOutOfStockListing(listing, { hideOutOfStock: true, offCatalog: true });
  assert.equal(off.changed, true);
  assert.equal(off.listing.offCatalog, true);
  assert.equal((await setOutOfStockListing(listing, { hideOutOfStock: true })).changed, false);
  assert.equal((await setOutOfStockListing(listing, { hideOutOfStock: false })).listing.offCatalog, true);
  const on = await setOutOfStockListing(listing, { hideOutOfStock: false, offCatalog: false });
  assert.equal(on.changed, true);
  assert.equal("offCatalog" in on.listing, false);
  await assert.rejects(() => setOutOfStockListing(listing, { hideOutOfStock: false, offCatalog: "no" }), /invalid field/);
  await assert.rejects(() => setOutOfStockListing(listing, { hideOutOfStock: false, extra: 1 }), /invalid field/);
  // A record saved by a release before the switch (no offCatalog field) loads as listed and is not rewritten by reading.
  const older = new MemoryCollection();
  const saved = { recordKind: "storefront-out-of-stock-listing", recordId: "active", hideOutOfStock: true, updatedAt: "2026-10-19T00:00:00.000Z" };
  await older.put("active", saved);
  assert.deepEqual(await loadOutOfStockListing(older), saved);
  assert.equal((await setOutOfStockListing(older, { hideOutOfStock: true, offCatalog: false })).changed, false);
  assert.deepEqual(await older.get("active"), saved);
  // The Commerce settings page saves this; there is no settings/out-of-stock-listing route.
  assert.equal(registryPlugin.routes["settings/out-of-stock-listing"], undefined);
});

function versionedPolicies(collection) {
  const revisions = new Map();
  const revisionOf = (id) => revisions.get(id) ?? (collection.records.has(id) ? "0" : null);
  collection.getVersioned = async (id) => {
    const record = collection.records.get(id);
    return record === undefined ? null : { value: structuredClone(record), revision: revisionOf(id) };
  };
  collection.compareAndSet = async (id, revision, value) => {
    if (revisionOf(id) !== revision) return { applied: false };
    const next = String(Number(revision ?? 0) + 1);
    revisions.set(id, next);
    await collection.put(id, value);
    return { applied: true, revision: next };
  };
  return collection;
}

test("concurrent backorder setters report a shared transition only once", async () => {
  const catalog = new MemoryCollection([catalogItem()]);
  const backorderPolicies = versionedPolicies(new MemoryCollection());
  let arrived = 0, openGate;
  const gate = new Promise((resolve) => { openGate = resolve; });
  const barrier = (read) => async (id) => {
    arrived += 1;
    if (arrived === 2) openGate();
    if (arrived <= 2) await gate;
    return read(id);
  };
  backorderPolicies.get = barrier(backorderPolicies.get.bind(backorderPolicies));
  backorderPolicies.getVersioned = barrier(backorderPolicies.getVersioned.bind(backorderPolicies));
  const input = { catalogItemId: "item-grill", allowBackorders: true };
  const results = await Promise.all([
    setCatalogItemBackorders({ catalog, policies: backorderPolicies }, input),
    setCatalogItemBackorders({ catalog, policies: backorderPolicies }, input),
  ]);
  assert.deepEqual(results.map((r) => r.changed).sort(), [false, true]);
  assert.equal(results.every((r) => r.policy.allowBackorders === true), true);
  assert.equal(backorderPolicies.puts.length, 1);
});

test("a get/put-only backorder adapter updates a stored policy without versioned methods", async () => {
  const catalog = new MemoryCollection([catalogItem()]);
  const prior = backorderPolicy(false);
  const policies = new MemoryCollection([prior]);
  assert.equal(policies.getVersioned, undefined);
  assert.equal(policies.compareAndSet, undefined);
  assert.deepEqual(await loadCatalogItemBackorderPolicy(policies, "item-grill"), prior);
  const updated = await setCatalogItemBackorders(
    { catalog, policies },
    { catalogItemId: "item-grill", allowBackorders: true },
  );
  assert.equal(updated.changed, true);
  assert.equal(updated.policy.allowBackorders, true);
  assert.equal((await policies.get("item-grill")).allowBackorders, true);
  const same = await setCatalogItemBackorders(
    { catalog, policies },
    { catalogItemId: "item-grill", allowBackorders: true },
  );
  assert.equal(same.changed, false);
  assert.equal(policies.puts.length, 1);
});

test("a stored v0.8.0 backorder policy loads and updates through a versioned adapter", async () => {
  const catalog = new MemoryCollection([catalogItem()]);
  const prior = backorderPolicy(true);
  const policies = versionedPolicies(new MemoryCollection([structuredClone(prior)]));
  assert.deepEqual(await loadCatalogItemBackorderPolicy(policies, "item-grill"), prior);
  const updated = await setCatalogItemBackorders(
    { catalog, policies },
    { catalogItemId: "item-grill", allowBackorders: false },
  );
  assert.equal(updated.changed, true);
  assert.equal(updated.policy.allowBackorders, false);
  assert.equal(updated.policy.recordKind, "catalog-backorder-policy");
  assert.equal(updated.policy.recordId, prior.recordId);
  assert.equal(updated.policy.catalogItemId, "item-grill");
  assert.equal((await policies.get("item-grill")).allowBackorders, false);
  const reread = await loadCatalogItemBackorderPolicy(policies, "item-grill");
  assert.equal(reread.recordKind, "catalog-backorder-policy");
  assert.equal(reread.recordId, "item-grill");
  assert.equal(reread.catalogItemId, "item-grill");
  assert.equal(reread.allowBackorders, false);
});
