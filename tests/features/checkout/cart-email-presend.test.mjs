import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  CHECKOUT_COLLECTION,
  CHECKOUT_GUEST_CAPABILITY_COLLECTION,
  GUEST_CAPABILITY_HEADER,
  cartGuestCheckout,
  prepareGuestCheckout,
  startGuestCheckout,
} from "../../../dist/features/checkout/index.js";
import { checkCartEmail, refuseStoppedCartEmail, remindCarts } from "../../../dist/features/checkout/remind.js";
import { courierOutbox } from "../../../dist/features/orders/index.js";
import {
  TRUSTED_SITE,
  initializeGuestCheckoutDatabase,
  openGuestCollections,
  seedGuestCatalog,
  syntheticCheckoutHost,
} from "./guest-dispatch.mjs";

// A cart noted as left can be paid or emptied before Store emails sends cart.left.
// Commerce must refuse that reminder at send time (commerce-abandoned-cart-email-20261122).
const HOURS = 3600;
const contact = { email: "Cart-Shopper@Example.test", billing: { name: "Bill Payer", line1: "9 Billing Way", city: "Billtown", postalCode: "00009", country: "US" } };
const NOW = 1000 + 11 * HOURS + 10;

async function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), "cart-email-presend-"));
  const path = join(dir, "commerce.sqlite");
  initializeGuestCheckoutDatabase(path);
  const opened = openGuestCollections(path);
  t.after(async () => { await opened.db.destroy(); rmSync(dir, { recursive: true, force: true }); });
  await seedGuestCatalog(opened.storage);
  const synth = syntheticCheckoutHost({ managed: false });
  const runtime = {
    carts: opened.storage[CHECKOUT_COLLECTION],
    capabilities: opened.storage[CHECKOUT_GUEST_CAPABILITY_COLLECTION],
    catalog: {
      catalog: opened.storage.catalogItems,
      prices: opened.storage.catalogPrices,
      backorderPolicies: opened.storage.catalogBackorderPolicies,
      configurations: opened.storage.storeInventoryConfigurations,
      settings: opened.storage.storefrontAvailabilitySettings,
      listing: opened.storage.storefrontOutOfStockListing,
      manualAvailability: opened.storage.catalogManualAvailability,
    },
    constructorSiteUrl: TRUSTED_SITE,
    host: synth.host,
  };
  const stops = opened.storage.cart_email_stops;
  const ctx = {
    storage: {
      checkout_carts: opened.storage[CHECKOUT_COLLECTION],
      checkout_guest_capabilities: opened.storage[CHECKOUT_GUEST_CAPABILITY_COLLECTION],
      storefront_out_of_stock_listing: opened.storage.storefrontOutOfStockListing,
      cart_email_stops: stops,
    },
    site: { url: TRUSTED_SITE, name: "Test Shop" },
  };
  async function abandoned() {
    const prepared = await prepareGuestCheckout(runtime);
    const headers = { [GUEST_CAPABILITY_HEADER]: prepared.capability.capability };
    await cartGuestCheckout(runtime, { version: null, lines: [{ catalogItemId: "hat", quantity: 1 }] }, headers);
    synth.setPayment("open");
    const started = await startGuestCheckout(runtime, { contact, news: true }, headers);
    assert.equal(started.ok, true, JSON.stringify(started));
    synth.setPayment("expired-unpaid");
    const released = await cartGuestCheckout(runtime, {}, headers);
    assert.equal(released.ok, true, JSON.stringify(released));
    return { headers, cartId: (await runtime.capabilities.get(prepared.capabilityId)).cartId };
  }
  const sweep = () => remindCarts(ctx, 1000 + 11 * HOURS);
  return { runtime, synth, ctx, stops, abandoned, sweep, carts: opened.storage[CHECKOUT_COLLECTION] };
}

function linkKey(link) {
  const match = /\/cart\/c\/([^?\s]+)\?key=([0-9a-f]+)$/.exec(link);
  assert.ok(match, link);
  return `${match[1]}.${match[2]}`;
}

function cartEmail(link, to = contact.email) {
  return {
    to,
    subject: "You left something in your cart",
    text: `Back to your cart: ${link}\nStop these emails: ${link}&stop=1`,
    html: `<a href="${link}">Back to your cart</a> <a href="${link}&amp;stop=1">Stop these emails</a>`,
  };
}

