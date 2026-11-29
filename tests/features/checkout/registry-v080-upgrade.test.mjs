// Commerce 0.8.0 persisted a standard connection with no sign-in origin field.
// The encrypted settings key "connection" held {"siteId","storeKey"} after Connect
// finished, and added "flow":{"id","verifier"} while approval was still waiting.
// The waiting receipt lived at kv "state:connect:<flowId>" with no sign-in origin.
// Checkout settings lived at "installedCheckout" as the fetched document string.
// Reopen those bytes with the compiled plugin routes and the host settings/kv stores.
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import BetterSqlite3 from "better-sqlite3";
import { Kysely, SqliteDialect } from "kysely";
import { createKVAccess, createSettingsAccess, OptionsRepository } from "emdash/internal/plugins/host";
import plugin from "../../../dist/plugin.js";
import { connectState, connectedTo, refreshCheckoutSettings, startConnect, storeKey } from "../../../dist/features/checkout/registry-connect.js";
import { tradeStoreKey } from "../../../dist/features/checkout/registry-credential.js";
import { COMMERCE_REGISTRY_RUNTIME_ID, COMMERCE_SELF_HOSTED_REGISTRY_RUNTIME_ID } from "../../../dist/shared/plugin-identity.js";

process.env.EMDASH_ENCRYPTION_KEY = "emdash_enc_v1_" + randomBytes(32).toString("base64url");

const HOSTED = "https://dinkuskit.com";
const SITE = "https://shop.example.test";
const STANDARD = COMMERCE_REGISTRY_RUNTIME_ID;
const SELF = COMMERCE_SELF_HOSTED_REGISTRY_RUNTIME_ID;
const PASS = ["pass", "v080", "trade"].join(".");
const standardListing = JSON.parse(readFileSync(new URL("../../../emdash-plugin.jsonc", import.meta.url), "utf8"));
const selfListing = JSON.parse(readFileSync(new URL("../../../emdash-plugin.self-hosted.jsonc", import.meta.url), "utf8"));
const key = mark => "dk_store_" + mark.repeat(43);
const challengeFor = verifier => createHash("sha256").update(verifier).digest("base64url");
const checkoutText = siteId => JSON.stringify({
  schema: "dinkuskit.commerce.registry-checkout/v1", enabled: true, commerceOrigin: SITE, siteId,
  paymentsOrigin: "https://payments.dinkuskit.com", bindingRef: ["binding", "v080"].join("-"), providerId: "stripe",
  stripeAccountId: ["acct", "v080"].join("_"), mode: "test", pricingSchema: "dinkuskit.commerce.checkout-pricing/v1",
  issuer: HOSTED + "/account", audience: ["dinkus", "payments"].join("-"),
  shipping: { configurationId: "free", revision: 1, mode: "free" },
});
const carries = (call, secret) => call.authorization === "Bearer " + secret || call.url.includes(secret) || JSON.stringify(call.body ?? null).includes(secret);
const carriesTo = (calls, origin, secret) => calls.filter(call => new URL(call.url).origin === origin && carries(call, secret));

function pendingControl({ flowId, verifier, siteId, connectionId, expiresAt, interval, nextPollAt }) {
  return {
    flowId, expiresAt, interval, nextPollAt,
    uri: `${HOSTED}/account/connect?connection_id=${encodeURIComponent(connectionId)}`,
    receipt: {
      version: 2, site_id: siteId, connection_id: connectionId, challenge: ["challenge", "v080"].join("-"),
      client_id: "dinkus-commerce-emdash", service: "commerce", site_origin: SITE,
      callback_uri: `${SITE}/_emdash/admin/plugins/${STANDARD}/settings`, code_challenge: challengeFor(verifier), expires_at: expiresAt,
    },
  };
}

function openFile(file, pluginId, listing) {
  const sqlite = new BetterSqlite3(file);
  sqlite.exec("CREATE TABLE IF NOT EXISTS options (name TEXT PRIMARY KEY, value TEXT NOT NULL, revision TEXT NOT NULL);");
  const db = new Kysely({ dialect: new SqliteDialect({ database: sqlite }) });
  const options = new OptionsRepository(db);
  const settings = createSettingsAccess(options, pluginId, listing.admin.settingsSchema);
  const kv = createKVAccess(options, pluginId, settings);
  return { sqlite, db, settings, kv, file, pluginId };
}

