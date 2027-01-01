import type { CatalogWriter } from "./product-state.js";
import type { StorageCollection } from "emdash";

import type { StockManagement } from "../inventory-provider/kernel/index.js";

export const CATALOG_FEATURE_ID = "dinkus.catalog";
export const CATALOG_COLLECTION = "catalogItems";
export const CATALOG_BACKORDER_POLICIES_COLLECTION = "catalogBackorderPolicies";
export const CATALOG_MANUAL_AVAILABILITY_COLLECTION =
  "catalogManualAvailability";
export const CATALOG_PRICES_COLLECTION = "catalogPrices";
export const PRODUCT_FEED_ELIGIBILITY_COLLECTION = "productFeedEligibility";
export const COMMERCE_CURRENCY_USD = "USD" as const;
export const DEFAULT_CATALOG_MANUAL_AVAILABILITY = "in-stock" as const;
export const CATALOG_VARIANT_SCHEMA =
  "dinkuskit.commerce.product-variants/v1" as const;
// EmDash mounts plugin IDs as one URL segment and uses them in storage-index
// provisioning. Keep the scoped npm package identity separate from this
// runtime slug so both the HTTP route and declared unique indexes materialize.
export const COMMERCE_PLUGIN_ID = "dinkus-commerce";

export const CATALOG_UNIQUE_INDEXES = ["commandId", "skuKey"] as const;

export interface CreateCatalogItemInput {
  commandId: string;
  manageStock?: boolean;
  fulfillment?: CatalogFulfillment;
  name: string;
  sku: string;
}

export interface NormalizedCreateCatalogItemInput {
  commandId: string;
  creationIntent: {
    manageStock: boolean;
  };
  kind: "simple-product";
  name: string;
  sku: string;
  skuKey: string;
  stockManagement: StockManagement;
  fulfillment?: CatalogFulfillment;
}

export interface CatalogCreationPayload {
  kind: "simple-product";
  name: string;
  sku: string;
  skuKey: string;
  manageStock: boolean;
  fulfillment?: CatalogFulfillment;
}

export interface CatalogItemRecord extends NormalizedCreateCatalogItemInput {
  recordKind: "catalog-item";
  itemId: string;
  state: "draft";
  createdAt: string;
  creationPayload?: CatalogCreationPayload;
  variantProduct?: CatalogVariantProduct;
  variantProductId?: string;
  variantSelections?: readonly CatalogVariantSelection[];
  variantFulfillment?: CatalogFulfillment;
  /** Optional GS1 GTIN digits; absent means omitted from structured data. */
  gtin?: string;
  /** Optional manufacturer part number. */
  mpn?: string;
  /** Optional brand name. */
  brand?: string;
  /** Optional shipping weight in ounces for physical items; never shown to shoppers. */
  weightOz?: number;
  /** Set while the product is a Draft: off the shop and not for sale until the store's publish check puts it on sale. */
  offSale?: true;
  /** The product page whose publish check sells it; set only by that check. */
  pageId?: string;
  /** The claim that check wrote; only that claim may give the product back. */
  pageClaim?: string;
  /** Set when its page is deleted for good: the product is being deleted (catalog-permanent-delete-20261122). */
  deleting?: true;
  /** Atomic product-scoped saved values. Missing fields still read legacy storage. */
  catalogData?: CatalogData;
}

export interface CatalogData {
  version: 1;
  items: Record<string, {
    price?: CatalogPriceRecord | null;
    availability?: CatalogManualAvailabilityRecord;
    weightOz?: number | null;
    /** Native non-default choice tracking; committed with its catalog values. */
    stockManagement?: StockManagement;
  }>;
  /** Signed price command receipts live on the same root as the price. No keys or signatures. */
  priceReceipts?: Record<string, string>;
  feedChannels?: string[];
}

export type CatalogFulfillment = "physical" | "digital";

export interface CatalogVariantSelection {
  optionId: string;
  valueId: string;
}

export interface CatalogVariantOptionValue {
  valueId: string;
  label: string;
}

export interface CatalogVariantOption {
  optionId: string;
  label: string;
  values: readonly CatalogVariantOptionValue[];
}

export interface CatalogVariantMember {
  catalogItemId: string;
  selections: readonly CatalogVariantSelection[];
  fulfillment: CatalogFulfillment;
}