const orderEmail = {
  to: contact.email,
  subject: "Order #1041 confirmed",
  text: "View your order: https://shop.test/track-order",
  html: "<p>Thanks</p>",
};

async function left(t) {
  const f = await setup(t);
  const shopper = await f.abandoned();
  await f.sweep();
  const [news] = (await courierOutbox({ input: { courier: 1, op: "since", topic: "cart.left", after: null, limit: 10 } }, f.ctx)).items;
  assert.equal(news.id, `${shopper.cartId}:left`);
  const delivered = [];
  async function send(message, context = f.ctx) {
    const allowed = await refuseStoppedCartEmail({ message, source: "dinkus-email" }, context, NOW);
    delivered.push(allowed);
    return allowed;
  }
  return { ...f, ...shopper, news, delivered, send };
}

test("a nonempty unpaid cart noted as left is still eligible at send time", async (t) => {
  const f = await left(t);
  const allowed = await f.send(cartEmail(f.news.data.link));
  assert.equal(allowed.subject, "You left something in your cart");
  assert.equal(f.delivered.length, 1);
});

test("a cart paid after cart.left is a terminal skip and sends nothing", async (t) => {
  const f = await left(t);
  const stored = await f.carts.getVersioned(f.cartId);
  const record = structuredClone(stored.value);
  record.attempts.at(-1).phase = "paid";
  assert.equal((await f.carts.compareAndSet(f.cartId, stored.revision, record)).applied, true);
  const refused = await f.send(cartEmail(f.news.data.link)).then(() => null, (error) => error);
  assert.match(String(refused?.message), /^CART_EMAIL_FINISHED: /);
  assert.equal(f.delivered.length, 0);
  const again = await f.send(cartEmail(f.news.data.link)).then(() => null, (error) => error);
  assert.match(String(again?.message), /^CART_EMAIL_FINISHED: /);
  assert.equal(f.delivered.length, 0);
});

test("removing the last item after cart.left is a terminal skip and sends nothing", async (t) => {
  const f = await left(t);
  const seen = await cartGuestCheckout(f.runtime, {}, f.headers);
  assert.equal(seen.cart.lines.length, 1);
  const emptied = await cartGuestCheckout(f.runtime, { version: seen.cart.version, lines: [] }, f.headers);
  assert.equal(emptied.ok, true, JSON.stringify(emptied));
  assert.equal(emptied.cart.lines.length, 0);
  const refused = await f.send(cartEmail(f.news.data.link)).then(() => null, (error) => error);
  assert.match(String(refused?.message), /^CART_EMAIL_FINISHED: /);
  assert.equal(f.delivered.length, 0);
});

test("the stop link still skips the reminder", async (t) => {
  const f = await left(t);
  const key = linkKey(f.news.data.link);
  const stopped = await cartGuestCheckout(f.runtime, { stop: true }, { [GUEST_CAPABILITY_HEADER]: key }, f.stops);
  assert.equal(stopped.ok, true, JSON.stringify(stopped));
  const refused = await f.send(cartEmail(f.news.data.link)).then(() => null, (error) => error);
  assert.match(String(refused?.message), /^CART_EMAIL_STOPPED: /);
  assert.equal(f.delivered.length, 0);
});

test("an order confirmation is sent even when cart storage cannot be read", async (t) => {
  const f = await left(t);
  const broken = {
    ...f.ctx,
    storage: {
      ...f.ctx.storage,
      checkout_carts: { async get() { throw Error("sqlite busy"); } },
      cart_email_stops: { async get() { throw Error("sqlite busy"); } },
    },
  };
  const allowed = await f.send(orderEmail, broken);
  assert.equal(allowed.subject, "Order #1041 confirmed");
  assert.equal(f.delivered.length, 1);
});

test("an unreadable stop list is not treated as permission to send", async (t) => {
  const f = await left(t);
  const broken = {
    ...f.ctx,
    storage: { ...f.ctx.storage, cart_email_stops: { async get() { throw Error("sqlite busy"); } } },
  };
  const refused = await f.send(cartEmail(f.news.data.link), broken).then(() => null, (error) => error);
  assert.match(String(refused?.message), /^CART_EMAIL_UNREAD: /);
  assert.equal(f.delivered.length, 0);
});