function bind(store, routes) {
  const calls = [];
  const fetch = async (url, init = {}) => {
    const headers = init.headers instanceof Headers ? Object.fromEntries(init.headers.entries()) : { ...(init.headers ?? {}) };
    const call = { url: String(url), method: init.method ?? "GET", authorization: headers.authorization, body: typeof init.body === "string" && init.body ? JSON.parse(init.body) : undefined };
    calls.push(call);
    const answer = routes[new URL(call.url).origin + new URL(call.url).pathname];
    if (!answer) throw new Error("unexpected " + new URL(call.url).origin + new URL(call.url).pathname);
    return typeof answer === "function" ? answer(call) : answer;
  };
  store.calls = calls;
  store.ctx = {
    plugin: { id: store.pluginId }, site: { url: SITE }, settings: store.settings, kv: store.kv, http: { fetch },
    log: { warn() {}, error() {}, info() {}, debug() {} },
  };
  return store;
}

async function withStore(pluginId, listing, routes, run) {
  const directory = await mkdtemp(join(tmpdir(), "commerce-v080-"));
  let store = openFile(join(directory, "store.sqlite"), pluginId, listing);
  const tools = {
    reopen: async () => {
      await store.db.destroy();
      store = bind(openFile(store.file, pluginId, listing), routes);
      return store;
    },
    rows: () => store.sqlite.prepare("select name, value, revision from options order by name").all(),
  };
  try { return await run(store, tools); }
  finally { await store.db.destroy().catch(() => {}); await rm(directory, { recursive: true, force: true }); }
}

const press = (store, action, values) => plugin.routes.admin.handler({
  ui: { surface: "admin-page" }, user: { id: "owner", role: 50 },
  input: { type: "block_action", action_id: action, ...(values ? { values } : {}) },
  request: { url: `${SITE}/_emdash/admin/plugins/${store.pluginId}/settings`, method: "POST", headers: {} },
}, store.ctx);

async function prove(store, connectionId) {
  const response = await plugin.routes["store-proof"].handler({
    input: { connection_id: connectionId },
    request: { url: `${SITE}/_emdash/api/plugins/${store.pluginId}/store-proof?connection_id=${encodeURIComponent(connectionId)}`, method: "GET", headers: {} },
  }, store.ctx);
  return { status: response.status, body: JSON.parse(response.body.value) };
}

const json = (value, status = 200) => () => Response.json(value, { status });
const text = value => () => new Response(value);
const passes = () => json({ access_token: PASS });
const hostedSettings = siteId => text(checkoutText(siteId));

