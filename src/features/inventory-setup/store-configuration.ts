import { isRecord } from "../../shared/record.js";
import { namesIndex, uniqueIndexNames } from "../../shared/unique-index.js";
import {
  InventoryProviderBindingError,
  normalizeInventoryProviderBinding,
  type InventoryProviderBinding,
} from "../inventory-provider/kernel/index.js";
import { InventorySetupError } from "./errors.js";
import { loadStoreInventoryConfiguration } from "./store-configuration-read.js";
import {
  STORE_INVENTORY_CONFIGURATIONS_COLLECTION,
  type CreateStoreInventoryConfigurationOptions,
  type CreateStoreInventoryConfigurationResult,
  type StoreInventoryConfigurationRecord,
  type StoreInventoryConfigurationStorage,
  type StoreInventoryConfigurationStorageRecord,
} from "./types.js";

export { loadStoreInventoryConfiguration } from "./store-configuration-read.js";

export type StoreInventoryConfigurationUniqueField = "configurationKey";

const COMMERCE_PLUGIN_ID = "dinkus-commerce";
const CONFIGURATION_KEY = "active" as const;
const INDEX_NAME =
  `uidx_plugin_${COMMERCE_PLUGIN_ID}_${STORE_INVENTORY_CONFIGURATIONS_COLLECTION}_configurationKey`;

function fail(
  code: "INVALID_CONFIGURATION" | "STORAGE_CONSTRAINTS_UNAVAILABLE" | "STORAGE_UNAVAILABLE",
  message: string,
  cause?: unknown,
): InventorySetupError {
  return new InventorySetupError(code, message, cause === undefined ? undefined : { cause });
}

function asNonEmptyString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw fail("INVALID_CONFIGURATION", `${field} must be a non-empty string`);
  }
  return value.trim();
}

function normalizeConfigurationInput(value: unknown) {
  if (!isRecord(value)) {
    throw fail("INVALID_CONFIGURATION", "inventory configuration must be an object");
  }
  const input = value as Record<string, unknown>;
  const allowed = new Set([
    "providerRef",
    "poolId",
    "defaultFulfillmentLocationId",
  ]);
  if (Object.keys(input).some((key) => !allowed.has(key))) {
    throw fail(
      "INVALID_CONFIGURATION",
      "inventory configuration contains a caller-controlled field",
    );
  }
  try {
    return normalizeInventoryProviderBinding(input);
  } catch (error) {
    if (error instanceof InventoryProviderBindingError) {
      throw fail("INVALID_CONFIGURATION", error.message, error);
    }
    throw error;
  }
}

function errorChain(error: unknown): unknown[] {
  const chain: unknown[] = [];
  let current = error;
  for (let depth = 0; current && depth < 6; depth += 1) {
    chain.push(current);
    if (typeof current !== "object" || !("cause" in current)) break;
    current = (current as { cause?: unknown }).cause;
  }
  return chain;
}

function isConfigurationKeyViolation(error: unknown): boolean {
  let text = "";
  let coded = false;
  const properties: Array<Record<string, unknown>> = [];
  for (const entry of errorChain(error)) {
    if (entry instanceof Error) text += `\n${entry.message}`;
    if (typeof entry === "object" && entry !== null) {
      const object = entry as Record<string, unknown>;
      properties.push(object);
      text += `\n${String(object.message ?? "")}`;
      coded ||= ["23505", "SQLITE_CONSTRAINT", "SQLITE_CONSTRAINT_UNIQUE"].includes(
        String(object.code ?? ""),
      );
    }
  }
  const named = namesIndex(text, properties, uniqueIndexNames(COMMERCE_PLUGIN_ID, STORE_INVENTORY_CONFIGURATIONS_COLLECTION, "configurationKey"));
  return (
    named &&
    (coded ||
      /unique constraint failed/i.test(text) ||
      /duplicate key value violates unique constraint/i.test(text))
  );
}

