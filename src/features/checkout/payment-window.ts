import { isRecord, sortedKeys } from "../../shared/record.js";
import {
  CURRENT_PAYMENT_WINDOW,
  CURRENT_PAYMENT_WINDOW_MAX_SECONDS,
  CURRENT_PAYMENT_WINDOW_MIN_SECONDS,
  LEGACY_EXACT_PAYMENT_WINDOW_SECONDS,
  type CurrentPaymentRequest,
  type LegacyExact1800PaymentRequest,
  type PaymentRequest,
  type PaymentRequestHandoff,
  type PaymentSession,
  type PaymentWindowBounds,
} from "./types.js";

const isExactCurrentWindow = (v: unknown): v is CurrentPaymentRequest["paymentWindow"] =>
  isRecord(v) && sortedKeys(v) === "maxSeconds,minSeconds" &&
  v.minSeconds === CURRENT_PAYMENT_WINDOW_MIN_SECONDS && v.maxSeconds === CURRENT_PAYMENT_WINDOW_MAX_SECONDS;

export const isCurrentPaymentRequest = (r: PaymentRequest): r is CurrentPaymentRequest =>
  Object.hasOwn(r, "paymentWindow") && !Object.hasOwn(r, "paymentWindowSeconds");

export const isLegacyExact1800PaymentRequest = (r: PaymentRequest): r is LegacyExact1800PaymentRequest =>
  Object.hasOwn(r, "paymentWindowSeconds") && !Object.hasOwn(r, "paymentWindow");

export function createCurrentPaymentRequest(
  input: Omit<CurrentPaymentRequest, "paymentWindow" | "paymentMethods">,
): CurrentPaymentRequest {
  return {
    ...input,
    paymentWindow: { ...CURRENT_PAYMENT_WINDOW },
    paymentMethods: ["card"],
  };
}

export function paymentRequestHandoff(request: PaymentRequest): PaymentRequestHandoff | null {
  if (isLegacyExact1800PaymentRequest(request)) {
    if (request.paymentWindowSeconds !== LEGACY_EXACT_PAYMENT_WINDOW_SECONDS) return null;
    return { kind: "legacy-exact-1800", request };
  }
  if (isCurrentPaymentRequest(request)) {
    if (!isExactCurrentWindow(request.paymentWindow)) return null;
    return { kind: "current-bounded-1800-1860", request };
  }
  return null;
}

export function readFrozenPaymentWindowBounds(request: PaymentRequest): PaymentWindowBounds | null {
  const handoff = paymentRequestHandoff(request);
  if (!handoff) return null;
  if (handoff.kind === "legacy-exact-1800") {
    return {
      kind: "legacy-exact-1800",
      minSeconds: LEGACY_EXACT_PAYMENT_WINDOW_SECONDS,
      maxSeconds: LEGACY_EXACT_PAYMENT_WINDOW_SECONDS,
    };
  }
  return {
    kind: "current-bounded-1800-1860",
    minSeconds: CURRENT_PAYMENT_WINDOW_MIN_SECONDS,
    maxSeconds: CURRENT_PAYMENT_WINDOW_MAX_SECONDS,
  };
}

/** Real provider timestamps only. Never invent createdAt or fill a missing expiry. */
export function providerSessionWindowIsValid(session: PaymentSession, request: PaymentRequest): boolean {
  if (typeof session.sessionId !== "string" || !session.sessionId) return false;
  if (!Number.isSafeInteger(session.createdAt)) return false;
  if (!Number.isSafeInteger(session.expiresAt)) return false;
  const duration = session.expiresAt - session.createdAt;
  if (!Number.isSafeInteger(duration)) return false;
  // The same rules as readFrozenPaymentWindowBounds, written out so the Registry build carries no handoff
  // objects: a current request allows 1800 to 1860 seconds, an attempt frozen with the old
  // paymentWindowSeconds:1800 exactly 1800, and any other shape nothing.
  return isCurrentPaymentRequest(request)
    ? isExactCurrentWindow(request.paymentWindow) &&
      duration >= CURRENT_PAYMENT_WINDOW_MIN_SECONDS && duration <= CURRENT_PAYMENT_WINDOW_MAX_SECONDS
    : isLegacyExact1800PaymentRequest(request) &&
      request.paymentWindowSeconds === LEGACY_EXACT_PAYMENT_WINDOW_SECONDS && duration === LEGACY_EXACT_PAYMENT_WINDOW_SECONDS;
}
