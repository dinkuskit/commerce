import type { PluginContext } from "emdash";
import { pluginResponse } from "emdash/plugin";
import { isRecord as object } from "../../shared/record.js";
import { COMMERCE_BETA_REGISTRY_RUNTIME_ID, COMMERCE_REGISTRY_RUNTIME_ID } from "../../shared/plugin-identity.js";
import { sha256 } from "../../shared/secret.js";
import { DIRECT } from "../../shared/json-request.js";
import { registryText as text } from "./registry-guards.js";
import { admitRegistryCheckoutConfig } from "./registry-provider-admission.js";
import { resolveTrustedSiteOrigin } from "./site-scope.js";

/**
 * Connect to DinkusKit (GrillTrack store-connect-per-plugin-key-080 to 083). An Administrator presses
 * Connect, the business owner approves at DinkusKit.com, and Commerce gets its own store key. Commerce
 * connects first: its Connect makes the store at DinkusKit.com. The key and Store ID live in the
 * encrypted "connection" setting; the checkout settings are fetched with a 5-minute pass, never pasted.
 */
const DINKUS = "https://dinkuskit.com";
const CONNECT = DINKUS + "/api/store-connections";
const CLIENT_ID = "dinkus-commerce-emdash";
export const CONNECTION_SETTING = "connection";
/** The fetched checkout settings, written by Commerce only. */
export const CHECKOUT_SETTING = "installedCheckout";
/** Each Connect keeps its waiting record under its own flow, so a slow Check of an old Connect never touches a newer one. */
const CONTROL = (flowId: string) => "state:connect:" + flowId;
const KEY = /^dk_store_[A-Za-z0-9_-]{43}$/, ID = /^[A-Za-z0-9_-]{1,200}$/;

interface Saved { siteId?: string; storeKey?: string; flow?: { id: string; verifier: string } }
interface Control { flowId: string; expiresAt: number; nextPollAt: number; interval: number; uri: string; receipt: Record<string, unknown> & { connection_id: string; site_id: string; site_origin: string } }
export type ConnectState =
  | { state: "connected"; siteId: string; key: string; finished?: true }
  | { state: "pending"; uri: string; checked?: boolean }
  | { state: "disconnected"; failure?: string };

const FIRST = "Connect did not finish. Press Connect to start again.";
const ORIGIN_REFUSED = "Connect needs this store on its public https web address, not a local or private address.";
const INSTALL_REFUSED = "DinkusKit.com did not recognize this Commerce install. Update Commerce from the EmDash Registry and try again.";
const RATE_REFUSED = "Too many Connect attempts are waiting. Wait a minute, then press Connect again.";
const MISMATCH_REFUSED = "DinkusKit.com did not match this store. Check Your stores at DinkusKit.com, then press Connect again.";
const START_REFUSED: Record<string, string> = {
  site_origin_must_be_https: ORIGIN_REFUSED,
  loopback_origin_rejected: ORIGIN_REFUSED,
  private_site_origin: ORIGIN_REFUSED,
  invalid_site_origin: ORIGIN_REFUSED,
  test_origin_not_admitted: ORIGIN_REFUSED,
  invalid_callback: INSTALL_REFUSED,
  invalid_client: INSTALL_REFUSED,
  unsupported_protocol: INSTALL_REFUSED,
  too_many_pending_connections: RATE_REFUSED,
  rate_limited: RATE_REFUSED,
  invalid_store_key: MISMATCH_REFUSED,
  site_mismatch: MISMATCH_REFUSED,
  service_not_enabled: "Commerce is turned off for this store. Turn it on at DinkusKit.com, then press Connect again.",
  service_cut_off: "DinkusKit.com has cut Commerce off for this store. Contact DinkusKit.",
  store_suspended: "This store is suspended at DinkusKit.com. Contact DinkusKit.",
  owner_unavailable: "This store's DinkusKit owner is not available right now. Check Your stores at DinkusKit.com or contact DinkusKit.",
  merchant_unavailable: "DinkusKit.com is temporarily unavailable. Try again in a moment.",
};
const startRefusal = (error: unknown, status: number) =>
  typeof error === "string" && Object.hasOwn(START_REFUSED, error) ? START_REFUSED[error] : status === 429 ? RATE_REFUSED : FIRST;
