import { REGISTRY_BUILD } from "../../shared/registry-build.js";
import { utcTimestamp } from "../../shared/clock.js";
import { catalogFail, catalogStorage } from "./errors.js";
import { normalizeCreateCatalogItemInput } from "./normalize.js";
import { creationOf } from "./product-state.js";
import {
  assertCatalogStorageConstraints,
  findUniqueViolation,
} from "./storage-constraints.js";
import type {
  CatalogItemRecord,
  CatalogFulfillment,
  CatalogCreationPayload,
  CatalogStorage,
  CreateCatalogItemResult,
  NormalizedCreateCatalogItemInput,
  CatalogVariantProduct,
} from "./types.js";
import {
  createInitialStockManagement,
  normalizeStoredStockManagement,
} from "../inventory-provider/kernel/index.js";

export interface CreateCatalogItemOptions {
  /** Trusted host collection name, never taken from clerk input. */
  collection?: string;
  /** Trusted installed plugin namespace, never taken from clerk input. */
  pluginId?: string;
  createId?: () => string;
  now?: () => Date;
  /** The product is written off the shop (a Draft) in its first write. */
  offSale?: true;
  /** This invocation already proved the unique indexes, so one request making several variants proves them once. */
  proven?: boolean;
  /** Internal member linkage must be durable before a parent commits membership. */
  variantMember?: {
    productId: string;
    selections: import("./types.js").CatalogVariantSelection[];
    fulfillment: import("./types.js").CatalogFulfillment;
  };
}

function sameCommandPayload(
  item: CatalogItemRecord,
  input: NormalizedCreateCatalogItemInput,
): boolean {
  const original = creationOf(item);
  return (
    item.commandId === input.commandId &&
    original.kind === input.kind &&
    original.name === input.name &&
    original.sku === input.sku &&
    original.skuKey === input.skuKey &&
    original.manageStock === input.creationIntent.manageStock &&
    original.fulfillment === input.fulfillment
  );
}

/** A newly created product, or a legacy product about to receive its first option. */
export function initialVariants(productId: string, fulfillment: CatalogFulfillment): CatalogVariantProduct {
  return {
    schema: "dinkuskit.commerce.product-variants/v1", productId, revision: 0, defaultMemberId: productId,
    options: [], members: [{ catalogItemId: productId, selections: [], fulfillment }],
  };
}

async function findCommand(storage: CatalogStorage, commandId: string): Promise<CatalogItemRecord | null> {
  const result = await catalogStorage(() => storage.query({ where: { commandId }, limit: 2 }), "catalog command lookup failed");
  const items = result.items.map(({ data }) => data).filter((r): r is CatalogItemRecord => r.recordKind === "catalog-item").map(r => ({
    ...r, creationIntent: r.creationIntent ?? { manageStock: false },
    stockManagement: r.stockManagement === undefined ? createInitialStockManagement(false) : normalizeStoredStockManagement(r.stockManagement),
  }));
  if (items.length > 1) catalogFail("STORAGE_CONSTRAINTS_UNAVAILABLE", "catalog command uniqueness untrustworthy");
  return items[0] ?? null;
}

function resolveExistingCommand(existing: CatalogItemRecord, input: NormalizedCreateCatalogItemInput, options: CreateCatalogItemOptions): CreateCatalogItemResult {
  const vm = options.variantMember;
  if (JSON.stringify([existing.variantProductId, existing.variantSelections, existing.variantFulfillment]) !== JSON.stringify([vm?.productId, vm?.selections, vm?.fulfillment]))
    catalogFail("COMMAND_CONFLICT", "commandId belongs to another member");
  if (!sameCommandPayload(existing, input)) catalogFail("COMMAND_CONFLICT", "commandId used with other input");
  return { created: false, item: existing };
}

export async function createCatalogItem(storage: CatalogStorage, rawInput: unknown, options: CreateCatalogItemOptions = {}): Promise<CreateCatalogItemResult> {
  const input = normalizeCreateCatalogItemInput(rawInput);
  if (!options.proven) await assertCatalogStorageConstraints(storage, options.collection, options.pluginId);
  const existing = await findCommand(storage, input.commandId);
  if (existing) return resolveExistingCommand(existing, input, options);
  const asked = { kind: input.kind, name: input.name, sku: input.sku, skuKey: input.skuKey }, vm = options.variantMember;
  // Only library callers can inject an ID generator or a clock.
  const itemId = REGISTRY_BUILD ? crypto.randomUUID() : (options.createId ?? (() => globalThis.crypto.randomUUID()))();
  const item: CatalogItemRecord = {
    recordKind: "catalog-item", itemId, ...input, state: "draft", ...options.offSale && { offSale: true },
    createdAt: REGISTRY_BUILD ? utcTimestamp() : (options.now ?? (() => new Date()))().toISOString(),
    ...vm && { variantProductId: vm.productId, variantSelections: vm.selections, variantFulfillment: vm.fulfillment },
    creationPayload: { ...asked, manageStock: input.creationIntent.manageStock, ...input.fulfillment !== undefined && { fulfillment: input.fulfillment } },
    ...input.fulfillment !== undefined && !vm && { variantProduct: {
      creationPayload: JSON.stringify({ commandId: input.commandId, fulfillment: input.fulfillment, ...asked }),
      ...initialVariants(itemId, input.fulfillment),
    } },
  };
  try {
    await storage.put(itemId, item);
    return { created: true, item };
  } catch (error) {
    const uniqueField = await findUniqueViolation(error, options.collection, options.pluginId);
    if (!uniqueField) catalogFail("STORAGE_UNAVAILABLE", "catalog item create failed", { cause: error });
    const concurrent = await findCommand(storage, input.commandId);
    if (concurrent) return resolveExistingCommand(concurrent, input, options);
    if (uniqueField === "skuKey") catalogFail("SKU_CONFLICT", "sku is already assigned to another catalog item");
    catalogFail("STORAGE_CONSTRAINTS_UNAVAILABLE", "catalog command conflict unresolved", { cause: error });
  }
}
