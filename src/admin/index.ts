import type { BlockResponse } from "@emdash-cms/blocks";
import type { PluginContext, SandboxedRouteContext } from "emdash/plugin";
import type { StorageCollection } from "emdash";
import { loadCheckoutContactRequirements, merchantStoreSettingsBlocks, merchantStoreSettingsInteraction } from "../features/store-settings/kernel/index.js";
import { resolveCatalogVariantMembers, type CatalogVariantReader } from "../features/catalog/kernel/index.js";
import { listPaidOrders, type CheckoutRecord } from "../features/checkout/kernel/index.js";
import { ordersBlocks, ordersInteraction, type ShipItemLookup } from "../features/orders/index.js";
import { settings, settingsAdmin } from "./settings.js";

/** Catalog fulfillment and current weight for the orders Ship is about to take, read together. */
export function shipCatalogLookup(catalog: CatalogVariantReader): ShipItemLookup {
  return async ids => new Map([...await resolveCatalogVariantMembers(catalog, ids)].map(([id, found]) =>
    [id, found && { physical: (found.member?.fulfillment ?? found.item.fulfillment ?? "physical") === "physical", weightOz: found.item.weightOz }]));
}

/**
 * Private Block Kit transport. The host authenticates and authorizes this
 * route. Each area owns its pages; this shell only routes to them and wires
 * the Checkout to Orders handoff for bringing in missing orders.
 */
export async function commerceAdmin(route: SandboxedRouteContext, ctx: PluginContext): Promise<BlockResponse> {
  if (merchantStoreSettingsInteraction(route.input)) {
    const merchant = await merchantStoreSettingsBlocks(route, ctx);
    try { return await settings(ctx, route, undefined, merchant); }
    catch { return merchant; }
  }
  if (ordersInteraction(route.input)) return ordersBlocks(route, ctx, {
    paidOrders: () => listPaidOrders(ctx.storage["checkout_carts"] as StorageCollection<CheckoutRecord>),
    shippingCountries: async () => (await loadCheckoutContactRequirements(ctx.settings)).shippingCountries,
  });
  return settingsAdmin(route, ctx);
}

export { productMediaPanel, productPanel } from "./products.js";
export { CATALOG_API_ROUTE, catalogApi } from "./catalog-api.js";
