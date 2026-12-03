import { catalogRoot, saveProductData } from "../catalog/kernel/index.js";
import { isRecord } from "../../shared/record.js";
import type {
  CatalogItemRecord,
  CatalogStorageRecord,
} from "../catalog/kernel/index.js";
import {
  ManagedSkuRegistrationError,
  createManagedSkuRegistrationClaimKey,
  createManagedSkuRegistrationClaimPort,
  normalizeManagedSkuRegistration,
  normalizeManagedSkuRegistrationRejection,
  normalizeStoredStockManagement,
  retryManagedSkuRegistration,
  startManagedSkuRegistration,
  type ManagedSkuRegistration,
  type ManagedStockManagement,
  type ManagedStockPersistObservation,
  type PersistManagedStockManagement,
  type SetupPendingManagedStockManagement,
} from "../inventory-provider/index.js";
import { InventorySetupError } from "./errors.js";
import { loadStoreInventoryConfiguration } from "./store-configuration.js";
import type {
  ConfigureCatalogItemInventoryResult,
  ConfigureInventoryExecution,
  InventorySetupStorage,
  StoreInventoryConfigurationRecord,
} from "./types.js";

function setupError(
  code: ConstructorParameters<typeof InventorySetupError>[0],
  message: string,
  options?: ErrorOptions,
): never {
  throw new InventorySetupError(code, message, options);
}

interface ConfigureInventoryInput {
  catalogItemId: string;
}

function normalizeInput(value: unknown): ConfigureInventoryInput {
  if (!isRecord(value)) {
    setupError("INVALID_INPUT", "Configure Inventory input must be an object");
  }
  const input = value as Record<string, unknown>;
  if (
    Object.keys(input).length !== 1 ||
    !Object.hasOwn(input, "catalogItemId") ||
    typeof input.catalogItemId !== "string" ||
    input.catalogItemId.trim().length === 0
  ) {
    setupError("INVALID_INPUT", "Configure Inventory accepts only catalogItemId");
  }
  return { catalogItemId: input.catalogItemId.trim() };
}

async function loadCatalogItem(
  storage: InventorySetupStorage["catalog"],
  catalogItemId: string,
): Promise<CatalogItemRecord> {
  let stored: CatalogStorageRecord | null;
  try {
    stored = await storage.get(catalogItemId);
  } catch (error) {
    setupError("STORAGE_UNAVAILABLE", "catalog item lookup failed",
      { cause: error });
  }
  if (stored === null || stored.recordKind !== "catalog-item") {
    setupError("CATALOG_ITEM_NOT_FOUND", "catalog item was not found");
  }
  if (stored.itemId !== catalogItemId) {
    setupError("STORAGE_UNAVAILABLE", "stored catalog item identity does not match its key");
  }
  if (stored.variantProductId) stored = (await catalogRoot(storage, catalogItemId)).current;
  return {
    ...stored,
    creationIntent: stored.creationIntent ?? { manageStock: false },
    stockManagement: normalizeStoredStockManagement(stored.stockManagement),
  };
}

function currentResult(
  item: CatalogItemRecord,
  configuration: StoreInventoryConfigurationRecord,
): ConfigureCatalogItemInventoryResult | null {
  const state = item.stockManagement;
  if (state.mode !== "managed") return null;
  if (state.status === "setup-pending") {
    return { outcome: "registration-pending", poolId: configuration.binding.poolId, item };
  }
  if (state.status === "needs-review") {
    return {
      outcome: "existing-sku-review-required",
      poolId: configuration.binding.poolId,
      item,
    };
  }
  if (state.status === "active") {
    return { outcome: "inventory-active", poolId: configuration.binding.poolId, item };
  }
  return null;
}

interface CatalogPersistResult {
  item: CatalogItemRecord;
  observation?: ManagedStockPersistObservation;
}

function readRegistration(value: unknown): ManagedSkuRegistration | null {
  try {
    return normalizeManagedSkuRegistration(value);
  } catch (error) {
    if (error instanceof ManagedSkuRegistrationError) return null;
    throw error;
  }
}

