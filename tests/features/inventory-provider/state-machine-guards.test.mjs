import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import test from "node:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import BetterSqlite3 from "better-sqlite3";
import { PluginStorageRepository } from "emdash";
import { Kysely, SqliteDialect } from "kysely";

import {
  CATALOG_COLLECTION,
  COMMERCE_PLUGIN_ID,
  InventorySetupError,
  MANAGED_SKU_REGISTRATION_CLAIMS_COLLECTION,
  STOREFRONT_OUT_OF_STOCK_LISTING_COLLECTION,
  STORE_INVENTORY_CONFIGURATIONS_COLLECTION,
  configureCatalogItemInventory,
  createCatalogItem,
  createStoreInventoryConfiguration,
  loadOutOfStockListing,
  loadStoreInventoryConfiguration,
  setOutOfStockListing,
  storeInventoryConfigurationUniqueIndexName,
} from "../../../dist/index.js";
import {
  initializeCatalogDatabase,
  initializeClaimDatabase,
  initializeStoreInventoryConfigurationDatabase,
  openCatalogRepository,
  openClaimRepository,
  openStoreInventoryConfigurationRepository,
  readCatalogItems,
  readClaimRecords,
  readStoreInventoryConfigurations,
} from "../../integration/sqlite-fixture.mjs";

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

function openOutOfStockListingRepository(databasePath) {
  const database = new BetterSqlite3(databasePath);
  database.pragma("journal_mode = WAL");
  database.pragma("busy_timeout = 5000");
  const db = new Kysely({ dialect: new SqliteDialect({ database }) });
  const storage = new PluginStorageRepository(
    db,
    COMMERCE_PLUGIN_ID,
    STOREFRONT_OUT_OF_STOCK_LISTING_COLLECTION,
    [],
  );
  return { db, storage };
}

function readStoredRows(databasePath, collection) {
  const sqlite = new BetterSqlite3(databasePath, { readonly: true });
  try {
    return sqlite.prepare(
      "SELECT id, data, revision FROM _plugin_storage WHERE plugin_id = ? AND collection = ? ORDER BY id",
    ).all(COMMERCE_PLUGIN_ID, collection);
  } finally {
    sqlite.close();
  }
}

function insertStoredRow(databasePath, collection, id, data, revision) {
  const sqlite = new BetterSqlite3(databasePath);
  sqlite.prepare(
    "INSERT INTO _plugin_storage (plugin_id, collection, id, data, revision, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
  ).run(
    COMMERCE_PLUGIN_ID,
    collection,
    id,
    JSON.stringify(data),
    revision,
    "2026-08-01T00:00:00.000Z",
    "2026-08-01T00:00:00.000Z",
  );
  sqlite.close();
}

function persistedInventorySnapshot(databasePath) {
  return {
    configurations: readStoredRows(databasePath, STORE_INVENTORY_CONFIGURATIONS_COLLECTION),
    catalog: readStoredRows(databasePath, CATALOG_COLLECTION),
    listings: readStoredRows(databasePath, STOREFRONT_OUT_OF_STOCK_LISTING_COLLECTION),
    claims: readStoredRows(databasePath, MANAGED_SKU_REGISTRATION_CLAIMS_COLLECTION),
  };
}

async function createRealInventoryDatabase(t, prefix) {
  const directory = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(directory, { force: true, recursive: true }));
  const databasePath = join(directory, "commerce.db");
  initializeCatalogDatabase(databasePath);
  initializeClaimDatabase(databasePath);
  initializeStoreInventoryConfigurationDatabase(databasePath);
  return databasePath;
}

function openRealInventoryRepositories(t, databasePath) {
  const catalog = openCatalogRepository(databasePath);
  const claims = openClaimRepository(databasePath);
  const configurations = openStoreInventoryConfigurationRepository(databasePath);
  const listings = openOutOfStockListingRepository(databasePath);
  t.after(() => Promise.all([
    catalog.db.destroy(),
    claims.db.destroy(),
    configurations.db.destroy(),
    listings.db.destroy(),
  ]));
  return { catalog, claims, configurations, listings };
}

function preUpgradeCatalogItem(itemId, sku, inventorySkuId) {
  return {
    recordKind: "catalog-item",
    itemId,
    commandId: `cmd:${itemId}`,
    creationIntent: { manageStock: true },
    kind: "simple-product",
    name: sku,
    sku,
    skuKey: sku,
    stockManagement: {
      mode: "managed",
      status: "active",
      inventorySkuId,
    },
    state: "draft",
    createdAt: "2026-08-01T00:00:00.000Z",
  };
}

