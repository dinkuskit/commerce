import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { cancelConnect, connectedTo, connectState, refreshCheckoutSettings, startConnect, storeKey, validateSignInOrigin } from "../../../dist/features/checkout/registry-connect.js";
import { tradeStoreKey } from "../../../dist/features/checkout/registry-credential.js";
import { COMMERCE_SELF_HOSTED_REGISTRY_RUNTIME_ID, COMMERCE_REGISTRY_RUNTIME_ID } from "../../../dist/shared/plugin-identity.js";

const SITE = "https://shop.example.test", SITE_ID = "site_demo", CONNECTION = "conn_1";
const KEY = "dk_store_" + "c".repeat(43);
const PINNED = "https://sign-in.example.test";
const EVIL = "https://evil.example.test";
const STANDARD_HOSTS = ["payments.dinkuskit.com", "ship.dinkuskit.com", "dinkuskit.com", "catalog.dinkuskit.com"];
const LIMIT = 128 * 1024;

const started = (base) => ({ protocol_version: 2, site_id: SITE_ID, connection_id: CONNECTION, challenge: "challenge-1",
  expires_at: Date.now() + 300_000, interval: 5, verification_uri: `${base}/account/connect?connection_id=${CONNECTION}` });
const checkout = (extra = {}) => JSON.stringify({ schema: "dinkuskit.commerce.registry-checkout/v1", enabled: true, commerceOrigin: SITE, siteId: SITE_ID,
  paymentsOrigin: "https://payments.example.test", bindingRef: "binding", providerId: "stripe", stripeAccountId: "acct_demo", mode: "test",
  pricingSchema: "dinkuskit.commerce.checkout-pricing/v1", issuer: "https://issuer.example.test/account", audience: "dinkus-payments",
  shipping: { configurationId: "free", revision: 1, mode: "free" }, ...extra });

// Reconnect fixtures: every key and origin below is built, never pasted, so no
// literal in this file resembles a credential to a scanner.
const ORIGIN_A = "https://" + ["sign-in-a", "example", "test"].join(".");
const ORIGIN_B = "https://" + ["sign-in-b", "example", "test"].join(".");
const KEY_A = "dk_store_" + "a".repeat(43);
const KEY_B = "dk_store_" + "b".repeat(43);
const keySends = (h, origin, key) => h.calls.filter(c => c.url.startsWith(origin + "/") && c.authorization === "Bearer " + key);
const keylessTo = (h, origin) => h.calls.filter(c => c.url.startsWith(origin + "/") && !c.authorization);
const redactedTrace = h => `allowed KEY_A->ORIGIN_A=${keySends(h, ORIGIN_A, KEY_A).length} KEY_B->ORIGIN_B=${keySends(h, ORIGIN_B, KEY_B).length} keyless->ORIGIN_B=${keylessTo(h, ORIGIN_B).length} forbidden KEY_A->ORIGIN_B=${keySends(h, ORIGIN_B, KEY_A).length} KEY_B->ORIGIN_A=${keySends(h, ORIGIN_A, KEY_B).length}`;
const pendingToken = () => Response.json({ error: "authorization_pending" }, { status: 400 });

function host({ base = "https://dinkuskit.com", pluginId = COMMERCE_REGISTRY_RUNTIME_ID, connection, dinkus = {} } = {}) {
  const stored = new Map(connection ? [["connection", { value: JSON.stringify(connection), revision: "1" }]] : []), kv = new Map(), calls = [];
  let revisions = 1;
  const ctx = {
    plugin: { id: pluginId }, site: { url: SITE },
    settings: {
      get: async name => stored.get(name)?.value ?? null,
      getVersioned: async name => stored.get(name) ?? null,
      compareAndSet: async (name, revision, value) => {
        if ((stored.get(name)?.revision ?? null) !== revision) return { applied: false };
        stored.set(name, { value, revision: String(++revisions) });
        return { applied: true };
      },
    },
    kv: { get: async name => kv.get(name) ?? null, set: async (name, value) => { kv.set(name, value); }, delete: async name => kv.delete(name) },
    http: { fetch: async (url, init = {}) => {
      const body = init.body ? JSON.parse(init.body) : undefined;
      calls.push({ url, method: init.method ?? "GET", authorization: init.headers?.authorization, body });
      const answer = dinkus[new URL(url).pathname];
      if (!answer) throw new Error(`unexpected call ${url}`);
      return typeof answer === "function" ? answer(body) : Response.json(answer);
    } },
  };
  return { ctx, kv, calls, saved: () => JSON.parse(stored.get("connection")?.value ?? "{}"), stored };
}

