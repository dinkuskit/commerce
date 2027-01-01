import { REGISTRY_BUILD } from "../../shared/registry-build.js";
import { epochSeconds } from "../../shared/clock.js";
import { capabilityDenied, checkoutUnavailable, failGuestCheckout } from "./errors.js";
import { randomSecret, sha256Hex, timingSafeEqual } from "../../shared/secret.js";
import { headerValue } from "./origin-admission.js";
import { canonicalizeHttpOrigin, resolveTrustedSiteOrigin } from "./site-scope.js";
import {
  GUEST_CAPABILITY_HEADER,
  type GuestCapabilityPresentation,
  type GuestCapabilityRecord,
  type GuestCheckoutRuntime,
  type CheckoutRecord,
} from "./types.js";

export const hashGuestCapabilitySecret = sha256Hex;
/** A cart, and a key with no cart yet, lasts 30 days. */
export const CART_SECONDS = 30 * 86_400;

function knownSiteSource(retained: string | undefined, hosted: string | undefined): string | undefined {
  if (retained !== undefined && hosted !== undefined) {
    const lo = canonicalizeHttpOrigin(retained);
    if (!lo || lo !== canonicalizeHttpOrigin(hosted)) checkoutUnavailable();
  }
  return retained ?? hosted;
}

/** The store's own web address from the sources given, or checkout is unavailable. */
export function trustedOrigin(sources: Parameters<typeof resolveTrustedSiteOrigin>[0]): string {
  const resolved = resolveTrustedSiteOrigin(sources);
  if (!resolved.ok) checkoutUnavailable();
  return resolved.origin;
}

export function requireTrustedSiteOrigin(runtime: GuestCheckoutRuntime): string {
  // runtimeFor checks all site sources before constructing the installed runtime.
  if (REGISTRY_BUILD) return trustedOrigin({ runtimeSiteUrl: runtime.runtimeSiteUrl });
  const { host: h } = runtime;
  return trustedOrigin({
    constructorSiteUrl: knownSiteSource(runtime.constructorSiteUrl, h.siteUrl),
    runtimeSiteUrl: runtime.runtimeSiteUrl,
    topLevelSiteUrl: knownSiteSource(runtime.topLevelSiteUrl, h.topLevelSiteUrl),
    checkoutSiteUrl: knownSiteSource(runtime.checkoutSiteUrl, h.checkoutSiteUrl),
  });
}

export const hostSiteBinding = (siteUrl: string | undefined) => canonicalizeHttpOrigin(siteUrl) ?? "";

export const readGuestCapabilityHeader = (headers: Headers | Record<string, string> | undefined) =>
  headerValue(headers, GUEST_CAPABILITY_HEADER);

export async function mintGuestCapability(
  runtime: GuestCheckoutRuntime,
  email?: Pick<GuestCapabilityRecord, "emailHash" | "emailAttempt">,
): Promise<{ record: GuestCapabilityRecord; presentation: GuestCapabilityPresentation }> {
  const siteBinding = requireTrustedSiteOrigin(runtime), { host: h } = runtime;
  const capabilityId = REGISTRY_BUILD ? crypto.randomUUID() : (h.createCapabilityId ?? (() => crypto.randomUUID()))();
  const cartId = REGISTRY_BUILD ? crypto.randomUUID() : (h.createCartId ?? (() => crypto.randomUUID()))();
  const secret = REGISTRY_BUILD ? randomSecret() : (h.createCapabilitySecret ?? randomSecret)();
  const now = Math.floor(REGISTRY_BUILD ? epochSeconds() : (h.now ?? epochSeconds)());
  if (!capabilityId.trim() || !cartId.trim() || !secret.trim()) checkoutUnavailable();
  const record: GuestCapabilityRecord = {
    recordKind: "guest-checkout-capability", capabilityId, cartId, verifier: await hashGuestCapabilitySecret(secret),
    siteBinding, createdAt: new Date(now * 1000).toISOString(), expiresAt: String(now + CART_SECONDS), ...email,
  };
  if (!(await runtime.capabilities.compareAndSet(capabilityId, null, record)).applied) failGuestCheckout("CONTENTION");
  return { record, presentation: { capabilityId, capability: `${capabilityId}.${secret}`, retention: "json-body", header: GUEST_CAPABILITY_HEADER } };
}

export async function authorizeGuestCapability(
  runtime: GuestCheckoutRuntime,
  presented: string | undefined,
): Promise<GuestCapabilityRecord> {
  const requestSite = requireTrustedSiteOrigin(runtime), sep = presented ? presented.indexOf(".") : -1;
  if (!presented || sep <= 0 || sep === presented.length - 1) capabilityDenied();
  const capabilityId = presented.slice(0, sep), secret = presented.slice(sep + 1);
  const stored = await runtime.capabilities.get(capabilityId);
  if (!stored || stored.recordKind !== "guest-checkout-capability" || stored.capabilityId !== capabilityId ||
      !stored.cartId || !stored.verifier || stored.siteBinding !== requestSite ||
      !timingSafeEqual(stored.verifier, await hashGuestCapabilitySecret(secret))) capabilityDenied();
  return stored;
}

/**
 * A cart key lasts only while its cart lives (commerce-cart-key-expiry-20261125): never past the cart's 30 days.
 * Where the record has no cart (none made yet, or one the background check cleared, whose retry date is for
 * reconciling payments and never renews the key), the key's own 30 days from minting apply; a key minted before
 * keys had a date counts them from when it was made. The cart email's key also needs the cart and
 * the emailed checkout, so a cart made again under the same id never revives it. Checked against the very record an
 * operation reads, answers from and conditionally writes.
 */
export function fenceCartKey(capability: GuestCapabilityRecord, record: CheckoutRecord | undefined, now: number): void {
  if (!(now < +(record?.cart ? record.cartExpires! : capability.expiresAt ?? Date.parse(capability.createdAt) / 1e3 + CART_SECONDS)) ||
    capability.emailHash && !(record?.cart &&
    record.attempts.some(attempt => attempt.attemptId === capability.emailAttempt))) {
    capabilityDenied();
  }
}