test("real sqlite fresh install persists the inventory binding, sku identity, and listing choice", async (t) => {
  const databasePath = await createRealInventoryDatabase(t, "commerce-inventory-fresh-");
  const { catalog, claims, configurations, listings } = openRealInventoryRepositories(t, databasePath);
  const created = await createCatalogItem(
    catalog.storage,
    {
      commandId: "cmd:fresh-install-grill",
      name: "Fresh Install Grill",
      sku: "FRESH-INSTALL-GRILL",
      manageStock: true,
    },
    {
      createId: () => "catalog-fresh-install-grill",
      now: () => new Date("2026-08-30T00:00:00.000Z"),
    },
  );
  const configured = await createStoreInventoryConfiguration(
    configurations.storage,
    binding,
    configurationOptions({
      createRecordId: () => "configuration-fresh-install",
      createSiteId: () => "site-fresh-install",
      now: () => new Date("2026-08-30T01:00:00.000Z"),
    }),
  );
  const registered = await configureCatalogItemInventory(
    {
      catalog: catalog.storage,
      configurations: configurations.storage,
      claims: claims.storage,
    },
    { catalogItemId: created.item.itemId },
    {
      createClaimRecordId: () => "claim-fresh-install",
      createOperationId: () => "operation-fresh-install",
      now: () => new Date("2026-08-30T02:00:00.000Z"),
      resolveProvider: async (configuration) => {
        assert.equal(configuration.siteId, "site-fresh-install");
        assert.deepEqual(configuration.binding, binding);
        return {
          async registerManagedSku(registration) {
            return {
              outcome: "registered",
              inventorySku: {
                inventorySkuId: "inventory-fresh-install-grill",
                sku: registration.request.sku,
                displayName: registration.request.displayNameIfNew,
              },
            };
          },
        };
      },
    },
  );
  const listing = await setOutOfStockListing(
    listings.storage,
    { hideOutOfStock: true, offCatalog: true },
    { now: () => new Date("2026-08-30T03:00:00.000Z") },
  );

  assert.equal(configured.outcome, "created");
  assert.equal(registered.outcome, "inventory-active");
  assert.equal(registered.item.stockManagement.inventorySkuId, "inventory-fresh-install-grill");
  assert.equal(listing.changed, true);
  assert.equal(listing.listing.hideOutOfStock, true);
  assert.equal(listing.listing.offCatalog, true);

  const configurationRows = readStoredRows(databasePath, STORE_INVENTORY_CONFIGURATIONS_COLLECTION);
  assert.equal(configurationRows.length, 1);
  assert.equal(configurationRows[0].id, "configuration-fresh-install");
  const storedConfiguration = JSON.parse(configurationRows[0].data);
  assert.equal(storedConfiguration.siteId, "site-fresh-install");
  assert.deepEqual(storedConfiguration.binding, binding);
  assert.equal(storedConfiguration.configuredAt, "2026-08-30T01:00:00.000Z");

  const items = readCatalogItems(databasePath);
  assert.equal(items.length, 1);
  assert.equal(items[0].itemId, "catalog-fresh-install-grill");
  assert.equal(items[0].sku, "FRESH-INSTALL-GRILL");
  assert.equal(items[0].skuKey, "FRESH-INSTALL-GRILL");
  assert.deepEqual(items[0].stockManagement, {
    mode: "managed",
    status: "active",
    inventorySkuId: "inventory-fresh-install-grill",
  });

  const claimsRows = readClaimRecords(databasePath);
  assert.equal(claimsRows.length, 1);
  assert.equal(claimsRows[0].catalogItemId, "catalog-fresh-install-grill");
  assert.equal(claimsRows[0].request.sku, "FRESH-INSTALL-GRILL");
  assert.equal(claimsRows[0].request.poolId, binding.poolId);

  const listingRows = readStoredRows(databasePath, STOREFRONT_OUT_OF_STOCK_LISTING_COLLECTION);
  assert.equal(listingRows.length, 1);
  assert.equal(listingRows[0].id, "active");
  const storedListing = JSON.parse(listingRows[0].data);
  assert.equal(storedListing.recordKind, "storefront-out-of-stock-listing");
  assert.equal(storedListing.hideOutOfStock, true);
  assert.equal(storedListing.offCatalog, true);
  assert.equal(storedListing.updatedAt, "2026-08-30T03:00:00.000Z");
  assert.deepEqual(readStoreInventoryConfigurations(databasePath), [storedConfiguration]);
});