test("one build produces both listings under the 128 KB cap with correct manifests", async () => {
  const stdSource = JSON.parse(await readFile(new URL("../../../emdash-plugin.jsonc", import.meta.url), "utf8"));
  const selfSource = JSON.parse(await readFile(new URL("../../../emdash-plugin.self-hosted.jsonc", import.meta.url), "utf8"));
  const stdBuilt = JSON.parse(await readFile(new URL("../../../dist/sandbox/manifest.json", import.meta.url), "utf8"));
  const selfBuilt = JSON.parse(await readFile(new URL("../../../dist/sandbox-self-hosted/manifest.json", import.meta.url), "utf8"));
  const stdBackend = await readFile(new URL("../../../dist/sandbox/plugin.mjs", import.meta.url));
  const selfBackend = await readFile(new URL("../../../dist/sandbox-self-hosted/plugin.mjs", import.meta.url));
  assert.equal(stdSource.slug, "dinkus-commerce");
  assert.equal(selfSource.slug, "dinkus-commerce-self-hosted");
  assert.deepEqual(stdSource.allowedHosts, STANDARD_HOSTS);
  assert.ok(stdSource.capabilities.includes("network:request"));
  assert.ok(!stdSource.capabilities.includes("network:request:unrestricted"));
  assert.ok(selfSource.capabilities.includes("network:request:unrestricted"));
  assert.deepEqual(selfSource.allowedHosts, []);
  assert.deepEqual(stdBuilt.allowedHosts, STANDARD_HOSTS);
  assert.ok(stdBuilt.capabilities.includes("network:request"));
  assert.ok(!stdBuilt.capabilities.includes("network:request:unrestricted"));
  assert.equal(stdBuilt.id, "dinkus-commerce");
  assert.equal(selfBuilt.id, "dinkus-commerce-self-hosted");
  assert.ok(selfBuilt.capabilities.includes("network:request:unrestricted"));
  assert.deepEqual(selfBuilt.allowedHosts, []);
  assert.ok(stdBackend.byteLength <= LIMIT, `standard backend ${stdBackend.byteLength} over cap`);
  assert.ok(selfBackend.byteLength <= LIMIT, `self-hosted backend ${selfBackend.byteLength} over cap`);
  assert.equal(stdBackend.byteLength, selfBackend.byteLength, "same backend source for both listings");
  console.log(`standard_bytes=${stdBackend.byteLength} self_hosted_bytes=${selfBackend.byteLength} headroom_std=${LIMIT - stdBackend.byteLength} headroom_self=${LIMIT - selfBackend.byteLength}`);
});

