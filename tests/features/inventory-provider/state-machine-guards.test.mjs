import assert from "node:assert/strict";
import test from "node:test";

import {
  InventorySetupError,
  configureCatalogItemInventory,
  createStoreInventoryConfiguration,
  loadOutOfStockListing,
  loadStoreInventoryConfiguration,
  setOutOfStockListing,
  storeInventoryConfigurationUniqueIndexName,
} from "../../../dist/index.js";

const binding = {
  providerRef: "dinkuskit.inventory",
  poolId: "pool-smoky",
  defaultFulfillmentLocationId: "murphy-nc",
};

function uniqueViolation(indexName) {
  const error = new Error(`UNIQUE constraint failed: index '${indexName}'`);
  error.code = "SQLITE_CONSTRAINT_UNIQUE";
  return error;
}

class MemoryCollection {
  constructor(uniqueIndexes = {}) {
    this.uniqueIndexes = uniqueIndexes;
    this.records = new Map();
    this.revisions = new Map();
  }

  async get(id) {
    const value = this.records.get(id);
    return value === undefined ? null : structuredClone(value);
  }

  async getVersioned(id) {
    const value = this.records.get(id);
    if (value === undefined) return null;
    if (!this.revisions.has(id)) this.revisions.set(id, crypto.randomUUID());
    return { value: structuredClone(value), revision: this.revisions.get(id) };
  }

  async put(id, data) {
    for (const [field, indexName] of Object.entries(this.uniqueIndexes)) {
      const collision = [...this.records.entries()].find(
        ([otherId, record]) => otherId !== id && record[field] === data[field],
      );
      if (collision) throw uniqueViolation(indexName);
    }
    this.records.set(id, structuredClone(data));
    this.revisions.set(id, crypto.randomUUID());
  }

  async compareAndSet(id, expectedRevision, data) {
    if (this.revisions.get(id) !== expectedRevision) return { applied: false };
    await this.put(id, data);
    return { applied: true, revision: this.revisions.get(id) };
  }

  async delete(id) {
    this.revisions.delete(id);
    return this.records.delete(id);
  }

  async query(options = {}) {
    const entries = [...this.records.entries()].filter(([, record]) =>
      Object.entries(options.where ?? {}).every(([field, value]) => record[field] === value),
    );
    const limit = options.limit ?? 50;
    return {
      items: entries.slice(0, limit).map(([id, data]) => ({ id, data: structuredClone(data) })),
      hasMore: entries.length > limit,
    };
  }
}

function managedItem() {
  return {
    recordKind: "catalog-item",
    itemId: "item-grill",
    commandId: "catalog:create:grill",
    creationIntent: { manageStock: true },
    kind: "simple-product",
    name: "Smoky Grill",
    sku: "SMOKY-GRILL",
    skuKey: "SMOKY-GRILL",
    stockManagement: { mode: "managed", status: "setup-required" },
    state: "draft",
    createdAt: "2026-08-30T00:00:00.000Z",
  };
}

function configurationOptions(overrides = {}) {
  return {
    createRecordId: () => "store-inventory-configuration-record",
    createSiteId: () => "site-smokyclub-permanent",
    now: () => new Date("2026-08-30T01:00:00.000Z"),
    ...overrides,
  };
}

