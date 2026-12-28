import { REGISTRY_BUILD } from "../../shared/registry-build.js";
import type { GuestCheckoutErrorCode, GuestCheckoutErrorDetail } from "./types.js";

const STATUS_BY_CODE: Record<GuestCheckoutErrorCode, number> = {
  ALREADY_PAID: 409,
  ATTEMPT_MISMATCH: 409,
  CANCEL_IN_PROGRESS: 409,
  CAPABILITY_DENIED: 403,
  CHECKOUT_FROZEN: 409,
  CHECKOUT_NOT_FOUND: 404,
  CONTENTION: 409,
  COUPON_WINDOW_TOO_SHORT: 409,
  INVALID_CART: 400,
  INVENTORY_UNAVAILABLE: 409,
  ORIGIN_DENIED: 403,
  PAYMENT_HELD: 409,
  PAYMENT_IN_FLIGHT: 409,
  PAYMENTS_UNAVAILABLE: 503,
  PRODUCT_UNAVAILABLE: 409,
  PROVIDER_UNAVAILABLE: 503,
  RETRY_REQUIRED: 409,
  REVIEWED_CART_MISMATCH: 409,
  UNAVAILABLE: 503,
};

const MESSAGE_BY_CODE: Record<GuestCheckoutErrorCode, string> = {
  ALREADY_PAID: "Paid",
  ATTEMPT_MISMATCH: "Changed",
  CANCEL_IN_PROGRESS: "Cancelling",
  CAPABILITY_DENIED: "Guest checkout capability is missing or invalid",
  CHECKOUT_FROZEN: "Active checkout cart is frozen",
  CHECKOUT_NOT_FOUND: "Checkout not found",
  CONTENTION: "Checkout contention; retry",
  COUPON_WINDOW_TOO_SHORT: "Window short",
  INVALID_CART: "Invalid cart",
  INVENTORY_UNAVAILABLE: "Inventory unavailable",
  ORIGIN_DENIED: "Guest checkout origin is missing or invalid",
  PAYMENT_HELD: "Held",
  PAYMENT_IN_FLIGHT: "In flight",
  PAYMENTS_UNAVAILABLE: "Payments are unavailable",
  PRODUCT_UNAVAILABLE: "Product unavailable",
  PROVIDER_UNAVAILABLE: "Unavailable",
  RETRY_REQUIRED: "Retry requires the released attempt identity",
  REVIEWED_CART_MISMATCH: "Your cart changed. Review your cart and try checkout again.",
  UNAVAILABLE: "Checkout is unavailable",
};

export class GuestCheckoutError extends Error {
  readonly code: GuestCheckoutErrorCode;
  readonly status: number;
  readonly detail?: GuestCheckoutErrorDetail;

  constructor(code: GuestCheckoutErrorCode, message = MESSAGE_BY_CODE[code], detail?: GuestCheckoutErrorDetail, options?: ErrorOptions) {
    super(message, options);
    this.name = "GuestCheckoutError";
    this.code = code;
    this.detail = detail;
    this.status = REGISTRY_BUILD ? 0 : STATUS_BY_CODE[code];
  }
}

export function failGuestCheckout(code: GuestCheckoutErrorCode, message?: string, detail?: GuestCheckoutErrorDetail): never {
  throw new GuestCheckoutError(code, message, detail);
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