function readClassifiableStock(value: unknown): ManagedStockManagement | null {
  if (!isRecord(value) || value.mode !== "managed") return null;
  if (value.status === "setup-required") return { mode: "managed", status: "setup-required" };
  if (value.status === "setup-pending") {
    const registration = readRegistration(value.registration);
    return registration ? { mode: "managed", status: "setup-pending", registration } : null;
  }
  if (value.status === "setup-needs-attention") {
    const registration = readRegistration(value.registration);
    let rejection: { code: string; message: string } | null = null;
    try {
      rejection = normalizeManagedSkuRegistrationRejection(value.rejection);
    } catch (error) {
      if (!(error instanceof ManagedSkuRegistrationError)) throw error;
    }
    return registration && rejection
      ? { mode: "managed", status: "setup-needs-attention", registration, rejection }
      : null;
  }
  if (value.status === "active") {
    if (typeof value.inventorySkuId !== "string" || value.inventorySkuId.trim().length === 0) return null;
    return { mode: "managed", status: "active", inventorySkuId: value.inventorySkuId.trim() };
  }
  if (value.status === "needs-review") {
    if (!isRecord(value.candidate)) return null;
    const candidate = value.candidate;
    if (
      typeof candidate.inventorySkuId !== "string" || candidate.inventorySkuId.trim().length === 0 ||
      typeof candidate.sku !== "string" || candidate.sku.trim().length === 0 ||
      typeof candidate.displayName !== "string" || candidate.displayName.trim().length === 0
    ) return null;
    return {
      mode: "managed",
      status: "needs-review",
      candidate: {
        inventorySkuId: candidate.inventorySkuId.trim(),
        sku: candidate.sku.trim(),
        displayName: candidate.displayName.trim(),
      },
    };
  }
  return null;
}

function sameRegistration(left: ManagedSkuRegistration, right: ManagedSkuRegistration): boolean {
  return left.operationId === right.operationId
    && left.request.poolId === right.request.poolId
    && left.request.sku === right.request.sku
    && left.request.displayNameIfNew === right.request.displayNameIfNew;
}

function classifyStockWrite(
  currentRaw: unknown,
  incoming: ManagedStockManagement,
): ManagedStockPersistObservation | null {
  const current = readClassifiableStock(currentRaw);
  if (!current) return null;
  if (incoming.status === "setup-pending") {
    if (current.status === "setup-required") return null;
    if (current.status === "setup-needs-attention") {
      return current.registration.operationId === incoming.registration.operationId
        ? { disposition: "current", state: current }
        : null;
    }
    if (current.status === "setup-pending") {
      return {
        disposition: sameRegistration(current.registration, incoming.registration)
          ? "pending-held"
          : "current",
        state: current,
      };
    }
    return { disposition: "current", state: current };
  }
  if (current.status === "setup-pending" || current.status === "setup-required") return null;
  return { disposition: "current", state: current };
}

function keptCatalogItem(
  item: CatalogItemRecord,
  observation: ManagedStockPersistObservation,
): CatalogPersistResult {
  return {
    item: { ...item, stockManagement: observation.state },
    observation,
  };
}

async function persistManagedCatalogState(
  storage: InventorySetupStorage["catalog"],
  catalogItemId: string,
  stockManagement: ManagedStockManagement,
): Promise<CatalogPersistResult> {
  let latest;
  try {
    latest = await storage.getVersioned(catalogItemId);
  } catch (error) {
    setupError("STORAGE_UNAVAILABLE", "catalog inventory state update failed",
      { cause: error });
  }
  if (latest === null || latest.value.recordKind !== "catalog-item") {
    setupError("CATALOG_ITEM_NOT_FOUND", "catalog item was not found");
  }
  if (latest.value.variantProductId) {
    try {
      return await saveProductData(storage, catalogItemId, (data, item) => {
        if (normalizeStoredStockManagement(item.stockManagement).mode !== "managed")
          setupError("MANAGE_STOCK_REQUIRED", "Manage Stock was disabled before Inventory setup finished");
        const kept = classifyStockWrite(item.stockManagement, stockManagement);
        if (kept) return keptCatalogItem(item, kept);
        data.items[catalogItemId] = { ...data.items[catalogItemId], stockManagement };
        return { item: { ...item, stockManagement } };
      });
    } catch (error) {
      if (error instanceof InventorySetupError) throw error;
      setupError("STORAGE_UNAVAILABLE", error instanceof Error ? error.message : "catalog inventory state update failed", { cause: error });
    }
  }
  if (normalizeStoredStockManagement(latest.value.stockManagement).mode !== "managed") {
    setupError("MANAGE_STOCK_REQUIRED", "Manage Stock was disabled before Inventory setup finished");
  }
  const kept = classifyStockWrite(latest.value.stockManagement, stockManagement);
  if (kept) return keptCatalogItem(latest.value, kept);
  const next: CatalogItemRecord = {
    ...latest.value,
    stockManagement,
  };
  let applied;
  try {
    applied = await storage.compareAndSet(catalogItemId, latest.revision, next);
  } catch (error) {
    setupError("STORAGE_UNAVAILABLE", "catalog inventory state update failed",
      { cause: error });
  }
  if (!applied.applied) {
    let again;
    try {
      again = await storage.getVersioned(catalogItemId);
    } catch (error) {
      setupError("STORAGE_UNAVAILABLE", "catalog inventory state update failed",
        { cause: error });
    }
    if (again === null || again.value.recordKind !== "catalog-item") {
      setupError("CATALOG_ITEM_NOT_FOUND", "catalog item was not found");
    }
    if (normalizeStoredStockManagement(again.value.stockManagement).mode !== "managed") {
      setupError("MANAGE_STOCK_REQUIRED", "Manage Stock was disabled before Inventory setup finished");
    }
    const raced = classifyStockWrite(again.value.stockManagement, stockManagement);
    if (raced) return keptCatalogItem(again.value, raced);
    setupError("STORAGE_UNAVAILABLE", "catalog inventory state update lost to a concurrent write");
  }
  return { item: next };
}