test("a failed catalog write after the claim is won resumes on the next Configure Inventory attempt", async () => {
  const catalog = new MemoryCollection();
  const configurations = new MemoryCollection({
    configurationKey: storeInventoryConfigurationUniqueIndexName("configurationKey"),
  });
  const claims = new MemoryCollection({
    claimKey: "uidx_plugin_dinkus-commerce_managedSkuClaims_claimKey",
    operationId: "uidx_plugin_dinkus-commerce_managedSkuClaims_operationId",
  });
  catalog.records.set("item-grill", managedItem());
  await createStoreInventoryConfiguration(configurations, binding, configurationOptions());
  let writes = 0;
  const compareAndSet = catalog.compareAndSet.bind(catalog);
  catalog.compareAndSet = async (...args) => {
    writes += 1;
    if (writes === 1) throw new Error("catalog storage blip");
    return compareAndSet(...args);
  };
  let providerCalls = 0;
  let claimRecords = 0;
  const execution = {
    createClaimRecordId: () => `managed-sku-claim-${++claimRecords}`,
    createOperationId: () => "inventory-operation-grill",
    now: () => new Date("2026-08-30T02:00:00.000Z"),
    resolveProvider: async () => ({
      async registerManagedSku(registration) {
        providerCalls += 1;
        return {
          outcome: "registered",
          inventorySku: {
            inventorySkuId: "inventory-sku-grill",
            sku: registration.request.sku,
            displayName: registration.request.displayNameIfNew,
          },
        };
      },
    }),
  };

  await assert.rejects(
    configureCatalogItemInventory({ catalog, configurations, claims }, { catalogItemId: "item-grill" }, execution),
    (error) => error instanceof InventorySetupError && error.code === "STORAGE_UNAVAILABLE",
  );
  assert.equal(providerCalls, 0);
  assert.equal(catalog.records.get("item-grill").stockManagement.status, "setup-required");
  assert.equal(claims.records.size, 1);

  const resumed = await configureCatalogItemInventory(
    { catalog, configurations, claims },
    { catalogItemId: "item-grill" },
    execution,
  );

  assert.equal(resumed.outcome, "inventory-active");
  assert.equal(providerCalls, 1);
  assert.deepEqual(catalog.records.get("item-grill").stockManagement, {
    mode: "managed",
    status: "active",
    inventorySkuId: "inventory-sku-grill",
  });
});

test("a registration that finishes while the provider call is in flight cannot be demoted", async () => {
  const catalog = new MemoryCollection();
  const configurations = new MemoryCollection({
    configurationKey: storeInventoryConfigurationUniqueIndexName("configurationKey"),
  });
  const claims = new MemoryCollection({
    claimKey: "uidx_plugin_dinkus-commerce_managedSkuClaims_claimKey",
    operationId: "uidx_plugin_dinkus-commerce_managedSkuClaims_operationId",
  });
  catalog.records.set("item-grill", managedItem());
  await createStoreInventoryConfiguration(configurations, binding, configurationOptions());

  const result = await configureCatalogItemInventory(
    { catalog, configurations, claims },
    { catalogItemId: "item-grill" },
    {
      createClaimRecordId: () => "managed-sku-claim-record",
      createOperationId: () => "inventory-operation-grill",
      now: () => new Date("2026-08-30T02:00:00.000Z"),
      resolveProvider: async () => ({
        async registerManagedSku() {
          const current = await catalog.getVersioned("item-grill");
          catalog.records.set("item-grill", {
            ...current.value,
            stockManagement: {
              mode: "managed",
              status: "active",
              inventorySkuId: "inventory-sku-from-other-session",
            },
          });
          catalog.revisions.set("item-grill", crypto.randomUUID());
          return {
            outcome: "rejected",
            code: "late_rejection",
            message: "The first session already finished.",
          };
        },
      }),
    },
  );

  assert.equal(result.outcome, "inventory-active");
  assert.deepEqual(catalog.records.get("item-grill").stockManagement, {
    mode: "managed",
    status: "active",
    inventorySkuId: "inventory-sku-from-other-session",
  });
});