test("v0.8.0 settled standard connection loads, keeps its key and checkout settings, and trades passes without reconnecting", async () => {
  const siteId = ["site", "settled"].join("_"), storeKeyText = key("s"), checkout = checkoutText(siteId);
  const connection = JSON.stringify({ siteId, storeKey: storeKeyText });
  const routes = {
    [HOSTED + "/api/store-passes"]: passes(),
    [HOSTED + "/api/commerce-settings"]: hostedSettings(siteId),
    [HOSTED + "/api/store-connection"]: json({ business: "Example Goods", plugins: ["commerce", "payments"] }),
  };
  await withStore(STANDARD, standardListing, routes, async (store, tools) => {
    await store.settings.set("connection", connection);
    await store.settings.set("installedCheckout", checkout);
    const live = await tools.reopen();
    const snapshot = tools.rows();
    const raw = snapshot.find(row => row.name.endsWith(":settings:connection")).value;
    const envelope = JSON.parse(raw);
    assert.equal(envelope.$emdash, "plugin-setting");
    assert.equal(envelope.v, 1);
    assert.equal(raw.includes(storeKeyText), false, "the store key is only inside the encrypted connection setting");
    assert.equal(snapshot.find(row => row.name.endsWith(":settings:installedCheckout")).value.includes(storeKeyText), false);
    assert.equal(await live.settings.get("connection"), connection);
    assert.equal(await live.settings.get("installedCheckout"), checkout);

    const found = await storeKey(live.ctx);
    assert.equal(found.siteId, siteId);
    assert.equal(found.key, storeKeyText);
    assert.equal(found.signInOrigin, undefined);
    assert.equal(typeof found.revision, "string");
    assert.deepEqual(await connectState(live.ctx), { state: "connected", siteId, key: storeKeyText });
    assert.equal(live.calls.length, 0, "loading a settled connection does not reconnect");

    const page = await press(live, "connect.refresh");
    assert.equal(page.toast.message, "Checkout settings are up to date");
    assert.deepEqual(await connectedTo(live.ctx, found), { business: "Example Goods", plugins: ["commerce", "payments"] });
    const config = JSON.parse(checkout);
    try { await tradeStoreKey(found.key, config, live.ctx.http.fetch, "payments:checkout", config.audience); }
    catch { /* pass admission stops before a non-credential is used; the request URL is the proof */ }

    assert.deepEqual(live.calls.map(call => [new URL(call.url).origin, new URL(call.url).pathname, call.body?.scope]), [
      [HOSTED, "/api/store-passes", "commerce:settings"],
      [HOSTED, "/api/commerce-settings", undefined],
      [HOSTED, "/api/store-passes", "store:connection"],
      [HOSTED, "/api/store-connection", undefined],
      [HOSTED, "/api/store-passes", "payments:checkout"],
    ]);
    assert.ok(live.calls.filter(call => call.body?.scope).every(call => call.authorization === "Bearer " + storeKeyText && call.body.site_id === siteId && call.body.audience === (call.body.scope === "payments:checkout" ? config.audience : "dinkuskit")));
    assert.ok(live.calls.filter(call => !call.body?.scope).every(call => call.authorization === "Bearer " + PASS));
    assert.equal(live.calls.some(call => call.url.includes("/api/store-connections")), false);
    assert.equal(await live.settings.get("connection"), connection);
    assert.equal(await live.settings.get("installedCheckout"), checkout);
    assert.deepEqual(tools.rows(), snapshot, "settled rows are not rewritten");
    console.log(`v080_settled connection_retained=1 checkout_retained=1 reconnect_calls=0 hosted_key_trades=${live.calls.filter(call => call.authorization === "Bearer " + storeKeyText).length} foreign_key_trades=${live.calls.filter(call => new URL(call.url).origin !== HOSTED).length}`);
  });
});

