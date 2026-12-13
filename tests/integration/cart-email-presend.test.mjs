// The built Registry bundle, in a workerd isolate behind a real EmDash runtime: a queued cart reminder is not
// delivered once the cart is paid or empty, the stop list still wins, and an order confirmation still goes out.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createDialect } from "emdash/db/sqlite";
import { sql } from "kysely";

registerHooks({
  resolve: (specifier, context, next) => specifier.startsWith("virtual:emdash/") ? { url: "data:text/javascript,export const devServer = false; export default undefined;", shortCircuit: true } : next(specifier, context),
  load(url, context, next) {
    const loaded = next(url, context);
    if (!url.includes("/node_modules/emdash/dist/") || !loaded.source) return loaded;
    return { ...loaded, source: String(loaded.source).replaceAll("import.meta.env", "({ DEV: false, PROD: true })") };
  },
});
const { EmDashRuntime } = await import("emdash/internal/plugin-test-runtime");
const { PluginStorageRepository, definePlugin } = await import("emdash");
import descriptor from "../../dist/sandbox/index.mjs";
const { createSandboxRunner } = await import("@emdash-cms/sandbox-workerd/sandbox");
const code = readFileSync(new URL("../../dist/sandbox/plugin.mjs", import.meta.url), "utf8");

const future = () => String(Math.floor(Date.now() / 1000) + 86_400);
const linkFor = (id) => `https://shop.test/cart/c/${id}?key=k1`;
const cartEmail = (id, to) => {
  const link = linkFor(id);
  return {
    to, subject: "You left something in your cart",
    text: `Back to your cart: ${link}\nStop these emails: ${link}&stop=1`,
    html: `<a href="${link}">Back to your cart</a> <a href="${link}&amp;stop=1">Stop these emails</a>`,
  };
};
const orderEmail = { to: "ana@buyer.test", subject: "Order #1041 confirmed", text: "View your order: https://shop.test/track-order", html: "<p>Thanks</p>" };