test("an incomplete active store configuration can be repaired into one site identity", async () => {
  const storage = new MemoryCollection({
    configurationKey: storeInventoryConfigurationUniqueIndexName("configurationKey"),
  });
  storage.records.set("incomplete-configuration", {
    recordKind: "store-inventory-configuration",
    recordId: "incomplete-configuration",
    configurationKey: "active",
    binding,
    configuredAt: "2026-08-30T01:00:00.000Z",
    updatedAt: "2026-08-30T01:00:00.000Z",
  });
  let siteIds = 0;
  const [left, right] = await Promise.all([
    createStoreInventoryConfiguration(storage, binding, configurationOptions({
      createRecordId: () => "must-not-replace-the-row",
      createSiteId: () => `site-${++siteIds}`,
    })),
    createStoreInventoryConfiguration(storage, binding, configurationOptions({
      createRecordId: () => "must-not-replace-the-row-either",
      createSiteId: () => `site-${++siteIds}`,
    })),
  ]);

  assert.equal(left.configuration.siteId, right.configuration.siteId);
  assert.equal(left.configuration.recordId, "incomplete-configuration");
  assert.deepEqual(left.configuration.binding, binding);
  const stored = [...storage.records.values()].filter(
    (record) => record.recordKind === "store-inventory-configuration",
  );
  assert.equal(stored.length, 1);
  assert.equal(stored[0].siteId, left.configuration.siteId);
  assert.equal(typeof stored[0].siteId, "string");
  assert.equal(stored[0].siteId.length > 0, true);
});

function countWrites(storage) {
  let writes = 0;
  const put = storage.put.bind(storage);
  storage.put = async (...args) => {
    writes += 1;
    return put(...args);
  };
  return () => writes;
}

test("a stored binding missing its fulfillment location is refused without replacing provider or pool", async () => {
  const storage = new MemoryCollection({
    configurationKey: storeInventoryConfigurationUniqueIndexName("configurationKey"),
  });
  const stored = {
    recordKind: "store-inventory-configuration",
    recordId: "active-configuration",
    configurationKey: "active",
    siteId: "site-kept",
    binding: {
      providerRef: "provider-a",
      poolId: "pool-a",
    },
    configuredAt: "2026-08-30T01:00:00.000Z",
    updatedAt: "2026-08-30T01:00:00.000Z",
  };
  storage.records.set("active-configuration", stored);
  storage.revisions.set("active-configuration", "rev-stored");
  const before = structuredClone(stored);
  const writes = countWrites(storage);
  let siteIds = 0;
  let caught;
  try {
    await createStoreInventoryConfiguration(
      storage,
      {
        providerRef: "provider-b",
        poolId: "pool-b",
        defaultFulfillmentLocationId: "loc-b",
      },
      configurationOptions({
        createRecordId: () => "must-not-replace-the-row",
        createSiteId: () => `site-${++siteIds}`,
      }),
    );
  } catch (error) {
    caught = error;
  }

  assert.equal(writes(), 0);
  assert.equal(siteIds, 0);
  assert.deepEqual(storage.records.get("active-configuration"), before);
  assert.equal(storage.records.get("active-configuration").binding.providerRef, "provider-a");
  assert.equal(storage.records.get("active-configuration").binding.poolId, "pool-a");
  assert.equal(
    Object.hasOwn(storage.records.get("active-configuration").binding, "defaultFulfillmentLocationId"),
    false,
  );
  assert.equal(storage.revisions.get("active-configuration"), "rev-stored");
  assert.equal(caught instanceof InventorySetupError, true);
  assert.equal(caught.code, "STORAGE_CONSTRAINTS_UNAVAILABLE");
});

