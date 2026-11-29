import type { PluginContext } from "emdash";
import { pluginResponse } from "emdash/plugin";
import { isRecord as object } from "../../shared/record.js";
import { COMMERCE_BETA_REGISTRY_RUNTIME_ID, COMMERCE_REGISTRY_RUNTIME_ID, COMMERCE_SELF_HOSTED_REGISTRY_RUNTIME_ID, isCommerceSelfHostedId } from "../../shared/plugin-identity.js";
import { sha256 } from "../../shared/secret.js";
import { DIRECT, registryText as text } from "./registry-guards.js";
import { admitRegistryCheckoutConfig } from "./registry-provider-admission.js";
import { resolveTrustedSiteOrigin } from "./site-scope.js";

/**
 * Connect to DinkusKit (GrillTrack store-connect-per-plugin-key-080 to 083). An Administrator presses
 * Connect, the business owner approves at DinkusKit.com, and Commerce gets its own store key. Commerce
 * connects first: its Connect makes the store at DinkusKit.com. The key and Store ID live in the
 * encrypted "connection" setting; the checkout settings are fetched with a 5-minute pass, never pasted.
 */
const DINKUS = "https://dinkuskit.com";
const CLIENT_ID = "dinkus-commerce-emdash";
/**
 * Strict sign-in origin for the self-hosted listing (self-host-store-key-003).
 * HTTPS only, no credentials, path, query or fragment; anything else fails closed.
 */
export function validateSignInOrigin(value: unknown): string | null {
  if (typeof value !== "string" || value.length === 0 || value.length > 2048 || value.trim() !== value || value.includes("@")) return null;
  let parsed: URL;
  try { parsed = new URL(value); } catch { return null; }
  if (parsed.protocol !== "https:" || parsed.username !== "" || parsed.password !== "" || parsed.search !== "" || parsed.hash !== "" ||
      (parsed.pathname !== "" && parsed.pathname !== "/")) return null;
  if (parsed.origin === "null" || !parsed.hostname || parsed.hostname === ".") return null;
  return parsed.origin;
}
const selfHosted = (ctx: PluginContext) => isCommerceSelfHostedId(ctx.plugin?.id);
export const CONNECTION_SETTING = "connection";
/** The fetched checkout settings, written by Commerce only. */
export const CHECKOUT_SETTING = "installedCheckout";
/** Each Connect keeps its waiting record under its own flow, so a slow Check of an old Connect never touches a newer one. */
const CONTROL = (flowId: string) => "state:connect:" + flowId;
const KEY = /^dk_store_[A-Za-z0-9_-]{43}$/, ID = /^[A-Za-z0-9_-]{1,200}$/;

/**
 * Saved holds the active (signInOrigin, storeKey) pair only, and the pair is always
 * coherent: the key was issued by that origin. A proposed replacement origin lives
 * solely in the pending Control until approval swaps origin and key together in one
 * write, so the active key can never be read out paired with an unapproved origin.
 * Every field stays optional, so records saved before the pending-origin split (a
 * settled pair, or a first Connect still waiting) load exactly as they did.
 */
interface Saved { siteId?: string; storeKey?: string; signInOrigin?: string; flow?: { id: string; verifier: string } }
interface Control { flowId: string; expiresAt: number; nextPollAt: number; interval: number; uri: string; signInOrigin: string; receipt: Record<string, unknown> & { connection_id: string; site_id: string; site_origin: string } }
export type ConnectState =
  | { state: "connected"; siteId: string; key: string; signInOrigin?: string; finished?: true }
  | { state: "pending"; uri: string; checked?: boolean }
  | { state: "disconnected"; failure?: string };