test("an unreadable cart is not sent, and a later read can still send it", async (t) => {
  const f = await left(t);
  const broken = {
    ...f.ctx,
    storage: { ...f.ctx.storage, checkout_carts: { async get() { throw Error("sqlite busy"); } } },
  };
  const refused = await f.send(cartEmail(f.news.data.link), broken).then(() => null, (error) => error);
  assert.match(String(refused?.message), /^CART_EMAIL_UNREAD: /);
  assert.equal(f.delivered.length, 0);
  const allowed = await f.send(cartEmail(f.news.data.link));
  assert.equal(allowed.to, contact.email);
  assert.equal(f.delivered.length, 1);
});

test("text-only reminder ending in &stop=1 with undefined html is gated by stop list and cart state", async (t) => {
  const f = await left(t);
  const textOnly = { to: contact.email, subject: "You left something in your cart", text: `Stop these emails: ${f.news.data.link}&stop=1` };
  assert.equal((await f.send(textOnly)).subject, "You left something in your cart");

  // Emptying the cart must refuse even when html is undefined and text ends right at &stop=1.
  const seen = await cartGuestCheckout(f.runtime, {}, f.headers);
  await cartGuestCheckout(f.runtime, { version: seen.cart.version, lines: [] }, f.headers);
  const finished = await f.send(textOnly).then(() => null, (error) => error);
  assert.match(String(finished?.message), /^CART_EMAIL_FINISHED: /);
  assert.deepEqual(await checkCartEmail({ input: { to: textOnly.to, text: textOnly.text } }, f.ctx), { send: false, terminal: true, code: "CART_EMAIL_FINISHED" });

  // Stopping must also refuse when html is undefined.
  await cartGuestCheckout(f.runtime, { stop: true }, { [GUEST_CAPABILITY_HEADER]: linkKey(f.news.data.link) }, f.stops);
  const stopped = await f.send(textOnly).then(() => null, (error) => error);
  assert.match(String(stopped?.message), /^CART_EMAIL_STOPPED: /);
  assert.deepEqual(await checkCartEmail({ input: { to: textOnly.to, text: textOnly.text } }, f.ctx), { send: false, terminal: true, code: "CART_EMAIL_STOPPED" });
  assert.equal(f.delivered.length, 1);
});

