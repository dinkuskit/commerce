import { epochSeconds, wholeEpochSeconds } from "../../shared/clock.js";
import { isRecord as isObject } from "../../shared/record.js";
import type { PluginContext, StorageCollection } from "emdash";
import type { CronEvent } from "emdash/plugin";
import { loadCheckoutContactRequirements } from "../store-settings/kernel/index.js";

import { checkoutUnavailable, GuestCheckoutError } from "./errors.js";
import { trustedOrigin } from "./capability.js";
import { clearExpiredCarts } from "./storage.js";
import { CART_EMAIL_STOPS, remindCarts } from "./remind.js";
import {
  guestCheckoutFailure,
  prepareGuestCheckout,
  reconcileGuestPaymentWakes,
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
import type { CommercePaymentWakePort, WakeReconciliationResult } from "./wake.js";
import type { PaidOrderReceiver } from "../../handoffs/paid-order.js";
import { admitRegistryCheckoutConfig } from "./registry-provider-admission.js";
import { REGISTRY_CHECKOUT_SETTINGS_KEY } from "./registry-services.js";
import { storeKey } from "./registry-connect.js";

export const COMMERCE_CHECKOUT_WAKES_TASK = "commerce-checkout-wakes";
export { INSTALLED_COMMERCE_PLUGIN_ID, COMMERCE_REGISTRY_RUNTIME_ID } from "../../shared/plugin-identity.js";
import { isCommerceInstallationId, isCommerceRegistryRuntimeId } from "../../shared/plugin-identity.js";
export const CHECKOUT_READINESS_COLLECTION = "checkout_readiness";

const READINESS_RECORD_KEY = "readiness";
const READINESS_SUPPORTED_TTL = 900;
const READINESS_UNAVAILABLE_TTL = 60;
const READINESS_INVALIDATED_GENERATION = "invalidated";
// Paid checkout return stays strictly inside the sandbox's 30-subrequest budget; cron drains remaining wakes.
const MAX_INLINE_WAKES = 2;
export const INLINE_WAKE_BUDGET_MS = 1_500;

function boundedWakes(wakes: CommercePaymentWakePort, limit: number, attemptId?: string | null): CommercePaymentWakePort {
  return {
    list: async (signal?: AbortSignal) => {
      const pending = await wakes.list(signal);
      return (attemptId ? pending.filter(wake => wake.attemptId === attemptId) : pending).slice(0, limit);
    },
    acknowledge: (wake, signal?: AbortSignal) => wakes.acknowledge(wake, signal),
  };
}

async function runBounded<T>(budgetMs: number, work: (signal: AbortSignal) => Promise<T>): Promise<T | undefined> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const task = Promise.resolve().then(() => work(controller.signal)).catch(() => undefined);
  try {
    return await Promise.race([
      task,
      new Promise<undefined>(resolve => {
        timer = setTimeout(() => {
          controller.abort();
          resolve(undefined);
        }, budgetMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

interface CachedReadinessState {
  version: 1;
  generation: string;
  status: "supported" | "unavailable";
  expiresAt: number;
  lastAttemptAt: number;
  attempts: number[];
}

function isReadinessState(value: unknown, now: number): value is CachedReadinessState {
  return isObject(value) && Object.keys(value).length === 6 && value.version === 1 &&
    typeof value.generation === "string" && value.generation.length > 0 && value.generation.length <= 1024 &&
    (value.status === "supported" || value.status === "unavailable") &&
    typeof value.lastAttemptAt === "number" && Number.isSafeInteger(value.lastAttemptAt) &&
    value.lastAttemptAt >= 0 && value.lastAttemptAt <= now &&
    (value.status === "supported"
      ? value.expiresAt === value.lastAttemptAt + READINESS_SUPPORTED_TTL
      : value.expiresAt === value.lastAttemptAt + READINESS_UNAVAILABLE_TTL ||
        value.expiresAt === value.lastAttemptAt + READINESS_SUPPORTED_TTL) &&
    Array.isArray(value.attempts) && value.attempts.length > 0 && value.attempts.length <= 300 &&
    value.attempts.includes(value.lastAttemptAt) &&
    value.attempts.every(t => Number.isSafeInteger(t) && t >= 0 && t <= (value.lastAttemptAt as number));
}

/** Invalidates cached checkout readiness without resetting the 60s cooldown or 24h attempt budget. */
export async function invalidateCheckoutReadiness(ctx: Pick<PluginContext, "storage">): Promise<void> {
  try {
    const store = ctx.storage?.[CHECKOUT_READINESS_COLLECTION] as
      | Pick<StorageCollection<CachedReadinessState>, "getVersioned" | "compareAndSet">
      | undefined;
    if (typeof store?.getVersioned !== "function" || typeof store.compareAndSet !== "function") return;
    const snapshot = await store.getVersioned(READINESS_RECORD_KEY);
    const now = wholeEpochSeconds();
    if (!snapshot || !isReadinessState(snapshot.value, now)) return;
    const nextExpiresAt = snapshot.value.lastAttemptAt + READINESS_UNAVAILABLE_TTL;
    if (snapshot.value.generation === READINESS_INVALIDATED_GENERATION &&
        snapshot.value.status === "unavailable" &&
        snapshot.value.expiresAt === nextExpiresAt) return;
    await store.compareAndSet(READINESS_RECORD_KEY, snapshot.revision, {
      ...snapshot.value,
      generation: READINESS_INVALIDATED_GENERATION,
      status: "unavailable",
      expiresAt: nextExpiresAt,
    });
  } catch { /* best-effort cache invalidation */ }
}

export interface InstalledGuestCheckoutRequest {
  input: unknown;
  request: { url: string; headers?: Headers | Record<string, string> };
}

type InstalledStorage = Record<string, unknown>;
type InstalledContext = Pick<PluginContext, "plugin" | "storage" | "site" | "settings">;

export interface InstalledCheckoutServices {
  host: GuestCheckoutHostOptions;
  wakes?: CommercePaymentWakePort;
}

export type InstalledCheckoutServiceResolver = (
  ctx: PluginContext,
) => InstalledCheckoutServices | Promise<InstalledCheckoutServices>;

export interface InstalledCheckoutHandlers {
  prepare(route: InstalledGuestCheckoutRequest, ctx: PluginContext): Promise<GuestCheckoutResult>;
  /** `door`: the add-ons door, which alone takes add-on answers (commerce-addons-door-20261124). */
  start(route: InstalledGuestCheckoutRequest, ctx: PluginContext, door?: boolean): Promise<GuestCheckoutResult>;
  cart(route: InstalledGuestCheckoutRequest, ctx: PluginContext): Promise<GuestCheckoutResult>;
  readiness(route: InstalledGuestCheckoutRequest, ctx: PluginContext): Promise<CheckoutReadinessResponse>;
  reconcileWakes(ctx: PluginContext, limit?: number, budgetMs?: number): Promise<InstalledWakeResult>;
  cron(event: CronEvent, ctx: PluginContext): Promise<void>;
}

export type InstalledWakeResult =
  | { executed: false; reason: "not-configured" | "unavailable" }
  | { executed: true; results: WakeReconciliationResult[] };

/** Binds Orders' receiving side from the installation's own storage. */
export type InstalledPaidOrders = (ctx: PluginContext) => PaidOrderReceiver | undefined;

type CronHandler = (event: CronEvent, ctx: PluginContext) => Promise<void>;

const collectionMethods = {
  carts: ["getVersioned", "compareAndSet"],
  capabilities: ["compareAndSet", "get", "getVersioned"],
  catalogItems: ["get"],
  prices: ["get"],
  backorderPolicies: ["get"],
  manualAvailability: ["get"],
  configurations: ["query"],
  settings: ["get"],
  listing: ["get"],
  paymentAssociations: ["get", "compareAndSet"],
} as const;


function installedStorage(ctx: InstalledContext): InstalledStorage {
  if (!isObject(ctx.plugin) ||
      !isCommerceInstallationId(ctx.plugin.id) ||
      typeof ctx.plugin.version !== "string" || !ctx.plugin.version.trim() ||
      !isObject(ctx.storage) ||
      !isObject(ctx.site) ||
      typeof ctx.site.url !== "string") {
    checkoutUnavailable();
  }

  const storage = ctx.storage as InstalledStorage;
  for (const [name, methods] of Object.entries(collectionMethods)) {
    const collection = storage[SANDBOX_GUEST_CHECKOUT_STORAGE[name as keyof typeof collectionMethods]];
    if (!isObject(collection) ||
        methods.some(method => typeof collection[method] !== "function")) {
      checkoutUnavailable();
    }
  }
  return storage;
}

function siteOrigin(ctx: InstalledContext) {
  return trustedOrigin({ runtimeSiteUrl: ctx.site.url });
}

function runtimeFor(ctx: PluginContext, services: InstalledCheckoutServices, paidOrders?: InstalledPaidOrders) {
  const storage = installedStorage(ctx);
  const origin = siteOrigin(ctx);
  const host = Object.freeze({
    ...services.host,
    loadCheckoutContactRequirements: () =>
      loadCheckoutContactRequirements(ctx.settings),
  });
  const resolved = resolveTrustedSiteOrigin({
    constructorSiteUrl: host.siteUrl,
    runtimeSiteUrl: origin,
    topLevelSiteUrl: host.topLevelSiteUrl,
    checkoutSiteUrl: host.checkoutSiteUrl,
  });
  if (!resolved.ok || resolved.origin !== origin) checkoutUnavailable();
  return bindGuestCheckoutRuntime(storage, SANDBOX_GUEST_CHECKOUT_STORAGE, {
    runtimeSiteUrl: origin,
    host,
    paidOrders: paidOrders?.(ctx),
  });
}

/**
 * Call only from runtime-owned plugin routes/hooks. These checks reject
 * obvious misbinding; they do not attest that a context is installed.
 */
export function createInstalledCheckoutHandlers(
  resolveServices: InstalledCheckoutServiceResolver = async () => ({ host: {} }),
  paidOrders?: InstalledPaidOrders,
  inlineWakeBudgetMs = INLINE_WAKE_BUDGET_MS,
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
      const runtime = runtimeFor(ctx, services, paidOrders);
      const result = await action(runtime);
      if (services.wakes && result.ok && result.checkout.state === "paid" && result.checkout.order?.total.minor !== "0") {
        const wakes = boundedWakes(services.wakes, MAX_INLINE_WAKES, result.checkout.attemptId);
        await runBounded(inlineWakeBudgetMs, signal => reconcileGuestPaymentWakes(runtime, wakes, signal));
      }
      return result;
    } catch (error) {
      return guestCheckoutFailure(error instanceof GuestCheckoutError ? error.code : "UNAVAILABLE");
    }
  }

  async function readiness(
    route: InstalledGuestCheckoutRequest,
    ctx: PluginContext,
  ): Promise<CheckoutReadinessResponse> {
    const unavailable: CheckoutReadinessResponse = { schema: CHECKOUT_READINESS_SCHEMA, status: "unavailable" };
    const supported: CheckoutReadinessResponse = { schema: CHECKOUT_READINESS_SCHEMA, status: "supported", mode: "test" };
    try {
      installedStorage(ctx);
      const origin = siteOrigin(ctx), presented = headerValue(route.request.headers, "origin");
      if (!isCommerceRegistryRuntimeId(ctx.plugin.id) || !ctx.settings || !ctx.http ||
          canonicalizeHttpOrigin(route.request.url) !== origin ||
          presented && canonicalizeHttpOrigin(presented) !== origin) return unavailable;
      const store = ctx.storage[CHECKOUT_READINESS_COLLECTION] as Pick<StorageCollection<CachedReadinessState>, "getVersioned" | "compareAndSet">;
      if (typeof store?.getVersioned !== "function" || typeof store.compareAndSet !== "function") return unavailable;
      const config = await ctx.settings.getVersioned(REGISTRY_CHECKOUT_SETTINGS_KEY);
      const key = await storeKey(ctx);
      const admitted = admitRegistryCheckoutConfig(config?.value ?? null, origin);
      if (!admitted || (admitted.mode ?? "test") !== "test" || key?.siteId !== admitted.siteId ||
          !config?.revision) return unavailable;
      const generation = (c: { revision: string } | null, k: { revision: string } | null) =>
        JSON.stringify([origin, c?.revision, k?.revision]);
      const gen = generation(config, key);
      const snapshot = await store.getVersioned(READINESS_RECORD_KEY);
      const now = wholeEpochSeconds();
      if (snapshot && !isReadinessState(snapshot.value, now)) return unavailable;
      const old = snapshot?.value;
      if (old?.generation === gen && now < old.expiresAt) return old.status === "supported" ? supported : unavailable;
      const attempts = old ? old.attempts.filter(t => t > now - 86400) : [];
      if (old && now - old.lastAttemptAt < 60 || attempts.length >= 300) return unavailable;
      // One durable claim, charged before upstream work. Its unavailable value also
      // supplies the 60s failure/crash cooldown; a generation change never resets its budget.
      const claim: CachedReadinessState = { version: 1, generation: gen, status: "unavailable",
        expiresAt: now + READINESS_UNAVAILABLE_TTL, lastAttemptAt: now, attempts: [...attempts, now] };
      const acquired = await store.compareAndSet(READINESS_RECORD_KEY, snapshot?.revision ?? null, claim);
      if (!acquired.applied || epochSeconds() >= now + 30) return unavailable;
      const services = await resolveServices(ctx);
      runtimeFor(ctx, services);
      const host = services.host;
      if ((host.paymentMode ?? "test") !== "test" || !host.paymentBindingRef) return unavailable;
      const binding = await (await host.resolvePayments?.(host.paymentBindingRef))?.verifyBinding?.();
      if (binding?.ready !== true || binding.mode !== "test") return unavailable;
      const current = generation(await ctx.settings.getVersioned(REGISTRY_CHECKOUT_SETTINGS_KEY), await storeKey(ctx));
      // The claim's opaque CAS revision is the fence. Never re-read and adopt a
      // replacement writer's revision. A late result cannot publish after its lease.
      const finished = epochSeconds();
      if (current !== gen || finished < now || finished >= now + 30) return unavailable;
      const published = await store.compareAndSet(READINESS_RECORD_KEY, acquired.revision,
        { ...claim, status: "supported", expiresAt: now + READINESS_SUPPORTED_TTL });
      return published.applied && epochSeconds() < now + 30 ? supported : unavailable;
    } catch {
      return unavailable;
    }
  }

  async function reconcileWakes(ctx: PluginContext, limit?: number, budgetMs?: number): Promise<InstalledWakeResult> {
    const run = async (signal?: AbortSignal): Promise<InstalledWakeResult> => {
      try {
        installedStorage(ctx);
        siteOrigin(ctx);
        const services = await resolveServices(ctx);
        if (!services.wakes) return { executed: false, reason: "not-configured" };
        const wakes = limit === undefined ? services.wakes : boundedWakes(services.wakes, limit);
        const results = await reconcileGuestPaymentWakes(runtimeFor(ctx, services, paidOrders), wakes, signal);
        return { executed: true, results };
      } catch {
        return { executed: false, reason: "unavailable" };
      }
    };
    const budget = budgetMs ?? (limit === undefined ? undefined : inlineWakeBudgetMs);
    if (budget === undefined) return run();
    return (await runBounded(budget, run)) ?? { executed: false, reason: "unavailable" };
  }

  return {
    prepare: (route, ctx) => guest(route, ctx, runtime => prepareGuestCheckout(runtime, route.input)),
    start: (route, ctx, door) => guest(route, ctx, runtime => startGuestCheckout(runtime, route.input, route.request.headers, door)),
    cart: (route, ctx) => guest(route, ctx, runtime => cartGuestCheckout(runtime, route.input, route.request.headers, ctx.storage[CART_EMAIL_STOPS] as never)),
    readiness,
    reconcileWakes,
    cron: async (event, ctx) => {
      if (event.name !== COMMERCE_CHECKOUT_WAKES_TASK) return;
      await reconcileWakes(ctx);
      await remindCarts(ctx, wholeEpochSeconds()).catch(() => {});
      await clearExpiredCarts(ctx.storage[SANDBOX_GUEST_CHECKOUT_STORAGE.carts] as never, wholeEpochSeconds(),
        ctx.storage[SANDBOX_GUEST_CHECKOUT_STORAGE.capabilities] as never).catch(() => {});
    },
  };
}

export function createInstalledCheckoutWakeHook(
  resolveServices?: InstalledCheckoutServiceResolver,
  paidOrders?: InstalledPaidOrders,
): CronHandler {
  return createInstalledCheckoutHandlers(resolveServices, paidOrders).cron;
}