const FIRST = "Connect did not finish. Press Connect to start again.";
const b64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
const random = (size: number) => b64(crypto.getRandomValues(new Uint8Array(size)));
const origin = (ctx: PluginContext) => { const site = resolveTrustedSiteOrigin({ runtimeSiteUrl: ctx.site?.url }); return site.ok ? site.origin : null; };
const installed = (ctx: PluginContext) => [COMMERCE_REGISTRY_RUNTIME_ID, COMMERCE_BETA_REGISTRY_RUNTIME_ID, COMMERCE_SELF_HOSTED_REGISTRY_RUNTIME_ID].find(id => id === ctx.plugin?.id);
const post = async (ctx: PluginContext, url: string, body: unknown, key?: string) => {
  const response = await ctx.http!.fetch(url, { method: "POST", ...DIRECT,
    headers: { accept: "application/json", "content-type": "application/json", ...(key ? { authorization: "Bearer " + key } : {}) }, body: JSON.stringify(body) });
  const value: unknown = await response.json().catch(() => null);
  return { ok: response.ok, body: object(value) ? value : {} };
};
/** Trades the store key for a pass of one scope and reads an address with it. The key goes only to the sign-in base. A refused trade answers what it gave as its error. */
const read = async (ctx: PluginContext, found: { siteId: string; key: string; signInOrigin?: string }, scope: string, path: string): Promise<{ response?: Response; error?: unknown }> => {
  const base = selfHosted(ctx) ? validateSignInOrigin(found.signInOrigin) : DINKUS;
  if (!base) return { error: "unavailable" };
  const { ok, body } = await post(ctx, base + "/api/store-passes", { site_id: found.siteId, scope, audience: "dinkuskit" }, found.key);
  return ok && text(body.access_token, 16384)
    ? { response: await ctx.http!.fetch(base + path, { ...DIRECT, headers: { accept: "application/json", authorization: "Bearer " + body.access_token } }) }
    : { error: body.error };
};

async function saved(ctx: PluginContext) {
  const entry = await ctx.settings!.getVersioned<unknown>(CONNECTION_SETTING);
  let value: Saved = {};
  try { const parsed: unknown = typeof entry?.value === "string" ? JSON.parse(entry.value) : null; if (object(parsed)) value = parsed as Saved; } catch { /* empty */ }
  return { value, revision: entry?.revision ?? null };
}
const connected = (value: Saved): ConnectState | null =>
  text(value.siteId) && ID.test(value.siteId) && typeof value.storeKey === "string" && KEY.test(value.storeKey)
    ? { state: "connected", siteId: value.siteId, key: value.storeKey, ...(typeof value.signInOrigin === "string" ? { signInOrigin: value.signInOrigin } : {}) } : null;
const write = (ctx: PluginContext, revision: string | null, value: Saved) =>
  ctx.settings!.compareAndSet(CONNECTION_SETTING, revision, JSON.stringify(value));

/** This plugin's Store ID and key with the setting's revision, or null until Connect has finished. */
export async function storeKey(ctx: PluginContext): Promise<{ siteId: string; key: string; signInOrigin?: string; revision: string } | null> {
  const { value, revision } = await saved(ctx), found = connected(value);
  if (found?.state !== "connected" || !revision) return null;
  if (selfHosted(ctx)) {
    const base = validateSignInOrigin(value.signInOrigin);
    if (!base) return null;
    return { siteId: found.siteId, key: found.key, signInOrigin: base, revision };
  }
  return { siteId: found.siteId, key: found.key, revision };
}

/** The connection as the Settings page shows it; a waiting Connect is checked on load once its poll interval has passed, or now on Check. */
export async function connectState(ctx: PluginContext, check = false): Promise<ConnectState> {
  const { value, revision } = await saved(ctx), flow = value.flow;
  if (!flow) return connected(value) ?? { state: "disconnected" };
  const control = await ctx.kv.get<Control>(CONTROL(flow.id));
  const restart = async (failure = FIRST): Promise<ConnectState> => {
    const { flow: _, ...rest } = value;
    if ((await write(ctx, revision, rest)).applied) await ctx.kv.delete(CONTROL(flow.id));
    return connected(rest) ?? { state: "disconnected", failure };
  };
  if (!control || control.flowId !== flow.id || control.expiresAt <= Date.now()) return restart();
  // The pending origin is read from the control record alone, never from the active
  // pair: while this Connect waits, `value` still points at the origin that issued
  // the current key (or, on a first Connect, at no origin at all).
  const base = selfHosted(ctx) ? validateSignInOrigin(control.signInOrigin) : DINKUS;
  if (!base) return restart();
  if (!check && Date.now() < control.nextPollAt) return { state: "pending", uri: control.uri };
  let answer;
  try {
    answer = await post(ctx, base + "/api/store-connections/token", { client_id: CLIENT_ID, connection_id: control.receipt.connection_id, code_verifier: flow.verifier });
  } catch { return { state: "pending", uri: control.uri }; }
  const { ok, body } = answer;
  if (!ok) {
    if (body.error === "authorization_pending") {
      await ctx.kv.set(CONTROL(flow.id), { ...control, nextPollAt: Date.now() + control.interval * 1000 });
      // Cancelled or replaced while DinkusKit.com answered: leave nothing behind for it.
      if ((await saved(ctx)).value.flow?.id !== flow.id) await ctx.kv.delete(CONTROL(flow.id));
      return { state: "pending", uri: control.uri, checked: check };
    }
    return restart(body.error === "access_denied" ? "The business owner did not approve Commerce at DinkusKit.com. Press Connect to ask again." : FIRST);
  }
  if (body.site_id !== control.receipt.site_id || typeof body.store_key !== "string" || !KEY.test(body.store_key)) return restart();
  // Approval is the one moment the active pair changes: the new origin and the key
  // it just issued replace the old pair together in this single compareAndSet, and
  // the pending record goes with them. A lost race keeps the old pair whole.
  const next: Saved = selfHosted(ctx) ? { siteId: control.receipt.site_id, storeKey: body.store_key, signInOrigin: base } : { siteId: control.receipt.site_id, storeKey: body.store_key };
  if (!(await write(ctx, revision, next)).applied) return restart();
  await ctx.kv.delete(CONTROL(flow.id));
  return { state: "connected", siteId: next.siteId!, key: next.storeKey!, ...(next.signInOrigin ? { signInOrigin: next.signInOrigin } : {}), finished: true };
}