function canResumeClaim(
  stored: ManagedStockManagement,
  claimed: SetupPendingManagedStockManagement,
): boolean {
  if (stored.status === "setup-required") return true;
  return stored.status === "setup-needs-attention"
    && stored.registration.operationId !== claimed.registration.operationId;
}

function outcomeForState(state: ManagedStockManagement) {
  if (state.status === "active") return "inventory-active" as const;
  if (state.status === "needs-review") return "existing-sku-review-required" as const;
  if (state.status === "setup-needs-attention") {
    return "registration-needs-attention" as const;
  }
  return "registration-pending" as const;
}

async function resolveProvider(
  configuration: StoreInventoryConfigurationRecord,
  execution: ConfigureInventoryExecution,
) {
  if (typeof execution.resolveProvider !== "function") {
    setupError("PROVIDER_UNAVAILABLE", "configured Inventory provider is not installed in this runtime");
  }
  try {
    const provider = await execution.resolveProvider(configuration);
    if (!provider) {
      setupError("PROVIDER_UNAVAILABLE", "configured Inventory provider is not installed in this runtime");
    }
    return provider;
  } catch (error) {
    if (error instanceof InventorySetupError) throw error;
    setupError("PROVIDER_UNAVAILABLE", "configured Inventory provider could not be resolved",
      { cause: error });
  }
}

export async function configureCatalogItemInventory(
  storage: InventorySetupStorage,
  rawInput: unknown,
  execution: ConfigureInventoryExecution = {},
): Promise<ConfigureCatalogItemInventoryResult> {
  const input = normalizeInput(rawInput);
  const item = await loadCatalogItem(storage.catalog, input.catalogItemId);
  if (item.stockManagement.mode !== "managed") {
    setupError("MANAGE_STOCK_REQUIRED", "Manage Stock must be enabled before configuring Inventory");
  }

  const configuration = await loadStoreInventoryConfiguration(storage.configurations);
  if (!configuration) {
    return {
      outcome: "inventory-setup-required",
      catalogItemId: input.catalogItemId,
      actionLabel: "Configure Inventory",
    };
  }

  const existing = currentResult(item, configuration);
  if (existing) return existing;

  const provider = await resolveProvider(configuration, execution);
  const claimPort = createManagedSkuRegistrationClaimPort(storage.claims, {
    createRecordId: execution.createClaimRecordId,
    now: execution.now,
  });
  let persistedItem = item;
  const persistStock: PersistManagedStockManagement = async (stockManagement) => {
    const saved = await persistManagedCatalogState(
      storage.catalog,
      item.itemId,
      stockManagement,
    );
    persistedItem = saved.item;
    return saved.observation;
  };
  const rejectedOperationId =
    item.stockManagement.status === "setup-needs-attention"
      ? item.stockManagement.registration.operationId
      : undefined;
  const started = await startManagedSkuRegistration(
    item.stockManagement,
    configuration.binding,
    { sku: item.sku, productTitle: item.name },
    {
      provider,
      catalogItemId: item.itemId,
      claimKey: createManagedSkuRegistrationClaimKey({
        catalogItemId: item.itemId,
        rejectedOperationId,
      }),
      claim: claimPort.claim,
      createOperationId: execution.createOperationId,
      persist: persistStock,
    },
  );

  if (started.outcome === "already-claimed") {
    const latest = await loadCatalogItem(storage.catalog, item.itemId);
    const stored = latest.stockManagement;
    if (
      stored.mode === "managed" &&
      started.sameRequest &&
      canResumeClaim(stored, started.state)
    ) {
      const resumed = await retryManagedSkuRegistration(started.state, {
        provider,
        persist: persistStock,
      });
      return {
        outcome: outcomeForState(resumed),
        poolId: configuration.binding.poolId,
        item: persistedItem,
      };
    }
    if (stored.mode === "managed" && !canResumeClaim(stored, started.state)) {
      return {
        outcome: outcomeForState(stored),
        poolId: configuration.binding.poolId,
        item: latest,
        concurrent: true,
        sameRequest: started.sameRequest,
      };
    }
    return {
      outcome: "registration-pending",
      poolId: configuration.binding.poolId,
      item: { ...item, stockManagement: started.state },
      concurrent: true,
      sameRequest: started.sameRequest,
    };
  }

  return {
    outcome: outcomeForState(started.state),
    poolId: configuration.binding.poolId,
    item: persistedItem,
  };
}
