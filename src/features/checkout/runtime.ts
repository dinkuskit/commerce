import { REGISTRY_BUILD } from "../../shared/registry-build.js";
import type { StorageCollection } from "emdash";

import type {
  CatalogBackorderPolicyStorage,
  CatalogManualAvailabilityStorage,
  CatalogPriceStorage,
  CatalogStorageRecord,
} from "../catalog/kernel/index.js";
import type { StoreInventoryConfigurationStorage } from "../inventory-setup/kernel/index.js";
import type {
  StorefrontAvailabilitySettingsStorage,
  StorefrontOutOfStockListingStorage,
} from "../storefront-availability/kernel/index.js";
import type { PaidOrderReceiver } from "../../handoffs/paid-order.js";
import { trustedOrigin } from "./capability.js";
import { admitGuestCheckoutWrite } from "./origin-admission.js";
import { resolveTrustedSiteOrigin } from "./site-scope.js";
import { createCheckoutPaymentAssociationPort } from "./storage.js";
import type {
  CheckoutRecord,
  CheckoutPaymentAssociation,
  GuestCapabilityRecord,
  GuestCheckoutHostOptions,
  GuestCheckoutRuntime,
} from "./types.js";

export interface GuestCheckoutStorageNames {
  carts: string;
  capabilities: string;
  catalogItems: string;
  prices: string;
  backorderPolicies: string;
  manualAvailability: string;
  configurations: string;
  settings: string;
  listing?: string;
  paymentAssociations?: string;
}

export const NATIVE_GUEST_CHECKOUT_STORAGE = {
  carts: "checkoutCarts",
  capabilities: "checkoutGuestCapabilities",
  catalogItems: "catalogItems",
  prices: "catalogPrices",
  backorderPolicies: "catalogBackorderPolicies",
  manualAvailability: "catalogManualAvailability",
  configurations: "storeInventoryConfigurations",
  settings: "storefrontAvailabilitySettings",
  listing: "storefrontOutOfStockListing",
  paymentAssociations: "checkoutPaymentAssociations",
} as const satisfies GuestCheckoutStorageNames;

export const SANDBOX_GUEST_CHECKOUT_STORAGE = {
  carts: "checkout_carts",
  capabilities: "checkout_guest_capabilities",
  catalogItems: "catalog_items",
  prices: "catalog_prices",
  backorderPolicies: "catalog_backorder_policies",
  manualAvailability: "catalog_manual_availability",
  configurations: "store_inventory_configurations",
  settings: "storefront_availability_settings",
  listing: "storefront_out_of_stock_listing",
  paymentAssociations: "checkout_payment_associations",
} as const satisfies GuestCheckoutStorageNames;

function siteSources(options: NonNullable<Parameters<typeof bindGuestCheckoutRuntime>[2]>, host: GuestCheckoutHostOptions) {
  // The installed entry has already resolved every source, checked agreement with
  // the store origin and frozen the host. Only the library accepts overrides.
  if (REGISTRY_BUILD) return { runtimeSiteUrl: options.runtimeSiteUrl };
  const constructorSiteUrl = options.constructorSiteUrl ?? host.siteUrl, runtimeSiteUrl = options.runtimeSiteUrl ?? options.siteUrl;
  const topLevelSiteUrl = options.topLevelSiteUrl ?? host.topLevelSiteUrl, checkoutSiteUrl = options.checkoutSiteUrl ?? host.checkoutSiteUrl;
  const resolved = resolveTrustedSiteOrigin({ constructorSiteUrl, topLevelSiteUrl, checkoutSiteUrl, runtimeSiteUrl });
  return { siteUrl: resolved.ok ? resolved.origin : undefined, constructorSiteUrl, runtimeSiteUrl, topLevelSiteUrl, checkoutSiteUrl };
}

export function bindGuestCheckoutRuntime(
  storage: Record<string, unknown>,
  names: GuestCheckoutStorageNames,
  options: {
    siteUrl?: string;
    constructorSiteUrl?: string;
    runtimeSiteUrl?: string;
    topLevelSiteUrl?: string;
    checkoutSiteUrl?: string;
    host?: GuestCheckoutHostOptions;
    paidOrders?: PaidOrderReceiver;
  } = {},
): GuestCheckoutRuntime {
  const host = options.host ?? {};
  const sources = siteSources(options, host);
  const get = (k: keyof GuestCheckoutStorageNames) => names[k] ? storage[names[k]!] : undefined;
  return {
    carts: get("carts") as Pick<StorageCollection<CheckoutRecord>, "compareAndSet" | "getVersioned">,
    capabilities: get("capabilities") as Pick<StorageCollection<GuestCapabilityRecord>, "compareAndSet" | "get" | "getVersioned">,
    catalog: {
      catalog: get("catalogItems") as Pick<StorageCollection<CatalogStorageRecord>, "get">,
      prices: get("prices") as CatalogPriceStorage, backorderPolicies: get("backorderPolicies") as CatalogBackorderPolicyStorage,
      configurations: get("configurations") as StoreInventoryConfigurationStorage, settings: get("settings") as StorefrontAvailabilitySettingsStorage,
      listing: get("listing") as StorefrontOutOfStockListingStorage | undefined, manualAvailability: get("manualAvailability") as CatalogManualAvailabilityStorage,
    },
    ...sources, host,
    ...options.paidOrders && { paidOrders: options.paidOrders }, ...host.pricing && { pricing: host.pricing },
    ...get("paymentAssociations") ? { paymentAssociations: createCheckoutPaymentAssociationPort(get("paymentAssociations") as StorageCollection<CheckoutPaymentAssociation>) } : {},
  };
}

export function admitBoundGuestCheckoutRuntime(
  ctx: {
    storage: Record<string, unknown>;
    request: { url: string; headers?: Headers | Record<string, string> };
    site?: { url?: string };
  },
  names: GuestCheckoutStorageNames,
  host: GuestCheckoutHostOptions = {},
  paidOrders?: PaidOrderReceiver,
): GuestCheckoutRuntime {
  const constructorSiteUrl = host.siteUrl;
  const runtimeSiteUrl = ctx.site?.url;
  const topLevelSiteUrl = host.topLevelSiteUrl;
  const checkoutSiteUrl = host.checkoutSiteUrl;
  const origin = trustedOrigin({
    constructorSiteUrl,
    topLevelSiteUrl,
    checkoutSiteUrl,
    runtimeSiteUrl,
  });
  admitGuestCheckoutWrite({
    requestUrl: ctx.request.url,
    headers: ctx.request.headers,
    siteOrigin: origin,
  });
  return bindGuestCheckoutRuntime(ctx.storage, names, {
    siteUrl: origin,
    constructorSiteUrl,
    runtimeSiteUrl,
    topLevelSiteUrl,
    checkoutSiteUrl,
    host,
    paidOrders,
  });
}