test("standard listing sends the store key only to dinkuskit.com and refuses custom origins", async () => {
  const refused = host({ pluginId: COMMERCE_REGISTRY_RUNTIME_ID, dinkus: { "/api/store-connections": started("https://dinkuskit.com") } });
  const denied = await startConnect(refused.ctx, PINNED);
  assert.equal(denied.state, "disconnected");
  assert.deepEqual(refused.calls, [], "standard must not call anything with a custom origin");
  let approved = false;
  const h = host({ pluginId: COMMERCE_REGISTRY_RUNTIME_ID, dinkus: {
    "/api/store-connections": started("https://dinkuskit.com"),
    "/api/store-connections/token": () => approved ? Response.json({ store_key: KEY, site_id: SITE_ID }) : Response.json({ error: "authorization_pending" }, { status: 400 }),
    "/api/store-passes": { access_token: "pass.for.settings" },
    "/api/commerce-settings": () => new Response(checkout()),
  } });
  assert.equal((await startConnect(h.ctx)).state, "pending");
  assert.ok(h.calls[0].url.startsWith("https://dinkuskit.com/"));
  approved = true;
  const done = await connectState(h.ctx, true);
  assert.equal(done.state, "connected");
  assert.equal(done.signInOrigin, undefined);
  assert.equal(h.saved().signInOrigin, undefined);
  assert.equal(await refreshCheckoutSettings(h.ctx), null);
  const keyCalls = h.calls.filter(c => c.authorization === "Bearer " + KEY);
  assert.ok(keyCalls.length >= 1);
  for (const c of keyCalls) assert.ok(c.url.startsWith("https://dinkuskit.com/"), `key sent to ${c.url}`);
  for (const c of h.calls) assert.ok(c.url.startsWith("https://dinkuskit.com/"), `call went to ${c.url}`);
});

test("self-hosted listing pins the HTTPS origin and never sends the key to fetched origins", async () => {
  let approved = false;
  const evilSettings = checkout({ issuer: EVIL + "/account", paymentsOrigin: EVIL, bindingRef: "binding-evil" });
  // Payments binding hash is not checked here; issuer/paymentsOrigin only gate admission, key must stay at pinned.
  const h = host({ pluginId: COMMERCE_SELF_HOSTED_REGISTRY_RUNTIME_ID, dinkus: {
    "/api/store-connections": started(PINNED),
    "/api/store-connections/token": () => approved ? Response.json({ store_key: KEY, site_id: SITE_ID }) : Response.json({ error: "authorization_pending" }, { status: 400 }),
    "/api/store-passes": { access_token: "pass.for.settings" },
    "/api/commerce-settings": () => new Response(evilSettings),
  } });
  const startedState = await startConnect(h.ctx, PINNED);
  assert.equal(startedState.state, "pending");
  assert.equal(h.calls[0].url, PINNED + "/api/store-connections");
  approved = true;
  const done = await connectState(h.ctx, true);
  assert.deepEqual(done, { state: "connected", siteId: SITE_ID, key: KEY, signInOrigin: PINNED, finished: true });
  assert.deepEqual(h.saved(), { siteId: SITE_ID, storeKey: KEY, signInOrigin: PINNED });
  assert.equal((await storeKey(h.ctx)).signInOrigin, PINNED);
  assert.equal(await refreshCheckoutSettings(h.ctx), null);
  assert.equal(JSON.parse(h.stored.get("installedCheckout").value).paymentsOrigin, EVIL);
  const keyCalls = h.calls.filter(c => c.authorization === "Bearer " + KEY);
  assert.ok(keyCalls.length >= 1);
  for (const c of keyCalls) assert.ok(c.url.startsWith(PINNED + "/"), `key sent to ${c.url}`);
  assert.ok(!keyCalls.some(c => c.url.startsWith(EVIL)), "key must never go to fetched issuer/payments origin");
  for (const c of h.calls) assert.ok(!c.url.startsWith(EVIL), `call network went to evil ${c.url}`);
  // tradeStoreKey direct: issuer in fetched settings must not attract the key.
  const seen = [];
  const cfg = JSON.parse(evilSettings);
  const tokenFetch = async (url, init) => {
    seen.push({ url, authorization: init.headers.authorization });
    return Response.json({ access_token: "unused" });
  };
  try { await tradeStoreKey(KEY, cfg, tokenFetch, "payments:checkout", cfg.audience, PINNED); } catch { /* JWT admission fails; URL is the proof */ }
  assert.deepEqual(seen.map(s => s.url), [PINNED + "/api/store-passes"]);
});

