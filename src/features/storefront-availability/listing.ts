import { isRecord } from "../../shared/record.js";
import { availabilityUnavailable, invalidAvailabilityInput } from "./errors.js";
import {
  DEFAULT_HIDE_OUT_OF_STOCK,
  STOREFRONT_OUT_OF_STOCK_LISTING_RECORD_ID,
  type SetOutOfStockListingOptions,
  type SetOutOfStockListingResult,
  type StorefrontOutOfStockListingRecord,
  type StorefrontOutOfStockListingStorage,
} from "./types.js";

function defaultListing(): StorefrontOutOfStockListingRecord {
  return {
    recordKind: "storefront-out-of-stock-listing",
    recordId: STOREFRONT_OUT_OF_STOCK_LISTING_RECORD_ID,
    hideOutOfStock: DEFAULT_HIDE_OUT_OF_STOCK,
    updatedAt: "1970-01-01T00:00:00.000Z",
  };
}

function normalizeStoredListing(
  value: StorefrontOutOfStockListingRecord | null,
): StorefrontOutOfStockListingRecord {
  if (value === null) return defaultListing();
  if (
    value.recordKind !== "storefront-out-of-stock-listing" ||
    value.recordId !== STOREFRONT_OUT_OF_STOCK_LISTING_RECORD_ID ||
    typeof value.hideOutOfStock !== "boolean" ||
    typeof (value.offCatalog ?? false) !== "boolean" ||
    typeof value.updatedAt !== "string" ||
    value.updatedAt.trim().length === 0
  ) {
    availabilityUnavailable("stored out-of-stock listing is invalid");
  }
  return {
    ...value,
    updatedAt: value.updatedAt.trim(),
  };
}

export async function loadOutOfStockListing(
  storage: StorefrontOutOfStockListingStorage,
): Promise<StorefrontOutOfStockListingRecord> {
  let stored: StorefrontOutOfStockListingRecord | null;
  try {
    stored = await storage.get(STOREFRONT_OUT_OF_STOCK_LISTING_RECORD_ID);
  } catch {
    availabilityUnavailable("out-of-stock listing lookup failed");
  }
  return normalizeStoredListing(stored);
}

interface VersionedListingStorage {
  getVersioned(
    id: string,
  ): Promise<{ value: StorefrontOutOfStockListingRecord | null; revision: string } | null>;
  compareAndSet(
    id: string,
    expectedRevision: string | null,
    data: StorefrontOutOfStockListingRecord,
  ): Promise<{ applied: boolean }>;
}

function versionedListingStorage(
  storage: StorefrontOutOfStockListingStorage,
): VersionedListingStorage | null {
  const candidate: unknown = storage;
  if (!isRecord(candidate)) return null;
  if (typeof candidate.getVersioned !== "function" || typeof candidate.compareAndSet !== "function") {
    return null;
  }
  return candidate as unknown as VersionedListingStorage;
}

function listingUpdate(
  hideOutOfStock: boolean,
  offCatalog: boolean,
  now: Date,
): StorefrontOutOfStockListingRecord {
  return {
    recordKind: "storefront-out-of-stock-listing",
    recordId: STOREFRONT_OUT_OF_STOCK_LISTING_RECORD_ID,
    hideOutOfStock,
    ...(offCatalog ? { offCatalog } : {}),
    updatedAt: now.toISOString(),
  };
}

export async function setOutOfStockListing(
  storage: StorefrontOutOfStockListingStorage,
  rawInput: unknown,
  options: SetOutOfStockListingOptions = {},
): Promise<SetOutOfStockListingResult> {
  if (!isRecord(rawInput)) invalidAvailabilityInput("request body must be an object");
  const versioned = versionedListingStorage(storage);
  const { hideOutOfStock, offCatalog: reqOff, ...rest } = rawInput as Record<string, unknown>;
  if (Object.keys(rest).length || typeof hideOutOfStock !== "boolean" || reqOff !== undefined && typeof reqOff !== "boolean")
    invalidAvailabilityInput("request body has an invalid field");
  const commit = async (listing: StorefrontOutOfStockListingRecord, write: (u: StorefrontOutOfStockListingRecord) => Promise<boolean>): Promise<SetOutOfStockListingResult | null> => {
    const offCatalog = typeof reqOff === "boolean" ? reqOff : !!listing.offCatalog;
    if (listing.hideOutOfStock === hideOutOfStock && !!listing.offCatalog === offCatalog && !("cartEmail" in listing)) return { changed: false, listing };
    const updated = listingUpdate(hideOutOfStock, offCatalog, (options.now ?? (() => new Date()))());
    try { return await write(updated) ? { changed: true, listing: updated } : null; }
    catch { availabilityUnavailable("out-of-stock listing update failed"); }
  };
  if (!versioned) return (await commit(await loadOutOfStockListing(storage), async u => { await storage.put(u.recordId, u); return true; }))!;
  for (let i = 0; i < 4; i++) {
    let row: { value: StorefrontOutOfStockListingRecord | null; revision: string } | null;
    try { row = await versioned.getVersioned(STOREFRONT_OUT_OF_STOCK_LISTING_RECORD_ID); }
    catch { availabilityUnavailable("out-of-stock listing lookup failed"); }
    const res = await commit(normalizeStoredListing(row?.value ?? null), async u => (await versioned.compareAndSet(u.recordId, row?.revision ?? null, u)).applied);
    if (res) return res;
  }
  availabilityUnavailable("out-of-stock listing update lost to a concurrent write");
}
