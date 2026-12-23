import type { PluginContext } from "emdash";
import { invalidCatalogInput, normalizeMoney, parseClerkDollar } from "../catalog/kernel/index.js";
import { cut } from "../../shared/line-text.js";
import { isRecord } from "../../shared/record.js";
import type { TrustedShippingConfiguration } from "./types.js";

/**
 * The store's one shipping rate, kept in Commerce's own settings: free, or a flat amount that an order over an optional
 * amount does not pay. Each save raises `revision`, so a checkout already locked keeps the rate it was locked with and
 * a shopper reviewing the old rate is asked to review again. `name` is the owner's label; Payments never sees it.
 */
export const SHIPPING_RATE_SETTING = "shippingRate";
export interface ShippingRate extends TrustedShippingConfiguration { name: string }

function valid(value: unknown): value is ShippingRate {
  try {
    if (!isRecord(value) || !Number.isSafeInteger(value.revision) || (value.revision as number) < 1 || typeof value.name !== "string") return false;
    if (value.mode === "flat") normalizeMoney(value.amount);
    if (value.freeOver !== undefined) normalizeMoney(value.freeOver);
    return value.mode === "flat" || value.mode === "free" && value.amount === undefined;
  } catch { return false; }
}

/**
 * The saved rate with its setting's revision. A store that has set none cannot check out a product it ships, and an
 * unusable value counts as none, so Settings still opens and the owner can save over it.
 */
export async function loadShippingRate(settings: Pick<PluginContext["settings"], "getVersioned">): Promise<{ rate: ShippingRate | null; revision: string | null }> {
  const kept = await settings.getVersioned<ShippingRate>(SHIPPING_RATE_SETTING);
  return { rate: valid(kept?.value) ? kept!.value : null, revision: kept?.revision ?? null };
}

function dollars(typed: string, field: string) {
  const parsed = parseClerkDollar(typed);
  return parsed.status === "invalid" ? invalidCatalogInput(`${field}: enter a dollar amount like 5 or 5.50.`)
    : parsed.status === "amount" ? parsed.amount : undefined;
}

/** Saves what the owner typed over the rate they were shown; one changed since is refused and nothing is written. */
export async function saveShippingRate(
  settings: Pick<PluginContext["settings"], "getVersioned" | "compareAndSet">,
  typed: { name: string; amount: string; freeOver: string }, shown: string | null,
): Promise<void> {
  const amount = dollars(typed.amount, "Rate") ?? invalidCatalogInput("Rate: enter an amount, or 0 to ship free.");
  const freeOver = dollars(typed.freeOver, "Free over"), { rate, revision } = await loadShippingRate(settings);
  if (freeOver?.minor === "0") invalidCatalogInput("Free over: enter more than 0, or leave it blank.");
  const next: ShippingRate = {
    configurationId: "store-rate", revision: (rate?.revision ?? 0) + 1, name: cut(typed.name) || "Shipping",
    ...amount.minor === "0" ? { mode: "free" } : { mode: "flat", amount, ...freeOver && { freeOver } },
  };
  if (revision !== shown || !(await settings.compareAndSet(SHIPPING_RATE_SETTING, shown, next)).applied) {
    invalidCatalogInput("The shipping rate changed since you opened this page. Check it and save again.");
  }
}