test("foreign-origin, apostrophe-containing, subpath, protocol-relative, and userinfo stop links do not suppress confirmations", async (t) => {
  const f = await left(t);
  const foreignUrls = [
    "https://other-store.example/cart/c/missing?key=x&stop=1",
    "https://other-store.example/x'/cart/c/missing?key=x&stop=1",
    "https://other-store.example/x:/cart/c/missing?key=x&stop=1",
    "ftp://other-store.example/x:/cart/c/missing?key=x&stop=1",
    "https://other-store.example/sub/cart/c/missing?key=x&stop=1",
    `${TRUSTED_SITE}/sub/cart/c/missing?key=x&stop=1`,
    `${TRUSTED_SITE}/cart/c/missing/receipt?key=x&stop=1`,
    "//other-store.example/cart/c/missing?key=x&stop=1",
    `http://user@${new URL(TRUSTED_SITE).host}/cart/c/missing?key=x&stop=1`,
  ];
  for (const url of foreignUrls) {
    const confirmation = { ...orderEmail, text: `Partner notice: ${url}`, html: `<a href="${url}">Partner</a>` };
    const allowed = await f.send(confirmation);
    assert.equal(allowed.subject, "Order #1041 confirmed", url);
  }
  for (const html of [
    '<a href="https://other-store.example/a /cart/c/missing?key=x&stop=1">Partner</a>',
    '<a href="https://other-store.example/\n/cart/c/missing?key=x&stop=1">Partner</a>',
    '<a href="https://other-store.example/\r\n/cart/c/missing?key=x&stop=1">Partner</a>',
    '<a href ="https://other-store.example/\r\n/cart/c/missing?key=x&stop=1">Partner</a>',
    '<a href = "https://other-store.example/\n/cart/c/missing?key=x&stop=1">Partner</a>',
    "<a href=https://other-store.example/x'/cart/c/missing?key=x&stop=1>Partner</a>",
    `<div data-cart="/cart/c/missing?stop=1" data-template.v1="href='/cart/c/missing?stop=1'" data-url="${TRUSTED_SITE}/cart/c/missing?key=x&stop=1" data-receipt="/cart/c/missing/receipt?stop=1">Meta</div>`,
    `<style>/* /cart/c/missing?stop=1 */ .a { content: "${TRUSTED_SITE}/cart/c/missing?key=x&stop=1"; }</style><p>Thanks</p>`,
    `<script>const u = "${TRUSTED_SITE}/cart/c/missing?key=x&stop=1";</script><p>Thanks</p>`,
  ]) {
    assert.equal((await f.send({ ...orderEmail, html })).subject, "Order #1041 confirmed", html);
  }
  assert.equal((await f.send({ ...orderEmail, text: "Partner: https://other-store.example/a,/cart/c/missing?key=x&stop=1" })).subject, "Order #1041 confirmed");

  // Long cart paths without stop=1, long punctuation runs followed by a letter, and repeated attr-like tokens run in linear time.
  const longPath = { ...orderEmail, text: `Track: ${TRUSTED_SITE}/cart/c/${"a".repeat(20_000)}?key=x` };
  assert.equal((await f.send(longPath)).subject, "Order #1041 confirmed");
  const punctRun = { ...orderEmail, text: `${TRUSTED_SITE}/cart/c/missing?key=x${".".repeat(50_000)}a`, html: `<a x=${'a="'.repeat(10_000)}>ok</a>` };
  assert.equal((await f.send(punctRun)).subject, "Order #1041 confirmed");

  // Parenthesized plain-text (including `)?`), `Stop:<URL>` / `Stop://<host>`, `/cart/./c/`, `&Tab;`/`&NewLine;`, `&equals;`, whitespace before `=`, and CRLF inside `/cart/c/` are gated.
  const relative = new URL(f.news.data.link);
  const relPath = `${relative.pathname}${relative.search}`;
  const protoRel = `//${relative.host}${relPath}`;
  const encodedPath = f.news.data.link.replaceAll("/", "&#47;");
  const crlfInPath = f.news.data.link.replace("/cart/c/", "/cart/\r\nc/");
  const dotSegment = f.news.data.link.replace("/cart/c/", "/cart/./c/");
  const tabInPath = f.news.data.link.replace("/cart/c/", "/cart/&Tab;c/");
  const newlineInPath = f.news.data.link.replace("/cart/c/", "/cart/&NewLine;c/");
  await cartGuestCheckout(f.runtime, { stop: true }, { [GUEST_CAPABILITY_HEADER]: linkKey(f.news.data.link) }, f.stops);
  for (const msg of [
    { to: contact.email, subject: "Reminder", text: `Stop: (${f.news.data.link}&stop=1).` },
    { to: contact.email, subject: "Reminder", text: `Stop? (${f.news.data.link}&stop=1)?` },
    { to: contact.email, subject: "Reminder", text: `Stop:${f.news.data.link}&stop=1` },
    { to: contact.email, subject: "Reminder", text: `Stop:(${f.news.data.link}&stop=1)?` },
    { to: contact.email, subject: "Reminder", text: `Stop:${protoRel}&stop=1` },
    { to: contact.email, subject: "Reminder", text: `Stop:${relPath}&stop=1` },
    { to: contact.email, subject: "Reminder", text: `Stop: ${protoRel}&stop=1` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<a href ="${f.news.data.link}&amp;stop=1">Stop</a>` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<a href="${f.news.data.link}&amp;stop&equals;1">Stop</a>` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<a href="${crlfInPath}&amp;stop=1">Stop</a>` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<a href="${dotSegment}&amp;stop=1">Stop</a>` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<a href="${tabInPath}&amp;stop=1">Stop</a>` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<a href="${newlineInPath}&amp;stop=1">Stop</a>` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<a href="${f.news.data.link}&#38;stop=1">Stop</a>` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<a href="${f.news.data.link}&#0038;stop=1">Stop</a>` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<a href="${f.news.data.link}&#x26;stop=1">Stop</a>` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<a href="${f.news.data.link}&#X0026;stop=1">Stop</a>` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<a href="${encodedPath}&#38;stop=1">Stop</a>` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<a href="${f.news.data.link}\n&amp;stop=1">Stop</a>` },
  ]) {
    const refused = await f.send(msg).then(() => null, (error) => error);
    assert.match(String(refused?.message), /^CART_EMAIL_STOPPED: /, JSON.stringify(msg));
  }

  // Absent or malformed site.url fails closed with CART_EMAIL_UNREAD for absolute/protocol-relative stop links, even if a relative link is also present.
  for (const siteUrl of ["", undefined, "not-a-url"]) {
    const ctx = { ...f.ctx, site: { ...f.ctx.site, url: siteUrl } };
    const unreadAbs = await f.send({ ...cartEmail(f.news.data.link), html: undefined }, ctx).then(() => null, (error) => error);
    assert.match(String(unreadAbs?.message), /^CART_EMAIL_UNREAD: /);
    const unreadProto = await f.send({ to: contact.email, subject: "Reminder", text: `Stop: ${protoRel}&stop=1` }, ctx).then(() => null, (error) => error);
    assert.match(String(unreadProto?.message), /^CART_EMAIL_UNREAD: /);
    const unreadMixed = await f.send({ to: contact.email, subject: "Reminder", text: `Stop: ${relPath}&stop=1`, html: `<a href="${f.news.data.link}&amp;stop=1">Stop</a>` }, ctx).then(() => null, (error) => error);
    assert.match(String(unreadMixed?.message), /^CART_EMAIL_UNREAD: /);
    const refusedRelative = await f.send({ ...cartEmail(f.news.data.link), text: `Stop: ${relPath}&stop=1`, html: undefined }, ctx).then(() => null, (error) => error);
    assert.match(String(refusedRelative?.message), /^CART_EMAIL_STOPPED: /);
  }
  const mixed = { ...cartEmail(f.news.data.link), text: `Other: https://other.example/cart/c/x?stop=1\nStop: ${f.news.data.link}&stop=1` };
  const refusedMixed = await f.send(mixed).then(() => null, (error) => error);
  assert.match(String(refusedMixed?.message), /^CART_EMAIL_STOPPED: /);
});

