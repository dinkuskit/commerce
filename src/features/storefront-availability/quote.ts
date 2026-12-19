import {
  loadCatalogItemBackorderPolicy,
  resolveCatalogItemPrice,
  resolveCatalogVariantMember,
  variantSelections,
} from "../catalog/kernel/index.js";
import { normalizeStoredStockManagement } from "../inventory-provider/kernel/index.js";
import type { InventoryProviderBinding } from "../inventory-provider/kernel/index.js";
import { loadStoreInventoryConfiguration } from "../inventory-setup/kernel/index.js";
import type { CatalogQuote, CatalogQuoteLine } from "../../handoffs/catalog-quote.js";
import { resolveStorefrontAvailability } from "./resolve.js";
import { REGISTRY_BUILD } from "../../shared/registry-build.js";
import type {
  ResolveStorefrontAvailabilityExecution,
  StorefrontAvailabilityResolverStorage,
} from "./types.js";

type QuoteFailReason = Extract<CatalogQuote, { ok: false }>["reason"];
type LineOutcome =
  | { ok: true; line: CatalogQuoteLine; inventoryBinding?: InventoryProviderBinding; skuId?: string; allowBackorders?: boolean }
  | { ok: false; reason: QuoteFailReason };

function memoGet<K, V>(fn: (key: K) => V): (key: K) => V {
  const seen = new Map<K, V>();
  return (key: K) => {
    let value = seen.get(key);
    if (value === undefined) {
      value = fn(key);
      seen.set(key, value);
    }
    return value;
  };
}

async function resolveQuoteLine(
  storage: StorefrontAvailabilityResolverStorage,
  catalogItemId: string,
  execution: ResolveStorefrontAvailabilityExecution,
): Promise<LineOutcome> {
  const resolved = await resolveCatalogVariantMember(storage.catalog, catalogItemId);
  if (!resolved) return { ok: false, reason: "unavailable" };
  const { item, product, member, parent } = resolved;
  const variant = product && member
    ? { productId: product.productId, selections: variantSelections(product, member), fulfillment: member.fulfillment }
    : undefined;
  if (!(await resolveStorefrontAvailability(storage, { catalogItemId }, execution)).sellable) {
    return { ok: false, reason: "unavailable" };
  }
  const unitPrice = (await resolveCatalogItemPrice(storage.prices, catalogItemId, storage.catalog)).customerPays;
  if (!unitPrice) return { ok: false, reason: "unpriced" };
  const fulfillment = member?.fulfillment ?? item.fulfillment ?? "physical";
  const line: CatalogQuoteLine = { catalogItemId, name: (parent ?? item).name, unitPrice, fulfillment, ...(variant ? { variant } : {}) };
  // A managed item is never sellable on the Registry (see resolve.ts), so this never runs there.
  if (REGISTRY_BUILD) return { ok: true, line };
  const management = normalizeStoredStockManagement(item.stockManagement);
  if (management?.mode !== "managed") return { ok: true, line };
  if (management.status !== "active") return { ok: false, reason: "inventory-setup" };
  const config = await loadStoreInventoryConfiguration(storage.configurations);
  if (!config) return { ok: false, reason: "inventory-unavailable" };
  const { allowBackorders } = await loadCatalogItemBackorderPolicy(storage.backorderPolicies, item.itemId);
  return { ok: true, line, inventoryBinding: config.binding, skuId: management.inventorySkuId, allowBackorders };
}

/** Max concurrent lines per batch; with shared config/settings singleflight memos, inflight stays <= 6. */
const CONCURRENCY_LIMIT = 4;

/**
 * Catalog's answer to Checkout for one basket, in cart order. Reads only
 * Catalog-side storage. The first line that cannot be sold decides the reason.
 */
export async function quoteCatalogBasket(
  storage: StorefrontAvailabilityResolverStorage,
  catalogItemIds: readonly string[],
  execution: ResolveStorefrontAvailabilityExecution,
): Promise<CatalogQuote> {
  if (!catalogItemIds.length) return { ok: true, lines: [] };
  // Request-scoped singleflight memos (never module-scope, never reused across writes).
  const queryMemo = new Map<string, ReturnType<typeof storage.configurations.query>>();
  const memoed: StorefrontAvailabilityResolverStorage = {
    ...storage,
    catalog: { ...storage.catalog, get: memoGet((k: string) => storage.catalog.get(k)) },
    prices: { ...storage.prices, get: memoGet((k: string) => storage.prices.get(k)) },
    ...(storage.manualAvailability ? { manualAvailability: { ...storage.manualAvailability, get: memoGet((k: string) => storage.manualAvailability.get(k)) } } : {}),
    ...(storage.listing ? { listing: { ...storage.listing, get: memoGet((k: string) => storage.listing!.get(k)) } } : {}),
    ...(REGISTRY_BUILD ? {} : {
      ...(storage.backorderPolicies ? { backorderPolicies: { ...storage.backorderPolicies, get: memoGet((k: string) => storage.backorderPolicies.get(k)) } } : {}),
      settings: { ...storage.settings, get: memoGet((k: string) => storage.settings.get(k)) },
      configurations: {
        ...storage.configurations,
        query(...args: Parameters<typeof storage.configurations.query>) {
          const key = JSON.stringify(args);
          let p = queryMemo.get(key);
          if (!p) { p = storage.configurations.query(...args); queryMemo.set(key, p); }
          return p;
        },
      },
    }),
  };
  let memoedExecution = execution;
  if (!REGISTRY_BUILD && typeof execution.resolveProvider === "function") {
    const resolve = execution.resolveProvider;
    const providerMemo = new Map<string, ReturnType<typeof resolve>>();
    memoedExecution = {
      ...execution,
      resolveProvider(config) {
        const key = JSON.stringify(config.binding);
        let p = providerMemo.get(key);
        if (!p) { p = resolve(config); providerMemo.set(key, p); }
        return p;
      },
    };
  }

  const lines: CatalogQuoteLine[] = [];
  let inventory: InventoryProviderBinding | undefined;
  for (let i = 0; i < catalogItemIds.length; i += CONCURRENCY_LIMIT) {
    const batch = catalogItemIds.slice(i, i + CONCURRENCY_LIMIT);
    const settled = await Promise.allSettled(batch.map((id) => resolveQuoteLine(memoed, id, memoedExecution)));
    for (const result of settled) {
      if (result.status === "rejected") throw result.reason;
      const v = result.value;
      if (!v.ok) return { ok: false, reason: v.reason };
      if (!REGISTRY_BUILD && v.inventoryBinding) {
        inventory = v.inventoryBinding;
        v.line.stock = { skuId: v.skuId!, allowBackorders: v.allowBackorders! };
      }
      lines.push(v.line);
    }
  }
  return { ok: true, lines, ...(inventory ? { inventory } : {}) };
}