test("v0.8.0 pending standard connect completes and cancels without corrupting the saved documents", async () => {
  const issued = key("n"), kept = key("c");
  const open = { flowId: ["flow", "pending"].join("-"), verifier: ["verifier", "pending"].join("-"), siteId: ["site", "pending"].join("_"), connectionId: ["conn", "pending"].join("_") };
  const waiting = { flowId: ["flow", "cancel"].join("-"), verifier: ["verifier", "cancel"].join("-"), siteId: ["site", "cancel"].join("_"), connectionId: ["conn", "cancel"].join("_") };
  const now = Date.now();
  const openControl = pendingControl({ ...open, expiresAt: now + 300_000, interval: 5, nextPollAt: now + 60_000 });
  const waitingControl = pendingControl({ ...waiting, expiresAt: now + 300_000, interval: 5, nextPollAt: now + 60_000 });
  const openConnection = JSON.stringify({ flow: { id: open.flowId, verifier: open.verifier } });
  const waitingConnection = JSON.stringify({ siteId: waiting.siteId, storeKey: kept, flow: { id: waiting.flowId, verifier: waiting.verifier } });
  const waitingCheckout = checkoutText(waiting.siteId);
  assert.equal(openConnection.includes("signInOrigin"), false);
  assert.equal(waitingConnection.includes("signInOrigin"), false);
  assert.equal(Object.hasOwn(openControl, "signInOrigin"), false);

  await withStore(STANDARD, standardListing, {
    [HOSTED + "/api/store-connections/token"]: call => {
      assert.equal(call.authorization, undefined);
      assert.equal(call.body.code_verifier, open.verifier);
      assert.equal(call.body.connection_id, open.connectionId);
      return Response.json({ store_key: issued, site_id: open.siteId });
    },
    [HOSTED + "/api/store-passes"]: passes(),
    [HOSTED + "/api/commerce-settings"]: hostedSettings(open.siteId),
  }, async (store, tools) => {
    await store.settings.set("connection", openConnection);
    await store.kv.set("state:connect:" + open.flowId, openControl);
    const live = await tools.reopen();
    const proof = await prove(live, open.connectionId);
    assert.equal(proof.status, 200);
    assert.deepEqual(proof.body, openControl.receipt);
    assert.equal(Object.hasOwn(proof.body, "signInOrigin"), false);
    const page = await press(live, "connect.check");
    assert.equal(page.toast.message, "Checkout settings are up to date");
    const finished = JSON.stringify({ siteId: open.siteId, storeKey: issued });
    assert.equal(await live.settings.get("connection"), finished);
    assert.equal(finished.includes("signInOrigin"), false);
    assert.equal(await live.settings.get("installedCheckout"), checkoutText(open.siteId));
    assert.equal(await live.kv.get("state:connect:" + open.flowId), null);
    assert.equal((await prove(live, open.connectionId)).status, 404);
    assert.equal(live.calls[0].url, HOSTED + "/api/store-connections/token");
    assert.ok(live.calls.slice(1).every(call => call.url.startsWith(HOSTED + "/api/")));
    assert.equal(carriesTo(live.calls, HOSTED, open.verifier).length, 1, "the pre-upgrade verifier is posted once, to the hosted token route");
    assert.equal(carriesTo(live.calls, HOSTED, issued).filter(call => new URL(call.url).pathname === "/api/store-passes").length, 1);
    console.log("v080_pending_complete connection_shape=siteId+storeKey sign_in_origin=0 kv_cleared=1");
  });

  await withStore(STANDARD, standardListing, {}, async (store, tools) => {
    await store.settings.set("connection", waitingConnection);
    await store.settings.set("installedCheckout", waitingCheckout);
    await store.kv.set("state:connect:" + waiting.flowId, waitingControl);
    const live = await tools.reopen();
    const snapshotCheckout = await live.settings.get("installedCheckout");
    assert.equal((await prove(live, waiting.connectionId)).status, 200);
    const page = await press(live, "connect.cancel");
    assert.equal(page.toast, undefined);
    assert.equal(await live.settings.get("connection"), JSON.stringify({ siteId: waiting.siteId, storeKey: kept }));
    assert.equal(await live.settings.get("installedCheckout"), snapshotCheckout);
    assert.equal(await live.kv.get("state:connect:" + waiting.flowId), null);
    assert.equal((await prove(live, waiting.connectionId)).status, 404);
    assert.deepEqual(await connectState(live.ctx), { state: "connected", siteId: waiting.siteId, key: kept });
    assert.equal(live.calls.length, 0, "cancel does not call the hosted service and does not reconnect");
    console.log("v080_pending_cancel key_retained=1 checkout_retained=1 kv_cleared=1 calls=0");
  });
});

