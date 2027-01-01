/** A non-null, non-array object, as JSON object input or a stored record. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/** A string with at least one non-whitespace character. The original text stays untouched. */
export function hasText(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

export const nonNegInt = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;

/** Keep the type check and subsequent read separate for fields supplied by an adapter. */
export function fieldHasText(read: () => string | undefined): boolean {
  return typeof read() === "string" && read()!.trim() !== "";
}

/** The object's own enumerable keys, sorted and comma-joined, for exact-shape checks. */
export function sortedKeys(value: object): string {
  return Object.keys(value).sort().join();
}

/** Maps lines and variant members to their concrete catalog IDs. */
export function catalogItemIdOf(value: { catalogItemId: string }): string {
  return value.catalogItemId;
}

/** How many bytes the value takes as JSON, for size limits. */
export const jsonBytes = (value: unknown): number => new TextEncoder().encode(JSON.stringify(value)).length;

/** Parses bytes as JSON, refusing anything that is not well-formed UTF-8. */
export const parseUtf8Json = (bytes: AllowSharedBufferSource): unknown => JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));

/** JSON with object keys sorted, so the same contents compare equal whatever their key order. */
export function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, v) => isRecord(v)
    ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a < b ? -1 : 1)) : v);
}