const disconnected = (failure: string): ConnectState => ({ state: "disconnected", failure });
const pending = (uri: string): ConnectState => ({ state: "pending", uri });
const b64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
const random = (size: number) => b64(crypto.getRandomValues(new Uint8Array(size)));
const origin = (ctx: PluginContext) => { const site = resolveTrustedSiteOrigin({ runtimeSiteUrl: ctx.site?.url }); return site.ok ? site.origin : null; };
const installed = (ctx: PluginContext) => [COMMERCE_REGISTRY_RUNTIME_ID, COMMERCE_BETA_REGISTRY_RUNTIME_ID].find(id => id === ctx.plugin?.id);
const post = async (ctx: PluginContext, url: string, body: unknown, key?: string) => {
  const response = await ctx.http!.fetch(url, { method: "POST", ...DIRECT,
    headers: { accept: "application/json", "content-type": "application/json", ...(key ? { authorization: "Bearer " + key } : {}) }, body: JSON.stringify(body) });
  const value: unknown = await response.json().catch(() => null);
  return { ok: response.ok, status: response.status, body: object(value) ? value : {} };
};
/** Trades the store key for a pass of one scope and reads a DinkusKit.com address with it. A refused trade answers what DinkusKit.com gave as its error. */
const read = async (ctx: PluginContext, found: { siteId: string; key: string }, scope: string, path: string, token?: string): Promise<{ response?: Response; error?: unknown; token?: string }> => {
  if (!token) {
    const { ok, body } = await post(ctx, DINKUS + "/api/store-passes", { site_id: found.siteId, scope, audience: "dinkuskit" }, found.key);
    if (!ok || !text(body.access_token, 16384)) return { error: body.error };
    token = body.access_token;
  }
  return { token, response: await ctx.http!.fetch(DINKUS + path, { ...DIRECT, headers: { accept: "application/json", authorization: "Bearer " + token } }) };
};

async function saved(ctx: PluginContext) {
  const entry = await ctx.settings!.getVersioned<unknown>(CONNECTION_SETTING);
  let value: Saved = {};
  try { const parsed: unknown = typeof entry?.value === "string" ? JSON.parse(entry.value) : null; if (object(parsed)) value = parsed as Saved; } catch { /* empty */ }
  return { value, revision: entry?.revision ?? null };
}
const connected = (value: Saved): ConnectState | null =>
  text(value.siteId) && ID.test(value.siteId) && typeof value.storeKey === "string" && KEY.test(value.storeKey)
    ? { state: "connected", siteId: value.siteId, key: value.storeKey } : null;
const write = (ctx: PluginContext, revision: string | null, value: Saved) =>
  ctx.settings!.compareAndSet(CONNECTION_SETTING, revision, JSON.stringify(value));

/** This plugin's Store ID and key with the setting's revision, or null until Connect has finished. */
export async function storeKey(ctx: PluginContext): Promise<{ siteId: string; key: string; revision: string } | null> {
  const { value, revision } = await saved(ctx), found = connected(value);
  return found?.state === "connected" && revision ? { siteId: found.siteId, key: found.key, revision } : null;
}

/** The connection as the Settings page shows it; a waiting Connect polls immediately on the first load, then honors the poll interval (or checks now on Check). */
export async function connectState(ctx: PluginContext, check = false): Promise<ConnectState> {
  const { value, revision } = await saved(ctx), flow = value.flow;
  if (!flow) return connected(value) ?? { state: "disconnected" };
  const control = await ctx.kv.get<Control>(CONTROL(flow.id));
  const restart = async (failure = FIRST): Promise<ConnectState> => {
    const { flow: _, ...rest } = value;
    if ((await write(ctx, revision, rest)).applied) await ctx.kv.delete(CONTROL(flow.id));
    return connected(rest) ?? disconnected(failure);
  };
  if (!control || control.flowId !== flow.id || control.expiresAt <= Date.now()) return restart();
  if (!check && Date.now() < control.nextPollAt) return pending(control.uri);
  let answer;
  try {
    answer = await post(ctx, CONNECT + "/token", { client_id: CLIENT_ID, connection_id: control.receipt.connection_id, code_verifier: flow.verifier });
  } catch { return pending(control.uri); }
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
  const next = { siteId: control.receipt.site_id, storeKey: body.store_key };
  if (!(await write(ctx, revision, next)).applied) return restart();
  await ctx.kv.delete(CONTROL(flow.id));
  return { state: "connected", siteId: next.siteId, key: next.storeKey, finished: true };
}

