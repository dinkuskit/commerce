import { wholeEpochSeconds } from "../../shared/clock.js";
import { isRecord as isObject } from "../../shared/record.js";
import type { PluginContext } from "emdash";
import type { CronEvent } from "emdash/plugin";
import { loadCheckoutContactRequirements } from "../store-settings/kernel/index.js";

import { checkoutUnavailable, GuestCheckoutError } from "./errors.js";
import { trustedOrigin } from "./capability.js";
import { clearExpiredCarts } from "./storage.js";
import { CART_EMAIL_STOPS, remindCarts } from "./remind.js";
import {
  cancelGuestCheckout,
  guestCheckoutFailure,
  prepareGuestCheckout,
  startGuestCheckout,
  cartGuestCheckout,
} from "./guest.js";
import { admitGuestCheckoutWrite, headerValue } from "./origin-admission.js";
import { canonicalizeHttpOrigin, resolveTrustedSiteOrigin } from "./site-scope.js";
import {
  SANDBOX_GUEST_CHECKOUT_STORAGE,
  bindGuestCheckoutRuntime,
} from "./runtime.js";
import {
  CHECKOUT_READINESS_SCHEMA,
  type CheckoutReadinessResponse,
  type GuestCheckoutHostOptions,
  type GuestCheckoutResult,
} from "./types.js";
import { applyFinancialEvent, drainOutbox } from "./financial.js";
import { attachCheckoutSession, lockedCheckout } from "./host-services.js";
import type { PaidOrderReceiver } from "../../handoffs/paid-order.js";

/** The background check. Stores already hold it under this name, so it keeps the name it had when it also settled payments. */
export const COMMERCE_CHECKOUT_WAKES_TASK = "commerce-checkout-wakes";
export { INSTALLED_COMMERCE_PLUGIN_ID, COMMERCE_REGISTRY_RUNTIME_ID } from "../../shared/plugin-identity.js";
import { isCommerceInstallationId } from "../../shared/plugin-identity.js";

export interface InstalledGuestCheckoutRequest {
  input: unknown;
  request: { url: string; headers?: Headers | Record<string, string> };
}

type InstalledStorage = Record<string, unknown>;
type InstalledContext = Pick<PluginContext, "plugin" | "storage" | "site" | "settings">;

export interface InstalledCheckoutServices {
  host: GuestCheckoutHostOptions;
}

export type InstalledCheckoutServiceResolver = (
  ctx: PluginContext,
) => InstalledCheckoutServices | Promise<InstalledCheckoutServices>;

export interface InstalledCheckoutHandlers {
  prepare(route: InstalledGuestCheckoutRequest, ctx: PluginContext): Promise<GuestCheckoutResult>;
  /** `door`: the add-ons door, which alone takes add-on answers (commerce-addons-door-20261124) and answers with the lock. */
  start(route: InstalledGuestCheckoutRequest, ctx: PluginContext, door?: boolean): Promise<GuestCheckoutResult>;
  /** Explicit shopper-initiated supersede/cancel door, store-only. */
  cancel(route: InstalledGuestCheckoutRequest, ctx: PluginContext): Promise<GuestCheckoutResult>;
  cart(route: InstalledGuestCheckoutRequest, ctx: PluginContext): Promise<GuestCheckoutResult>;
  readiness(route: InstalledGuestCheckoutRequest, ctx: PluginContext): Promise<CheckoutReadinessResponse>;
  /** The host seam's session door: attaches what Payments opened, or its unpaid end. Refusals throw. */
  session(input: unknown, ctx: PluginContext): ReturnType<typeof attachCheckoutSession>;
  /** The financial-event door: the only one that makes an order paid. Refusals throw. */
  financial(input: unknown, ctx: PluginContext): ReturnType<typeof applyFinancialEvent>;
  /** The background check's first job: tells Orders what a stopped financial event could not. */
  drain(ctx: PluginContext): Promise<void>;
  cron(event: CronEvent, ctx: PluginContext): Promise<void>;
}

/** Binds Orders' receiving side from the installation's own storage. */
export type InstalledPaidOrders = (ctx: PluginContext) => PaidOrderReceiver | undefined;

const METHODS: Record<string, string[]> = {
  carts: ["getVersioned", "compareAndSet"],
  capabilities: ["compareAndSet", "get", "getVersioned"],
  configurations: ["query"],
  paymentAssociations: ["get", "compareAndSet"],
};

function installedStorage(ctx: InstalledContext): InstalledStorage {
  if (!isObject(ctx.plugin) || !isCommerceInstallationId(ctx.plugin.id) ||
      typeof ctx.plugin.version !== "string" || !ctx.plugin.version.trim() ||
      !isObject(ctx.storage) || !isObject(ctx.site) || typeof ctx.site.url !== "string") checkoutUnavailable();
  const storage = ctx.storage as InstalledStorage;
  for (const [name, key] of Object.entries(SANDBOX_GUEST_CHECKOUT_STORAGE)) {
    const col = storage[key];
    if (!isObject(col) || (METHODS[name] ?? ["get"]).some(m => typeof col[m] !== "function")) checkoutUnavailable();
  }
  return storage;
}

