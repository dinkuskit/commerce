import { fieldHasText, hasText, isRecord, parseUtf8Json } from "../../shared/record.js";
import { authenticatedJsonHeaders, DIRECT } from "../../shared/json-request.js";
import { CHECKOUT_PRICING_SCHEMA } from "./types.js";
import { isCurrentPaymentRequest } from "./payment-window.js";
import { normalizeMoney } from "../catalog/kernel/index.js";
import type {
  CheckoutPaymentPort,
  CurrentPaymentRequest,
  GuestCheckoutHostOptions,
  LegacyExact1800PaymentRequest,
  PaymentMode,
  PaymentOutcome,
  PaymentRequest,
} from "./types.js";
import { canonicalizeHttpOrigin } from "./site-scope.js";

export type ScopedPaymentFetch = (
  input: string,
  init: RequestInit,
) => Promise<Response>;

export type TrustedTestPaymentsProviderId = "stripe" | "authorize_net";

export interface TrustedTestPaymentsConfig {
  paymentsOrigin: string;
  siteId: string;
  commerceOrigin: string;
  bindingRef: string;
  providerId: TrustedTestPaymentsProviderId;
  stripeAccountId?: string;
  authorizeNetMerchantId?: string;
  /** Payments must report the same mode. Absent means test. */
  mode?: PaymentMode;
  credentialResolver: (signal?: AbortSignal) => Promise<string>;
  fetch: ScopedPaymentFetch;
  pricingSchema?: typeof CHECKOUT_PRICING_SCHEMA;
}

interface PaymentBinding {
  bindingRef: string;
  providerId: string;
  stripeAccountId?: string;
  authorizeNetMerchantId?: string;
  mode: string;
  ready?: boolean;
}

function invalid(message: string): never {
  throw new Error(`Invalid trusted TEST Payments configuration: ${message}`);
}

// paymentsOrigin must be bare HTTPS; commerceOrigin may also be bare HTTP.
function bareOrigin(value: string, name: string, http = false): string {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return invalid(`${name} must be an absolute ${http ? "HTTP(S) origin" : "URL"}`);
  }
  const bare = `${name} must be a bare ${http ? "HTTP(S)" : "HTTPS"} origin`;
  if (parsed.protocol !== "https:" && (!http || parsed.protocol !== "http:") ||
      parsed.username || parsed.password || parsed.pathname !== "/" && parsed.pathname !== "" ||
      parsed.search || parsed.hash || !parsed.hostname) {
    return invalid(bare);
  }
  return http ? canonicalizeHttpOrigin(value) || invalid(bare) : parsed.origin;
}

function nonEmpty(value: string, name: string): string {
  if (!hasText(value)) invalid(`${name} is required`);
  return value.trim();
}

function assertTestBinding(value: unknown, expected: TrustedTestPaymentsConfig): PaymentBinding {
  if (!isRecord(value)) {
    throw new Error("Payments binding unavailable");
  }
  const binding = value as Partial<PaymentBinding>;
  // A Stripe binding names exactly the expected account; an Authorize.net one names no Stripe account
  // and, when the store names a merchant, that merchant.
  if (binding.bindingRef !== expected.bindingRef ||
      binding.providerId !== expected.providerId ||
      binding.mode !== expected.mode ||
      (expected.providerId === "stripe"
        ? binding.authorizeNetMerchantId !== undefined || binding.stripeAccountId !== expected.stripeAccountId
        : binding.stripeAccountId !== undefined ||
          expected.authorizeNetMerchantId !== undefined && binding.authorizeNetMerchantId !== expected.authorizeNetMerchantId)) {
    throw new Error("Payments binding mismatch");
  }
  return binding as PaymentBinding;
}

function outcome(value: unknown): PaymentOutcome {
  if (!isRecord(value)) {
    throw new Error("Malformed Payments outcome");
  }
  const result = value as PaymentOutcome;
  if (result.outcome === "unknown" || result.outcome === "not-created") return result;
  if (result.outcome !== "open" && result.outcome !== "paid" && result.outcome !== "expired-unpaid") {
    throw new Error("Malformed Payments outcome");
  }
  return result;
}

