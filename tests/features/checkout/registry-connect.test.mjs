import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { cancelConnect, cancelKey, connectedTo, connectState, refreshCheckoutSettings, startConnect, storeKey, storeProof } from "../../../dist/features/checkout/registry-connect.js";
import { composeCheckoutPricing } from "../../../dist/features/checkout/pricing.js";
import { connectAdmin, connectBlocks, finishedConnect } from "../../../dist/admin/connect.js";
import plugin from "../../../dist/plugin.js";
import { settingsAdmin } from "../../../dist/admin/settings.js";

// Connect to DinkusKit from Commerce (GrillTrack 080 to 083) against a stand-in DinkusKit.com.
const SITE = "https://shop.example.test", SITE_ID = "site_demo", CONNECTION = "conn_1";
const KEY = "dk_store_" + "c".repeat(43);
const CALLBACK = `${SITE}/_emdash/admin/plugins/r_gshdrqaldna3r7sn/settings`;
const started = (extra = {}) => ({ protocol_version: 2, site_id: SITE_ID, connection_id: CONNECTION, challenge: "challenge-1",
  expires_at: Date.now() + 300_000, interval: 5, verification_uri: `https://dinkuskit.com/account/connect?connection_id=${CONNECTION}`, ...extra });
const checkout = (extra = {}) => JSON.stringify({ schema: "dinkuskit.commerce.registry-checkout/v1", enabled: true, commerceOrigin: SITE, siteId: SITE_ID,
  paymentsOrigin: "https://payments.dinkuskit.com", bindingRef: "binding", providerId: "stripe", stripeAccountId: "acct_demo", mode: "test",
  pricingSchema: "dinkuskit.commerce.checkout-pricing/v1", issuer: "https://dinkuskit.com/account", audience: "dinkus-payments",
  shipping: { configurationId: "free", revision: 1, mode: "free" }, ...extra });