test("a queued cart reminder is skipped after payment or an empty cart, and an order confirmation still sends", async () => {
  const dir = mkdtempSync(join(tmpdir(), "commerce-cart-presend-"));
  const url = `file:${join(dir, "store.db")}`;
  const delivered = [];
  const sender = definePlugin({ id: "test-sender", version: "0.0.0", capabilities: ["hooks.email-transport:register"],
    hooks: { "email:deliver": { exclusive: true, handler: async ({ message }) => { delivered.push(message); } } } });
  const runtime = await EmDashRuntime.create({
    config: { siteUrl: "https://shop.test", database: { entrypoint: `commerce-presend-${crypto.randomUUID()}`, type: "sqlite", config: { url } } },
    plugins: [sender], createSandboxRunner, sandboxEnabled: true, sandboxedPluginEntries: [{ ...descriptor, code }],
    createDialect: () => createDialect({ url }), createStorage: null, createScheduler: null,
  });
  try {
    await runtime.ensureStorageIndexesSynced();
    const caps = new PluginStorageRepository(runtime.db, "dinkus-commerce", "checkout_guest_capabilities", []);
    const carts = new PluginStorageRepository(runtime.db, "dinkus-commerce", "checkout_carts", []);
    const stops = new PluginStorageRepository(runtime.db, "dinkus-commerce", "cart_email_stops", []);
    const send = (message) => runtime.email.send(message, "dinkus-email");
    // The door takes the recipient and the letter, not the subject the sender keeps.
    const letter = ({ to, text, html }) => ({ to, text, ...(html === undefined ? {} : { html }) });
    const ask = (body, user) => runtime.handlePluginApiRoute("dinkus-commerce", "POST", "checkout/cart-email",
      new Request("https://shop.test/", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(letter(body)) }), user);
    const keep = async (id, record) => {
      const expires = future();
      await caps.put(id, { recordKind: "guest-checkout-capability", capabilityId: id, cartId: `cart-${id}`, verifier: "v", siteBinding: "https://shop.test", createdAt: new Date().toISOString(), expiresAt: expires });
      await carts.put(`cart-${id}`, { cartExpires: expires, ...record });
    };
    const released = { attempts: [{ phase: "released", attemptId: "a1" }], cart: { lines: [{ catalogItemId: "hat", quantity: 1 }] } };
    await keep("cap_open", released);
    await keep("cap_paid", { attempts: [{ phase: "paid", attemptId: "a1" }], cart: { lines: [{ catalogItemId: "hat", quantity: 1 }] } });
    await keep("cap_empty", { attempts: [{ phase: "released", attemptId: "a1" }], cart: { lines: [] } });
    await keep("cap_bad", released);

    assert.deepEqual(runtime.getPluginRouteMeta("dinkus-commerce", "checkout/cart-email"), { public: false, permission: "plugins:manage", methods: ["POST"] });
    const signedIn = await ask(cartEmail("cap_open", "ana@buyer.test"), { id: "admin", email: "admin@shop.test", name: "Admin", role: 50, createdAt: new Date() });
    assert.equal(signedIn.success, false);
    assert.match(`${signedIn.error.code} ${signedIn.error.message}`, /STORE_ONLY/);
    const bad = await ask({ to: "ana@buyer.test" });
    assert.match(`${bad.error.code} ${bad.error.message}`, /BAD_CART_EMAIL/);

    const open = await ask(cartEmail("cap_open", "ana@buyer.test"));
    assert.deepEqual(open.data, { send: true });
    await send(cartEmail("cap_open", "ana@buyer.test"));
    assert.equal(delivered.length, 1, "a nonempty unpaid cart sends once");

    const paid = await ask(cartEmail("cap_paid", "ana@buyer.test"));
    assert.deepEqual(paid.data, { send: false, terminal: true, code: "CART_EMAIL_FINISHED" });
    const paidSend = await send(cartEmail("cap_paid", "ana@buyer.test")).then(() => null, (error) => error);
    assert.match(String(paidSend?.message), /CART_EMAIL_FINISHED: /);
    await send(cartEmail("cap_paid", "ana@buyer.test")).then(() => null, () => {});
    assert.equal(delivered.length, 1, "paying after the reminder was queued sends nothing");

    const empty = await ask(cartEmail("cap_empty", "ana@buyer.test"));
    assert.deepEqual(empty.data, { send: false, terminal: true, code: "CART_EMAIL_FINISHED" });
    const emptySend = await send(cartEmail("cap_empty", "bo@buyer.test")).then(() => null, (error) => error);
    assert.match(String(emptySend?.message), /CART_EMAIL_FINISHED: /);
    assert.equal(delivered.length, 1, "an emptied cart sends nothing");

    await stops.put(await sha256("ana@buyer.test"), { at: "1" });
    const stopped = await ask(cartEmail("cap_open", " Ana@Buyer.test "));
    assert.deepEqual(stopped.data, { send: false, terminal: true, code: "CART_EMAIL_STOPPED" });
    const stoppedSend = await send(cartEmail("cap_open", " Ana@Buyer.test ")).then(() => null, (error) => error);
    assert.match(String(stoppedSend?.message), /CART_EMAIL_STOPPED: /);
    assert.equal(delivered.length, 1, "the stop link still skips");

    // Expression indexes call json_extract, which refuses a broken document, so they go before the cart is marked unreadable.
    const indexes = await sql`SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = '_plugin_storage'`.execute(runtime.db);
    for (const row of indexes.rows) {
      const name = String(row.name);
      if (name.startsWith("sqlite_")) continue;
      await sql`DROP INDEX IF EXISTS ${sql.ref(name)}`.execute(runtime.db);
    }
    await runtime.db.updateTable("_plugin_storage").set({ data: "{" }).where("plugin_id", "=", "dinkus-commerce").where("collection", "=", "checkout_carts").where("id", "=", "cart-cap_bad").execute();
    const unread = await ask(cartEmail("cap_bad", "cy@buyer.test"));
    assert.equal(unread.success, false);
    assert.match(`${unread.error.code} ${unread.error.message}`, /CART_EMAIL_UNREAD/);
    const unreadSend = await send(cartEmail("cap_bad", "cy@buyer.test")).then(() => null, (error) => error);
    assert.match(String(unreadSend?.message), /CART_EMAIL_UNREAD: /);
    assert.equal(delivered.length, 1, "an unreadable cart sends nothing");

    const textOnlyPaid = { to: "bo@buyer.test", subject: "You left something in your cart", text: `Stop these emails: ${linkFor("cap_paid")}&stop=1` };
    assert.deepEqual((await ask(textOnlyPaid)).data, { send: false, terminal: true, code: "CART_EMAIL_FINISHED" });
    const textOnlyPaidSend = await send(textOnlyPaid).then(() => null, (error) => error);
    assert.match(String(textOnlyPaidSend?.message), /CART_EMAIL_FINISHED: /);
    const textOnlyStopped = { to: "ana@buyer.test", subject: "You left something in your cart", text: `Stop these emails: ${linkFor("cap_open")}&stop=1` };
    assert.deepEqual((await ask(textOnlyStopped)).data, { send: false, terminal: true, code: "CART_EMAIL_STOPPED" });

    const foreignOrderEmail = { ...orderEmail, text: "Partner store link: https://other-store.example/cart/c/missing?key=k1&stop=1" };
    assert.deepEqual((await ask(foreignOrderEmail)).data, { send: true });
    await send(foreignOrderEmail);

    const confirmation = await ask(orderEmail);
    assert.deepEqual(confirmation.data, { send: true });
    await send(orderEmail);
    assert.deepEqual(delivered.map((message) => message.subject), ["You left something in your cart", "Order #1041 confirmed", "Order #1041 confirmed"]);
  } finally {
    await runtime.getSandboxRunner()?.terminateAll();
    try { await runtime.db.destroy(); } catch { /* already closed */ }
    rmSync(dir, { recursive: true, force: true });
  }
});

const sha256 = async (text) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)))].map((b) => b.toString(16).padStart(2, "0")).join("");