/**
 * Connect, or Connect again: the active origin and key keep working as a pair until
 * the proposed origin hands over the next key. Starting a reconnect never re-pins
 * the saved origin; the proposal is carried only by the pending control record, so
 * checkout and Settings keep trading the current key at its own origin throughout,
 * and a cancelled, denied or expired attempt leaves that pair exactly as it was.
 */
export async function startConnect(ctx: PluginContext, signInInput?: unknown): Promise<ConnectState> {
  const site = origin(ctx), id = installed(ctx);
  if (!site || !site.startsWith("https://") || !id || !ctx.http || !ctx.settings) {
    return { state: "disconnected", failure: "Connect needs this store on its https web address, with Commerce installed from the EmDash Registry." };
  }
  const self = selfHosted(ctx);
  const base = self ? validateSignInOrigin(signInInput) : (signInInput === undefined ? DINKUS : null);
  if (!base) return { state: "disconnected", failure: self
    ? "Enter your sign-in origin as an https origin with no path, then press Connect again."
    : "Connect did not finish. Press Connect to start again." };
  const { value, revision } = await saved(ctx);
  const verifier = random(32), callback = `${site}/_emdash/admin/plugins/${id}/settings`;
  // What Connect asks for is also what its receipt repeats, in the same order.
  const asked = { client_id: CLIENT_ID, service: "commerce", site_origin: site, callback_uri: callback, code_challenge: b64(await sha256(verifier)) };
  let answer;
  try {
    answer = await post(ctx, base + "/api/store-connections", { protocol_version: 2, ...asked, code_challenge_method: "S256" });
  } catch { return { state: "disconnected", failure: "The sign-in origin could not be reached. Try again in a moment." }; }
  const { ok, body } = answer, { site_id: siteId, connection_id: connectionId, expires_at: expiresAt, interval } = body;
  const uri = `${base}/account/connect?connection_id=${encodeURIComponent(String(connectionId))}`, now = Date.now();
  if (!ok || body.protocol_version !== 2 || !text(siteId) || !ID.test(siteId) || !text(connectionId) || !text(body.challenge, 512) ||
      typeof expiresAt !== "number" || !Number.isSafeInteger(expiresAt) || expiresAt <= now || expiresAt > now + 600_000 ||
      typeof interval !== "number" || !Number.isInteger(interval) || interval < 1 || interval > 60 || body.verification_uri !== uri ||
      value.siteId && value.siteId !== siteId) return { state: "disconnected", failure: FIRST };
  const flowId = random(18);
  // The waiting record goes first, so the flow is never saved without it; the proof route vouches for it only once the flow is saved.
  // It is also the only place the proposed origin is kept: the saved active pair below is spread unchanged, never re-pinned.
  await ctx.kv.set(CONTROL(flowId), { flowId, expiresAt, interval, nextPollAt: now + interval * 1000, uri, signInOrigin: base,
    receipt: { version: 2, site_id: siteId, connection_id: connectionId, challenge: body.challenge, ...asked, expires_at: expiresAt } } satisfies Control);
  if (!(await write(ctx, revision, { ...value, flow: { id: flowId, verifier } })).applied) {
    await ctx.kv.delete(CONTROL(flowId));
    return { state: "disconnected", failure: FIRST };
  }
  if (value.flow) await ctx.kv.delete(CONTROL(value.flow.id));
  return { state: "pending", uri };
}