test("standard listing rejects a custom origin tampered into storage or passed as input", async () => {
  const evil = "https://" + ["evil", "example", "test"].join(".");
  const siteId = ["site", "tamper"].join("_"), storeKeyText = key("t"), checkout = checkoutText(siteId);
  const routes = {
    [HOSTED + "/api/store-passes"]: passes(),
    [HOSTED + "/api/commerce-settings"]: hostedSettings(siteId),
    [HOSTED + "/api/store-connections"]: () => Response.json({
      protocol_version: 2, site_id: siteId, connection_id: ["conn", "input"].join("_"), challenge: ["challenge", "input"].join("-"),
      expires_at: Date.now() + 300_000, interval: 5,
      verification_uri: `${HOSTED}/account/connect?connection_id=${encodeURIComponent(["conn", "input"].join("_"))}`,
    }),
    [HOSTED + "/api/store-connections/token"]: () => Response.json({ error: "authorization_pending" }, { status: 400 }),
  };
  await withStore(STANDARD, standardListing, routes, async (store, tools) => {
    await store.settings.set("connection", JSON.stringify({ siteId, storeKey: storeKeyText, signInOrigin: evil }));
    await store.settings.set("installedCheckout", checkout);
    const live = await tools.reopen();
    const found = await storeKey(live.ctx);
    assert.equal(found.key, storeKeyText);
    assert.equal(found.signInOrigin, undefined);
    await press(live, "connect.refresh");
    assert.ok(live.calls.length >= 1);
    assert.ok(live.calls.every(call => new URL(call.url).origin === HOSTED));
    assert.equal(carriesTo(live.calls, evil, storeKeyText).length, 0);
    assert.equal(await live.settings.get("installedCheckout"), checkout);
    console.log(`v080_tampered_storage hosted_calls=${live.calls.length} evil_key_sends=0`);
  });

  await withStore(STANDARD, standardListing, routes, async (store, tools) => {
    const live = await tools.reopen();
    const refused = await startConnect(live.ctx, evil);
    assert.equal(refused.state, "disconnected");
    assert.equal(live.calls.length, 0);
    assert.equal(await live.settings.get("connection"), null);
    await press(live, "connect", { signInOrigin: evil });
    assert.ok(live.calls.every(call => new URL(call.url).origin === HOSTED));
    const saved = JSON.parse(await live.settings.get("connection"));
    assert.equal(saved.signInOrigin, undefined);
    assert.equal(JSON.stringify(saved).includes(evil), false);
    const control = await live.kv.get("state:connect:" + saved.flow.id);
    assert.equal(control.signInOrigin, HOSTED);
    console.log("v080_tampered_input custom_origin_calls=0 saved_sign_in_origin=0");
  });

  const flowId = ["flow", "tamper"].join("-"), verifier = ["verifier", "tamper"].join("-"), connectionId = ["conn", "tamper"].join("_");
  const seeded = pendingControl({ flowId, verifier, siteId, connectionId, expiresAt: Date.now() + 300_000, interval: 5, nextPollAt: Date.now() + 60_000 });
  await withStore(STANDARD, standardListing, routes, async (store, tools) => {
    const connection = JSON.stringify({ siteId, storeKey: storeKeyText, flow: { id: flowId, verifier } });
    await store.settings.set("connection", connection);
    await store.kv.set("state:connect:" + flowId, { ...seeded, signInOrigin: evil });
    const live = await tools.reopen();
    await press(live, "connect.check");
    assert.equal(live.calls[0].url, HOSTED + "/api/store-connections/token");
    assert.ok(live.calls.every(call => new URL(call.url).origin === HOSTED));
    assert.equal(carriesTo(live.calls, evil, storeKeyText).length, 0);
    assert.equal(await live.settings.get("connection"), connection);
    console.log("v080_tampered_receipt poll_origin=hosted evil_key_sends=0 connection_rewritten=0");
  });
});