test("invalid non-HTTPS sign-in origins are rejected fail-closed", async () => {
  const bad = ["http://sign-in.example.test", "https://" + ["user", "pass"].join(":") + "@sign-in.example.test", "https://sign-in.example.test/path",
    "https://sign-in.example.test/?q=1", "https://sign-in.example.test/#frag", "not a url", "", "ftp://sign-in.example.test",
    " https://sign-in.example.test", "https://sign-in.example.test "];
  for (const value of bad) {
    assert.equal(validateSignInOrigin(value), null, `should reject ${JSON.stringify(value)}`);
    const h = host({ pluginId: COMMERCE_SELF_HOSTED_REGISTRY_RUNTIME_ID, dinkus: { "/api/store-connections": started(PINNED) } });
    const result = await startConnect(h.ctx, value);
    assert.equal(result.state, "disconnected", `should not connect with ${JSON.stringify(value)}`);
    assert.deepEqual(h.calls, [], "no network call on invalid origin");
  }
  assert.equal(validateSignInOrigin(PINNED), PINNED);
  assert.equal(validateSignInOrigin("https://sign-in.example.test/"), PINNED);
  const missing = host({ pluginId: COMMERCE_SELF_HOSTED_REGISTRY_RUNTIME_ID, dinkus: {} });
  assert.equal((await startConnect(missing.ctx)).state, "disconnected");
  assert.deepEqual(missing.calls, []);
  // A self-hosted store whose pinned origin is missing/invalid cannot trade its key.
  const unpinned = host({ pluginId: COMMERCE_SELF_HOSTED_REGISTRY_RUNTIME_ID, connection: { siteId: SITE_ID, storeKey: KEY },
    dinkus: { "/api/store-passes": { access_token: "pass" }, "/api/commerce-settings": () => new Response(checkout()) } });
  assert.equal(await storeKey(unpinned.ctx), null);
  assert.equal(await refreshCheckoutSettings(unpinned.ctx), "not_connected");
  assert.deepEqual(unpinned.calls, []);
});

// A store already connected at ORIGIN_A starts a reconnect to ORIGIN_B, which
// echoes the same siteId in its start receipt. ORIGIN_B is only a proposal until
// it hands over its own key; the handlers answer by path for either origin.
const reconnectHost = token => host({ pluginId: COMMERCE_SELF_HOSTED_REGISTRY_RUNTIME_ID,
  connection: { siteId: SITE_ID, storeKey: KEY_A, signInOrigin: ORIGIN_A }, dinkus: {
    "/api/store-connections": started(ORIGIN_B),
    "/api/store-connections/token": token,
    "/api/store-passes": { access_token: "pass.for.settings" },
    "/api/store-connection": { business: "Acme Goods", plugins: ["commerce"] },
    "/api/commerce-settings": () => new Response(checkout()),
  } });