function host({ dinkus = {}, pluginId = "r_gshdrqaldna3r7sn", siteUrl = SITE, connection } = {}) {
  const stored = new Map(connection ? [["connection", { value: JSON.stringify(connection), revision: "1" }]] : []), kv = new Map(), calls = [];
  let revisions = 1;
  const ctx = {
    plugin: { id: pluginId }, site: { url: siteUrl },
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
const flat = (revision, minor) => checkout({ shipping: { configurationId: "ship-flat", revision, mode: "flat", amount: { currency: "USD", minor } } });
const gate = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
const until = async (check) => { while (!check()) await new Promise(r => setTimeout(r, 1)); };
const proof = async (h, input) => {
  const response = await storeProof(input, h.ctx);
  return { status: response.status, body: JSON.parse(response.body.value) };
};

test("Connect: the owner approves, the proof route vouches for this store, and Commerce keeps its own key", async () => {
  let approved = false;
  const h = host({ dinkus: {
    "/api/store-connections": started(),
    "/api/store-connections/token": () => approved ? Response.json({ store_key: KEY, site_id: SITE_ID }) : Response.json({ error: "authorization_pending" }, { status: 400 }),
  } });
  assert.deepEqual(await storeKey(h.ctx), null);
  assert.deepEqual(await startConnect(h.ctx), { state: "pending", uri: `https://dinkuskit.com/account/connect?connection_id=${CONNECTION}` });
  const { code_challenge, ...rest } = h.calls[0].body;
  assert.deepEqual(rest, { protocol_version: 2, client_id: "dinkus-commerce-emdash", service: "commerce", site_origin: SITE,
    callback_uri: CALLBACK, code_challenge_method: "S256" });
  const verifier = h.saved().flow.verifier;
  assert.equal(createHash("sha256").update(verifier).digest("base64url"), code_challenge);
  assert.doesNotMatch(JSON.stringify([...h.kv.values()]), new RegExp(verifier), "the verifier stays in the encrypted setting");

  const receipt = await proof(h, { connection_id: CONNECTION });
  assert.equal(receipt.status, 200);
  assert.deepEqual([receipt.body.client_id, receipt.body.service, receipt.body.site_id, receipt.body.callback_uri, receipt.body.code_challenge],
    ["dinkus-commerce-emdash", "commerce", SITE_ID, CALLBACK, code_challenge]);
  assert.equal((await proof(h, { connection_id: "other" })).status, 404);
  assert.equal((await proof(h, { connection_id: CONNECTION, more: "1" })).status, 400);

  assert.deepEqual(await connectState(h.ctx), { state: "pending", uri: started().verification_uri, checked: false }, "the first page load polls right away");
  assert.equal(h.calls.length, 2);
  assert.deepEqual(await connectState(h.ctx), { state: "pending", uri: started().verification_uri }, "a second page load inside the poll interval asks nothing");
  assert.equal(h.calls.length, 2);
  assert.equal((await connectState(h.ctx, true)).checked, true);
  assert.deepEqual(h.calls.at(-1).body, { client_id: "dinkus-commerce-emdash", connection_id: CONNECTION, code_verifier: verifier });

  approved = true;
  assert.deepEqual(await connectState(h.ctx, true), { state: "connected", siteId: SITE_ID, key: KEY, finished: true }, "this load finished Connect");
  assert.deepEqual(await connectState(h.ctx), { state: "connected", siteId: SITE_ID, key: KEY }, "later loads only show it");
  assert.deepEqual(h.saved(), { siteId: SITE_ID, storeKey: KEY });
  assert.equal((await storeKey(h.ctx)).key, KEY);
  assert.equal((await proof(h, { connection_id: CONNECTION })).status, 404, "a finished Connect vouches for nothing");
});

test("a refused, mismatched or foreign Connect starts over, and Cancel keeps the key the store had", async () => {
  const denied = host({ dinkus: { "/api/store-connections": started(), "/api/store-connections/token": () => Response.json({ error: "access_denied" }, { status: 400 }) } });
  await startConnect(denied.ctx);
  assert.match((await connectState(denied.ctx, true)).failure, /did not approve Commerce/);
  assert.deepEqual(denied.saved(), {});

  const wrong = host({ dinkus: { "/api/store-connections": started(), "/api/store-connections/token": { store_key: KEY, site_id: "site_other" } } });
  await startConnect(wrong.ctx);
  assert.equal((await connectState(wrong.ctx, true)).state, "disconnected");

  const badLink = host({ dinkus: { "/api/store-connections": started({ verification_uri: "https://evil.example/approve" }) } });
  assert.match((await startConnect(badLink.ctx)).failure, /Connect did not finish/);

  const again = host({ connection: { siteId: SITE_ID, storeKey: KEY }, dinkus: { "/api/store-connections": started() } });
  assert.equal((await startConnect(again.ctx)).state, "pending");
  assert.equal((await storeKey(again.ctx)).key, KEY, "the current key works while Connect again waits");
  assert.deepEqual(await cancelConnect(again.ctx), { state: "connected", siteId: SITE_ID, key: KEY });
  assert.deepEqual(again.saved(), { siteId: SITE_ID, storeKey: KEY });

  const otherStore = host({ connection: { siteId: "site_other", storeKey: KEY }, dinkus: { "/api/store-connections": started() } });
  const otherStoreResult = await startConnect(otherStore.ctx);
  assert.equal(otherStoreResult.state, "disconnected");
  assert.match(otherStoreResult.failure, /did not match this store/);

  for (const options of [{ pluginId: "dinkus-commerce" }, { siteUrl: "http://shop.example.test" }]) {
    const h = host(options);
    assert.match((await startConnect(h.ctx)).failure, /https web address/);
    assert.deepEqual(h.calls, []);
  }
});

test("checkout settings come from DinkusKit.com with a commerce:settings pass, never a paste", async () => {
  let settings = checkout(), status = 200;
  const h = host({ connection: { siteId: SITE_ID, storeKey: KEY }, dinkus: {
    "/api/store-passes": { access_token: "pass.for.settings" },
    "/api/commerce-settings": () => new Response(settings, { status }),
  } });
  assert.equal(await refreshCheckoutSettings(h.ctx), null);
  assert.deepEqual(h.calls[0], { url: "https://dinkuskit.com/api/store-passes", method: "POST", authorization: "Bearer " + KEY,
    body: { site_id: SITE_ID, scope: "commerce:settings", audience: "dinkuskit" } });
  assert.deepEqual([h.calls[1].url, h.calls[1].authorization], ["https://dinkuskit.com/api/commerce-settings?shipping=free-over", "Bearer pass.for.settings"]);
  assert.equal(h.stored.get("installedCheckout").value, settings);
  const revision = h.stored.get("installedCheckout").revision;
  assert.equal(await refreshCheckoutSettings(h.ctx), null);
  assert.equal(h.stored.get("installedCheckout").revision, revision, "unchanged settings are not written again");

  // Settings for another store or web address, or a refusal, leave the saved ones alone.
  for (const other of [checkout({ siteId: "site_other" }), checkout({ commerceOrigin: "https://other.example.test" })]) {
    settings = other;
    assert.equal(await refreshCheckoutSettings(h.ctx), "unavailable");
  }
  settings = JSON.stringify({ error: "payments_not_connected" }); status = 409;
  assert.equal(await refreshCheckoutSettings(h.ctx), "payments_not_connected");
  assert.equal(h.stored.get("installedCheckout").revision, revision);

  // The documented turned-off settings replace enabled ones.
  settings = JSON.stringify({ schema: "dinkuskit.commerce.registry-checkout/v1", enabled: false }); status = 200;
  assert.equal(await refreshCheckoutSettings(h.ctx), null);
  assert.equal(h.stored.get("installedCheckout").value, settings);

  const unknown = host({ connection: { siteId: SITE_ID, storeKey: KEY }, dinkus: { "/api/store-passes": () => Response.json({ error: "invalid_store_key" }, { status: 401 }) } });
  assert.equal(await refreshCheckoutSettings(unknown.ctx), "invalid_store_key");
  assert.equal(await refreshCheckoutSettings(host().ctx), "not_connected");
});

test("a key that arrives late for a cancelled Connect is never saved", async () => {
  let answerFirst, first = true;
  const late = "dk_store_" + "l".repeat(43);
  const h = host({ connection: { siteId: SITE_ID, storeKey: KEY }, dinkus: {
    "/api/store-connections": () => Response.json(started(first ? {} : { connection_id: "conn_2", verification_uri: "https://dinkuskit.com/account/connect?connection_id=conn_2" })),
    "/api/store-connections/token": body => body.connection_id === CONNECTION
      ? new Promise(resolve => { answerFirst = () => resolve(Response.json({ store_key: late, site_id: SITE_ID })); })
      : Response.json({ error: "authorization_pending" }, { status: 400 }),
  } });
  await startConnect(h.ctx);
  const slow = connectState(h.ctx, true);
  while (!answerFirst) await new Promise(resolve => setTimeout(resolve, 1));
  // The owner approved, but the Administrator cancelled and pressed Connect again before the key came back.
  await cancelConnect(h.ctx); first = false;
  await startConnect(h.ctx);
  const replacement = h.saved().flow.id;
  answerFirst();
  const answered = await slow;
  assert.equal(answered.key, KEY, "the slow Check answers with the key the store already had");
  assert.equal(answered.finished, undefined);
  assert.equal(h.saved().storeKey, KEY, "the key the store had stays; the late one is dropped");
  assert.equal(h.saved().flow.id, replacement);
  assert.deepEqual([...h.kv.keys()], ["state:connect:" + replacement]);
  assert.equal((await proof(h, { connection_id: "conn_2" })).status, 200);
});

test("settings saved while a fetch is on its way are not overwritten by the older answer", async () => {
  let h, reads = 0;
  const newer = checkout({ shipping: { configurationId: "free", revision: 9, mode: "free" } });
  h = host({ connection: { siteId: SITE_ID, storeKey: KEY }, dinkus: {
    "/api/store-passes": { access_token: "pass.for.settings" },
    "/api/commerce-settings": async () => {
      reads += 1;
      if (reads > 1) return new Response(newer);
      // A second fetch (another tab, or the background check) saves newer settings first.
      const current = h.stored.get("installedCheckout");
      await h.ctx.settings.compareAndSet("installedCheckout", current?.revision ?? null, newer);
      return new Response(checkout());
    },
  } });
  assert.equal(await refreshCheckoutSettings(h.ctx), null);
  assert.equal(h.stored.get("installedCheckout").value, newer);
  assert.equal(reads, 2, "one bounded re-read confirms the newer saved settings");
});

// Overlapping Get checkout settings (issue 334): both refreshes fetch while the
// hosted shipping changes, so the later save conflicts with the earlier one.
function overlapped(current) {
  const gates = [];
  let reads = 0;
  const h = host({ connection: { siteId: SITE_ID, storeKey: KEY }, dinkus: {
    "/api/store-passes": { access_token: "pass.for.settings" },
    "/api/commerce-settings": () => {
      reads += 1;
      if (reads > 2) return new Response(current());
      const held = gate(); gates.push(held); return held.promise;
    },
  } });
  h.stored.set("installedCheckout", { value: flat(1, "100"), revision: "1" });
  return { h, gates, reads: () => reads };
}
const refresh = (h) => refreshCheckoutSettings(h.ctx, { siteId: SITE_ID, key: KEY });

test("overlapping refreshes released older then newer save the newer shipping charge", async () => {
  let hosted = flat(2, "400");
  const { h, gates, reads } = overlapped(() => hosted);
  const first = refresh(h);
  await until(() => gates.length === 1);
  hosted = flat(3, "850");
  const second = refresh(h);
  await until(() => gates.length === 2);
  gates[0].resolve(new Response(flat(2, "400")));
  assert.equal(await first, null);
  assert.equal(JSON.parse(h.stored.get("installedCheckout").value).shipping.revision, 2);
  gates[1].resolve(new Response(flat(3, "850")));
  assert.equal(await second, null, "the conflicting save is retried, not dropped as up to date");
  assert.equal(h.stored.get("installedCheckout").value, flat(3, "850"));
  assert.equal(reads(), 3, "two overlapped reads and one bounded re-read");
  assert.equal(h.calls.filter(c => c.url.endsWith("/api/store-passes")).length, 2, "the re-read reuses the second refresh's settings pass");
  const shipping = JSON.parse(h.stored.get("installedCheckout").value).shipping;
  const pricing = await composeCheckoutPricing(
    [{ catalogItemId: "one", quantity: 1, unitPrice: { currency: "USD", minor: "2400" } }],
    { pricing: { resolveShippingConfiguration: async () => shipping } });
  assert.equal(pricing.shipping.revision, 3);
  assert.equal(pricing.shipping.charge.minor, "850");
  assert.equal(pricing.finalTotal.minor, "3250", "a later guest checkout sends $24.00 plus the $8.50 charge");
});

test("overlapping refreshes released newer then older never downgrade the saved shipping", async () => {
  let hosted = flat(2, "400");
  const { h, gates, reads } = overlapped(() => hosted);
  const first = refresh(h);
  await until(() => gates.length === 1);
  hosted = flat(3, "850");
  const second = refresh(h);
  await until(() => gates.length === 2);
  gates[1].resolve(new Response(flat(3, "850")));
  assert.equal(await second, null);
  gates[0].resolve(new Response(flat(2, "400")));
  assert.equal(await first, null, "the re-read finds the newer settings already saved");
  assert.equal(h.stored.get("installedCheckout").value, flat(3, "850"), "the stale answer never overwrites revision 3");
  assert.equal(reads(), 3);
});

test("overlapping refreshes with identical answers succeed without an extra re-read", async () => {
  const { h, gates, reads } = overlapped(() => flat(2, "400"));
  const first = refresh(h);
  await until(() => gates.length === 1);
  const second = refresh(h);
  await until(() => gates.length === 2);
  gates[0].resolve(new Response(flat(2, "400")));
  assert.equal(await first, null);
  gates[1].resolve(new Response(flat(2, "400")));
  assert.equal(await second, null);
  assert.equal(h.stored.get("installedCheckout").value, flat(2, "400"));
  assert.equal(reads(), 2, "the already-saved identical settings need no re-read");
});

test("an A->B->A refresh re-checks storage instead of leaving B saved, and a slow stale A never downgrades B", async () => {
  const a = flat(1, "400"), b = flat(2, "850");
  // A -> B -> A: storage starts at A, Refresh #2 saves B while Refresh #1 is in flight, hosted reverts to A.
  let hosted = a;
  const aba = overlapped(() => hosted);
  aba.h.stored.set("installedCheckout", { value: a, revision: "1" });
  const firstAba = refresh(aba.h);
  await until(() => aba.gates.length === 1);
  hosted = b;
  const secondAba = refresh(aba.h);
  await until(() => aba.gates.length === 2);
  aba.gates[1].resolve(new Response(b));
  assert.equal(await secondAba, null);
  assert.equal(aba.h.stored.get("installedCheckout").value, b);
  hosted = a;
  aba.gates[0].resolve(new Response(a));
  assert.equal(await firstAba, null);
  assert.equal(aba.h.stored.get("installedCheckout").value, a, "A is saved over B instead of returning early against stale pre-fetch A");
  assert.equal(aba.reads(), 3, "bounded re-read confirms hosted is A before replacing B");
  assert.equal(aba.h.calls.filter(c => c.url.endsWith("/api/store-passes")).length, 2, "re-read reuses Refresh #1's pass");

  // Slow A -> B: hosted stays at B while Refresh #1 returns stale A from before B was saved.
  hosted = b;
  const slowAb = overlapped(() => hosted);
  slowAb.h.stored.set("installedCheckout", { value: a, revision: "1" });
  const firstSlow = refresh(slowAb.h);
  await until(() => slowAb.gates.length === 1);
  const secondSlow = refresh(slowAb.h);
  await until(() => slowAb.gates.length === 2);
  slowAb.gates[1].resolve(new Response(b));
  assert.equal(await secondSlow, null);
  slowAb.gates[0].resolve(new Response(a));
  assert.equal(await firstSlow, null);
  assert.equal(slowAb.h.stored.get("installedCheckout").value, b, "re-reading hosted sees B and never downgrades storage back to stale A");
  assert.equal(slowAb.reads(), 3);
});

test("a refresh that still conflicts after one re-read reports failure, not up to date", async () => {
  let h, reads = 0, bumps = 0;
  h = host({ connection: { siteId: SITE_ID, storeKey: KEY }, dinkus: {
    "/api/store-passes": { access_token: "pass.for.settings" },
    "/api/commerce-settings": async () => {
      reads += 1; bumps += 1;
      // Another writer saves different settings during every fetch.
      const current = h.stored.get("installedCheckout");
      await h.ctx.settings.compareAndSet("installedCheckout", current?.revision ?? null, flat(90 + bumps, "999"));
      return new Response(flat(reads + 1, "400"));
    },
  } });
  h.stored.set("installedCheckout", { value: flat(1, "100"), revision: "1" });
  const page = await finishedConnect(h.ctx, { state: "connected", siteId: SITE_ID, key: KEY, finished: true }, true);
  assert.equal(reads, 2, "the first read and one bounded re-read only");
  assert.equal(page.toast, undefined, "no success toast for settings that were never confirmed");
  assert.match(JSON.stringify(page.blocks), /Checkout settings not updated/);
  assert.notEqual(h.stored.get("installedCheckout").value, flat(2, "400"));
  assert.notEqual(h.stored.get("installedCheckout").value, flat(3, "400"));
});

test("the proof route vouches only for the Connect still waiting in the encrypted setting", async () => {
  const h = host({ connection: { siteId: SITE_ID, storeKey: KEY }, dinkus: { "/api/store-connections": started() } });
  await startConnect(h.ctx);
  assert.equal((await proof(h, { connection_id: CONNECTION })).status, 200);
  // The setting now holds another flow (a replaced or rolled-back Connect): its old receipt is not vouched for.
  const saved = h.saved(); h.stored.set("connection", { value: JSON.stringify({ ...saved, flow: { ...saved.flow, id: "other-flow" } }), revision: "9" });
  assert.equal((await proof(h, { connection_id: CONNECTION })).status, 404);
  h.stored.set("connection", { value: JSON.stringify(saved), revision: "10" });
  assert.equal((await proof(h, { connection_id: CONNECTION })).status, 200);
  // Cancel removes the receipt too, and the key the store had stays.
  assert.equal((await cancelConnect(h.ctx)).state, "connected");
  assert.equal((await proof(h, { connection_id: CONNECTION })).status, 404);
  assert.equal(h.kv.size, 0, "no receipt is left behind");
  // A refused Connect cleans up the same way.
  const denied = host({ dinkus: { "/api/store-connections": started(), "/api/store-connections/token": () => Response.json({ error: "access_denied" }, { status: 400 }) } });
  await startConnect(denied.ctx); await connectState(denied.ctx, true);
  assert.equal((await proof(denied, { connection_id: CONNECTION })).status, 404);
  assert.equal(denied.kv.size, 0);
});

test("a slow Check of a cancelled Connect never wipes the Connect that replaced it", async () => {
  let answerFirst, first = true;
  const h = host({ dinkus: {
    "/api/store-connections": body => Response.json(started(first ? {} : { connection_id: "conn_2", verification_uri: "https://dinkuskit.com/account/connect?connection_id=conn_2" })),
    "/api/store-connections/token": body => body.connection_id === CONNECTION
      ? new Promise(resolve => { answerFirst = () => resolve(Response.json({ error: "authorization_pending" }, { status: 400 })); })
      : Response.json({ error: "authorization_pending" }, { status: 400 }),
  } });
  await startConnect(h.ctx);
  const slow = connectState(h.ctx, true);
  while (!answerFirst) await new Promise(resolve => setTimeout(resolve, 1));
  // Another tab cancels and connects again while DinkusKit.com is still answering the first Check.
  await cancelConnect(h.ctx); first = false;
  await startConnect(h.ctx);
  const replacement = h.saved().flow.id;
  answerFirst();
  await slow;
  assert.equal(h.saved().flow.id, replacement);
  assert.deepEqual([...h.kv.keys()], ["state:connect:" + replacement], "only the replacement's waiting record is left");
  assert.equal((await proof(h, { connection_id: "conn_2" })).status, 200);
  assert.equal((await proof(h, { connection_id: CONNECTION })).status, 404);
  assert.equal((await connectState(h.ctx, true)).state, "pending", "the replacement still waits for the owner");
  assert.equal(h.saved().flow.id, replacement);
  // Connect again over a waiting Connect drops the old one's record as well.
  await startConnect(h.ctx);
  assert.deepEqual([...h.kv.keys()], ["state:connect:" + h.saved().flow.id]);
});

test("the owner's return after Approve fetches the checkout settings at once", async () => {
  const h = host({ connection: { siteId: SITE_ID, storeKey: KEY }, dinkus: {
    "/api/store-passes": { access_token: "pass.for.settings" }, "/api/commerce-settings": () => new Response(checkout()),
  } });
  const page = await finishedConnect(h.ctx, { state: "connected", siteId: SITE_ID, key: KEY, finished: true }, true);
  assert.deepEqual(h.calls.map(c => new URL(c.url).pathname), ["/api/store-passes", "/api/commerce-settings"]);
  assert.equal(h.stored.get("installedCheckout").value, checkout());
  assert.equal(page.toast.message, "Checkout settings are up to date");
  const refused = host({ connection: { siteId: SITE_ID, storeKey: KEY }, dinkus: {
    "/api/store-passes": { access_token: "pass.for.settings" }, "/api/commerce-settings": () => Response.json({ error: "payments_not_connected" }, { status: 409 }),
  } });
  const shown = JSON.stringify(await finishedConnect(refused.ctx, { state: "connected", siteId: SITE_ID, key: KEY, finished: true }, true));
  assert.match(shown, /Connect Payments, then press Get checkout settings/);
  assert.doesNotMatch(shown, /up to date/);
});

test("a store set up with released 0.4.0 keeps its saved settings, never sends the pasted key, and Connect takes over", async () => {
  // Exactly what 0.4.0 saved: the pasted key in "storeKey" and the pasted checkout settings in "installedCheckout".
  const pasted = "dk_store_" + "p".repeat(43);
  let approved = false;
  const h = host({ dinkus: {
    "/api/store-connections": started(),
    "/api/store-connections/token": () => approved ? Response.json({ store_key: KEY, site_id: SITE_ID }) : Response.json({ error: "authorization_pending" }, { status: 400 }),
    "/api/store-passes": { access_token: "pass.for.settings" },
    "/api/commerce-settings": () => new Response(checkout({ shipping: { configurationId: "free", revision: 2, mode: "free" } })),
  } });
  h.stored.set("storeKey", { value: pasted, revision: "1" });
  h.stored.set("installedCheckout", { value: checkout(), revision: "1" });
  assert.equal(await storeKey(h.ctx), null, "the pasted key is not used");
  assert.deepEqual(await connectState(h.ctx), { state: "disconnected" });
  assert.equal(await refreshCheckoutSettings(h.ctx), "not_connected");
  assert.equal(h.stored.get("installedCheckout").value, checkout(), "the saved checkout settings are kept until Connect replaces them");
  await startConnect(h.ctx); approved = true;
  const state = await connectState(h.ctx, true);
  assert.equal(state.finished, true);
  await finishedConnect(h.ctx, state, true);
  assert.equal(JSON.parse(h.stored.get("installedCheckout").value).shipping.revision, 2, "Connect brings the current settings");
  assert.equal(h.calls.some(c => c.authorization === "Bearer " + pasted), false, "the pasted key never leaves the store");
});

// connect-shows-siblings-133: what this store is connected to, read with a store:connection pass.
test("Settings names the business and the DinkusKit plugins on this store, and leaves the line off on any failure", async () => {
  const PASS = "store-connection-pass";
  let reply = { business: "Acme Goods", site_origin: SITE, plugins: ["commerce", "payments", "ship"] };
  const h = host({ connection: { siteId: SITE_ID, storeKey: KEY }, dinkus: {
    "/api/store-passes": { access_token: PASS },
    "/api/store-connection": () => typeof reply === "number" ? Response.json({ error: "x" }, { status: reply }) : Response.json(reply),
  } });
  const found = await storeKey(h.ctx);
  assert.deepEqual(await connectedTo(h.ctx, found), { business: "Acme Goods", plugins: ["commerce", "payments", "ship"] });
  assert.deepEqual(h.calls.map(c => [c.url, c.method, c.authorization, c.body]), [
    ["https://dinkuskit.com/api/store-passes", "POST", "Bearer " + KEY, { site_id: SITE_ID, scope: "store:connection", audience: "dinkuskit" }],
    ["https://dinkuskit.com/api/store-connection", "GET", "Bearer " + PASS, undefined],
  ], "the key goes only to the pass trade; the read carries the pass");
  const text = blocks => blocks.filter(b => b.type === "context").map(b => b.text).join(" ");
  const connected = { state: "connected", siteId: SITE_ID, key: KEY };
  assert.match(text(connectBlocks(connected, true, undefined, await connectedTo(h.ctx, found))),
    /Connected to Acme Goods on DinkusKit, store site_demo\. DinkusKit plugins on this store: Commerce, Payments and Ship\. To disconnect one, open Your stores at DinkusKit\.com\./);
  assert.match(text(connectBlocks(connected, true)), /^Connected to DinkusKit\.com, store site_demo\.$/, "without the read, the Store ID alone");
  for (const bad of [401, { business: "", plugins: [] }, { business: "Acme", plugins: ["commerce", "other"] }, { plugins: ["commerce"] }]) {
    reply = bad;
    assert.equal(await connectedTo(h.ctx, found), undefined, `left off for ${JSON.stringify(bad)}`);
  }
  const refused = host({ connection: { siteId: SITE_ID, storeKey: KEY }, dinkus: { "/api/store-passes": () => Response.json({ error: "invalid_store_key" }, { status: 401 }) } });
  assert.equal(await connectedTo(refused.ctx, found), undefined);
  assert.equal(refused.calls.length, 1, "no read without a pass");
});

// connect-uninstall-cancels-key-134: uninstall sends only Commerce's key to be cancelled.
test("uninstalling Commerce cancels only its own key at DinkusKit.com, and a failure changes nothing", async () => {
  const h = host({ connection: { siteId: SITE_ID, storeKey: KEY }, dinkus: { "/api/store-keys/cancel": { cancelled: true } } });
  await plugin.hooks["plugin:uninstall"]({}, h.ctx);
  assert.deepEqual(h.calls.map(c => [c.url, c.method, c.authorization, c.body]),
    [["https://dinkuskit.com/api/store-keys/cancel", "POST", "Bearer " + KEY, { site_id: SITE_ID }]]);
  assert.equal(await cancelKey(h.ctx), true);
  const none = host({ dinkus: {} });
  assert.equal(await cancelKey(none.ctx), false);
  assert.equal(none.calls.length, 0, "a store that never connected calls nothing");
  const down = host({ connection: { siteId: SITE_ID, storeKey: KEY }, dinkus: { "/api/store-keys/cancel": () => { throw new Error("offline"); } } });
  assert.equal(await cancelKey(down.ctx), false);
  const gone = host({ connection: { siteId: SITE_ID, storeKey: KEY }, dinkus: { "/api/store-keys/cancel": () => Response.json({ error: "invalid_store_key" }, { status: 401 }) } });
  assert.equal(await cancelKey(gone.ctx), false);
  assert.deepEqual(gone.saved(), { siteId: SITE_ID, storeKey: KEY }, "nothing here is changed by the cancel");
});

// Every storage, setting and fetch call is one of the sandbox's calls (EmDash's default is 10).
test("a Settings page load with the connected line stays within EmDash's default calls, and a save skips the read", async () => {
  const calls = [];
  const counted = (name, fn) => async (...args) => { calls.push(name); return fn(...args); };
  const h = host({ connection: { siteId: SITE_ID, storeKey: KEY }, dinkus: {
    "/api/store-passes": { access_token: "pass" }, "/api/store-connection": { business: "Acme Goods", plugins: ["commerce", "payments"] } } });
  const ctx = { ...h.ctx,
    settings: Object.fromEntries(Object.entries(h.ctx.settings).map(([k, fn]) => [k, counted("settings." + k, fn)])),
    http: { fetch: counted("fetch", h.ctx.http.fetch) },
    storage: new Proxy({}, { get: (_, name) => new Proxy({}, { get: (_, op) => counted(`${String(name)}.${String(op)}`, async () => op === "query" ? { items: [] } : null) }) }),
  };
  const route = input => ({ ui: { surface: "admin-page" }, user: { id: "admin", role: 50 }, input });
  const loaded = await settingsAdmin(route({ type: "page_load", page: "/settings" }), ctx);
  assert.ok(loaded.blocks.some(b => b.type === "context" && /Connected to Acme Goods on DinkusKit/.test(b.text)));
  assert.equal(calls.filter(c => c === "fetch").length, 2);
  assert.ok(calls.length <= 8, `a page load made ${calls.length} calls: ${calls.join(", ")}`);
  calls.length = 0;
  const saved = await settingsAdmin(route({ type: "form_submit", values: { hideOutOfStock: false, catalog: true } }), ctx);
  assert.equal(saved.toast?.message, "Settings saved");
  assert.equal(calls.filter(c => c === "fetch").length, 0, "a save shows the Store ID alone");
});

test("Get checkout settings invalidates cached readiness while keeping quota and leaving corrupt records alone", async () => {
  const now = Math.floor(Date.now() / 1000);
  const valid = { version: 1, generation: '["https://shop.example.test","1","1"]', status: "supported",
    expiresAt: now - 120 + 900, lastAttemptAt: now - 120, attempts: [now - 120] };
  let record = { value: structuredClone(valid), revision: "1" };
  const h = host({ connection: { siteId: SITE_ID, storeKey: KEY }, dinkus: {
    "/api/store-passes": { access_token: "pass.for.settings" },
    "/api/commerce-settings": () => new Response(checkout()),
  } });
  h.stored.set("installedCheckout", { value: checkout(), revision: "1" });
  const ctx = { ...h.ctx, storage: { checkout_readiness: {
    getVersioned: async () => structuredClone(record),
    compareAndSet: async (_id, expected, value) => {
      if (record?.revision !== expected) return { applied: false };
      record = { value: structuredClone(value), revision: String(Number(record.revision) + 1) };
      return { applied: true };
    },
  } } };
  const route = { ui: { surface: "admin-page" }, user: { id: "admin", role: 50 }, input: { type: "block_action", action_id: "connect.refresh" } };
  const res = await connectAdmin(route, ctx);
  assert.equal(res.toast?.message, "Checkout settings are up to date");
  assert.equal(record.value.generation, "invalidated");
  assert.equal(record.value.status, "unavailable");
  assert.equal(record.value.expiresAt, valid.lastAttemptAt + 60);
  assert.equal(record.value.lastAttemptAt, valid.lastAttemptAt);
  assert.deepEqual(record.value.attempts, valid.attempts);

  // Corrupt records are never overwritten or wiped.
  record = { value: { corrupted: true }, revision: "9" };
  await connectAdmin(route, ctx);
  assert.deepEqual(record, { value: { corrupted: true }, revision: "9" });
});

test("a fast approval (<5s) exchanges immediately on return, while a still-pending load defers the next poll by interval", async () => {
  const realNow = Date.now;
  let clock = 1_700_000_000_000;
  Date.now = () => clock;
  try {
    // Fast approval: owner approves within 1s and returns to Settings before the 5s interval elapses.
    const fast = host({ dinkus: {
      "/api/store-connections": () => Response.json(started({ expires_at: clock + 300_000, interval: 5 })),
      "/api/store-connections/token": () => Response.json({ store_key: KEY, site_id: SITE_ID }),
    } });
    assert.equal((await startConnect(fast.ctx)).state, "pending");
    clock += 1_000;
    assert.deepEqual(await connectState(fast.ctx), { state: "connected", siteId: SITE_ID, key: KEY, finished: true },
      "first page load at t+1s polls immediately and finishes fast approval");
    assert.equal(fast.calls.length, 2);

    // Still pending: first load at t+1s polls once, then throttles subsequent loads until t+1s + 5s.
    let approved = false;
    const throttled = host({ dinkus: {
      "/api/store-connections": () => Response.json(started({ expires_at: clock + 300_000, interval: 5 })),
      "/api/store-connections/token": () => approved
        ? Response.json({ store_key: KEY, site_id: SITE_ID })
        : Response.json({ error: "authorization_pending" }, { status: 400 }),
    } });
    assert.equal((await startConnect(throttled.ctx)).state, "pending");
    clock += 1_000;
    assert.deepEqual(await connectState(throttled.ctx), { state: "pending", uri: started().verification_uri, checked: false });
    assert.equal(throttled.calls.length, 2, "first page load at t+1s polls once");

    approved = true;
    clock += 4_999;
    assert.deepEqual(await connectState(throttled.ctx), { state: "pending", uri: started().verification_uri },
      "a second page load before nextPollAt respects poll-interval throttling");
    assert.equal(throttled.calls.length, 2);

    clock += 1;
    assert.deepEqual(await connectState(throttled.ctx), { state: "connected", siteId: SITE_ID, key: KEY, finished: true },
      "once interval elapses, page load polls again and completes");
    assert.equal(throttled.calls.length, 3);
  } finally {
    Date.now = realNow;
  }
});

test("known DinkusKit start refusal codes show actionable messages and unknown codes fall back safely", async () => {
  const cases = [
    ["invalid_store_key", 401, /did not match this store/],
    ["site_mismatch", 409, /did not match this store/],
    ["service_not_enabled", 403, /Commerce is turned off/],
    ["service_cut_off", 403, /cut Commerce off/],
    ["store_suspended", 403, /suspended at DinkusKit\.com/],
    ["rate_limited", 429, /Too many Connect attempts/],
    ["too_many_pending_connections", 429, /Too many Connect attempts/],
    ["site_origin_must_be_https", 400, /public https web address/],
    ["loopback_origin_rejected", 400, /public https web address/],
    ["private_site_origin", 400, /public https web address/],
    ["invalid_site_origin", 400, /public https web address/],
    ["test_origin_not_admitted", 400, /public https web address/],
    ["invalid_callback", 400, /did not recognize this Commerce install/],
    ["invalid_client", 400, /did not recognize this Commerce install/],
    ["unsupported_protocol", 400, /did not recognize this Commerce install/],
    ["owner_unavailable", 403, /owner is not available/],
    ["merchant_unavailable", 503, /temporarily unavailable/],
  ];
  const seenMessages = new Set();
  for (const [error, status, pattern] of cases) {
    const h = host({ dinkus: { "/api/store-connections": () => Response.json({ error }, { status }) } });
    const result = await startConnect(h.ctx);
    assert.equal(result.state, "disconnected", error);
    assert.match(result.failure, pattern, `expected actionable message for ${error}`);
    assert.doesNotMatch(result.failure, new RegExp(error), `must not leak raw error code ${error}`);
    seenMessages.add(result.failure);
  }
  assert.ok(seenMessages.size >= 8, "distinct refusal classes map to distinct actionable messages");

  // HTTP 429 without a JSON error code still reports rate limiting.
  const bare429 = host({ dinkus: { "/api/store-connections": () => new Response("", { status: 429 }) } });
  assert.match((await startConnect(bare429.ctx)).failure, /Too many Connect attempts/);

  // Unknown codes, internal details, and prototype property names fall back cleanly without leaking internals.
  for (const unknown of ["sqlite_busy_internal_table", "constructor", "toString", "__proto__"]) {
    const h = host({ dinkus: { "/api/store-connections": () => Response.json({ error: unknown }, { status: 400 }) } });
    const result = await startConnect(h.ctx);
    assert.equal(result.state, "disconnected");
    assert.equal(result.failure, "Connect did not finish. Press Connect to start again.");
  }

  // Checkout-settings refusal codes from /api/store-passes also map cleanly without leaking prototype methods.
  for (const [error, pattern] of [
    ["service_not_enabled", /Turn Commerce on at DinkusKit\.com/],
    ["service_cut_off", /cut Commerce off/],
    ["store_suspended", /suspended at DinkusKit\.com/],
    ["rate_limited", /Wait a minute/],
    ["toString", /could not give checkout settings right now/],
  ]) {
    const h = host({ connection: { siteId: SITE_ID, storeKey: KEY }, dinkus: {
      "/api/store-passes": () => Response.json({ error }, { status: 403 }),
    } });
    const shown = JSON.stringify(await finishedConnect(h.ctx, { state: "connected", siteId: SITE_ID, key: KEY, finished: true }, true));
    assert.match(shown, pattern, `expected checkout refusal message for ${error}`);
  }
});
