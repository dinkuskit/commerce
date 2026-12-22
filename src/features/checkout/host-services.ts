import type { PluginContext } from "emdash";
import { canonical, hasText, isRecord, sortedKeys } from "../../shared/record.js";
import { refuse } from "../../shared/refuse.js";
import { executionOf } from "./guest.js";
import { readHostProofKeyRing } from "./host-proof.js";
import type { InstalledCheckoutServices } from "./installed.js";
import { CheckoutError, reconcileCheckout } from "./orchestrate.js";
import { loadShippingRate } from "./shipping-rate.js";
import { createCheckoutStore } from "./storage.js";
import { CHECKOUT_PRICING_SCHEMA, type CheckoutAttempt, type CheckoutPaymentPort, type CheckoutRecord, type GuestCheckoutRuntime, type PaymentMode, type PaymentOutcome, type PaymentRequest, type PaymentSession } from "./types.js";

/**
 * The host seam. Commerce calls nobody: the store's own server code carries each message between Commerce and Payments
 * over private routes that refuse anyone signed in. It binds the store's payment account (`checkout/host`), takes the
 * locked payment request from the add-ons door, and hands back the session Payments opened (`checkout/session`).
 * Nothing here can mark an order paid: that takes a financial event proven with the store's key (financial.ts).
 */
export const CHECKOUT_HOST_ROUTE = "checkout/host";
export const CHECKOUT_SESSION_ROUTE = "checkout/session";
export const CHECKOUT_HOST_SETTING = "checkoutHost";
/** The version of these messages. A host speaking another one is told so, and checkout stays as it was. */
export const CHECKOUT_HOST_CONTRACT = 1;

/** The payment account every new checkout is locked to. */
export interface CheckoutHostBinding { provider: "stripe" | "authorize_net"; mode: PaymentMode; merchantAccountId: string; storeId: string }

const binding = (value: unknown): value is CheckoutHostBinding => isRecord(value) &&
  sortedKeys(value) === "merchantAccountId,mode,provider,storeId" &&
  (value.provider === "stripe" || value.provider === "authorize_net") && (value.mode === "test" || value.mode === "live") &&
  typeof value.merchantAccountId === "string" && /^[^\s:]{1,200}$/.test(value.merchantAccountId) &&
  typeof value.storeId === "string" && /^\S{1,200}$/.test(value.storeId);

/** The whole account as one frozen reference; only the store ID, which comes last, may hold a colon. */
const refOf = ({ provider, mode, merchantAccountId, storeId }: CheckoutHostBinding) => [provider, mode, merchantAccountId, storeId].join(":");

/** `POST checkout/host`: the store's own code says which payment account it speaks for. Safe to repeat; it writes only a change. */
export async function bindCheckoutHost(input: unknown, ctx: Pick<PluginContext, "settings">): Promise<{ contract: number; ready: boolean; kid?: string }> {
  const { contract, ...asked } = isRecord(input) ? input : {};
  const ring = contract === CHECKOUT_HOST_CONTRACT && await readHostProofKeyRing(ctx.settings);
  if (!ring) return { contract: CHECKOUT_HOST_CONTRACT, ready: false };
  if (!binding(asked)) throw refuse("BAD_HOST_BINDING", "Name provider, mode, merchantAccountId and storeId.", 400);
  if (canonical(await ctx.settings.get(CHECKOUT_HOST_SETTING)) !== canonical(asked)) await ctx.settings.set(CHECKOUT_HOST_SETTING, asked);
  // The host compares this key id with the one Payments holds.
  return { contract, ready: true, kid: ring.activeKid } as { contract: number; ready: true; kid: string };
}

const port = (outcome: PaymentOutcome): CheckoutPaymentPort => ({
  pricingSchema: CHECKOUT_PRICING_SCHEMA, ensureSession: async () => outcome, lookup: async () => outcome,
});

/**
 * Checkout's services from the store's own settings. Without the proof key or a bound account there are none, so
 * checkout answers PAYMENTS_UNAVAILABLE. Asked about a payment from inside Commerce, the answer is always unknown.
 */
export async function resolveHostCheckoutServices(ctx: PluginContext): Promise<InstalledCheckoutServices> {
  const bound = await ctx.settings?.get(CHECKOUT_HOST_SETTING);
  if (!binding(bound) || !await readHostProofKeyRing(ctx.settings)) return { host: {} };
  const ref = refOf(bound);
  return { host: {
    paymentBindingRef: ref, paymentMode: bound.mode,
    resolvePayments: async asked => asked === ref ? port({ outcome: "unknown" }) : null,
    pricing: { paymentPricingSchema: CHECKOUT_PRICING_SCHEMA, resolveShippingConfiguration: async () => (await loadShippingRate(ctx.settings)).rate },
  } };
}