export function storeInventoryConfigurationUniqueIndexName(
  field: StoreInventoryConfigurationUniqueField,
): string {
  if (field !== "configurationKey") {
    throw fail("INVALID_CONFIGURATION", "unknown inventory configuration unique field");
  }
  return INDEX_NAME;
}

function makeProbe(
  recordId: string,
  configurationKey: string,
): StoreInventoryConfigurationStorageRecord {
  return {
    recordKind: "store-inventory-configuration-probe",
    recordId,
    configurationKey,
    siteId: `probe-site-${recordId}`,
    binding: {
      providerRef: `probe-provider-${recordId}`,
      poolId: `probe-pool-${recordId}`,
      defaultFulfillmentLocationId: `probe-location-${recordId}`,
    },
    configuredAt: "1970-01-01T00:00:00.000Z",
    updatedAt: "1970-01-01T00:00:00.000Z",
  };
}

async function assertConfigurationKeyConstraint(
  storage: StoreInventoryConfigurationStorage,
): Promise<void> {
  const token = globalThis.crypto.randomUUID();
  const key = `__DINKUS_STORE_CONFIGURATION_PROBE__${token}`;
  const records = [
    makeProbe(`configuration-probe-left-${token}`, key),
    makeProbe(`configuration-probe-right-${token}`, key),
  ];
  const attempted: StoreInventoryConfigurationStorageRecord[] = [];
  try {
    for (const record of records) {
      attempted.push(record);
      try {
        await storage.put(record.recordId, record);
      } catch (error) {
        if (isConfigurationKeyViolation(error)) return;
        throw fail(
          "STORAGE_CONSTRAINTS_UNAVAILABLE",
          "store inventory configuration uniqueness could not be proven",
          error,
        );
      }
    }
    throw fail(
      "STORAGE_CONSTRAINTS_UNAVAILABLE",
      "store inventory configuration unique constraint is not active",
    );
  } finally {
    let cleanupCause: unknown;
    for (const record of attempted.reverse()) {
      try {
        await storage.delete(record.recordId);
      } catch (error) {
        cleanupCause ??= error;
      }
    }
    if (cleanupCause !== undefined) {
      throw fail(
        "STORAGE_CONSTRAINTS_UNAVAILABLE",
        "store inventory configuration probe cleanup failed",
        cleanupCause,
      );
    }
  }
}

function resolveExisting(
  configuration: StoreInventoryConfigurationRecord,
  requested: ReturnType<typeof normalizeInventoryProviderBinding>,
  storage: StoreInventoryConfigurationStorage,
  now: () => Date,
): Promise<CreateStoreInventoryConfigurationResult> | CreateStoreInventoryConfigurationResult {
  if (
    configuration.binding.providerRef !== requested.providerRef ||
    configuration.binding.poolId !== requested.poolId
  ) {
    return { outcome: "migration-required", configuration };
  }
  if (
    configuration.binding.defaultFulfillmentLocationId ===
    requested.defaultFulfillmentLocationId
  ) {
    return { outcome: "existing", configuration };
  }
  const updated: StoreInventoryConfigurationRecord = {
    ...configuration,
    binding: requested,
    updatedAt: now().toISOString(),
  };
  return storage
    .put(updated.recordId, updated)
    .then(() => ({ outcome: "location-updated" as const, configuration: updated }))
    .catch((error: unknown) => {
      throw fail("STORAGE_UNAVAILABLE", "store inventory configuration update failed", error);
    });
}

interface VersionedConfigurationStorage {
  getVersioned(id: string): Promise<{ value: unknown; revision: string } | null>;
  compareAndSet(
    id: string,
    expectedRevision: string | null,
    data: StoreInventoryConfigurationRecord,
  ): Promise<{ applied: boolean }>;
}