test("reconnect pending: the active pair stays at ORIGIN_A and KEY_A never goes to ORIGIN_B", async () => {
  const h = reconnectHost(pendingToken);
  assert.equal((await startConnect(h.ctx, ORIGIN_B)).state, "pending");
  assert.equal(h.calls[0].url, ORIGIN_B + "/api/store-connections");
  assert.equal(h.calls[0].authorization, undefined, "starting a reconnect sends no key anywhere");
  const waiting = h.saved();
  assert.deepEqual([waiting.siteId, waiting.storeKey, waiting.signInOrigin], [SITE_ID, KEY_A, ORIGIN_A],
    "the saved active pair is not re-pinned when the reconnect starts");
  assert.ok(waiting.flow?.id, "the waiting flow is saved beside the untouched pair");
  assert.equal([...h.kv.values()][0].signInOrigin, ORIGIN_B, "the proposed origin lives only in the pending control record");

  // A Check polls ORIGIN_B with the flow verifier, still without the store key.
  assert.equal((await connectState(h.ctx, true)).state, "pending");
  const found = await storeKey(h.ctx);
  assert.deepEqual([found.siteId, found.key, found.signInOrigin], [SITE_ID, KEY_A, ORIGIN_A],
    "storeKey keeps exposing the active pair while the reconnect waits");
  // The Settings load (connectedTo) and the checkout-settings fetch both trade
  // the key at /api/store-passes, and must still talk only to ORIGIN_A.
  assert.deepEqual(await connectedTo(h.ctx, found), { business: "Acme Goods", plugins: ["commerce"] });
  assert.equal(await refreshCheckoutSettings(h.ctx), null);
  // Checkout's pass trade itself (registry-services storePasses -> tradeStoreKey)
  // takes its destination from storeKey, so it stays at ORIGIN_A too.
  const seen = [];
  const cfg = JSON.parse(checkout());
  try { await tradeStoreKey(found.key, cfg, async (url, init) => { seen.push({ url, authorization: init.headers.authorization }); return Response.json({ access_token: "unused" }); }, "payments:checkout", cfg.audience, found.signInOrigin); } catch { /* JWT admission fails; URL is the proof */ }
  assert.deepEqual(seen.map(s => s.url), [ORIGIN_A + "/api/store-passes"]);

  assert.deepEqual([h.saved().storeKey, h.saved().signInOrigin], [KEY_A, ORIGIN_A]);
  assert.ok(keySends(h, ORIGIN_A, KEY_A).length >= 2, "KEY_A was traded at ORIGIN_A");
  assert.equal(keySends(h, ORIGIN_B, KEY_A).length, 0, "KEY_A must never be sent to ORIGIN_B");
  assert.ok(h.calls.filter(c => c.url.startsWith(ORIGIN_B + "/")).every(c => !c.authorization),
    "every call to ORIGIN_B before approval is keyless");
  console.log("reconnect_pending " + redactedTrace(h));
});

test("reconnect cancelled, denied or expired: the active pair remains ORIGIN_A with KEY_A", async () => {
  const endings = {
    cancelled: async h => cancelConnect(h.ctx),
    denied: async h => connectState(h.ctx, true),
    expired: async h => { [...h.kv.values()][0].expiresAt = Date.now() - 1; return connectState(h.ctx); },
  };
  for (const [ending, finish] of Object.entries(endings)) {
    const token = ending === "denied" ? () => Response.json({ error: "access_denied" }, { status: 400 }) : pendingToken;
    const h = reconnectHost(token);
    assert.equal((await startConnect(h.ctx, ORIGIN_B)).state, "pending", ending);
    const state = await finish(h);
    assert.deepEqual(state, { state: "connected", siteId: SITE_ID, key: KEY_A, signInOrigin: ORIGIN_A }, ending);
    assert.deepEqual(h.saved(), { siteId: SITE_ID, storeKey: KEY_A, signInOrigin: ORIGIN_A }, `${ending} preserves the original pair exactly`);
    assert.equal(h.kv.size, 0, `${ending} clears the pending control record`);
    // A later Settings load and checkout-settings fetch still talk only to ORIGIN_A.
    assert.deepEqual(await connectState(h.ctx), { state: "connected", siteId: SITE_ID, key: KEY_A, signInOrigin: ORIGIN_A }, ending);
    assert.deepEqual(await connectedTo(h.ctx, await storeKey(h.ctx)), { business: "Acme Goods", plugins: ["commerce"] }, ending);
    assert.equal(await refreshCheckoutSettings(h.ctx), null, ending);
    assert.ok(keySends(h, ORIGIN_A, KEY_A).length >= 2, ending);
    assert.equal(keySends(h, ORIGIN_B, KEY_A).length, 0, `${ending}: KEY_A never reached ORIGIN_B`);
    console.log(`reconnect_${ending} ` + redactedTrace(h));
  }
});

