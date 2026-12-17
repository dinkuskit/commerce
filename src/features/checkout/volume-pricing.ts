import { normalizeMoney, type Money } from "../catalog/kernel/index.js";
import type { CatalogQuoteLine } from "../../handoffs/catalog-quote.js";
import type { CartLine } from "./types.js";

export interface VolumeTier {
  minQuantity: number;
  unitPrice: Money;
}

export interface VolumePricing {
  minimumUnitPrice: Money;
  tiers: readonly VolumeTier[];
}

function checkQuantity(quantity: number): void {
  if (!Number.isSafeInteger(quantity) || quantity < 1) throw new Error("Invalid quantity");
}

/** All units get the best of the live catalog price and the highest qualifying break. */
export function resolveVolumePrice(basePrice: Money, quantity: number, pricing: VolumePricing) {
  checkQuantity(quantity);
  const base = normalizeMoney(basePrice);
  const floor = normalizeMoney(pricing.minimumUnitPrice);
  if (BigInt(base.minor) < BigInt(floor.minor)) throw new Error("Catalog price below unit floor");
  if (!Array.isArray(pricing.tiers)) throw new Error("Invalid volume tiers");

  // Validate the entire schedule, including breaks above this order's quantity.
  const tiers: VolumeTier[] = [...pricing.tiers];
  let previous: VolumeTier | undefined;
  let unitPrice = base;
  let minQuantity: number | null = null;
  for (const tier of tiers.sort((a, b) => a.minQuantity - b.minQuantity)) {
    checkQuantity(tier.minQuantity);
    const price = normalizeMoney(tier.unitPrice);
    if (BigInt(price.minor) < BigInt(floor.minor)) throw new Error("Tier below unit floor");
    if (previous && (previous.minQuantity === tier.minQuantity || BigInt(previous.unitPrice.minor) < BigInt(price.minor))) {
      throw new Error("Duplicate or increasing volume tier");
    }
    if (tier.minQuantity <= quantity && BigInt(price.minor) <= BigInt(unitPrice.minor)) {
      unitPrice = price;
      minQuantity = tier.minQuantity;
    }
    previous = tier;
  }
  return { unitPrice, minQuantity, minimumUnitPrice: floor };
}

/** Price a fresh catalog quote in cart order. Keep the floors private to this checkout attempt. */
export function priceVolumeLines(
  lines: CatalogQuoteLine[],
  cart: readonly CartLine[],
  schedules: ReadonlyMap<string, VolumePricing>,
): bigint[] {
  return lines.map((line, index) => {
    const schedule = schedules.get(line.catalogItemId);
    if (schedule === undefined) return 0n;
    const quantity = cart[index].quantity;
    const result = resolveVolumePrice(line.unitPrice, quantity, schedule);
    line.unitPrice = result.unitPrice;
    return BigInt(result.minimumUnitPrice.minor) * BigInt(quantity);
  });
}