function versionedConfigurationStorage(
  storage: StoreInventoryConfigurationStorage,
): VersionedConfigurationStorage | null {
  const candidate: unknown = storage;
  if (!isRecord(candidate)) return null;
  if (typeof candidate.getVersioned !== "function" || typeof candidate.compareAndSet !== "function") {
    return null;
  }
  return candidate as unknown as VersionedConfigurationStorage;
}

function storedText(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

async function readActiveConfigurationRow(
  storage: StoreInventoryConfigurationStorage,
): Promise<{ id: string; data: unknown } | null> {
  let result;
  try {
    result = await storage.query({ where: { configurationKey: CONFIGURATION_KEY }, limit: 2 });
  } catch (error) {
    throw fail("STORAGE_UNAVAILABLE", "inventory configuration lookup failed", error);
  }
  if (result.hasMore || result.items.length > 1) {
    throw fail("STORAGE_CONSTRAINTS_UNAVAILABLE", "inventory configuration is ambiguous");
  }
  const row = result.items[0];
  if (!row) return null;
  if (typeof row.id !== "string" || row.id.trim().length === 0) {
    throw fail(
      "STORAGE_CONSTRAINTS_UNAVAILABLE",
      "store inventory configuration winner could not be loaded",
    );
  }
  return { id: row.id, data: row.data };
}

function usableBinding(value: unknown): InventoryProviderBinding | null {
  try {
    return normalizeInventoryProviderBinding(value);
  } catch (error) {
    if (error instanceof InventoryProviderBindingError) return null;
    throw error;
  }
}

async function repairIncompleteConfiguration(
  storage: StoreInventoryConfigurationStorage,
  raw: { id: string; data: unknown },
  requested: InventoryProviderBinding,
  options: CreateStoreInventoryConfigurationOptions,
  now: () => Date,
): Promise<CreateStoreInventoryConfigurationResult> {
  const versioned = versionedConfigurationStorage(storage);
  if (!versioned) {
    throw fail(
      "STORAGE_CONSTRAINTS_UNAVAILABLE",
      "store inventory configuration winner could not be loaded",
    );
  }
  let latest;
  try {
    latest = await versioned.getVersioned(raw.id);
  } catch (error) {
    throw fail("STORAGE_UNAVAILABLE", "inventory configuration lookup failed", error);
  }
  const repairedAlready = await loadStoreInventoryConfiguration(storage);
  if (repairedAlready) return resolveExisting(repairedAlready, requested, storage, now);
  if (!latest || !isRecord(latest.value) || typeof latest.revision !== "string" || latest.revision.length === 0) {
    throw fail(
      "STORAGE_CONSTRAINTS_UNAVAILABLE",
      "store inventory configuration winner could not be loaded",
    );
  }
  const record = latest.value;
  if (
    record.recordKind !== "store-inventory-configuration" ||
    record.configurationKey !== CONFIGURATION_KEY
  ) {
    throw fail(
      "STORAGE_CONSTRAINTS_UNAVAILABLE",
      "store inventory configuration winner could not be loaded",
    );
  }
  // Site identity is the only gap this write may fill. A stored provider and pool
  // stay as stored; a missing or different binding is refused before the write.
  const preservedBinding = usableBinding(record.binding);
  if (
    preservedBinding &&
    (preservedBinding.providerRef !== requested.providerRef ||
      preservedBinding.poolId !== requested.poolId)
  ) {
    return {
      outcome: "migration-required",
      configuration: {
        recordKind: "store-inventory-configuration",
        recordId: storedText(record.recordId) || raw.id,
        configurationKey: CONFIGURATION_KEY,
        siteId: storedText(record.siteId),
        binding: preservedBinding,
        configuredAt: storedText(record.configuredAt),
        updatedAt: storedText(record.updatedAt),
      },
    };
  }
  if (
    !preservedBinding ||
    storedText(record.siteId).length > 0 ||
    storedText(record.configuredAt).length === 0 ||
    storedText(record.updatedAt).length === 0
  ) {
    throw fail(
      "STORAGE_CONSTRAINTS_UNAVAILABLE",
      "stored inventory configuration is incomplete",
    );
  }
  const timestamp = now().toISOString();
  const repaired: StoreInventoryConfigurationRecord = {
    recordKind: "store-inventory-configuration",
    recordId: raw.id,
    configurationKey: CONFIGURATION_KEY,
    siteId: asNonEmptyString(
      (options.createSiteId ?? (() => globalThis.crypto.randomUUID()))(),
      "siteId",
    ),
    binding: preservedBinding,
    configuredAt: storedText(record.configuredAt),
    updatedAt: timestamp,
  };
  let applied;
  try {
    applied = await versioned.compareAndSet(raw.id, latest.revision, repaired);
  } catch (error) {
    throw fail("STORAGE_UNAVAILABLE", "store inventory configuration write failed", error);
  }
  if (!applied.applied) {
    const winner = await loadStoreInventoryConfiguration(storage);
    if (!winner) {
      throw fail(
        "STORAGE_UNAVAILABLE",
        "store inventory configuration update lost to a concurrent write",
      );
    }
    return resolveExisting(winner, requested, storage, now);
  }
  const confirmed = await loadStoreInventoryConfiguration(storage);
  if (!confirmed) {
    throw fail(
      "STORAGE_CONSTRAINTS_UNAVAILABLE",
      "store inventory configuration winner could not be loaded",
    );
  }
  return resolveExisting(confirmed, requested, storage, now);
}

async function adoptUnreadableConfiguration(
  storage: StoreInventoryConfigurationStorage,
  requested: InventoryProviderBinding,
  options: CreateStoreInventoryConfigurationOptions,
  now: () => Date,
  cause: unknown,
): Promise<CreateStoreInventoryConfigurationResult> {
  const raw = await readActiveConfigurationRow(storage);
  if (!raw) {
    throw fail(
      "STORAGE_CONSTRAINTS_UNAVAILABLE",
      "store inventory configuration winner could not be loaded",
      cause,
    );
  }
  return repairIncompleteConfiguration(storage, raw, requested, options, now);
}

export async function createStoreInventoryConfiguration(
  storage: StoreInventoryConfigurationStorage,
  rawBinding: unknown,
  options: CreateStoreInventoryConfigurationOptions = {},
): Promise<CreateStoreInventoryConfigurationResult> {
  const requested = normalizeConfigurationInput(rawBinding);
  const now = options.now ?? (() => new Date());
  const existing = await loadStoreInventoryConfiguration(storage);
  if (existing) return resolveExisting(existing, requested, storage, now);
  const incomplete = await readActiveConfigurationRow(storage);
  if (incomplete) {
    return repairIncompleteConfiguration(storage, incomplete, requested, options, now);
  }

  await assertConfigurationKeyConstraint(storage);
  const timestamp = now().toISOString();
  const configuration: StoreInventoryConfigurationRecord = {
    recordKind: "store-inventory-configuration",
    recordId: asNonEmptyString(
      (options.createRecordId ?? (() => globalThis.crypto.randomUUID()))(),
      "recordId",
    ),
    configurationKey: CONFIGURATION_KEY,
    siteId: asNonEmptyString(
      (options.createSiteId ?? (() => globalThis.crypto.randomUUID()))(),
      "siteId",
    ),
    binding: requested,
    configuredAt: timestamp,
    updatedAt: timestamp,
  };

  try {
    await storage.put(configuration.recordId, configuration);
    return { outcome: "created", configuration };
  } catch (error) {
    if (!isConfigurationKeyViolation(error)) {
      throw fail("STORAGE_UNAVAILABLE", "store inventory configuration write failed", error);
    }
    const winner = await loadStoreInventoryConfiguration(storage);
    if (!winner) return adoptUnreadableConfiguration(storage, requested, options, now, error);
    return resolveExisting(winner, requested, storage, now);
  }
}
