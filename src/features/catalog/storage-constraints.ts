import { namesIndex, uniqueIndexNames, uniqueIndexNamesAsync } from "../../shared/unique-index.js";
import { catalogFail } from "./errors.js";
import {
  CATALOG_COLLECTION,
  COMMERCE_PLUGIN_ID,
  type CatalogIntegrityProbeRecord,
  type CatalogStorage,
} from "./types.js";

export type CatalogUniqueField = "commandId" | "skuKey";

const INDEX_NAMES: Record<CatalogUniqueField, string> = {
  commandId: `uidx_plugin_${COMMERCE_PLUGIN_ID}_${CATALOG_COLLECTION}_commandId`,
  skuKey: `uidx_plugin_${COMMERCE_PLUGIN_ID}_${CATALOG_COLLECTION}_skuKey`,
};

// These values are deliberately outside the caller-valid command and SKU grammars,
// so an operator-supplied identity can never collide with an integrity sentinel.
const PROBE_PREFIX = "__DK_CAT_PROBE__";

const makeProbe = (suffix: string, token: string, commandId: string, skuKey: string): CatalogIntegrityProbeRecord => ({
  recordKind: "integrity-probe", itemId: `__dk_cat_${suffix}_${token}`, commandId, kind: "integrity-probe",
  name: "catalog integrity probe", sku: skuKey, skuKey, state: "internal", createdAt: "1970-01-01T00:00:00.000Z",
});

function makeProbes(field: CatalogUniqueField): [CatalogIntegrityProbeRecord, CatalogIntegrityProbeRecord] {
  const t = globalThis.crypto.randomUUID(), p = PROBE_PREFIX;
  return field === "commandId"
    ? [makeProbe("cmd-l", t, `${p}:CMD:${t}`, `${p}-CMD-L-${t}`), makeProbe("cmd-r", t, `${p}:CMD:${t}`, `${p}-CMD-R-${t}`)]
    : [makeProbe("sku-l", t, `${p}:SKU:L:${t}`, `${p}-SKU-${t}`), makeProbe("sku-r", t, `${p}:SKU:R:${t}`, `${p}-SKU-${t}`)];
}

function namesUniqueViolation(error: unknown, names: string[]): boolean {
  const chain: unknown[] = [];
  for (let cur = error; cur && chain.length < 6;) {
    chain.push(cur);
    if (typeof cur !== "object" || !("cause" in cur)) break;
    cur = (cur as { cause?: unknown }).cause;
  }
  const text = chain.map(e => e instanceof Error ? e.message : typeof e === "object" && e && "message" in e ? String((e as { message?: unknown }).message ?? "") : String(e)).join("\n");
  const props = chain.filter((e): e is Record<string, unknown> => typeof e === "object" && e !== null);
  return namesIndex(text, props, names) && (
    props.some(e => ["23505", "SQLITE_CONSTRAINT", "SQLITE_CONSTRAINT_UNIQUE"].includes(String(e.code ?? ""))) ||
    /unique constraint failed|duplicate key value violates unique constraint|SQLITE_CONSTRAINT(?:_UNIQUE)?/i.test(text)
  );
}

export function isConfirmedUniqueViolation(
  error: unknown,
  field: CatalogUniqueField,
  collection: string = CATALOG_COLLECTION,
  pluginId: string = COMMERCE_PLUGIN_ID,
): boolean {
  return namesUniqueViolation(error, uniqueIndexNames(pluginId, collection, field));
}

export function identifyConfirmedUniqueViolation(error: unknown, collection: string = CATALOG_COLLECTION, pluginId: string = COMMERCE_PLUGIN_ID): CatalogUniqueField | null {
  if (isConfirmedUniqueViolation(error, "commandId", collection, pluginId)) return "commandId";
  if (isConfirmedUniqueViolation(error, "skuKey", collection, pluginId)) return "skuKey";
  return null;
}

/**
 * identifyConfirmedUniqueViolation through Web Crypto, for Commerce's own
 * writes, which keeps the script SHA-256 out of the Registry backend.
 */
export async function findUniqueViolation(error: unknown, collection = CATALOG_COLLECTION, pluginId = COMMERCE_PLUGIN_ID): Promise<CatalogUniqueField | null> {
  for (const field of ["commandId", "skuKey"] as const) {
    if (namesUniqueViolation(error, await uniqueIndexNamesAsync(pluginId, collection, field))) return field;
  }
  return null;
}

async function proveUniqueIndex(storage: CatalogStorage, field: CatalogUniqueField, collection: string, pluginId: string): Promise<void> {
  const probes = makeProbes(field);
  const attempted: CatalogIntegrityProbeRecord[] = [];
  try {
    for (const probe of probes) {
      attempted.push(probe);
      try {
        await storage.put(probe.itemId, probe);
      } catch (error) {
        if (namesUniqueViolation(error, await uniqueIndexNamesAsync(pluginId, collection, field))) return;
        catalogFail("STORAGE_CONSTRAINTS_UNAVAILABLE", `catalog ${field} uniqueness unproven`, { cause: error });
      }
    }
    catalogFail("STORAGE_CONSTRAINTS_UNAVAILABLE", `catalog ${field} unique index inactive`);
  } finally {
    let cleanupCause: unknown;
    let cleanupFailed = false;
    for (const probe of attempted.reverse()) {
      try {
        await storage.delete(probe.itemId);
      } catch (error) {
        if (!cleanupFailed) cleanupCause = error;
        cleanupFailed = true;
      }
    }
    if (cleanupFailed) {
      catalogFail("STORAGE_CONSTRAINTS_UNAVAILABLE", `catalog ${field} probe cleanup failed`, { cause: cleanupCause });
    }
  }
}

export async function assertCatalogStorageConstraints(storage: CatalogStorage, collection: string = CATALOG_COLLECTION, pluginId: string = COMMERCE_PLUGIN_ID): Promise<void> {
  await proveUniqueIndex(storage, "commandId", collection, pluginId);
  await proveUniqueIndex(storage, "skuKey", collection, pluginId);
}

export function catalogUniqueIndexName(field: CatalogUniqueField): string {
  return INDEX_NAMES[field];
}
