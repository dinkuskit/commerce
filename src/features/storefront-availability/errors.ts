export type StorefrontAvailabilityErrorCode =
  | "CATALOG_ITEM_NOT_FOUND"
  | "INVALID_INPUT"
  | "MANAGE_STOCK_REQUIRED"
  | "STORAGE_UNAVAILABLE";

export function availabilityUnavailable(message: string): never {
  throw new StorefrontAvailabilityError("STORAGE_UNAVAILABLE", message);
}

export function invalidAvailabilityInput(message: string): never {
  throw new StorefrontAvailabilityError("INVALID_INPUT", message);
}

export class StorefrontAvailabilityError extends Error {
  readonly code: StorefrontAvailabilityErrorCode;

  constructor(code: StorefrontAvailabilityErrorCode, message: string) {
    super(message);
    this.name = "StorefrontAvailabilityError";
    this.code = code;
  }
}