test("multiple capability IDs allow same live cart, refuse mismatched/adjacent-comma/over-cap IDs", async (t) => {
  const f = await left(t);
  // Two distinct capability IDs pointing to the SAME live cart are allowed.
  const cap2Id = `cap_same_${crypto.randomUUID().slice(0, 8)}`;
  await f.ctx.storage.checkout_guest_capabilities.put(cap2Id, {
    recordKind: "guest-checkout-capability",
    capabilityId: cap2Id,
    cartId: f.cartId,
    verifier: "v",
    siteBinding: TRUSTED_SITE,
    createdAt: new Date().toISOString(),
    expiresAt: String(NOW + 86_400),
  });
  const sameCartMsg = {
    to: contact.email,
    subject: "Reminder",
    text: `Stop: ${f.news.data.link}&stop=1`,
    html: `<a href="${TRUSTED_SITE}/cart/c/${cap2Id}?key=k2&amp;stop=1">Stop</a>`,
  };
  assert.equal((await f.send(sameCartMsg)).subject, "Reminder");

  // Comma-separated adjacent angle-bracketed URLs are split and evaluated independently.
  const paidLink = `${TRUSTED_SITE}/cart/c/cap_paid_${crypto.randomUUID().slice(0, 8)}?key=k1`;
  const commaAdjacent = {
    to: contact.email,
    subject: "Reminder",
    text: `<${f.news.data.link}>,<${paidLink}&stop=1>`,
  };
  const refusedComma = await f.send(commaAdjacent).then(() => null, (error) => error);
  assert.match(String(refusedComma?.message), /^CART_EMAIL_FINISHED: /);

  // Live plaintext + finished HTML is refused.
  const mixed = {
    to: contact.email,
    subject: "Reminder",
    text: `Stop: ${f.news.data.link}&stop=1`,
    html: `<a href="${paidLink}&amp;stop=1">Stop</a>`,
  };
  const refused = await f.send(mixed).then(() => null, (error) => error);
  assert.match(String(refused?.message), /^CART_EMAIL_FINISHED: /);

  // Over-cap (>4) distinct capability IDs fail closed with 0 capability reads.
  let capReads = 0;
  const countedCtx = {
    ...f.ctx,
    storage: {
      ...f.ctx.storage,
      checkout_guest_capabilities: {
        async get(id) { capReads += 1; return f.ctx.storage.checkout_guest_capabilities.get(id); },
      },
    },
  };
  const manyLinks = Array.from({ length: 50 }, (_, i) => `${TRUSTED_SITE}/cart/c/cap_${i}?key=k&stop=1`).join("\n");
  const refusedMany = await f.send({ to: contact.email, subject: "Reminder", text: manyLinks }, countedCtx).then(() => null, (error) => error);
  assert.match(String(refusedMany?.message), /^CART_EMAIL_FINISHED: /);
  assert.equal(capReads, 0);
  assert.equal(f.delivered.length, 1);
});

