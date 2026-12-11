import type { BlockResponse } from "@emdash-cms/blocks";
import type { PluginContext, SandboxedRouteContext } from "emdash/plugin";
import type { StorageCollection } from "emdash";
import { loadCheckoutContactRequirements, merchantStoreSettingsBlocks, merchantStoreSettingsInteraction } from "../features/store-settings/kernel/index.js";
import { resolveCatalogVariantMembers, type CatalogStorageRecord, type CatalogVariantReader, type CatalogVariantResolution } from "../features/catalog/kernel/index.js";
import { listPaidOrders, resolveRegistryShip, type CheckoutRecord } from "../features/checkout/kernel/index.js";
import { ordersBlocks, ordersInteraction, shipLabelPage, syncShip, type OrdersCollection, type ShipItemFacts, type ShipItemLookup } from "../features/orders/index.js";
import { settings, settingsAdmin } from "./settings.js";
import { connectAdmin, connectInteraction } from "./connect.js";

function shipFacts(found: CatalogVariantResolution | null): ShipItemFacts | null {
  return found && { physical: (found.member?.fulfillment ?? found.item.fulfillment ?? "physical") === "physical", weightOz: found.item.weightOz };
}

async function readShipFacts(catalog: CatalogVariantReader, ids: readonly string[]): Promise<Map<string, ShipItemFacts | null>> {
  const resolved = await resolveCatalogVariantMembers(catalog, ids);
  const facts = new Map<string, ShipItemFacts | null>();
  for (const id of ids) facts.set(id, shipFacts(resolved.get(id) ?? null));
  return facts;
}

/** Catalog fulfillment and current weight for Ship, read together per order. */
export function shipCatalogLookup(catalog: CatalogVariantReader): ShipItemLookup {
  return Object.assign(async (id: string) => (await readShipFacts(catalog, [id])).get(id) ?? null, {
    getMany: (ids: readonly string[]) => readShipFacts(catalog, ids),
  });
}

/** Brings Orders and Ship up to date when the store has a Ship service; each line's weight comes from Catalog. */
export async function syncOrdersWithShip(ctx: PluginContext): Promise<void> {
  const ship = await resolveRegistryShip(ctx);
  if (ship) await syncShip(ctx.storage["orders"] as OrdersCollection, ship, shipCatalogLookup(ctx.storage["catalog_items"] as StorageCollection<CatalogStorageRecord>));
}

/**
 * Private Block Kit transport. The host authenticates and authorizes this
 * route. Each area owns its pages; this shell only routes to them and wires
 * the Checkout to Orders handoff for bringing in missing orders.
 */
export async function commerceAdmin(
  route: SandboxedRouteContext,
  ctx: PluginContext,
  reconcileWakes?: (ctx: PluginContext) => Promise<unknown>,
): Promise<BlockResponse> {
  if (merchantStoreSettingsInteraction(route.input)) {
    const merchant = await merchantStoreSettingsBlocks(route, ctx);
    try { return await settings(ctx, route, undefined, merchant); }
    catch { return merchant; }
  }
  if (ordersInteraction(route.input)) return ordersBlocks(route, ctx, {
    paidOrders: () => listPaidOrders(ctx.storage["checkout_carts"] as StorageCollection<CheckoutRecord>),
    shippingCountries: async () => (await loadCheckoutContactRequirements(ctx.settings)).shippingCountries,
    wakes: reconcileWakes && (() => reconcileWakes(ctx)),
    ship: () => syncOrdersWithShip(ctx),
    labelPage: async id => {
      const ship = await resolveRegistryShip(ctx);
      const record = await (ctx.storage['orders'] as OrdersCollection).get(id);
      if (!ship || !record || record.shipPin) return undefined;
      return shipLabelPage(ship, id);
    },
  });
  if (connectInteraction(route.input)) return connectAdmin(route, ctx);
  return settingsAdmin(route, ctx);
}

export { productMediaPanel, productPanel } from "./products.js";
export { productCategoryPanel } from "./category.js";
export { CATALOG_API_ROUTE, catalogApi } from "./catalog-api.js";