/** Cancel a waiting Connect; a key the store already had keeps working. */
export async function cancelConnect(ctx: PluginContext): Promise<ConnectState> {
  const { value, revision } = await saved(ctx), { flow, ...rest } = value;
  if (flow && (await write(ctx, revision, rest)).applied) await ctx.kv.delete(CONTROL(flow.id));
  return connected(rest) ?? { state: "disconnected" };
}

/** The public store-proof route: DinkusKit.com reads the waiting Connect's receipt on the store's own web address. */
export async function storeProof(input: unknown, ctx: PluginContext) {
  const reply = (status: number, body: unknown) => pluginResponse({ status,
    headers: { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "Content-Type": "application/json" },
    body: { kind: "text", value: JSON.stringify(body) } });
  const query = object(input) ? input : {};
  if (Object.keys(query).length !== 1 || !text(query.connection_id)) return reply(400, { error: "invalid_request" });
  try {
    // Only the Connect still waiting in the encrypted setting is vouched for: a cancelled or replaced one is not.
    const flow = (await saved(ctx)).value.flow, control = flow && await ctx.kv.get<Control>(CONTROL(flow.id));
    return control && control.flowId === flow.id && control.receipt.connection_id === query.connection_id && control.expiresAt > Date.now() &&
      control.receipt.site_origin === origin(ctx) ? reply(200, control.receipt) : reply(404, { error: "not_found" });
  } catch { return reply(503, { error: "connection_unavailable" }); }
}

/** What the sign-in origin has this store under (connect-shows-siblings-133): the business and its plugins here, or nothing on any failure. */
export async function connectedTo(ctx: PluginContext, found: { siteId: string; key: string; signInOrigin?: string }): Promise<{ business: string; plugins: string[] } | undefined> {
  try {
    const { response } = await read(ctx, found, "store:connection", "/api/store-connection");
    if (!response) return;
    const body: unknown = response.ok ? await response.json() : null;
    if (object(body) && text(body.business, 200) && Array.isArray(body.plugins) && body.plugins.every(p => ["commerce", "payments", "ship"].includes(p))) {
      return { business: body.business, plugins: body.plugins };
    }
  } catch { /* the line is left off */ }
}

/** The plugin:uninstall hook (connect-uninstall-cancels-key-134): cancels only Commerce's key; a failure changes nothing, and Disconnect still works. */
export async function cancelKey(ctx: PluginContext): Promise<boolean> {
  try {
    const found = await storeKey(ctx);
    if (!found || !ctx.http) return false;
    const base = selfHosted(ctx) ? found.signInOrigin : DINKUS;
    return !!base && (await post(ctx, base + "/api/store-keys/cancel", { site_id: found.siteId }, found.key)).ok;
  } catch { return false; }
}

/**
 * Fetches this store's checkout settings from the sign-in origin with a commerce:settings pass and saves
 * them when they changed. Settings made for another store or web address are refused. Returns a refusal code.
 */
export async function refreshCheckoutSettings(ctx: PluginContext, known?: { siteId: string; key: string; signInOrigin?: string } | null): Promise<string | null> {
  if (!ctx.http) return "not_connected";
  const found = known ?? await storeKey(ctx), site = origin(ctx);
  if (!found || !site) return "not_connected";
  try {
    // The revision is read before fetching, so a newer save made meanwhile is never overwritten by these settings.
    const current = await ctx.settings!.getVersioned<unknown>(CHECKOUT_SETTING);
    const { response, error } = await read(ctx, found, "commerce:settings", "/api/commerce-settings?shipping=free-over");
    if (!response) return typeof error === "string" ? error : "unavailable";
    const settings = (await response.text()).slice(0, 16385);
    if (!response.ok) { try { return String(JSON.parse(settings).error); } catch { return "unavailable"; } }
    // The settings must be this store's; the documented turned-off form (admitted as null) is saved as it is.
    const admitted = admitRegistryCheckoutConfig(settings, site);
    if (admitted && admitted.siteId !== found.siteId) return "unavailable";
    if (current?.value !== settings) await ctx.settings!.compareAndSet(CHECKOUT_SETTING, current?.revision ?? null, settings);
    return null;
  } catch { return "unavailable"; }
}
