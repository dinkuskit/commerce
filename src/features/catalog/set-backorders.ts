import type { StorageCollection } from "emdash";
import { isRecord } from "../../shared/record.js";
import { loadCatalogItemBackorderPolicy } from "./backorder-policy.js";
import { CatalogError, catalogStorage } from "./errors.js";
import type {
  CatalogBackorderPolicyRecord,
  SetCatalogItemBackordersInput,
  SetCatalogItemBackordersResult,
  SetCatalogItemBackordersStorage,
} from "./types.js";

export { loadCatalogItemBackorderPolicy } from "./backorder-policy.js";

type VersionedBackorderPolicies = SetCatalogItemBackordersStorage["policies"] & {
  getVersioned: StorageCollection<CatalogBackorderPolicyRecord>["getVersioned"];
  compareAndSet: StorageCollection<CatalogBackorderPolicyRecord>["compareAndSet"];
};

function versionedPolicies(policies: SetCatalogItemBackordersStorage["policies"]): policies is VersionedBackorderPolicies {
  return typeof policies.getVersioned === "function" && typeof policies.compareAndSet === "function";
}

function normalizeInput(value: unknown): SetCatalogItemBackordersInput {
  if (!isRecord(value)) {
    throw new CatalogError("INVALID_INPUT", "backorder setting input must be an object");
  }
  const input = value as Record<string, unknown>;
  if (
    Object.keys(input).length !== 2 ||
    typeof input.catalogItemId !== "string" ||
    input.catalogItemId.trim().length === 0 ||
    typeof input.allowBackorders !== "boolean"
  ) {
    throw new CatalogError(
      "INVALID_INPUT",
      "backorder setting accepts only catalogItemId and boolean allowBackorders",
    );
  }
  return {
    catalogItemId: input.catalogItemId.trim(),
    allowBackorders: input.allowBackorders,
  };
}

function assertCatalogItem(
  value: Awaited<ReturnType<SetCatalogItemBackordersStorage["catalog"]["get"]>>,
  catalogItemId: string,
): void {
  if (value === null || value.recordKind !== "catalog-item") {
    throw new CatalogError("CATALOG_ITEM_NOT_FOUND", "catalog item was not found");
  }
  if (value.itemId !== catalogItemId) {
    throw new CatalogError(
      "STORAGE_UNAVAILABLE",
      "stored catalog item identity does not match its key",
    );
  }
}

export async function setCatalogItemBackorders(
  storage: SetCatalogItemBackordersStorage,
  rawInput: unknown,
): Promise<SetCatalogItemBackordersResult> {
  const input = normalizeInput(rawInput);
  let storedCatalogItem;
  try {
    storedCatalogItem = await storage.catalog.get(input.catalogItemId);
  } catch (error) {
    throw new CatalogError("STORAGE_UNAVAILABLE", "catalog item lookup failed", {
      cause: error,
    });
  }
  assertCatalogItem(storedCatalogItem, input.catalogItemId);
  if (!versionedPolicies(storage.policies)) {
    // Older exported adapters only have get and put. They still persist the
    // policy. Add getVersioned and compareAndSet so two racing setters cannot
    // both report the same transition.
    const policy = await loadCatalogItemBackorderPolicy(storage.policies, input.catalogItemId);
    if (policy.allowBackorders === input.allowBackorders) return { changed: false, policy };
    const updated: CatalogBackorderPolicyRecord = { ...policy, allowBackorders: input.allowBackorders };
    try {
      await storage.policies.put(updated.recordId, updated);
    } catch (error) {
      throw new CatalogError("STORAGE_UNAVAILABLE", "backorder policy update failed", { cause: error });
    }
    return { changed: true, policy: updated };
  }
  const policies = storage.policies;
  // The transition is conditional on the revision just read, so two setters
  // racing the same change cannot both report it: the loser re-reads and
  // finds the setting already made.
  for (let tries = 0; tries < 4; tries++) {
    const versioned = await catalogStorage(
      () => policies.getVersioned(input.catalogItemId),
      "backorder policy lookup failed",
    );
    let policy: CatalogBackorderPolicyRecord;
    if (versioned === null) {
      policy = {
        recordKind: "catalog-backorder-policy",
        recordId: input.catalogItemId,
        catalogItemId: input.catalogItemId,
        allowBackorders: false,
      };
    } else {
      const stored = versioned.value;
      if (
        stored.recordKind !== "catalog-backorder-policy" ||
        stored.recordId !== input.catalogItemId ||
        stored.catalogItemId !== input.catalogItemId ||
        typeof stored.allowBackorders !== "boolean"
      ) {
        throw new CatalogError("STORAGE_UNAVAILABLE", "stored backorder policy is invalid");
      }
      policy = stored;
    }
    if (policy.allowBackorders === input.allowBackorders) {
      return { changed: false, policy };
    }
    const updated: CatalogBackorderPolicyRecord = {
      ...policy,
      allowBackorders: input.allowBackorders,
    };
    let result;
    try {
      result = await policies.compareAndSet(
        updated.recordId,
        versioned?.revision ?? null,
        updated,
      );
    } catch (error) {
      throw new CatalogError("STORAGE_UNAVAILABLE", "backorder policy update failed", {
        cause: error,
      });
    }
    if (result.applied) return { changed: true, policy: updated };
  }
  throw new CatalogError(
    "STORAGE_UNAVAILABLE",
    "backorder policy update conflicted repeatedly",
  );
}