test("missing site identity repairs a matching binding and refuses a different provider and pool", async () => {
  const storedBinding = {
    providerRef: "provider-a",
    poolId: "pool-a",
    defaultFulfillmentLocationId: "loc-1",
  };
  const stored = {
    recordKind: "store-inventory-configuration",
    recordId: "active-configuration",
    configurationKey: "active",
    binding: storedBinding,
    configuredAt: "2026-08-30T01:00:00.000Z",
    updatedAt: "2026-08-30T01:00:00.000Z",
  };
  const matching = new MemoryCollection({
    configurationKey: storeInventoryConfigurationUniqueIndexName("configurationKey"),
  });
  matching.records.set("active-configuration", structuredClone(stored));
  matching.revisions.set("active-configuration", "rev-matching");
  const matchingWrites = countWrites(matching);
  const repaired = await createStoreInventoryConfiguration(
    matching,
    storedBinding,
    configurationOptions({
      createRecordId: () => "must-not-replace-the-row",
      createSiteId: () => "site-repaired",
    }),
  );

  assert.equal(repaired.outcome, "existing");
  assert.equal(repaired.configuration.siteId, "site-repaired");
  assert.equal(repaired.configuration.recordId, "active-configuration");
  assert.deepEqual(repaired.configuration.binding, storedBinding);
  assert.equal(matchingWrites(), 1);
  assert.equal(matching.records.get("active-configuration").siteId, "site-repaired");
  assert.deepEqual(matching.records.get("active-configuration").binding, storedBinding);
  assert.equal(
    matching.records.get("active-configuration").configuredAt,
    "2026-08-30T01:00:00.000Z",
  );

  const mismatched = new MemoryCollection({
    configurationKey: storeInventoryConfigurationUniqueIndexName("configurationKey"),
  });
  mismatched.records.set("active-configuration", structuredClone(stored));
  mismatched.revisions.set("active-configuration", "rev-mismatched");
  const before = structuredClone(mismatched.records.get("active-configuration"));
  const mismatchedWrites = countWrites(mismatched);
  let siteIds = 0;
  const refused = await createStoreInventoryConfiguration(
    mismatched,
    {
      providerRef: "provider-b",
      poolId: "pool-b",
      defaultFulfillmentLocationId: "loc-b",
    },
    configurationOptions({
      createRecordId: () => "must-not-replace-the-row",
      createSiteId: () => `site-${++siteIds}`,
    }),
  );

  assert.equal(refused.outcome, "migration-required");
  assert.deepEqual(refused.configuration.binding, storedBinding);
  assert.equal(refused.configuration.siteId, "");
  assert.equal(siteIds, 0);
  assert.equal(mismatchedWrites(), 0);
  assert.deepEqual(mismatched.records.get("active-configuration"), before);
  assert.equal(mismatched.records.get("active-configuration").binding.providerRef, "provider-a");
  assert.equal(mismatched.records.get("active-configuration").binding.poolId, "pool-a");
  assert.equal(mismatched.revisions.get("active-configuration"), "rev-mismatched");
  assert.equal(Object.hasOwn(mismatched.records.get("active-configuration"), "siteId"), false);
});

