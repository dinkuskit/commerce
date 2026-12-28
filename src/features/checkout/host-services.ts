import type { PluginContext } from "emdash";
import { wholeEpochSeconds } from "../../shared/clock.js";
import { REGISTRY_BUILD } from "../../shared/registry-build.js";
import { canonical, hasText, isRecord, sortedKeys } from "../../shared/record.js";
import { refuseRoute } from "../../shared/refuse.js";
import { executionOf } from "./guest.js";
import { readHostProofKeyRing } from "./host-proof.js";
import type { InstalledCheckoutServices } from "./installed.js";
import { CheckoutError, endedRemind, paidOf, pendingExternalReleases, reconcileCheckout, release } from "./orchestrate.js";
import { loadShippingRate } from "./shipping-rate.js";
import { createCheckoutStore } from "./storage.js";
import { CHECKOUT_PRICING_SCHEMA, type CheckoutAttempt, type CheckoutHostCapabilities, type CheckoutInstrument, type CheckoutPaymentPort, type CheckoutRecord, type GuestCheckoutRuntime, type PaymentMode, type PaymentOutcome, type PaymentRequest, type PaymentSession } from "./types.js";

export const CHECKOUT_HOST_ROUTE = "checkout/host";
export const CHECKOUT_SESSION_ROUTE = "checkout/session";
export const CHECKOUT_HOST_SETTING = "checkoutHost";
export const CHECKOUT_HOST_CONTRACT = 1;

export interface CheckoutHostBinding { provider: "stripe" | "authorize_net"; mode: PaymentMode; merchantAccountId: string; storeId: string }

export const canSupersede = (c?: CheckoutHostCapabilities): boolean =>
  Boolean(c?.paymentsCancel && c.pinnedHolds && c.boundForms);

const hasKeys = (v: unknown, keys: string): v is Record<string, unknown> => isRecord(v) && sortedKeys(v) === keys;
const isCap = (v: unknown): v is CheckoutHostCapabilities => hasKeys(v, "acceptUi,boundForms,paymentsCancel,pinnedHolds") &&
  Object.values(v).every(b => typeof b === "boolean");

const binding = (v: unknown): v is CheckoutHostBinding => hasKeys(v, "merchantAccountId,mode,provider,storeId") &&
  (v.provider === "stripe" || v.provider === "authorize_net") && (v.mode === "test" || v.mode === "live") &&
  typeof v.merchantAccountId === "string" && /^[^\s:]{1,200}$/.test(v.merchantAccountId) &&
  typeof v.storeId === "string" && /^\S{1,200}$/.test(v.storeId);

const storedBinding = (v: unknown): v is CheckoutHostBinding & { capabilities?: CheckoutHostCapabilities } => {
  if (!isRecord(v)) return false;
  const { capabilities, ...rest } = v;
  return binding(rest) && (capabilities === undefined || isCap(capabilities));
};

const refOf = ({ provider, mode, merchantAccountId, storeId }: CheckoutHostBinding) => [provider, mode, merchantAccountId, storeId].join(":");

export async function bindCheckoutHost(input: unknown, ctx: Pick<PluginContext, "settings">): Promise<{ contract: number; ready: boolean; kid?: string; capabilities?: CheckoutHostCapabilities }> {
  const { contract, ...asked } = isRecord(input) ? input : {};
  const ring = contract === CHECKOUT_HOST_CONTRACT && await readHostProofKeyRing(ctx.settings);
  if (!ring) return { contract: CHECKOUT_HOST_CONTRACT, ready: false };
  if (!storedBinding(asked)) refuseRoute("BAD_HOST_BINDING", "Name provider, mode, merchantAccountId and storeId.", 400);
  if (canonical(await ctx.settings.get(CHECKOUT_HOST_SETTING)) !== canonical(asked)) await ctx.settings.set(CHECKOUT_HOST_SETTING, asked);
  return { contract, ready: true, kid: ring.activeKid, ...asked.capabilities && { capabilities: asked.capabilities } } as { contract: number; ready: true; kid: string; capabilities?: CheckoutHostCapabilities };
}

const port = (outcome: PaymentOutcome): CheckoutPaymentPort => ({
  pricingSchema: CHECKOUT_PRICING_SCHEMA, ensureSession: async () => outcome, lookup: async () => outcome,
});

