import { isRecord } from "../../shared/record.js";
import { StorefrontAvailabilityError } from "./errors.js";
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
    throw new StorefrontAvailabilityError(
      "STORAGE_UNAVAILABLE",
      "stored out-of-stock listing is invalid",
    );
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
    throw new StorefrontAvailabilityError(
      "STORAGE_UNAVAILABLE",
      "out-of-stock listing lookup failed",
    );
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
  if (!isRecord(rawInput)) {
    throw new StorefrontAvailabilityError(
      "INVALID_INPUT",
      "request body must be an object",
    );
  }
  const versioned = versionedListingStorage(storage);
  if (!versioned) {
    const listing = await loadOutOfStockListing(storage);
    // offCatalog left out keeps the owner's catalog choice.
    const { hideOutOfStock, offCatalog = !!listing.offCatalog, ...rest } = rawInput as Record<string, unknown>;
    if (
      Object.keys(rest).length ||
      typeof hideOutOfStock !== "boolean" ||
      typeof offCatalog !== "boolean"
    ) {
      throw new StorefrontAvailabilityError(
        "INVALID_INPUT",
        "request body has an invalid field",
      );
    }
    // A 0.9.0 beta's cart email choice is dropped on the next save, even one that changes nothing else.
    if (listing.hideOutOfStock === hideOutOfStock && !!listing.offCatalog === offCatalog && !("cartEmail" in listing)) {
      return { changed: false, listing };
    }
    const updated = listingUpdate(hideOutOfStock, offCatalog, (options.now ?? (() => new Date()))());
    try {
      await storage.put(updated.recordId, updated);
    } catch {
      throw new StorefrontAvailabilityError(
        "STORAGE_UNAVAILABLE",
        "out-of-stock listing update failed",
      );
    }
    return { changed: true, listing: updated };
  }

  const { hideOutOfStock, offCatalog: requestedOffCatalog, ...rest } = rawInput as Record<string, unknown>;
  if (
    Object.keys(rest).length ||
    typeof hideOutOfStock !== "boolean" ||
    (requestedOffCatalog !== undefined && typeof requestedOffCatalog !== "boolean")
  ) {
    throw new StorefrontAvailabilityError(
      "INVALID_INPUT",
      "request body has an invalid field",
    );
  }
  for (let attempt = 0; attempt < 4; attempt += 1) {
    let row: { value: StorefrontOutOfStockListingRecord | null; revision: string } | null;
    try {
      row = await versioned.getVersioned(STOREFRONT_OUT_OF_STOCK_LISTING_RECORD_ID);
    } catch {
      throw new StorefrontAvailabilityError(
        "STORAGE_UNAVAILABLE",
        "out-of-stock listing lookup failed",
      );
    }
    const listing = normalizeStoredListing(row?.value ?? null);
    // offCatalog left out keeps the owner's catalog choice from this revision.
    const offCatalog = typeof requestedOffCatalog === "boolean" ? requestedOffCatalog : !!listing.offCatalog;
    if (listing.hideOutOfStock === hideOutOfStock && !!listing.offCatalog === offCatalog && !("cartEmail" in listing)) {
      return { changed: false, listing };
    }
    const updated = listingUpdate(hideOutOfStock, offCatalog, (options.now ?? (() => new Date()))());
    let applied;
    try {
      applied = await versioned.compareAndSet(
        updated.recordId,
        row?.revision ?? null,
        updated,
      );
    } catch {
      throw new StorefrontAvailabilityError(
        "STORAGE_UNAVAILABLE",
        "out-of-stock listing update failed",
      );
    }
    if (applied.applied) return { changed: true, listing: updated };
  }
  throw new StorefrontAvailabilityError(
    "STORAGE_UNAVAILABLE",
    "out-of-stock listing update lost to a concurrent write",
  );
}