test("real sqlite v0.8.0 state preserves bindings, sku identities, and listing choices", async (t) => {
  const databasePath = await createRealInventoryDatabase(t, "commerce-inventory-v080-");
  const legacyBinding = {
    providerRef: "dinkuskit.inventory",
    poolId: "pool-v080",
    defaultFulfillmentLocationId: "murphy-nc",
  };
  insertStoredRow(databasePath, STORE_INVENTORY_CONFIGURATIONS_COLLECTION, "configuration-v080", {
    recordKind: "store-inventory-configuration",
    recordId: "configuration-v080",
    configurationKey: "active",
    binding: legacyBinding,
    configuredAt: "2026-08-01T00:00:00.000Z",
    updatedAt: "2026-08-01T00:00:00.000Z",
  }, "v080-configuration");
  insertStoredRow(
    databasePath,
    CATALOG_COLLECTION,
    "item-grill",
    preUpgradeCatalogItem("item-grill", "SMOKY-GRILL", "inventory-sku-grill"),
    "v080-grill",
  );
  insertStoredRow(
    databasePath,
    CATALOG_COLLECTION,
    "item-tongs",
    preUpgradeCatalogItem("item-tongs", "SMOKY-TONGS", "inventory-sku-tongs"),
    "v080-tongs",
  );
  insertStoredRow(databasePath, STOREFRONT_OUT_OF_STOCK_LISTING_COLLECTION, "active", {
    recordKind: "storefront-out-of-stock-listing",
    recordId: "active",
    hideOutOfStock: false,
    offCatalog: true,
    updatedAt: "2026-08-01T00:00:00.000Z",
  }, "v080-listing");
  const seeded = persistedInventorySnapshot(databasePath);
  assert.equal(Object.hasOwn(JSON.parse(seeded.configurations[0].data), "siteId"), false);
  assert.equal(seeded.catalog.length, 2);
  assert.equal(JSON.parse(seeded.listings[0].data).offCatalog, true);

  const { catalog, claims, configurations, listings } = openRealInventoryRepositories(t, databasePath);
  const refused = await createStoreInventoryConfiguration(
    configurations.storage,
    {
      providerRef: "other.inventory",
      poolId: "pool-other",
      defaultFulfillmentLocationId: "other-dock",
    },
    configurationOptions({
      createRecordId: () => {
        throw new Error("mismatched provider must not mint a configuration row");
      },
      createSiteId: () => {
        throw new Error("mismatched provider must not mint a site id");
      },
    }),
  );
  assert.equal(refused.outcome, "migration-required");
  assert.equal(refused.configuration.siteId, "");
  assert.equal(refused.configuration.recordId, "configuration-v080");
  assert.deepEqual(refused.configuration.binding, legacyBinding);
  assert.deepEqual(persistedInventorySnapshot(databasePath), seeded);

  const repaired = await createStoreInventoryConfiguration(
    configurations.storage,
    legacyBinding,
    configurationOptions({
      createRecordId: () => {
        throw new Error("site repair must keep the stored configuration row");
      },
      createSiteId: () => "site-repaired-from-v080",
      now: () => new Date("2026-11-30T00:00:00.000Z"),
    }),
  );
  assert.equal(repaired.outcome, "existing");
  assert.equal(repaired.configuration.siteId, "site-repaired-from-v080");
  assert.equal(repaired.configuration.recordId, "configuration-v080");
  assert.equal(repaired.configuration.configuredAt, "2026-08-01T00:00:00.000Z");
  assert.equal(repaired.configuration.updatedAt, "2026-11-30T00:00:00.000Z");
  assert.deepEqual(repaired.configuration.binding, legacyBinding);
  const repairedRows = readStoredRows(databasePath, STORE_INVENTORY_CONFIGURATIONS_COLLECTION);
  assert.equal(repairedRows.length, 1);
  assert.equal(repairedRows[0].id, "configuration-v080");
  assert.notEqual(repairedRows[0].revision, "v080-configuration");
  const repairedConfiguration = JSON.parse(repairedRows[0].data);
  assert.equal(repairedConfiguration.siteId, "site-repaired-from-v080");
  assert.deepEqual(repairedConfiguration.binding, legacyBinding);
  assert.deepEqual(
    readStoredRows(databasePath, CATALOG_COLLECTION),
    seeded.catalog,
  );
  assert.deepEqual(
    readStoredRows(databasePath, STOREFRONT_OUT_OF_STOCK_LISTING_COLLECTION),
    seeded.listings,
  );

  let providerCalls = 0;
  for (const itemId of ["item-grill", "item-tongs"]) {
    const reopened = await configureCatalogItemInventory(
      {
        catalog: catalog.storage,
        configurations: configurations.storage,
        claims: claims.storage,
      },
      { catalogItemId: itemId },
      {
        resolveProvider: async () => {
          providerCalls += 1;
          throw new Error("provider must stay unused");
        },
      },
    );
    assert.equal(reopened.outcome, "inventory-active");
  }
  assert.equal(providerCalls, 0);
  assert.deepEqual(readStoredRows(databasePath, CATALOG_COLLECTION), seeded.catalog);
  assert.deepEqual(readClaimRecords(databasePath), []);
  const identities = readCatalogItems(databasePath).map((item) => ({
    itemId: item.itemId,
    sku: item.sku,
    skuKey: item.skuKey,
    inventorySkuId: item.stockManagement.inventorySkuId,
  }));
  assert.deepEqual(identities, [
    {
      itemId: "item-grill",
      sku: "SMOKY-GRILL",
      skuKey: "SMOKY-GRILL",
      inventorySkuId: "inventory-sku-grill",
    },
    {
      itemId: "item-tongs",
      sku: "SMOKY-TONGS",
      skuKey: "SMOKY-TONGS",
      inventorySkuId: "inventory-sku-tongs",
    },
  ]);

  const racer = openOutOfStockListingRepository(databasePath);
  t.after(() => racer.db.destroy());
  let raced = false;
  const getVersioned = listings.storage.getVersioned.bind(listings.storage);
  listings.storage.getVersioned = async (id) => {
    const row = await getVersioned(id);
    if (!raced && row && id === "active") {
      raced = true;
      // Return the pre-write revision so the in-flight save loses compare-and-set and retries.
      await racer.storage.put("active", {
        recordKind: "storefront-out-of-stock-listing",
        recordId: "active",
        hideOutOfStock: false,
        offCatalog: true,
        updatedAt: "2026-11-30T01:00:00.000Z",
      });
    }
    return row;
  };
  let conflicts = 0;
  const compareAndSet = listings.storage.compareAndSet.bind(listings.storage);
  listings.storage.compareAndSet = async (...args) => {
    const result = await compareAndSet(...args);
    if (!result.applied) conflicts += 1;
    return result;
  };
  const updatedListing = await setOutOfStockListing(
    listings.storage,
    { hideOutOfStock: true },
    { now: () => new Date("2026-11-30T02:00:00.000Z") },
  );
  assert.equal(raced, true);
  assert.equal(conflicts, 1);
  assert.equal(updatedListing.changed, true);
  assert.equal(updatedListing.listing.hideOutOfStock, true);
  assert.equal(updatedListing.listing.offCatalog, true);
  const listingRows = readStoredRows(databasePath, STOREFRONT_OUT_OF_STOCK_LISTING_COLLECTION);
  assert.equal(listingRows.length, 1);
  const storedListing = JSON.parse(listingRows[0].data);
  assert.equal(storedListing.hideOutOfStock, true);
  assert.equal(storedListing.offCatalog, true);
  assert.equal(storedListing.updatedAt, "2026-11-30T02:00:00.000Z");
  assert.notEqual(listingRows[0].revision, "v080-listing");
  assert.deepEqual(readStoredRows(databasePath, CATALOG_COLLECTION), seeded.catalog);
  assert.deepEqual(
    readStoredRows(databasePath, STORE_INVENTORY_CONFIGURATIONS_COLLECTION),
    repairedRows,
  );

  const preserved = persistedInventorySnapshot(databasePath);
  const refusedAgain = await createStoreInventoryConfiguration(
    configurations.storage,
    {
      providerRef: "other.inventory",
      poolId: "pool-other",
      defaultFulfillmentLocationId: "other-dock",
    },
    configurationOptions({
      createRecordId: () => {
        throw new Error("mismatched provider must not replace the repaired row");
      },
      createSiteId: () => {
        throw new Error("mismatched provider must not replace the repaired site id");
      },
    }),
  );
  assert.equal(refusedAgain.outcome, "migration-required");
  assert.equal(refusedAgain.configuration.siteId, "site-repaired-from-v080");
  assert.deepEqual(refusedAgain.configuration.binding, legacyBinding);
  assert.deepEqual(persistedInventorySnapshot(databasePath), preserved);
  const loaded = await loadStoreInventoryConfiguration(configurations.storage);
  const loadedListing = await loadOutOfStockListing(listings.storage);
  assert.equal(loaded.siteId, "site-repaired-from-v080");
  assert.deepEqual(loaded.binding, legacyBinding);
  assert.equal(loadedListing.hideOutOfStock, true);
  assert.equal(loadedListing.offCatalog, true);
});
