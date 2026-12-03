import { sortedKeys } from "../../shared/record.js";

export { checkoutUnavailable as registryUnavailable } from "./errors.js";

/** Shared fail-closed guards for Registry checkout configuration, passes and wakes. */
export function registryText(value: unknown, limit = 200): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= limit && value.trim() === value;
}
export function exactKeys(value: Record<string, unknown>, expected: string): boolean {
  return sortedKeys(value) === expected;
}