export async function resolveHostCheckoutServices(ctx: PluginContext): Promise<InstalledCheckoutServices> {
  const bound = await ctx.settings?.get(CHECKOUT_HOST_SETTING);
  if (!storedBinding(bound) || !await readHostProofKeyRing(ctx.settings)) return { host: {} };
  const ref = refOf(bound);
  return { host: {
    paymentBindingRef: ref, paymentMode: bound.mode, ...bound.capabilities && { capabilities: bound.capabilities },
    resolvePayments: async asked => asked === ref ? port({ outcome: "unknown" }) : null,
    pricing: { paymentPricingSchema: CHECKOUT_PRICING_SCHEMA, resolveShippingConfiguration: async () => (await loadShippingRate(ctx.settings)).rate },
  } };
}

export interface CheckoutLock extends CheckoutHostBinding { orderId: string; lockVersion: number; payment: PaymentRequest }
export interface Found { cartId: string; stored: { version: string; record: CheckoutRecord }; attempt: CheckoutAttempt; lockVersion: number }

export async function findLocked(runtime: Pick<GuestCheckoutRuntime, "carts" | "paymentAssociations">, orderId: unknown): Promise<Found | null> {
  const attemptId = typeof orderId === "string" && orderId.startsWith("order:") ? orderId.slice(6) : "";
  const held = await runtime.paymentAssociations?.get(attemptId);
  const stored = held && await createCheckoutStore(runtime.carts).read(held.cartId);
  const index = stored ? stored.record.attempts.findIndex(a => a.attemptId === attemptId) : -1;
  return index < 0 ? null : { cartId: held!.cartId, stored: stored!, attempt: stored!.record.attempts[index]!, lockVersion: index + 1 };
}

export function accountOf(bindingRef: string): CheckoutHostBinding | undefined {
  const [provider, mode, merchantAccountId, ...store] = bindingRef.split(":"), account = { provider, mode, merchantAccountId, storeId: store.join(":") };
  return binding(account) ? account : undefined;
}

export function lockOf(a: CheckoutAttempt, lockVersion: number): CheckoutLock | undefined {
  const account = accountOf(a.payment.bindingRef);
  return account && { orderId: "order:" + a.attemptId, lockVersion, ...account, payment: a.payment };
}

export async function lockedCheckout(runtime: GuestCheckoutRuntime, attemptId: string): Promise<CheckoutLock | undefined> {
  const found = await findLocked(runtime, "order:" + attemptId), p = found?.attempt.phase;
  return found && (p === "paying" || p === "cancelling" || p === "reserving") ? lockOf(found.attempt, found.lockVersion) : undefined;
}

export const isInst = (v: unknown): v is CheckoutInstrument => v === "stripe" || v === "accept_ui" || v === "accept_hosted";
const bad = (): never => refuseRoute("BAD_SESSION", "Invalid session.", 400);
const deny = (m = "Session refused."): never => refuseRoute("SESSION_REFUSED", m, 409);
const isGen = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v > 0;

export interface AttachSessionResponse {
  orderId: string;
  phase: CheckoutAttempt["phase"];
  redirectUrl: string | null;
  pendingReleases?: readonly ("coupon" | "stock")[];
  earliestVerificationAt?: number | null;
  held?: true;
  inFlight?: true;
}