/** Connect, or Connect again: the current key keeps working until DinkusKit.com hands over the next one. */
export async function startConnect(ctx: PluginContext): Promise<ConnectState> {
  const site = origin(ctx), id = installed(ctx);
  if (!site || !site.startsWith("https://") || !id || !ctx.http || !ctx.settings) {
    return disconnected("Connect needs this store on its https web address, with Commerce installed from the EmDash Registry.");
  }
  const { value, revision } = await saved(ctx);
  const verifier = random(32), callback = `${site}/_emdash/admin/plugins/${id}/settings`;
  // What Connect asks for is also what its receipt repeats, in the same order.
  const asked = { client_id: CLIENT_ID, service: "commerce", site_origin: site, callback_uri: callback, code_challenge: b64(await sha256(verifier)) };
  let answer;
  try {
    answer = await post(ctx, CONNECT, { protocol_version: 2, ...asked, code_challenge_method: "S256" });
  } catch { return disconnected("DinkusKit.com could not be reached. Try again in a moment."); }
  const { ok, status, body } = answer, { site_id: siteId, connection_id: connectionId, expires_at: expiresAt, interval } = body;
  if (!ok) return disconnected(startRefusal(body.error, status));
  const uri = `${DINKUS}/account/connect?connection_id=${encodeURIComponent(String(connectionId))}`, now = Date.now();
  if (body.protocol_version !== 2 || !text(siteId) || !ID.test(siteId) || !text(connectionId) || !text(body.challenge, 512) ||
      typeof expiresAt !== "number" || !Number.isSafeInteger(expiresAt) || expiresAt <= now || expiresAt > now + 600_000 ||
      typeof interval !== "number" || !Number.isInteger(interval) || interval < 1 || interval > 60 || body.verification_uri !== uri) return disconnected(FIRST);
  if (value.siteId && value.siteId !== siteId) return disconnected(MISMATCH_REFUSED);
  const flowId = random(18);
  // The waiting record goes first, so the flow is never saved without it; the proof route vouches for it only once the flow is saved.
  await ctx.kv.set(CONTROL(flowId), { flowId, expiresAt, interval, nextPollAt: 0, uri,
    receipt: { version: 2, site_id: siteId, connection_id: connectionId, challenge: body.challenge, ...asked, expires_at: expiresAt } } satisfies Control);
  if (!(await write(ctx, revision, { ...value, flow: { id: flowId, verifier } })).applied) {
    await ctx.kv.delete(CONTROL(flowId));
    return disconnected(FIRST);
  }
  if (value.flow) await ctx.kv.delete(CONTROL(value.flow.id));
  return pending(uri);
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

/** What DinkusKit.com has this store under (connect-shows-siblings-133): the business and its plugins here, or nothing on any failure. */
export async function connectedTo(ctx: PluginContext, found: { siteId: string; key: string }): Promise<{ business: string; plugins: string[] } | undefined> {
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
    return !!found && !!ctx.http && (await post(ctx, DINKUS + "/api/store-keys/cancel", { site_id: found.siteId }, found.key)).ok;
  } catch { return false; }
}

/**
 * Fetches this store's checkout settings from DinkusKit.com with a commerce:settings pass and saves them
 * when they changed. Settings made for another store or web address are refused. Returns a refusal code.
 */
export async function refreshCheckoutSettings(ctx: PluginContext, known?: { siteId: string; key: string } | null): Promise<string | null> {
  if (!ctx.http) return "not_connected";
  const found = known ?? await storeKey(ctx), site = origin(ctx);
  if (!found || !site) return "not_connected";
  try {
    // The revision is read before fetching, so a newer save made meanwhile is never overwritten by these settings.
    let current = await ctx.settings!.getVersioned<unknown>(CHECKOUT_SETTING), token: string | undefined;
    for (let attempt = 0; ; attempt++) {
      const got = await read(ctx, found, "commerce:settings", "/api/commerce-settings?shipping=free-over", token);
      token = got.token;
      const { response, error } = got;
      if (!response) return typeof error === "string" ? error : "unavailable";
      const settings = (await response.text()).slice(0, 16385);
      if (!response.ok) { try { return String(JSON.parse(settings).error); } catch { return "unavailable"; } }
      // The settings must be this store's; the documented turned-off form (admitted as null) is saved as it is.
      const admitted = admitRegistryCheckoutConfig(settings, site);
      if (admitted && admitted.siteId !== found.siteId) return "unavailable";
      if (current?.value !== settings && (await ctx.settings!.compareAndSet(CHECKOUT_SETTING, current?.revision ?? null, settings)).applied) return null;
      // A pre-fetch match or CAS miss needs storage confirmed; if another save landed meanwhile, fetch once more with the same pass.
      current = await ctx.settings!.getVersioned<unknown>(CHECKOUT_SETTING);
      if (current?.value === settings) return null;
      if (attempt) return "unavailable";
    }
  } catch { return "unavailable"; }
}
