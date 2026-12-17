import { REGISTRY_BUILD } from "../../shared/registry-build.js";
import { guestCheckoutErrorMessage } from "./errors.js";
import {
  GUEST_CHECKOUT_PROJECTION_SCHEMA,
  type CheckoutAttempt,
  type CheckoutPricingSnapshot,
  type GuestCheckoutErrorCode,
  type GuestCheckoutLine,
  type GuestCheckoutProjection,
  type GuestCheckoutState,
} from "./types.js";

function publicPricing(pricing: CheckoutPricingSnapshot) {
  return structuredClone({
    merchandiseSubtotal: pricing.merchandiseSubtotal,
    couponDiscount: pricing.couponDiscount,
    netMerchandise: pricing.netMerchandise,
    shipping: { mode: pricing.shipping.mode, charge: pricing.shipping.charge },
    tax: pricing.tax ?? { currency: "USD" as const, minor: "0" },
    finalTotal: pricing.finalTotal,
  });
}

type OptionsSource = Pick<CheckoutAttempt, "variantSelections">;
function projectedOptions(source: OptionsSource): OptionsSource {
  return source.variantSelections ? { variantSelections: structuredClone(source.variantSelections) } : {};
}

type PricingSource = { pricing?: CheckoutPricingSnapshot };
function projectedPricing(source: PricingSource) {
  return source.pricing ? { pricing: publicPricing(source.pricing) } : {};
}

function linesOf(attempt: CheckoutAttempt | undefined): GuestCheckoutLine[] {
  return (attempt?.payment.lines ?? []).map((line) => ({
    catalogItemId: line.catalogItemId,
    name: line.name,
    quantity: line.quantity,
    unitPrice: line.unitPrice,
  }));
}

function stateOf(attempt: CheckoutAttempt): GuestCheckoutState {
  if (attempt.phase === "paid" && attempt.order) return "paid";
  if (attempt.phase === "released") return "released-retry";
  if (attempt.phase === "releasing") return "recoverable-failure";
  if (attempt.phase === "reserving") return "recoverable-failure";
  if (attempt.phase === "paying" && !attempt.session) return "recoverable-failure";
  return "pending";
}

function unavailableOf(
  attempt: CheckoutAttempt,
): GuestCheckoutProjection["unavailable"] {
  if (attempt.phase === "paid" && attempt.order) return null;
  if (attempt.phase === "released") return null;
  if (attempt.phase === "paying" && attempt.session) return null;
  const code: GuestCheckoutErrorCode = !REGISTRY_BUILD && attempt.phase === "reserving" && attempt.stock
    ? "INVENTORY_UNAVAILABLE"
    : attempt.phase === "paying"
      ? "PAYMENTS_UNAVAILABLE"
      : "UNAVAILABLE";
  return { code, message: guestCheckoutErrorMessage(code) };
}

export function projectPreparedGuestCheckout(): GuestCheckoutProjection {
  return {
    schema: GUEST_CHECKOUT_PROJECTION_SCHEMA,
    state: "pending",
    attemptId: null,
    lines: [],
    total: null,
    redirectUrl: null,
    order: null,
    retryAfter: null,
    unavailable: null,
  };
}

export function projectGuestCheckout(
  attempt: CheckoutAttempt | undefined,
  now?: number,
): GuestCheckoutProjection {
  if (!attempt) {
    return {
      ...projectPreparedGuestCheckout(),
      state: "recoverable-failure",
      unavailable: { code: "CHECKOUT_NOT_FOUND", message: "Checkout not found" },
    };
  }
  const lines = linesOf(attempt);
  const paid = attempt.phase === "paid" && attempt.order
    ? {
        ...projectedOptions(attempt.order),
        orderId: attempt.order.orderId,
        receiptId: attempt.order.receiptId,
        lines,
        total: attempt.order.total,
        ...projectedPricing(attempt.order),
        // Only the cart key's holder reads this (commerce-thank-you-contact-20261113).
        contact: attempt.order.contactSnapshot?.contact,
        test: attempt.order.mode !== "live",
      }
    : null;
  const isTerminalOrReleased = attempt.phase === "released" || attempt.phase === "releasing";
  const isExpired =
    typeof now === "number" &&
    typeof attempt.session?.expiresAt === "number" &&
    now >= attempt.session.expiresAt;
  const redirectUrl =
    paid !== null || isTerminalOrReleased || isExpired
      ? null
      : attempt.session?.redirectUrl ?? null;
  // Past its local deadline an open session cannot be paid, and only Payments can say how it ended. Every read
  // reports that the way the status check does, as a recoverable failure, never as a healthy pending checkout.
  const view = isExpired && attempt.phase === "paying" ? { ...attempt, session: undefined } : attempt;
  return {
    schema: GUEST_CHECKOUT_PROJECTION_SCHEMA,
    state: stateOf(view),
    attemptId: attempt.attemptId,
    ...projectedOptions(attempt),
    lines,
    total: attempt.payment.total,
    ...projectedPricing(attempt.payment),
    redirectUrl,
    order: paid,
    retryAfter: attempt.phase === "released" ? attempt.attemptId : null,
    unavailable: unavailableOf(view),
  };
}