export async function attachCheckoutSession(runtime: GuestCheckoutRuntime, input: unknown): Promise<AttachSessionResponse> {
  const { orderId, lockVersion, outcome, session, instrument, generation, earliestVerificationAt: ev, reason, checkpoint: cp, ...extra } = isRecord(input) ? input : {};
  const open = outcome === "open" || outcome === "expired-unpaid", isHold = outcome === "held", isCp = outcome === "release-checkpoint", isInf = outcome === "in_flight", isAb = outcome === "abort-preparing";
  const life = isHold || isInf || isAb || isCp;
  const okSess = hasKeys(session, "createdAt,expiresAt,redirectUrl,sessionId") && hasText(session.redirectUrl) && hasText(session.sessionId);
  if (Object.keys(extra).length || !open && outcome !== "not-created" && !life || (open ? !okSess : session !== undefined) ||
    instrument !== undefined && (outcome !== "open" || !isInst(instrument)) ||
    generation !== undefined && !isGen(generation) ||
    (ev !== undefined || reason !== undefined) && !isHold ||
    ev !== undefined && !Number.isFinite(ev) ||
    reason !== undefined && (!hasText(reason) || reason.length > 64) ||
    isCp !== (cp !== undefined) || isCp && (cp !== "coupon" && cp !== "stock" || generation === undefined)) bad();
  const store = createCheckoutStore(runtime.carts), now = () => Math.floor(runtime.host.now?.() ?? wholeEpochSeconds());
  for (let tries = 0; tries < 5; tries++) {
    const found = await findLocked(runtime, orderId);
    if (!found || found.lockVersion !== lockVersion) refuseRoute("LOCK_NOT_FOUND", "Lock not found.", 404);
    const { attempt, cartId, stored } = found, { attemptId, payment: { total }, phase } = attempt, oid = orderId as string;
    if (total.minor === "0") bad();
    if (generation !== undefined && attempt.op && attempt.op.generation !== generation) deny();
    const reply = (a: CheckoutAttempt, more?: Partial<AttachSessionResponse>): AttachSessionResponse => ({
      orderId: oid, phase: a.phase, redirectUrl: a.phase === "paying" && !a.hold && !a.inFlight && a.session?.redirectUrl || null,
      ...a.phase === "releasing" && { pendingReleases: pendingExternalReleases(a) }, ...more,
    });
    if (life) {
      if (paidOf(stored.record)?.attemptId === attemptId) return { orderId: oid, phase: "paid", redirectUrl: null };
      if ((isAb || isCp) && phase === "released") return reply(attempt);
      const next: CheckoutAttempt = { ...attempt }, denyIf = (c: unknown) => { if (c) deny(); };
      if (isHold) {
        denyIf(phase !== "cancelling" && phase !== "paying" || attempt.fenced);
        Object.assign(next, { phase: "paying", hold: (reason as string) ?? "held", ...typeof ev === "number" && { holdUntil: ev } });
        delete next.cancelReq; delete next.op; delete next.inFlight;
      } else if (isInf) {
        denyIf(phase === "released" || phase === "releasing");
        next.inFlight = true;
      } else if (isAb) {
        denyIf(phase !== "reserving" && phase !== "paying" || attempt.session || attempt.inFlight);
        next.banned = true; release(next, "never-started", now());
      } else {
        denyIf(phase !== "releasing" || cp === "stock" && next.pinnedHolds?.couponRef && !next.released?.coupon);
        next.released = { ...next.released, [cp as "coupon" | "stock"]: true };
        if (!pendingExternalReleases(next).length && (REGISTRY_BUILD || !next.stock)) {
          if (paidOf(stored.record)) return { orderId: oid, phase, redirectUrl: null, pendingReleases: [] };
          next.phase = "released"; next.endedAt = now();
        }
      }
      if (!await store.compareAndSet(cartId, stored.version, {
        ...stored.record, ...endedRemind(stored.record, next), attempts: stored.record.attempts.map(a => a.attemptId === attemptId ? next : a),
      })) continue;
      if (!REGISTRY_BUILD && (isCp || isAb) && next.phase === "releasing" && next.stock && !pendingExternalReleases(next).length) {
        const execution = executionOf({ ...runtime, pricing: { paymentPricingSchema: CHECKOUT_PRICING_SCHEMA, resolveShippingConfiguration: async () => null },
          host: { ...runtime.host, paymentBindingRef: attempt.payment.bindingRef, paymentMode: attempt.paymentMode, resolvePayments: async () => port({ outcome: "unknown" }) } });
        return reply(await reconcileCheckout(execution, cartId, attemptId));
      }
      return reply(next, isHold ? { held: true, earliestVerificationAt: next.holdUntil ?? null } : isInf ? { inFlight: true } : undefined);
    }
    const answer = port(open ? { outcome, attemptId, total, session: session as unknown as PaymentSession } : { outcome: "not-created", attemptId });
    const execution = executionOf({ ...runtime, pricing: { paymentPricingSchema: CHECKOUT_PRICING_SCHEMA, resolveShippingConfiguration: async () => null },
      host: { ...runtime.host, paymentBindingRef: attempt.payment.bindingRef, paymentMode: attempt.paymentMode, resolvePayments: async () => answer } });
    try {
      return reply(await reconcileCheckout(execution, cartId, attemptId, undefined, found.stored, instrument as CheckoutInstrument | undefined));
    } catch (error) {
      if (error instanceof CheckoutError) deny(error.message);
      throw error;
    }
  }
  refuseRoute("BUSY", "Busy.", 503);
}