test("self-hosted reconnect keeps the active key off the proposed origin and leaves v0.8.0 standard rows unchanged", async () => {
  const originA = "https://" + ["sign-in-a", "example", "test"].join(".");
  const originB = "https://" + ["sign-in-b", "example", "test"].join(".");
  const keyA = key("a"), keyB = key("b"), siteId = ["site", "self"].join("_"), connectionId = ["conn", "self"].join("_");
  const legacyKey = key("s"), legacySite = ["site", "settled"].join("_");
  const legacyConnection = JSON.stringify({ siteId: legacySite, storeKey: legacyKey });
  const active = JSON.stringify({ siteId, storeKey: keyA, signInOrigin: originA });
  const checkout = checkoutText(siteId);
  const started = () => Response.json({
    protocol_version: 2, site_id: siteId, connection_id: connectionId, challenge: ["challenge", "self"].join("-"),
    expires_at: Date.now() + 300_000, interval: 5,
    verification_uri: `${originB}/account/connect?connection_id=${encodeURIComponent(connectionId)}`,
  });
  const routesFor = token => ({
    [originA + "/api/store-passes"]: passes(),
    [originA + "/api/commerce-settings"]: text(checkout),
    [originB + "/api/store-connections"]: started,
    [originB + "/api/store-connections/token"]: token,
    [originB + "/api/store-passes"]: passes(),
    [originB + "/api/commerce-settings"]: text(checkout),
  });
  const pendingToken = () => Response.json({ error: "authorization_pending" }, { status: 400 });

  await withStore(STANDARD, standardListing, {}, async (settled, settledTools) => {
    await settled.settings.set("connection", legacyConnection);
    await settled.settings.set("installedCheckout", checkoutText(legacySite));
    await settledTools.reopen();
    const settledRows = settledTools.rows();
    await withStore(STANDARD, standardListing, {}, async (pending, pendingTools) => {
      const flowId = ["flow", "held"].join("-"), verifier = ["verifier", "held"].join("-");
      const held = pendingControl({ flowId, verifier, siteId: legacySite, connectionId: ["conn", "held"].join("_"), expiresAt: Date.now() + 300_000, interval: 5, nextPollAt: Date.now() + 60_000 });
      await pending.settings.set("connection", JSON.stringify({ siteId: legacySite, storeKey: legacyKey, flow: { id: flowId, verifier } }));
      await pending.kv.set("state:connect:" + flowId, held);
      await pendingTools.reopen();
      const pendingRows = pendingTools.rows();

      await withStore(SELF, selfListing, {}, async (copy, tools) => {
        await copy.settings.set("connection", legacyConnection);
        await copy.settings.set("installedCheckout", checkoutText(legacySite));
        const live = await tools.reopen();
        assert.equal(await storeKey(live.ctx), null, "a pre-upgrade standard document has no pinned origin, so the self-hosted listing does not take its key");
        await connectState(live.ctx);
        await press(live, "connect.refresh");
        assert.equal(live.calls.length, 0);
        assert.equal(await live.settings.get("connection"), legacyConnection);
        assert.equal(await live.settings.get("installedCheckout"), checkoutText(legacySite));
        console.log("v080_self_hosted_reads_standard_document calls=0 connection_rewritten=0");
      });

      const run = async (name, token, finish) => {
        await withStore(SELF, selfListing, routesFor(token), async (store, tools) => {
          await store.settings.set("connection", active);
          await store.settings.set("installedCheckout", checkout);
          const live = await tools.reopen();
          await press(live, "connect", { signInOrigin: originB });
          const waiting = JSON.parse(await live.settings.get("connection"));
          assert.equal(typeof waiting.flow?.id, "string");
          assert.deepEqual([waiting.siteId, waiting.storeKey, waiting.signInOrigin], [siteId, keyA, originA]);
          assert.equal((await live.kv.get("state:connect:" + waiting.flow.id)).signInOrigin, originB);
          await finish(live, waiting);
          assert.equal(carriesTo(live.calls, originB, keyA).length, 0, name);
          assert.equal(carriesTo(live.calls, originA, keyB).length, 0, name);
          console.log(`self_hosted_${name} KEY_A->ORIGIN_B=${carriesTo(live.calls, originB, keyA).length} KEY_B->ORIGIN_A=${carriesTo(live.calls, originA, keyB).length}`);
        });
      };
      await run("pending", pendingToken, async live => {
        await press(live, "connect.check");
        assert.equal(await refreshCheckoutSettings(live.ctx), null);
        const saved = JSON.parse(await live.settings.get("connection"));
        assert.deepEqual([saved.siteId, saved.storeKey, saved.signInOrigin], [siteId, keyA, originA]);
        assert.ok(carriesTo(live.calls, originA, keyA).length >= 1);
        assert.ok(live.calls.filter(call => call.url.startsWith(originB + "/")).every(call => !call.authorization));
      });
      await run("cancelled", pendingToken, async live => {
        await press(live, "connect.cancel");
        assert.equal(await live.settings.get("connection"), active);
        assert.equal((await live.sqlite.prepare("select count(*) as n from options where name like '%state:connect:%'").get()).n, 0);
      });
      await run("denied", () => Response.json({ error: "access_denied" }, { status: 400 }), async live => {
        await press(live, "connect.check");
        assert.equal(await live.settings.get("connection"), active);
      });
      await run("expired", pendingToken, async (live, waiting) => {
        const control = await live.kv.get("state:connect:" + waiting.flow.id);
        control.expiresAt = Date.now() - 1;
        await live.kv.set("state:connect:" + waiting.flow.id, control);
        await press(live, "connect.check");
        assert.equal(await live.settings.get("connection"), active);
      });
      await run("approved", () => Response.json({ store_key: keyB, site_id: siteId }), async live => {
        const page = await press(live, "connect.check");
        assert.equal(page.toast.message, "Checkout settings are up to date");
        assert.equal(await live.settings.get("connection"), JSON.stringify({ siteId, storeKey: keyB, signInOrigin: originB }));
        assert.ok(carriesTo(live.calls, originB, keyB).length >= 1);
      });

      assert.deepEqual(settledTools.rows(), settledRows, "pre-upgrade settled standard rows stay byte for byte");
      assert.deepEqual(pendingTools.rows(), pendingRows, "pre-upgrade pending standard rows stay byte for byte");
      console.log("v080_standard_rows_after_self_hosted settled_unchanged=1 pending_unchanged=1");
    });
  });
});