test("query-smuggled capability ID cannot override a finished cart pathname", async (t) => {
  const live = await left(t);
  const finishedCap = `cap_finished_${crypto.randomUUID().slice(0, 8)}`;
  const liveCap = new URL(live.news.data.link).pathname.split("/").pop();
  const smuggled = `${TRUSTED_SITE}/cart/c/${finishedCap}?key=k&next=/cart/c/${liveCap}&stop=1`;
  const refused = await live.send({ to: contact.email, subject: "Reminder", text: `Stop: ${smuggled}` }).then(() => null, (error) => error);
  assert.match(String(refused?.message), /^CART_EMAIL_FINISHED: /);
  assert.equal(live.delivered.length, 0);
});

test("cart expiry uses wall clock after storage reads rather than before", async (t) => {
  const f = await left(t);
  const stored = await f.carts.getVersioned(f.cartId);
  const record = structuredClone(stored.value);
  record.cartExpires = String(NOW + 5);
  assert.equal((await f.carts.compareAndSet(f.cartId, stored.revision, record)).applied, true);

  let clockMs = (NOW + 1) * 1000;
  const origNow = Date.now;
  Date.now = () => clockMs;
  t.after(() => { Date.now = origNow; });

  const advancingCtx = {
    ...f.ctx,
    storage: {
      ...f.ctx.storage,
      cart_email_stops: {
        async get(key) {
          const val = await f.stops.get(key);
          clockMs = (NOW + 10) * 1000;
          return val;
        },
      },
    },
  };
  const refused = await refuseStoppedCartEmail({ message: cartEmail(f.news.data.link), source: "dinkus-email" }, advancingCtx).then(() => null, (error) => error);
  assert.match(String(refused?.message), /^CART_EMAIL_FINISHED: /);

  // Also test expiry straddling the final consent read AFTER the cart read succeeded.
  clockMs = (NOW + 1) * 1000;
  let finalStopReads = 0;
  const finalReadCtx = {
    ...f.ctx,
    storage: {
      ...f.ctx.storage,
      cart_email_stops: {
        async get(key) {
          finalStopReads += 1;
          const val = await f.stops.get(key);
          if (finalStopReads === 2) clockMs = (NOW + 10) * 1000;
          return val;
        },
      },
    },
  };
  const refusedAfterFinalStop = await refuseStoppedCartEmail({ message: cartEmail(f.news.data.link), source: "dinkus-email" }, finalReadCtx).then(() => null, (error) => error);
  assert.match(String(refusedAfterFinalStop?.message), /^CART_EMAIL_FINISHED: /);
  assert.equal(finalStopReads, 2);
});

test("payment during concurrent final consent read is caught by Promise.all cart read", async (t) => {
  const fPaid = await left(t);
  let payStopReads = 0, payCartReads = 0, secondStopDone;
  const secondStopGate = new Promise((resolve) => { secondStopDone = resolve; });
  const paidDuringFinalStopCtx = {
    ...fPaid.ctx,
    storage: {
      ...fPaid.ctx.storage,
      checkout_carts: {
        async get(id) {
          payCartReads += 1;
          if (payCartReads === 2) await secondStopGate;
          return fPaid.carts.get(id);
        },
      },
      cart_email_stops: {
        async get(key) {
          payStopReads += 1;
          const val = await fPaid.stops.get(key);
          if (payStopReads === 2) {
            const s = await fPaid.carts.getVersioned(fPaid.cartId);
            const rec = structuredClone(s.value);
            rec.attempts.at(-1).phase = "paid";
            await fPaid.carts.compareAndSet(fPaid.cartId, s.revision, rec);
            secondStopDone();
          }
          return val;
        },
      },
    },
  };
  const refusedPaidLate = await fPaid.send(cartEmail(fPaid.news.data.link), paidDuringFinalStopCtx).then(() => null, (error) => error);
  assert.match(String(refusedPaidLate?.message), /^CART_EMAIL_FINISHED: /);
  assert.equal(payStopReads, 2);
  assert.equal(payCartReads, 2);
  assert.equal(fPaid.delivered.length, 0);
});