export interface CatalogVariantProduct {
  /** Immutable first membership intent, distinct from later labels. */
  creationPayload?: string;
  schema: typeof CATALOG_VARIANT_SCHEMA;
  productId: string;
  revision: number;
  defaultMemberId: string;
  options: readonly CatalogVariantOption[];
  members: readonly CatalogVariantMember[];
}

export interface CatalogIntegrityProbeRecord {
  recordKind: "integrity-probe";
  itemId: string;
  commandId: string;
  kind: "integrity-probe";
  name: string;
  sku: string;
  skuKey: string;
  state: "internal";
  createdAt: string;
}

export type CatalogStorageRecord = CatalogItemRecord | CatalogIntegrityProbeRecord;

export type CatalogStorage = Pick<
  StorageCollection<CatalogStorageRecord>,
  "delete" | "put" | "query"
>;

export type CatalogItemReadStorage = Pick<
  StorageCollection<CatalogStorageRecord>,
  "get"
>;

export interface CatalogBackorderPolicyRecord {
  recordKind: "catalog-backorder-policy";
  recordId: string;
  catalogItemId: string;
  allowBackorders: boolean;
}

export type CatalogBackorderPolicyStorage = Pick<
  StorageCollection<CatalogBackorderPolicyRecord>,
  "get" | "put"
>;

export interface SetCatalogItemBackordersStorage {
  catalog: CatalogItemReadStorage;
  /**
   * `get` and `put` are the original policy contract and remain sufficient.
   * When `getVersioned` and `compareAndSet` are both present, the setter uses
   * them so one of two racing updates wins. Add those two methods to an older
   * adapter to take that path; until then `get` and `put` still apply the change.
   */
  policies: CatalogBackorderPolicyStorage & Partial<
    Pick<StorageCollection<CatalogBackorderPolicyRecord>, "compareAndSet" | "getVersioned">
  >;
}

export interface SetCatalogItemBackordersInput {
  catalogItemId: string;
  allowBackorders: boolean;
}

export interface SetCatalogItemBackordersResult {
  changed: boolean;
  policy: CatalogBackorderPolicyRecord;
}

export type CatalogManualAvailabilityStatus =
  | "in-stock"
  | "out-of-stock"
  | "available-on-backorder";

export interface CatalogManualAvailabilityRecord {
  recordKind: "catalog-manual-availability";
  recordId: string;
  catalogItemId: string;
  status: CatalogManualAvailabilityStatus;
  /** Expected ship date (YYYY-MM-DD) of a variant on backorder; Google's availability_date. */
  shipBy?: string;
}

export type CatalogManualAvailabilityStorage = Pick<
  StorageCollection<CatalogManualAvailabilityRecord>,
  "get" | "put"
>;

export interface SetCatalogItemManualAvailabilityStorage {
  catalog: CatalogWriter;
  availability: CatalogManualAvailabilityStorage;
}

export interface SetCatalogItemManualAvailabilityInput {
  catalogItemId: string;
  status: CatalogManualAvailabilityStatus;
}

export interface SetCatalogItemManualAvailabilityResult {
  changed: boolean;
  availability: CatalogManualAvailabilityRecord;
}

export interface Money {
  currency: typeof COMMERCE_CURRENCY_USD;
  minor: string;
}

export interface CatalogPriceRecord {
  recordKind: "catalog-price";
  recordId: string;
  catalogItemId: string;
  regular: Money;
  sale?: Money;
}

export type CatalogPriceStorage = Pick<
  StorageCollection<CatalogPriceRecord>,
  "compareAndDelete" | "compareAndSet" | "delete" | "get" | "getVersioned" | "put"
>;

export interface SetCatalogItemPriceStorage {
  catalog: CatalogWriter;
  prices: CatalogPriceStorage;
}

export interface SetCatalogItemPriceInput {
  catalogItemId: string;
  amount: Money;
}

export interface ClearCatalogItemPriceInput {
  catalogItemId: string;
}

export interface SetCatalogItemPriceResult {
  changed: boolean;
  price: CatalogPriceRecord | null;
}

export interface CatalogItemPriceResolution {
  catalogItemId: string;
  listable: boolean;
  regular?: Money;
  sale?: Money;
  customerPays?: Money;
}

export interface CreateCatalogItemResult {
  created: boolean;
  item: CatalogItemRecord;
}
