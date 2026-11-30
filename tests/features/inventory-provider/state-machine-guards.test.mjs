import assert from "node:assert/strict";
import test from "node:test";

import {
  InventorySetupError,
  configureCatalogItemInventory,
  createStoreInventoryConfiguration,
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
