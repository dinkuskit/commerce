import { REGISTRY_BUILD } from "../../shared/registry-build.js";
import type { GuestCheckoutErrorCode } from "./types.js";

const STATUS_BY_CODE: Record<GuestCheckoutErrorCode, number> = {
  CAPABILITY_DENIED: 403,
  CHECKOUT_FROZEN: 409,
  CHECKOUT_NOT_FOUND: 404,
  CONTENTION: 409,
  INVALID_CART: 400,
  INVENTORY_UNAVAILABLE: 409,
  ORIGIN_DENIED: 403,
  PAYMENTS_UNAVAILABLE: 503,
  PRODUCT_UNAVAILABLE: 409,
  RETRY_REQUIRED: 409,
  REVIEWED_CART_MISMATCH: 409,
  UNAVAILABLE: 503,
};

const MESSAGE_BY_CODE: Record<GuestCheckoutErrorCode, string> = {
  CAPABILITY_DENIED: "Guest checkout capability is missing or invalid",
  CHECKOUT_FROZEN: "Active checkout cart is frozen",
  CHECKOUT_NOT_FOUND: "Checkout not found",
  CONTENTION: "Checkout contention; retry",
  INVALID_CART: "Invalid cart",
  INVENTORY_UNAVAILABLE: "Inventory unavailable",
  ORIGIN_DENIED: "Guest checkout origin is missing or invalid",
  PAYMENTS_UNAVAILABLE: "Payments are unavailable",
  PRODUCT_UNAVAILABLE: "Product unavailable",
  RETRY_REQUIRED: "Retry requires the released attempt identity",
  REVIEWED_CART_MISMATCH: "Your cart changed. Review your cart and try checkout again.",
  UNAVAILABLE: "Checkout is unavailable",
};

export class GuestCheckoutError extends Error {
  readonly code: GuestCheckoutErrorCode;
  readonly status: number;

  constructor(code: GuestCheckoutErrorCode, message = MESSAGE_BY_CODE[code], options?: ErrorOptions) {
    super(message, options);
    this.name = "GuestCheckoutError";
    this.code = code;
    // Only native routes read status (the Registry answers refusals itself), so its table stays out of the Registry build.
    this.status = REGISTRY_BUILD ? 0 : STATUS_BY_CODE[code];
  }
}

export function failGuestCheckout(code: GuestCheckoutErrorCode, message?: string): never {
  throw new GuestCheckoutError(code, message);
}

export function checkoutUnavailable(): never {
  return failGuestCheckout("UNAVAILABLE");
}

export function capabilityDenied(): never {
  return failGuestCheckout("CAPABILITY_DENIED");
}

export function guestCheckoutErrorMessage(code: GuestCheckoutErrorCode): string {
  return MESSAGE_BY_CODE[code];
}