test("opt-out during concurrent final cart read is caught by Promise.all consent read", async (t) => {
  const f = await left(t);
  let cartReads = 0, stopReads = 0;
  let secondCartDone;
  const secondCartGate = new Promise((resolve) => { secondCartDone = resolve; });
  const racedCtx = {
    ...f.ctx,
    storage: {
      ...f.ctx.storage,
      checkout_carts: {
        async get(id) {
          cartReads += 1;
          const record = await f.carts.get(id);
          if (cartReads === 2) {
            await cartGuestCheckout(f.runtime, { stop: true }, { [GUEST_CAPABILITY_HEADER]: linkKey(f.news.data.link) }, f.stops);
            secondCartDone();
          }
          return record;
        },
      },
      cart_email_stops: {
        async get(key) {
          stopReads += 1;
          if (stopReads === 2) await secondCartGate;
          return f.stops.get(key);
        },
      },
    },
  };
  const refused = await f.send(cartEmail(f.news.data.link), racedCtx).then(() => null, (error) => error);
  assert.match(String(refused?.message), /^CART_EMAIL_STOPPED: /);
  assert.equal(cartReads, 2);
  assert.equal(stopReads, 2);
  assert.equal(f.delivered.length, 0);
});

test("opt-out before or during cart refill cannot combine stale consent with refilled cart", async (t) => {
  const f = await left(t);
  // Start with an empty cart and no stop recorded.
  const seen = await cartGuestCheckout(f.runtime, {}, f.headers);
  const emptied = await cartGuestCheckout(f.runtime, { version: seen.cart.version, lines: [] }, f.headers);
  assert.equal(emptied.ok, true, JSON.stringify(emptied));

  // Interleaving: first stop-list read returns not-stopped; before cart read runs, shopper opts out AND refills cart.
  let stopReads = 0;
  const racedCtx = {
    ...f.ctx,
    storage: {
      ...f.ctx.storage,
      cart_email_stops: {
        async get(key) {
          stopReads += 1;
          const result = await f.stops.get(key);
          if (stopReads === 1) {
            await cartGuestCheckout(f.runtime, { stop: true }, { [GUEST_CAPABILITY_HEADER]: linkKey(f.news.data.link) }, f.stops);
            await cartGuestCheckout(f.runtime, { version: emptied.cart.version, lines: [{ catalogItemId: "hat", quantity: 1 }] }, f.headers);
          }
          return result;
        },
      },
    },
  };
  const refused = await f.send(cartEmail(f.news.data.link), racedCtx).then(() => null, (error) => error);
  assert.match(String(refused?.message), /^CART_EMAIL_STOPPED: /);
  assert.equal(stopReads, 2);
  assert.equal(f.delivered.length, 0);

  // Also test opt-out occurring during/after cart read on a fresh cart.
  const f2 = await left(t);
  let cartReads = 0;
  const racedAfterCartCtx = {
    ...f2.ctx,
    storage: {
      ...f2.ctx.storage,
      checkout_carts: {
        async get(id) {
          cartReads += 1;
          const record = await f2.carts.get(id);
          await cartGuestCheckout(f2.runtime, { stop: true }, { [GUEST_CAPABILITY_HEADER]: linkKey(f2.news.data.link) }, f2.stops);
          return record;
        },
      },
    },
  };
  const refusedAfterCart = await f2.send(cartEmail(f2.news.data.link), racedAfterCartCtx).then(() => null, (error) => error);
  assert.match(String(refusedAfterCart?.message), /^CART_EMAIL_STOPPED: /);
  assert.equal(cartReads, 2);
  assert.equal(f2.delivered.length, 0);
});
