import { REGISTRY_BUILD } from "../../shared/registry-build.js";
import type { Money } from "../catalog/kernel/index.js";
import { guestCheckoutErrorMessage } from "./errors.js";
import {
  GUEST_CHECKOUT_PROJECTION_SCHEMA,
  LEGACY_ACCEPT_HOSTED_DRAIN_MARGIN,
  LEGACY_ACCEPT_HOSTED_TOKEN_SECONDS,
  type CheckoutAttempt,
  type CheckoutLifecyclePhase,
  type CheckoutPermittedAction,
  type CheckoutPricingSnapshot,
  type GuestCheckoutErrorCode,
  type GuestCheckoutProjection,
} from "./types.js";

export interface ProjectCheckoutContext {
  liveEstimateTotal?: Money | null;
  canSupersede?: boolean;
  cartHasLines?: boolean;
}

export const earliestHoldVerificationAt = (a: CheckoutAttempt, now = 0): number | undefined =>
  typeof a.holdUntil === "number" ? a.holdUntil
    : (a.instrument === "accept_hosted" || !a.instrument && a.payment.bindingRef.startsWith("authorize_net:") && a.session)
      ? Math.max(a.session?.expiresAt ?? 0, (a.session?.createdAt ?? now) + LEGACY_ACCEPT_HOSTED_TOKEN_SECONDS) + LEGACY_ACCEPT_HOSTED_DRAIN_MARGIN
      : undefined;

const publicPricing = (p: CheckoutPricingSnapshot) => structuredClone({
  merchandiseSubtotal: p.merchandiseSubtotal, couponDiscount: p.couponDiscount, netMerchandise: p.netMerchandise,
  shipping: { mode: p.shipping.mode, charge: p.shipping.charge },
  tax: p.tax ?? { currency: "USD" as const, minor: "0" }, finalTotal: p.finalTotal,
});
const optOf = (s: Pick<CheckoutAttempt, "variantSelections">) => s.variantSelections ? { variantSelections: structuredClone(s.variantSelections) } : {};
const priOf = (s: { pricing?: CheckoutPricingSnapshot }) => s.pricing ? { pricing: publicPricing(s.pricing) } : {};

export const projectPreparedGuestCheckout = (ctx?: ProjectCheckoutContext): GuestCheckoutProjection => ({
  schema: GUEST_CHECKOUT_PROJECTION_SCHEMA, state: "pending", lifecyclePhase: "editable", attemptId: null,
  lines: [], total: null, frozenTotal: null, liveEstimateTotal: ctx?.liveEstimateTotal ?? null,
  permittedActions: ctx?.cartHasLines ? ["edit_cart", "start_checkout"] : ["edit_cart"],
  redirectUrl: null, paymentExpiresAt: null, earliestVerificationAt: null, order: null, retryAfter: null, unavailable: null,
});

export function projectGuestCheckout(attempt: CheckoutAttempt | undefined, now?: number, ctx?: ProjectCheckoutContext): GuestCheckoutProjection {
  const base = projectPreparedGuestCheckout(ctx);
  if (!attempt) return { ...base, state: "recoverable-failure", permittedActions: ["view_status"], unavailable: { code: "CHECKOUT_NOT_FOUND", message: "Checkout not found" } };
  const lines = attempt.payment.lines.map(({ catalogItemId, name, quantity, unitPrice }) => ({ catalogItemId, name, quantity, unitPrice }));
  const { phase: p, order: o, session: s } = attempt;
  const paid = p === "paid" && o ? { ...optOf(o), orderId: o.orderId, receiptId: o.receiptId, lines, total: o.total, ...priOf(o), contact: o.contactSnapshot?.contact, test: o.mode !== "live" } : null;
  const lp: CheckoutLifecyclePhase = paid ? "paid" : p === "released" || p === "releasing" || p === "cancelling" ? p : attempt.inFlight ? "in_flight" : p === "reserving" ? "preparing" : "open";
  const isOpen = lp === "open", expired = typeof now === "number" && typeof s?.expiresAt === "number" && now >= s.expiresAt;
  const heldUntil = earliestHoldVerificationAt(attempt, now), held = !!attempt.hold || heldUntil !== undefined && (now === undefined || now < heldUntil);
  const payable = isOpen && Boolean(s || attempt.instrument === "accept_ui");
  const uCode: GuestCheckoutErrorCode | null = paid || lp === "released" || payable ? null
    : attempt.inFlight ? "PAYMENT_IN_FLIGHT" : p === "cancelling" ? "CANCEL_IN_PROGRESS"
      : !REGISTRY_BUILD && p === "reserving" && attempt.stock ? "INVENTORY_UNAVAILABLE" : p === "paying" ? "PAYMENTS_UNAVAILABLE" : "UNAVAILABLE";
  const canContinue = payable && !expired && !attempt.hold, canCancel = isOpen && Boolean(ctx?.canSupersede) && !held;
  const permittedActions: readonly CheckoutPermittedAction[] = paid ? ["view_order"]
    : lp === "released" ? base.permittedActions
      : canContinue || canCancel ? [...canContinue ? ["continue_payment" as const] : [], ...canCancel ? ["cancel_checkout" as const] : []]
        : ["view_status"];
  const frozenTotal = attempt.payment.total;
  return {
    ...base, state: paid ? "paid" : lp === "released" ? "released-retry" : payable ? "pending" : "recoverable-failure",
    lifecyclePhase: lp, attemptId: attempt.attemptId, ...optOf(attempt), lines, total: frozenTotal, frozenTotal,
    liveEstimateTotal: paid ? null : base.liveEstimateTotal, permittedActions, ...priOf(attempt.payment),
    redirectUrl: canContinue ? s?.redirectUrl ?? null : null, paymentExpiresAt: isOpen && s ? s.expiresAt : null,
    earliestVerificationAt: isOpen || lp === "cancelling" ? heldUntil ?? null : null,
    order: paid, retryAfter: lp === "released" ? attempt.attemptId : null,
    unavailable: uCode ? { code: uCode, message: guestCheckoutErrorMessage(uCode) } : null,
  };
}
