import { normalizeMoney, resolveCatalogItemPrice, resolveCatalogVariantMembers, type Money } from "../catalog/kernel/index.js";
import { resolveStorefrontAvailability, type StorefrontAvailabilityStatus } from "../storefront-availability/kernel/index.js";
import { cartInput } from "./orchestrate.js";
import type { CartLine, CheckoutExecution, CheckoutLine } from "./types.js";
import { resolveVolumePrice } from "./volume-pricing.js";

export type ReorderLine = Pick<CheckoutLine, "catalogItemId" | "quantity" | "unitPrice">;

export interface ReorderDiff extends CartLine {
  previousUnitPrice: Money;
  currentUnitPrice: Money | null;
  priceChanged: boolean | null;
  outOfStock: boolean;
  status: StorefrontAvailabilityStatus | "missing";
}

export interface ReorderResult {
  cart: { lines: CartLine[]; version: string | null } | null;
  diffs: ReorderDiff[];
}

/**
 * Preview an authorized order against live terms. The cart is a versioned replacement,
 * never a replay of an order's payment, contact details, discounts or stock holds.
 */
export async function buildReorderCart(
  execution: Pick<CheckoutExecution, "catalog" | "availability" | "pricing">,
  prior: { lines: readonly ReorderLine[] } | readonly ReorderLine[],
  version: string | null,
): Promise<ReorderResult> {
  const input = "lines" in prior ? prior.lines : prior;
  if (!Array.isArray(input) || input.length > 100) throw new Error("Invalid cart");
  const source: readonly ReorderLine[] = input;
  const cart = cartInput(source.map(({ catalogItemId, quantity }) => ({ catalogItemId, quantity })));
  const previous = source.map(({ catalogItemId, quantity, unitPrice }) => ({
    catalogItemId: catalogItemId.trim(), quantity, previousUnitPrice: normalizeMoney(unitPrice),
  }));
  const { catalog, availability, pricing } = execution;
  const members = await resolveCatalogVariantMembers(catalog.catalog, cart.map(line => line.catalogItemId));

  // A provider SKU can back several sellable items. Check their combined demand like checkout's reserve.
  const demand = new Map<string, number>();
  const skuByItem = new Map<string, string>();
  for (const { catalogItemId, quantity } of cart) {
    const stock = members.get(catalogItemId)?.item.stockManagement;
    if (stock?.mode !== "managed" || stock.status !== "active") continue;
    const sku = stock.inventorySkuId;
    const total = (demand.get(sku) ?? 0) + quantity;
    if (!Number.isSafeInteger(total)) throw new Error("Invalid quantity");
    demand.set(sku, total);
    skuByItem.set(catalogItemId, sku);
  }

  const live = await Promise.all(cart.map(async line => {
    const { catalogItemId, quantity } = line;
    if (!members.get(catalogItemId)) return { status: "missing" as const, price: null, sellable: false };
    const sku = skuByItem.get(catalogItemId);
    const { status, sellable } = await resolveStorefrontAvailability(catalog, { catalogItemId }, {
      ...availability, requestedQuantity: sku ? demand.get(sku) : quantity,
    });
    if (status === "availability-unavailable") return { status, price: null, sellable: false };
    const base = (await resolveCatalogItemPrice(catalog.prices, catalogItemId, catalog.catalog)).customerPays;
    const schedule = pricing?.volumePricing?.get(catalogItemId);
    const price = base && schedule !== undefined ? resolveVolumePrice(base, quantity, schedule).unitPrice : base ?? null;
    return { status, price, sellable: sellable && price !== null };
  }));
  const byId = new Map(cart.map((line, index) => [line.catalogItemId, live[index]]));
  const lines = cart.filter((_, index) => live[index].sellable);
  return {
    cart: lines.length ? { lines, version } : null,
    diffs: previous.map(line => {
      const { price, status } = byId.get(line.catalogItemId)!;
      return {
        ...line, status, currentUnitPrice: price,
        priceChanged: price ? price.minor !== line.previousUnitPrice.minor : null,
        outOfStock: status === "out-of-stock",
      };
    }),
  };
}