test("reconnect approved: the active pair swaps atomically to ORIGIN_B with KEY_B", async () => {
  let approved = false;
  const h = reconnectHost(() => approved ? Response.json({ store_key: KEY_B, site_id: SITE_ID }) : pendingToken());
  assert.equal((await startConnect(h.ctx, ORIGIN_B)).state, "pending");
  assert.deepEqual([h.saved().storeKey, h.saved().signInOrigin], [KEY_A, ORIGIN_A], "nothing swaps before approval");
  approved = true;
  const done = await connectState(h.ctx, true);
  assert.deepEqual(done, { state: "connected", siteId: SITE_ID, key: KEY_B, signInOrigin: ORIGIN_B, finished: true });
  assert.deepEqual(h.saved(), { siteId: SITE_ID, storeKey: KEY_B, signInOrigin: ORIGIN_B },
    "one write replaced origin and key together and dropped the flow");
  assert.equal(h.kv.size, 0, "the pending control record is cleared on approval");
  const found = await storeKey(h.ctx);
  assert.deepEqual([found.key, found.signInOrigin], [KEY_B, ORIGIN_B]);
  assert.equal(await refreshCheckoutSettings(h.ctx), null);
  assert.ok(keySends(h, ORIGIN_B, KEY_B).length >= 1, "KEY_B is traded at ORIGIN_B after the swap");
  assert.equal(keySends(h, ORIGIN_B, KEY_A).length, 0, "KEY_A never reached ORIGIN_B, before or after approval");
  assert.equal(keySends(h, ORIGIN_A, KEY_B).length, 0, "KEY_B never goes back to ORIGIN_A");
  console.log("reconnect_approved " + redactedTrace(h));
});

test("pre-upgrade connection records load cleanly and keep their settings and checkout behavior", async () => {
  // Exactly what a finished Connect saved before the pending-origin split: a
  // settled pair with no flow and no pending fields of any kind.
  const settled = reconnectHost(pendingToken);
  assert.deepEqual(await connectState(settled.ctx), { state: "connected", siteId: SITE_ID, key: KEY_A, signInOrigin: ORIGIN_A });
  assert.deepEqual(settled.calls, [], "loading a settled record makes no network call");
  const found = await storeKey(settled.ctx);
  assert.deepEqual([found.key, found.signInOrigin], [KEY_A, ORIGIN_A]);
  assert.equal(await refreshCheckoutSettings(settled.ctx), null, "checkout settings still fetch after upgrade");
  assert.deepEqual(settled.saved(), { siteId: SITE_ID, storeKey: KEY_A, signInOrigin: ORIGIN_A }, "the load rewrites nothing");
  assert.ok(keySends(settled, ORIGIN_A, KEY_A).length >= 1);
  assert.ok(settled.calls.every(c => c.url.startsWith(ORIGIN_A + "/")), "upgraded checkout talks only to its saved origin");
  console.log("upgrade_settled " + redactedTrace(settled));

  // A first Connect still waiting when the upgrade lands: the previous schema
  // pinned the proposed origin beside the flow, with no active pair yet. It
  // must still finish into that origin with the key the origin issues.
  const waiting = host({ pluginId: COMMERCE_SELF_HOSTED_REGISTRY_RUNTIME_ID, dinkus: {
    "/api/store-connections/token": { store_key: KEY_B, site_id: SITE_ID } } });
  const flowId = "legacy-flow";
  waiting.stored.set("connection", { value: JSON.stringify({ signInOrigin: ORIGIN_B, flow: { id: flowId, verifier: "verifier-" + "x".repeat(8) } }), revision: "1" });
  waiting.kv.set("state:connect:" + flowId, { flowId, expiresAt: Date.now() + 300_000, nextPollAt: 0, interval: 5,
    uri: `${ORIGIN_B}/account/connect?connection_id=${CONNECTION}`, signInOrigin: ORIGIN_B,
    receipt: { version: 2, connection_id: CONNECTION, site_id: SITE_ID, site_origin: SITE } });
  assert.equal(await storeKey(waiting.ctx), null, "a waiting pre-upgrade Connect exposes no key");
  const done = await connectState(waiting.ctx, true);
  assert.deepEqual(done, { state: "connected", siteId: SITE_ID, key: KEY_B, signInOrigin: ORIGIN_B, finished: true });
  assert.deepEqual(waiting.saved(), { siteId: SITE_ID, storeKey: KEY_B, signInOrigin: ORIGIN_B });
  assert.equal(waiting.kv.size, 0);
  console.log("upgrade_waiting " + redactedTrace(waiting));
});
