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
  ALREADY_PAID: "Checkout is already paid. View your order.",
  ATTEMPT_MISMATCH: "Checkout changed. Reload and review cart.",
  CANCEL_IN_PROGRESS: "Checkout is cancelling. Wait and refresh.",
  CAPABILITY_DENIED: "Guest checkout capability is missing or invalid",
  CHECKOUT_FROZEN: "Active checkout cart is frozen",
  CHECKOUT_NOT_FOUND: "Checkout not found",
  CONTENTION: "Checkout contention; retry",
  COUPON_WINDOW_TOO_SHORT: "Coupon window too short. Reapply or remove.",
  INVALID_CART: "Invalid cart",
  ...REGISTRY_BUILD ? {} : { INVENTORY_UNAVAILABLE: "Inventory unavailable" },
  ORIGIN_DENIED: "Guest checkout origin is missing or invalid",
  PAYMENT_HELD: "Payment is being verified. Wait to edit.",
  PAYMENT_IN_FLIGHT: "Payment is in progress. Wait to edit.",
  PAYMENTS_UNAVAILABLE: "Payments are unavailable",
  PRODUCT_UNAVAILABLE: "Product unavailable",
  // Only an injected provider can report this; the installed host has none.
  ...REGISTRY_BUILD ? {} : { PROVIDER_UNAVAILABLE: "Payments temporarily unavailable. Retry soon." },
  RETRY_REQUIRED: "Retry requires the released attempt identity",
  REVIEWED_CART_MISMATCH: "Your cart changed. Review your cart and try checkout again.",
  UNAVAILABLE: "Checkout is unavailable",
} as Record<GuestCheckoutErrorCode, string>;

export function checkoutConflict(code: GuestCheckoutErrorCode, attemptId: string | null, cartVersion: string | null, earliestVerificationAt?: number): never {
  const retryGuidance = code === "ALREADY_PAID" ? "order" : code === "CHECKOUT_FROZEN" ? "cancel" : code === "COUPON_WINDOW_TOO_SHORT" ? "coupon" : code === "ATTEMPT_MISMATCH" ? "reload" : "wait";
  throw new GuestCheckoutError(code, undefined, undefined, { attemptId, cartVersion, retryGuidance, ...earliestVerificationAt !== undefined && { earliestVerificationAt } });
}

export class GuestCheckoutError extends Error {
  readonly code: GuestCheckoutErrorCode;
  readonly status: number;
  readonly detail?: GuestCheckoutErrorDetail;

  constructor(code: GuestCheckoutErrorCode, message = MESSAGE_BY_CODE[code], options?: ErrorOptions, detail?: GuestCheckoutErrorDetail) {
    super(message, options);
    this.name = "GuestCheckoutError";
    this.code = code;
    this.detail = detail;
    this.status = REGISTRY_BUILD ? 0 : STATUS_BY_CODE[code];
  }
}

export function failGuestCheckout(code: GuestCheckoutErrorCode, message?: string, options?: ErrorOptions, detail?: GuestCheckoutErrorDetail): never {
  throw new GuestCheckoutError(code, message, options, detail);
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
