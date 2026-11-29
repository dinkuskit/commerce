import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { connectState, refreshCheckoutSettings, startConnect, storeKey, validateSignInOrigin } from "../../../dist/features/checkout/registry-connect.js";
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