function siteOrigin(ctx: InstalledContext) {
  return trustedOrigin({ runtimeSiteUrl: ctx.site.url });
}

function runtimeFor(ctx: PluginContext, services: InstalledCheckoutServices, paidOrders?: InstalledPaidOrders) {
  const storage = installedStorage(ctx), origin = siteOrigin(ctx);
  const host = Object.freeze({ ...services.host, loadCheckoutContactRequirements: () => loadCheckoutContactRequirements(ctx.settings) });
  const resolved = resolveTrustedSiteOrigin({ constructorSiteUrl: host.siteUrl, runtimeSiteUrl: origin, topLevelSiteUrl: host.topLevelSiteUrl, checkoutSiteUrl: host.checkoutSiteUrl });
  if (!resolved.ok || resolved.origin !== origin) checkoutUnavailable();
  return bindGuestCheckoutRuntime(storage, SANDBOX_GUEST_CHECKOUT_STORAGE, { runtimeSiteUrl: origin, host, paidOrders: paidOrders?.(ctx) });
}

/**
 * Call only from runtime-owned plugin routes/hooks. These checks reject
 * obvious misbinding; they do not attest that a context is installed.
 */
export function createInstalledCheckoutHandlers(
  resolveServices: InstalledCheckoutServiceResolver = async () => ({ host: {} }),
  paidOrders?: InstalledPaidOrders,
): InstalledCheckoutHandlers {
  async function guest(
    route: InstalledGuestCheckoutRequest,
    ctx: PluginContext,
    action: (runtime: ReturnType<typeof runtimeFor>) => Promise<GuestCheckoutResult>,
  ): Promise<GuestCheckoutResult> {
    try {
      installedStorage(ctx);
      admitGuestCheckoutWrite({
        requestUrl: route.request.url,
        headers: route.request.headers,
        siteOrigin: siteOrigin(ctx),
      });
      // Resolve against the original owner context, separately from browser input.
      const services = await resolveServices(ctx);
      return await action(runtimeFor(ctx, services, paidOrders));
    } catch (error) {
      return guestCheckoutFailure(error instanceof GuestCheckoutError ? error.code : "UNAVAILABLE");
    }
  }

  async function readiness(
    route: InstalledGuestCheckoutRequest,
    ctx: PluginContext,
  ): Promise<CheckoutReadinessResponse> {
    try {
      installedStorage(ctx);
      const origin = siteOrigin(ctx), presented = headerValue(route.request.headers, "origin");
      if (canonicalizeHttpOrigin(route.request.url) === origin && (!presented || canonicalizeHttpOrigin(presented) === origin)) {
        const { host } = await resolveServices(ctx);
        if (host.paymentBindingRef) return { schema: CHECKOUT_READINESS_SCHEMA, status: "supported", mode: host.paymentMode ?? "test" };
      }
    } catch { /* unavailable */ }
    return { schema: CHECKOUT_READINESS_SCHEMA, status: "unavailable" };
  }

  return {
    prepare: (route, ctx) => guest(route, ctx, runtime => prepareGuestCheckout(runtime, route.input)),
    start: (route, ctx, door) => guest(route, ctx, async runtime => {
      const result = await startGuestCheckout(runtime, route.input, route.request.headers, door);
      // An order with nothing to pay is already paid and has no lock to look up.
      const lock = door && result.ok && result.checkout.attemptId && !result.checkout.order ? await lockedCheckout(runtime, result.checkout.attemptId) : undefined;
      return lock ? { ...result, lock } : result;
    }),
    cancel: (route, ctx) => guest(route, ctx, runtime => cancelGuestCheckout(runtime, route.input, route.request.headers)),
    cart: (route, ctx) => guest(route, ctx, runtime => cartGuestCheckout(runtime, route.input, route.request.headers, ctx.storage[CART_EMAIL_STOPS] as never)),
    readiness,
    session: async (input, ctx) => attachCheckoutSession(runtimeFor(ctx, await resolveServices(ctx), paidOrders), input),
    financial: (input, ctx) => {
      installedStorage(ctx);
      return applyFinancialEvent(ctx, input, paidOrders?.(ctx));
    },
    drain: ctx => drainOutbox(ctx, paidOrders?.(ctx)),
    cron: async (event, ctx) => {
      if (event.name !== COMMERCE_CHECKOUT_WAKES_TASK) return;
      const now = wholeEpochSeconds();
      await remindCarts(ctx, now).catch(() => {});
      await clearExpiredCarts(ctx.storage[SANDBOX_GUEST_CHECKOUT_STORAGE.carts] as never, now,
        ctx.storage[SANDBOX_GUEST_CHECKOUT_STORAGE.capabilities] as never).catch(() => {});
    },
  };
}
