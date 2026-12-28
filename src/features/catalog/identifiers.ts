import { isRecord } from "../../shared/record.js";
import { invalidCatalogInput } from "./errors.js";

/** Optional merchant-supplied product identifiers. Absent means omitted; never invent. */
export interface CatalogProductIdentifiers {
  readonly gtin?: string;
  readonly mpn?: string;
  readonly brand?: string;
}

function digitsOnly(value: string): string {
  return value.replace(/\D/g, "");
}

/**
 * Validate GTIN-8/12/13/14 with GS1 check digit.
 * Accepts common formatting separators; stores/emits digits only.
 */
export function normalizeGtin(raw: unknown): string {
  if (typeof raw !== "string") {
    invalidCatalogInput("gtin must be a string");
  }
  const digits = digitsOnly(raw.trim());
  if (![8, 12, 13, 14].includes(digits.length)) {
    invalidCatalogInput("gtin must be GTIN-8, GTIN-12, GTIN-13, or GTIN-14");
  }
  let sum = 0;
  for (let i = 0; i < digits.length - 1; i += 1) {
    const digit = digits.charCodeAt(i) - 48;
    const fromRight = digits.length - 1 - i;
    sum += fromRight % 2 === 0 ? digit : digit * 3;
  }
  const check = (10 - (sum % 10)) % 10;
  if (check !== digits.charCodeAt(digits.length - 1) - 48) {
    invalidCatalogInput("gtin check digit is invalid");
  }
  return digits;
}

function normalizeOptionalText(raw: unknown, label: string, max = 256): string | undefined {
  if (raw === undefined || raw === null || raw === "") return undefined;
  if (typeof raw !== "string") {
    invalidCatalogInput(`${label} must be a string`);
  }
  const value = raw.trim();
  if (!value) return undefined;
  if (value.length > max) {
    invalidCatalogInput(`${label} exceeds ${max} characters`);
  }
  return value;
}

/**
 * Normalize optional identifier fields from a write body.
 * Explicit null/empty clears a field; omitted keys leave existing values alone when merging.
 */
export function normalizeIdentifierPatch(raw: unknown): { gtin?: string | null; mpn?: string | null; brand?: string | null } {
  if (!isRecord(raw)) invalidCatalogInput("identifiers input must be an object");
  const keys = Object.keys(raw);
  for (const key of keys) if (key !== "gtin" && key !== "mpn" && key !== "brand") invalidCatalogInput(`unknown identifier field: ${key}`);
  if (!keys.length) invalidCatalogInput("identifiers requires at least one of gtin, mpn, brand");
  const patch: { gtin?: string | null; mpn?: string | null; brand?: string | null } = {};
  for (const key of keys as ("gtin" | "mpn" | "brand")[]) {
    const v = raw[key];
    patch[key] = v === null || v === "" ? null : key === "gtin" ? normalizeGtin(v) : (normalizeOptionalText(v, key) ?? null);
  }
  return patch;
}

export { projectIdentifiers } from "./project-identifiers.js";