/** Add-ons' amounts off arrive per line (commerce-addons-door-20261124); the sums must still agree. */
function assertPricing(request: PaymentRequest): void {
  const pricing = request.pricing;
  if (!pricing) return;
  const minor = (value: unknown) => BigInt(normalizeMoney(value).minor);
  // Any failed check lands in the catch below, which names it.
  const check = (valid: boolean) => { if (!valid) throw 0; };
  try {
    const subtotal = minor(pricing.merchandiseSubtotal);
    const discount = minor(pricing.couponDiscount);
    const net = minor(pricing.netMerchandise);
    const shipping = minor(pricing.shipping.charge);
    const final = minor(pricing.finalTotal);
    // Sales tax, when a tax answer priced the checkout: the lines' tax plus shipping's, never less than the lines'.
    const tax = pricing.tax ? minor(pricing.tax) : 0n;
    check(subtotal - discount === net && net + shipping + tax === final && final > 0n && minor(request.total) === final);
    check(fieldHasText(() => pricing.shipping.configurationId) &&
      Number.isSafeInteger(pricing.shipping.revision) && pricing.shipping.revision >= 1 &&
      (pricing.shipping.mode === "flat" || pricing.shipping.mode === "free" && shipping === 0n));
    check(Array.isArray(pricing.lines) && pricing.lines.length === request.lines.length && pricing.lines.length > 0);
    let sumSubtotal = 0n, sumDiscount = 0n, sumNet = 0n, sumTax = 0n;
    for (const [index, line] of pricing.lines.entries()) {
      const original = request.lines[index];
      check(fieldHasText(() => original.catalogItemId) &&
        Number.isSafeInteger(original.quantity) && original.quantity > 0 &&
        line.catalogItemId === original.catalogItemId && line.quantity === original.quantity &&
        minor(line.unitPrice) === minor(original.unitPrice));
      const lineSubtotal = minor(line.lineSubtotal), lineDiscount = minor(line.discount), lineNet = minor(line.netAmount);
      check(lineSubtotal === minor(original.unitPrice) * BigInt(original.quantity) &&
        lineSubtotal - lineDiscount === lineNet && lineDiscount >= 0n && lineNet >= 0n && !line.tax === !pricing.tax);
      sumSubtotal += lineSubtotal; sumDiscount += lineDiscount; sumNet += lineNet; sumTax += line.tax ? minor(line.tax) : 0n;
    }
    check(sumSubtotal === subtotal && sumDiscount === discount && sumNet === net && sumTax >= 0n && sumTax <= tax);
  } catch {
    throw new Error("Malformed payment pricing");
  }
}
function exactRequest(
  request: PaymentRequest,
  bindingRef: string,
): PaymentRequest {
  const copy = structuredClone(request);
  if (copy.bindingRef !== request.bindingRef ||
      copy.bindingRef !== bindingRef ||
      !Array.isArray(copy.lines) ||
      copy.paymentMethods.length !== 1 ||
      copy.paymentMethods[0] !== "card") {
    throw new Error("Malformed payment request");
  }
  if (copy.pricing && (copy.pricing.schema !== CHECKOUT_PRICING_SCHEMA || !isCurrentPaymentRequest(copy))) {
    throw new Error("Unsupported payment pricing request");
  }
  assertPricing(copy);
  return copy;
}

function normalizedConfig(
  input: TrustedTestPaymentsConfig,
): Readonly<TrustedTestPaymentsConfig> {
  if (input.providerId !== "stripe" && input.providerId !== "authorize_net") {
    invalid("providerId must be stripe or authorize_net");
  }
  if (input.pricingSchema !== undefined && input.pricingSchema !== CHECKOUT_PRICING_SCHEMA) {
    invalid("unsupported pricing schema");
  }
  const mode = input.mode ?? "test";
  if (mode !== "test" && mode !== "live") invalid("mode must be test or live");
  const stripe = input.providerId === "stripe";
  if (stripe ? input.authorizeNetMerchantId !== undefined : input.stripeAccountId !== undefined) {
    invalid(`${input.providerId} must not set ${stripe ? "authorizeNetMerchantId" : "stripeAccountId"}`);
  }
  return Object.freeze({
    paymentsOrigin: bareOrigin(input.paymentsOrigin, "paymentsOrigin"),
    commerceOrigin: bareOrigin(input.commerceOrigin, "commerceOrigin", true),
    siteId: nonEmpty(input.siteId, "siteId"),
    bindingRef: nonEmpty(input.bindingRef, "bindingRef"),
    providerId: input.providerId,
    mode,
    ...(stripe
      ? { stripeAccountId: nonEmpty(input.stripeAccountId ?? "", "stripeAccountId") }
      : input.authorizeNetMerchantId !== undefined
        ? { authorizeNetMerchantId: nonEmpty(input.authorizeNetMerchantId, "authorizeNetMerchantId") }
        : {}),
    credentialResolver: input.credentialResolver,
    fetch: input.fetch,
    pricingSchema: input.pricingSchema,
  });
}

const MAX_PAYMENT_RESPONSE_BYTES = 131072;
function malformedResponse(): never { throw new Error("Malformed Payments response"); }