test("an existing active configuration, catalog state, and listing choice reopen without writes", async () => {
  const storedBinding = {
    providerRef: "provider-a",
    poolId: "pool-a",
    defaultFulfillmentLocationId: "loc-1",
  };
  const configurations = new MemoryCollection({
    configurationKey: storeInventoryConfigurationUniqueIndexName("configurationKey"),
  });
  configurations.records.set("active-configuration", {
    recordKind: "store-inventory-configuration",
    recordId: "active-configuration",
    configurationKey: "active",
    siteId: "site-kept",
    binding: storedBinding,
    configuredAt: "2026-08-30T01:00:00.000Z",
    updatedAt: "2026-08-30T01:00:00.000Z",
  });
  configurations.revisions.set("active-configuration", "rev-configuration");
  const catalog = new MemoryCollection();
  catalog.records.set("item-grill", {
    ...managedItem(),
    stockManagement: {
      mode: "managed",
      status: "active",
      inventorySkuId: "inventory-sku-grill",
    },
  });
  catalog.revisions.set("item-grill", "rev-catalog");
  const listings = new MemoryCollection();
  listings.records.set("active", {
    recordKind: "storefront-out-of-stock-listing",
    recordId: "active",
    hideOutOfStock: true,
    offCatalog: true,
    updatedAt: "2026-08-30T04:00:00.000Z",
  });
  listings.revisions.set("active", "rev-listing");
  const configurationWrites = countWrites(configurations);
  const catalogWrites = countWrites(catalog);
  const listingWrites = countWrites(listings);
  const before = {
    configuration: structuredClone(configurations.records.get("active-configuration")),
    catalog: structuredClone(catalog.records.get("item-grill")),
    listing: structuredClone(listings.records.get("active")),
  };
  let providerCalls = 0;

  const loaded = await loadStoreInventoryConfiguration(configurations);
  const listing = await loadOutOfStockListing(listings);
  const reopened = await configureCatalogItemInventory(
    { catalog, configurations, claims: new MemoryCollection() },
    { catalogItemId: "item-grill" },
    {
      resolveProvider: async () => {
        providerCalls += 1;
        throw new Error("provider must stay unused");
      },
    },
  );
  const again = await createStoreInventoryConfiguration(
    configurations,
    storedBinding,
    configurationOptions({
      createRecordId: () => "must-not-replace-the-row",
      createSiteId: () => "must-not-mint-a-site",
    }),
  );
  const listingAgain = await loadOutOfStockListing(listings);

  assert.equal(loaded.siteId, "site-kept");
  assert.deepEqual(loaded.binding, storedBinding);
  assert.equal(listing.hideOutOfStock, true);
  assert.equal(listing.offCatalog, true);
  assert.equal(reopened.outcome, "inventory-active");
  assert.equal(reopened.item.stockManagement.inventorySkuId, "inventory-sku-grill");
  assert.equal(again.outcome, "existing");
  assert.deepEqual(again.configuration, loaded);
  assert.equal(listingAgain.hideOutOfStock, true);
  assert.equal(listingAgain.offCatalog, true);
  assert.equal(providerCalls, 0);
  assert.equal(configurationWrites(), 0);
  assert.equal(catalogWrites(), 0);
  assert.equal(listingWrites(), 0);
  assert.deepEqual(configurations.records.get("active-configuration"), before.configuration);
  assert.deepEqual(catalog.records.get("item-grill"), before.catalog);
  assert.deepEqual(listings.records.get("active"), before.listing);
  assert.equal(configurations.revisions.get("active-configuration"), "rev-configuration");
  assert.equal(catalog.revisions.get("item-grill"), "rev-catalog");
  assert.equal(listings.revisions.get("active"), "rev-listing");
});

test("a partial out-of-stock listing save keeps a concurrent catalog choice", async () => {
  const storage = new MemoryCollection();
  const recordId = "active";
  await storage.put(recordId, {
    recordKind: "storefront-out-of-stock-listing",
    recordId,
    hideOutOfStock: false,
    updatedAt: "2026-08-30T00:00:00.000Z",
  });
  let injected = false;
  const publishCatalogChoice = (id) => {
    if (injected) return;
    injected = true;
    storage.records.set(id, {
      recordKind: "storefront-out-of-stock-listing",
      recordId,
      hideOutOfStock: false,
      offCatalog: true,
      updatedAt: "2026-08-30T03:00:00.000Z",
    });
    storage.revisions.set(id, "rev-concurrent");
  };
  const get = storage.get.bind(storage);
  const getVersioned = storage.getVersioned.bind(storage);
  storage.get = async (id) => {
    const value = await get(id);
    if (value?.recordKind === "storefront-out-of-stock-listing") publishCatalogChoice(id);
    return value;
  };
  storage.getVersioned = async (id) => {
    const row = await getVersioned(id);
    if (row) publishCatalogChoice(id);
    return row;
  };

  const hidden = await setOutOfStockListing(storage, { hideOutOfStock: true });

  assert.equal(hidden.listing.hideOutOfStock, true);
  assert.equal(hidden.listing.offCatalog, true);
  assert.equal(storage.records.get(recordId).hideOutOfStock, true);
  assert.equal(storage.records.get(recordId).offCatalog, true);
});