/** What the store's own code hands Payments: the order's frozen request, its account and its lock version. */
export interface CheckoutLock extends CheckoutHostBinding { orderId: string; lockVersion: number; payment: PaymentRequest }

export interface Found { cartId: string; stored: { version: string; record: CheckoutRecord }; attempt: CheckoutAttempt; lockVersion: number }
/**
 * The attempt an order ID names, through the association claimed when it was locked. Its lock version is its place among
 * the cart's attempts: attempts are only ever added after one has ended, so an order's never changes.
 */
export async function findLocked(runtime: Pick<GuestCheckoutRuntime, "carts" | "paymentAssociations">, orderId: unknown): Promise<Found | null> {
  const attemptId = typeof orderId === "string" && orderId.startsWith("order:") ? orderId.slice(6) : "";
  const held = await runtime.paymentAssociations?.get(attemptId);
  const stored = held && await createCheckoutStore(runtime.carts).read(held.cartId);
  const index = stored ? stored.record.attempts.findIndex(attempt => attempt.attemptId === attemptId) : -1;
  return index < 0 ? null : { cartId: held!.cartId, stored: stored!, attempt: stored!.record.attempts[index]!, lockVersion: index + 1 };
}

/** The payment account an attempt was locked to; none for one started before the host seam. */
export function accountOf(bindingRef: string): CheckoutHostBinding | undefined {
  const [provider, mode, merchantAccountId, ...store] = bindingRef.split(":"), account = { provider, mode, merchantAccountId, storeId: store.join(":") };
  return binding(account) ? account : undefined;
}

/** The lock of a checkout waiting for payment; none once it ended, was paid, or was started before the host seam. */
export async function lockedCheckout(runtime: GuestCheckoutRuntime, attemptId: string): Promise<CheckoutLock | undefined> {
  const orderId = "order:" + attemptId, found = await findLocked(runtime, orderId);
  if (found?.attempt.phase !== "paying") return;
  const { payment } = found.attempt, account = accountOf(payment.bindingRef);
  return account ? { orderId, lockVersion: found.lockVersion, ...account, payment } : undefined;
}

const invalidSession = (words: string) => refuse("BAD_SESSION", words, 400);

/**
 * `POST checkout/session`: attaches the session Payments opened for a locked order, or records that it ended unpaid,
 * which frees the cart. The amount and the attempt come from Commerce's own record and "paid" is not an outcome this
 * takes, so no message here pays an order. The attempt keeps the account it was locked to, whatever is bound now, even
 * nothing: a cart must always be able to be freed.
 */
export async function attachCheckoutSession(runtime: GuestCheckoutRuntime, input: unknown): Promise<{ orderId: string; phase: CheckoutAttempt["phase"]; redirectUrl: string | null }> {
  const { orderId, lockVersion, outcome, session, ...extra } = isRecord(input) ? input : {};
  const open = outcome === "open" || outcome === "expired-unpaid";
  if (!open && outcome !== "not-created" || Object.keys(extra).length ||
    (open ? !isRecord(session) || sortedKeys(session) !== "createdAt,expiresAt,redirectUrl,sessionId" || !hasText(session.redirectUrl) || !hasText(session.sessionId) : session !== undefined)) {
    throw invalidSession("Send open or expired-unpaid with its session, or not-created.");
  }
  const found = await findLocked(runtime, orderId);
  if (!found || found.lockVersion !== lockVersion) throw refuse("LOCK_NOT_FOUND", "No locked order has this ID and lock version.", 404);
  const { attempt } = found, { attemptId, payment: { total } } = attempt;
  // A checkout with nothing to pay has no session, and settling one is not this door's to do.
  if (total.minor === "0") throw invalidSession("This order has nothing to pay.");
  const answer = port(open ? { outcome, attemptId, total, session: session as unknown as PaymentSession } : { outcome: "not-created", attemptId });
  const execution = executionOf({ ...runtime, pricing: { paymentPricingSchema: CHECKOUT_PRICING_SCHEMA, resolveShippingConfiguration: async () => null },
    host: { ...runtime.host, paymentBindingRef: attempt.payment.bindingRef, paymentMode: attempt.paymentMode, resolvePayments: async () => answer } });
  try {
    const next = await reconcileCheckout(execution, found.cartId, attemptId, undefined, found.stored);
    return { orderId: orderId as string, phase: next.phase, redirectUrl: next.phase === "paying" && next.session?.redirectUrl || null };
  } catch (error) {
    throw error instanceof CheckoutError ? refuse("SESSION_REFUSED", error.message, 409) : error;
  }
}