/** Shared finite-body reader for authenticated Payments responses. */
export async function readBoundedPaymentsJson(response: Response): Promise<unknown> {
  const body = response.body;
  if (!body || typeof body.getReader !== "function") {
    malformedResponse();
  }

  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let byteLength = 0;
  try {
    while (true) {
      const result = await reader.read();
      if (result.done) break;
      if (!(result.value instanceof Uint8Array) || (byteLength += result.value.byteLength) > MAX_PAYMENT_RESPONSE_BYTES) {
        try { await reader.cancel(); } catch { /* fail closed */ }
        malformedResponse();
      }
      chunks.push(result.value);
    }
  } finally {
    reader.releaseLock();
  }

  try {
    return parseUtf8Json(await new Blob(chunks as BlobPart[]).arrayBuffer());
  } catch {
    malformedResponse();
  }
}

/** One authenticated JSON request to Payments: a GET, or a POST of `body`. */
export function fetchPayments(
  fetch: ScopedPaymentFetch, url: string, siteId: string, credential: string, body?: unknown, signal?: AbortSignal,
): Promise<Response> {
  return fetch(url, {
    method: body ? "POST" : "GET",
    headers: { ...authenticatedJsonHeaders(`Bearer ${credential}`), "x-dinkus-site": siteId },
    ...(body ? { body: JSON.stringify(body) } : {}),
    ...(signal ? { signal } : {}),
    ...DIRECT,
  });
}

function createPaymentPort(
  config: Readonly<TrustedTestPaymentsConfig>,
): CheckoutPaymentPort {
  if (typeof config.credentialResolver !== "function" || typeof config.fetch !== "function") {
    invalid("credentialResolver and fetch are required");
  }

  async function call(path: string, body?: PaymentRequest, signal?: AbortSignal): Promise<unknown> {
    const credential = await config.credentialResolver(signal);
    if (!hasText(credential)) {
      throw new Error("Payments credential unavailable");
    }
    const response = await fetchPayments(config.fetch, config.paymentsOrigin + path, config.siteId, credential, body, signal);
    if (!response.ok) throw new Error("Payments transport unavailable");
    try {
      return await readBoundedPaymentsJson(response);
    } catch {
      malformedResponse();
    }
  }

  async function binding(path: "/v1/checkout-binding" | "/v1/existing-binding", signal?: AbortSignal): Promise<PaymentBinding> {
    return assertTestBinding(
      await call(`${path}?bindingRef=${encodeURIComponent(config.bindingRef)}`, undefined, signal),
      config,
    );
  }

  async function requestOutcome(request: PaymentRequest, create: boolean, signal?: AbortSignal): Promise<PaymentOutcome> {
    const exact = exactRequest(request, config.bindingRef);
    if (exact.pricing && config.pricingSchema !== CHECKOUT_PRICING_SCHEMA) {
      throw new Error("Payments pricing schema unsupported");
    }
    await (create ? verifyBinding() : binding("/v1/existing-binding", signal));
    return outcome(await call(create ? "/v1/checkout/session" : "/v1/checkout/lookup", exact, signal));
  }
  async function verifyBinding(): Promise<PaymentBinding> {
    const ready = await binding("/v1/checkout-binding");
    // This endpoint returns 200 only for a ready binding. Its wire response has
    // no ready field; normalize after HTTP and exact identity/mode admission.
    if (ready.ready !== undefined && ready.ready !== true) throw new Error("Payments binding unavailable");
    return { ...ready, ready: true };
  }
  const ensureSession = (request: PaymentRequest) => requestOutcome(request, true);
  const lookup = (request: PaymentRequest, signal?: AbortSignal) => requestOutcome(request, false, signal);

  return Object.freeze({
    ensureSession,
    lookup,
    verifyBinding,
    ...(config.pricingSchema ? { pricingSchema: config.pricingSchema } : {}),
  });
}

export function createTrustedTestPaymentPort(
  input: TrustedTestPaymentsConfig,
): CheckoutPaymentPort {
  return createPaymentPort(normalizedConfig(input));
}

export interface TrustedTestPaymentsCheckoutHost extends GuestCheckoutHostOptions {
  siteUrl: string;
  paymentBindingRef: string;
  resolvePayments: NonNullable<GuestCheckoutHostOptions["resolvePayments"]>;
}

/** Native host assembly. Descriptor JSON cannot carry these functions. */
export function createTrustedTestPaymentsCheckoutHost(
  input: TrustedTestPaymentsConfig,
): TrustedTestPaymentsCheckoutHost {
  const config = normalizedConfig(input);
  const port = createPaymentPort(config);
  return Object.freeze({
    siteUrl: config.commerceOrigin,
    paymentBindingRef: config.bindingRef,
    paymentMode: config.mode,
    resolvePayments: async (bindingRef: string) =>
      bindingRef === config.bindingRef ? port : null,
  });
}

export type TrustedPaymentRequest =
  | CurrentPaymentRequest
  | LegacyExact1800PaymentRequest;
