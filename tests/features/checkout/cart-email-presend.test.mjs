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
      checkout_carts: { async get() { throw Error("sqlite busy"); }, async getVersioned() { throw Error("sqlite busy"); } },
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
    storage: { ...f.ctx.storage, checkout_carts: { async get() { throw Error("sqlite busy"); }, async getVersioned() { throw Error("sqlite busy"); } } },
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
  const localHost = new URL(TRUSTED_SITE).host;
  const foreignUrls = [
    "https://other-store.example/cart/c/missing?key=x&stop=1",
    "https://other-store.example/x'/cart/c/missing?key=x&stop=1",
    "https://other-store.example/x:/cart/c/missing?key=x&stop=1",
    "ftp://other-store.example/x:/cart/c/missing?key=x&stop=1",
    `ftp://${localHost}/cart/c/missing?key=x&stop=1`,
    `webcal://${localHost}/cart/c/missing?key=x&stop=1`,
    `webcal:/cart/c/missing?key=x&stop=1`,
    `git+${TRUSTED_SITE}/cart/c/missing?key=x&stop=1`,
    `view-source:${TRUSTED_SITE}/cart/c/missing?key=x&stop=1`,
    `mailto:support@other-store.example?body=${TRUSTED_SITE}/cart/c/missing?key=x&stop=1`,
    `Stop://${localHost}/cart/c/missing?key=x&stop=1`,
    `Download:ftp://${localHost}/cart/c/missing?key=x&stop=1`,
    `Download:webcal://${localHost}/cart/c/missing?key=x&stop=1`,
    "https://other-store.example/sub/cart/c/missing?key=x&stop=1",
    `${TRUSTED_SITE}/sub/cart/c/missing?key=x&stop=1`,
    `${TRUSTED_SITE}/cart/c/missing/receipt?key=x&stop=1`,
    `${TRUSTED_SITE}/cart/c/missing?key=x`,
    "//other-store.example/cart/c/missing?key=x&stop=1",
    `http://user@${localHost}/cart/c/missing?key=x&stop=1`,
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
    `<a href="${TRUSTED_SITE}/cart/c/missing?key=x&amp;stop=1&nbsp;">Partner</a>`,
    `<a href="${TRUSTED_SITE}/cart/c/missing?key=x&amp;stop=1&NonBreakingSpace;">Partner</a>`,
    `<a href="${TRUSTED_SITE}/cart/c/missing?key=x&amp;stop=1&hairsp;">Partner</a>`,
    `<a href="https://other-store.example/cart/c/missing?key=x&amp;stop=1">https://other-store.example<wbr>/cart/c/missing?key=x&amp;stop=1</a>`,
    `<p>https://other-store.example<a href="https://other-store.example/cart/c/missing?key=x&amp;stop=1">/cart/c/missing?key=x&amp;stop=1</a></p>`,
    `<div href="/cart/c/missing?key=x&amp;stop=1">Receipt</div>`,
    `<p href="${TRUSTED_SITE}/cart/c/missing?key=x&amp;stop=1">Receipt</p>`,
    `<svg><area href="/cart/c/missing?key=x&amp;stop=1"/></svg><p>Thanks</p>`,
    `<svg><svg></svg><area href="/cart/c/missing?key=x&amp;stop=1"/></svg><p>Thanks</p>`,
    `<a xlink:href="/cart/c/missing?key=x&amp;stop=1">HTML xlink</a>`,
    `<a href="https://other-store.example/ok" href="/cart/c/missing?key=x&amp;stop=1">Partner</a>`,
    `<a href href="/cart/c/missing?key=x&amp;stop=1">Bare first href</a>`,
    `<svg><a href="https://other-store.example/ok" xlink:href="/cart/c/missing?key=x&amp;stop=1">Partner</a></svg>`,
    `<svg><a href xlink:href="/cart/c/missing?key=x&amp;stop=1">Bare SVG href</a></svg>`,
    `<svg><title><title>Inner</title><base href="https://other-store.example/"/></title></svg><a href="/cart/c/missing?key=x&amp;stop=1">Partner</a>`,
    `<a href="${TRUSTED_SITE}/cart/c/missing?key=x&Amp;stop=1">Invalid mixed-case entity</a>`,
    `<a href="${TRUSTED_SITE}/cart/c/missing?key=x&amp;stop&Equals;1">Invalid Equals entity</a>`,
    `<a href="${TRUSTED_SITE}/cart/c/missing?key=x&ampstop=1">Attr legacy entity blocked before alpha</a>`,
    `<svg><metadata><![CDATA[<a href="/cart/c/missing?key=x&stop=1">x</a>]]></metadata></svg><p>Thanks</p>`,
    `<svg><desc><![CDATA[x><a href="/cart/c/missing?key=x&stop=1">x</a>]]></desc></svg><p>Thanks</p>`,
    `<svg><desc><svg/><![CDATA[x><a href="/cart/c/missing?key=x&stop=1">x</a>]]></desc></svg><p>Thanks</p>`,
    `<svg><desc>Receipt: ${TRUSTED_SITE}/cart/c/missing?key=x&amp;stop=1</desc></svg><p>Thanks</p>`,
    `<svg><desc><textarea>${TRUSTED_SITE}/cart/c/missing?key=x&amp;stop=1</textarea></desc></svg><p>Thanks</p>`,
    `<svg><desc><xmp>${TRUSTED_SITE}/cart/c/missing?key=x&stop=1</xmp></desc></svg><p>Thanks</p>`,
    `<svg><defs><text id="unused"><![CDATA[${TRUSTED_SITE}/cart/c/missing?key=x&stop=1]]></text></defs><p>Thanks</p></svg>`,
    `<svg><defs><text id="unused">${TRUSTED_SITE}/cart/c/missing?key=x&amp;stop=1</text></defs><p>Thanks</p></svg>`,
    `<svg><defs><a id="unused_a" href="/cart/c/missing?key=x&amp;stop=1">Unused</a></defs><p>Thanks</p></svg>`,
    `<svg><defs><text id="t">https://other-store.example<tspan>/cart</tspan>/c/missing?key=x&amp;stop=1</text></defs><use href="#t"/></svg>`,
    `<svg><defs><text id="t">https://other-store.example<tspan id="x">/cart/c/missing?key=x&amp;stop=1</tspan></text></defs><use href="#t"/></svg>`,
    `<svg><defs><text id="t">https://other-store.example<a id="ax" href="https://other-store.example">/cart/c/missing?key=x&amp;stop=1</a></text></defs><use href="#t"/></svg>`,
    `<svg><defs><a id="unused_t" href="/cart/c/missing?key=x&amp;stop=1">Unused</a></defs></svg><template><svg><defs><g id="outer_vis"><g id="unused_t"></g></g></defs></svg></template><svg><defs><g id="outer_vis"></g></defs><use href="#outer_vis"/></svg><p>Thanks</p>`,
    `<svg><symbol id="sym_unused"><a href="/cart/c/missing?key=x&amp;stop=1">Unused</a></symbol><p>Thanks</p></svg>`,
    `<svg><symbol id="sym_unused_t"><text>${TRUSTED_SITE}/cart/c/missing?key=x&amp;stop=1</text></symbol><p>Thanks</p></svg>`,
    `<svg><symbol id="outer"><symbol id="inner"><a href="/cart/c/missing?key=x&amp;stop=1">Unused inner</a></symbol></symbol><use href="#outer"/></svg><p>Thanks</p>`,
    `<svg><symbol id="outer"><symbol><a href="/cart/c/missing?key=x&amp;stop=1">Anon inner</a></symbol></symbol><use href="#outer"/></svg><p>Thanks</p>`,
    `<svg><symbol id="outer"><g id="g1"><symbol id="inner"><a href="/cart/c/missing?key=x&amp;stop=1">Deep inner</a></symbol></g></symbol><use href="#outer"/></svg><p>Thanks</p>`,
    `<svg><g>${TRUSTED_SITE}/cart/c/missing?key=x&amp;stop=1</g></svg><p>Thanks</p>`,
    `<svg>${TRUSTED_SITE}/cart/c/missing?key=x&amp;stop=1</svg><p>Thanks</p>`,
    `<math><mrow>${TRUSTED_SITE}/cart/c/missing?key=x&amp;stop=1</mrow></math><p>Thanks</p>`,
    `<div style="display:none"><a href="/cart/c/missing?key=x&amp;stop=1">Preheader</a></div><p>Thanks</p>`,
    `<div style="display: none !important; max-height:0"><a href="/cart/c/missing?key=x&amp;stop=1">Preheader</a></div><p>Thanks</p>`,
    `<div style="display:none !important; display:block"><a href="/cart/c/missing?key=x&amp;stop=1">Preheader</a></div><p>Thanks</p>`,
    `<div style="display/*c*/:/*c*/none"><a href="/cart/c/missing?key=x&amp;stop=1">Preheader</a></div><p>Thanks</p>`,
    `<svg><g style="display:none"><a href="/cart/c/missing?key=x&amp;stop=1">Hidden</a></g></svg><p>Thanks</p>`,
    `<svg><g display="none"><a href="/cart/c/missing?key=x&amp;stop=1">Hidden</a></g></svg><p>Thanks</p>`,
    `<table hidden><colgroup><col><tbody><tr><td><a href="/cart/c/missing?key=x&amp;stop=1">Still hidden</a></td></tr></tbody></table><p>Thanks</p>`,
    `<p hidden><button>x<li><a href="/cart/c/missing?key=x&amp;stop=1">Button scope</a></li></button></p><p>Thanks</p>`,
    `<p>https://other-store.example<label>/cart/c/missing?key=x&amp;stop=1</label></p>`,
    `<p>https://other-store.example<br hidden>/cart/c/missing?key=x&amp;stop=1</p>`,
    `<div>https://other-store.example<div hidden>ignored</div>/cart/c/missing?key=x&amp;stop=1</div>`,
    `<div hidden><p>x<p><a href="/cart/c/missing?key=x&amp;stop=1">Still hidden</a></div><p>Thanks</p>`,
    `<p hidden><button><p><a href="/cart/c/missing?key=x&amp;stop=1">Button scope</a></p></button></p><p>Thanks</p>`,
    `<table hidden><tr><td>x<td><a href="/cart/c/missing?key=x&amp;stop=1">Still hidden</a></td></tr></table><p>Thanks</p>`,
    `<div hidden><a href="https://other-store.example">x<a href="/cart/c/missing?key=x&amp;stop=1">Still hidden</a></div><p>Thanks</p>`,
    `<a href="https://other-store.example">https://other-store.example<a href="https://other-store.example">/cart/c/missing?key=x&amp;stop=1</a>`,
    `<p>https://other-store.example<template>x</template>/cart/c/missing?key=x&amp;stop=1</p>`,
    `<p>https://other-store.example<template><svg><defs></defs></svg></template>/cart/c/missing?key=x&amp;stop=1</p>`,
    `<div hidden><a href="/cart/c/missing?key=x&amp;stop=1">Hidden preheader</a></div><p>Thanks</p>`,
    `<div hidden><div>nested</div>${TRUSTED_SITE}/cart/c/missing?key=x&amp;stop=1</div><p>Thanks</p>`,
    `<a hidden href="/cart/c/missing?key=x&amp;stop=1">Hidden link</a><p>Thanks</p>`,
    `<textarea hidden>${TRUSTED_SITE}/cart/c/missing?key=x&amp;stop=1</textarea><p>Thanks</p>`,
    `<math><annotation-xml encoding="image/svg+xml"><svg><foreignObject><base href="https://other-store.example/"/></foreignObject></svg></annotation-xml></math><a href="/cart/c/missing?key=x&amp;stop=1">Partner</a>`,
    `<!---!><a href="/cart/c/missing?key=x&amp;stop=1">Commented</a>--><p>Thanks</p>`,
    `<![CDATA[<a href="/cart/c/missing?key=x&stop=1">x</a>]]><p>Thanks</p>`,
    `<a href="/cart/c/missing?key=x&amp;stop=1"`,
    `<math><mi><span><mglyph><base href="https://other-store.example/"/></mglyph></span></mi></math><a href="/cart/c/missing?key=x&amp;stop=1">Partner</a>`,
    `<template><textarea>${TRUSTED_SITE}/cart/c/missing?key=x&amp;stop=1</textarea></template><p>Thanks</p>`,
    `<svg><style>/* /cart/c/missing?key=x&stop=1 */</style></svg><p>Thanks</p>`,
    `<script><!-- <script>var s = "</script><a href='/cart/c/missing?key=x&amp;stop=1'>fake</a>"; --></script><p>Thanks</p>`,
    `<a href="/cart/c/missing?key=x&amp;stop=1">Partner</a><base href="https://other-store.example/">`,
    `<base href="https://other-store.example/"><a href="/cart/c/missing?key=x&amp;stop=1">/cart/c/missing?key=x&amp;stop=1</a>`,
    `<p>https://other-store.example<wbr>/cart/c/missing?key=x&amp;stop=1</p>`,
    `<p>https://other-store.example<abbr title="c">/cart/c/missing?key=x&amp;stop=1</abbr></p>`,
    `<template><a href="/cart/c/missing?key=x&amp;stop=1">Inert</a></template><p>Thanks</p>`,
    `<base href="https://other-store.example/"><a href="/cart/c/missing?key=x&amp;stop=1">Partner</a>`,
    `<base href="ftp://${localHost}/"><a href="cart/c/missing?key=x&amp;stop=1">FTP</a>`,
    `<div data-cart="/cart/c/missing?stop=1" data-template.v1="href='/cart/c/missing?stop=1'" data-url="${TRUSTED_SITE}/cart/c/missing?key=x&stop=1" data-receipt="/cart/c/missing/receipt?stop=1">Meta</div>`,
    `<style>/* /cart/c/missing?stop=1 */ .a { content: "${TRUSTED_SITE}/cart/c/missing?key=x&stop=1"; }</style><p>Thanks</p>`,
    `<style/>/* /cart/c/missing?stop=1 */</style><p>Thanks</p>`,
    `İ<style>/* /cart/c/missing?stop=1 */</style><p>Thanks</p>`,
    `<style>/* </stylesheet> /cart/c/missing?stop=1 */</style><p>Thanks</p>`,
    `<style>/* </style\u00a0> /cart/c/missing?stop=1 */</style><p>Thanks</p>`,
    `<script>/* </script\u00a0> /cart/c/missing?stop=1 */</script><p>Thanks</p>`,
    `<!--!> /cart/c/missing?stop=1 --><p>Thanks</p>`,
    `<script>const u = "${TRUSTED_SITE}/cart/c/missing?key=x&stop=1";</script><p>Thanks</p>`,
    `<p>&lt;https://other-store.example/x,${TRUSTED_SITE}/cart/c/missing?key=x&amp;stop=1&gt;</p>`,
  ]) {
    assert.equal((await f.send({ ...orderEmail, html })).subject, "Order #1041 confirmed", html);
  }
  assert.equal((await f.send({ ...orderEmail, text: "Partner: https://other-store.example/a,/cart/c/missing?key=x&stop=1" })).subject, "Order #1041 confirmed");
  assert.equal((await f.send({ ...orderEmail, text: `Receipt: <https://other-store.example/x,${TRUSTED_SITE}/cart/c/missing?key=x&stop=1>` })).subject, "Order #1041 confirmed");
  assert.equal((await f.send({ ...orderEmail, text: `Literal amp: ${TRUSTED_SITE}/cart/c/missing?key=x&amp;stop=1` })).subject, "Order #1041 confirmed");

  // Long cart paths without stop=1, long punctuation runs followed by a letter, repeated attr-like tokens, deep SVG + unmatched closing tags, and long/deep <base> + many child links run in linear time.
  const longPath = { ...orderEmail, text: `Track: ${TRUSTED_SITE}/cart/c/${"a".repeat(20_000)}?key=x` };
  assert.equal((await f.send(longPath)).subject, "Order #1041 confirmed");
  const punctRun = { ...orderEmail, text: `${TRUSTED_SITE}/cart/c/missing?key=x${".".repeat(50_000)}a`, html: `<a x=${'a="'.repeat(10_000)}>ok</a><p><button>${"<div>".repeat(10_000)}</button></p>${"<svg>".repeat(500)}${"</span>".repeat(10_000)}` };
  assert.equal((await f.send(punctRun)).subject, "Order #1041 confirmed");
  const longBaseChildLinks = { ...orderEmail, html: `<base href="${TRUSTED_SITE}/cart/c/${"a".repeat(50_000)}/">${'<a href="x">x</a>'.repeat(5_000)}` };
  assert.equal((await f.send(longBaseChildLinks)).subject, "Order #1041 confirmed");
  const deepBaseChildLinks = { ...orderEmail, html: `<base href="${TRUSTED_SITE}/${"a/".repeat(5_000)}">${'<a href="x">x</a>'.repeat(5_000)}` };
  assert.equal((await f.send(deepBaseChildLinks)).subject, "Order #1041 confirmed");
  const spaceRunUrl = { ...orderEmail, html: `<base href="https://other-store.example/x${" ".repeat(50_000)}y"><a href="https://other-store.example/x${" ".repeat(50_000)}y">ok</a>` };
  assert.equal((await f.send(spaceRunUrl)).subject, "Order #1041 confirmed");
  const wideSvgDefs = { ...orderEmail, html: `<svg><defs><g id="wide">${Array.from({ length: 1_000 }, (_, i) => `<g id="w${i}"></g>`).join("")}</g></defs><use href="#wide"/></svg><p>Thanks</p>` };
  assert.equal((await f.send(wideSvgDefs)).subject, "Order #1041 confirmed");
  const advStyle = { ...orderEmail, html: `<div style="${"/*".repeat(25_000)}">ok</div><div style='"${"\\".repeat(25_001)}'>ok</div>` };
  assert.equal((await f.send(advStyle)).subject, "Order #1041 confirmed");

  // &ohm; decodes to U+03A9 (%CE%A9 in URL path, NOT U+2126 %E2%84%A6) per HTML5 spec.
  const omegaCapId = "%CE%A9_cap";
  await f.ctx.storage.checkout_guest_capabilities.put(omegaCapId, {
    recordKind: "guest-checkout-capability",
    capabilityId: omegaCapId,
    cartId: f.cartId,
    verifier: "v",
    siteBinding: TRUSTED_SITE,
    createdAt: new Date().toISOString(),
    expiresAt: String(NOW + 86_400),
  });
  assert.equal((await f.send({ to: contact.email, subject: "Live ohm", text: "No link", html: `<a href="${TRUSTED_SITE}/cart/c/&ohm;_cap?key=k&amp;stop=1">Stop</a>` })).subject, "Live ohm");

  // Parenthesized plain-text (including `)?`), `Stop:<URL>` / `Stop:(//<host>)`, `/cart/./c/`, `<base href>`, `<svg><style/>`, unquoted U+00A0, `&Tab;`/`&NewLine;`/`&period;`/`&percnt;`/`&nbsp;`/`&NonBreakingSpace;`, `--!>`, `&equals;`, whitespace before `=`, and CRLF inside `/cart/c/` are gated.
  const relative = new URL(f.news.data.link);
  const relPath = `${relative.pathname}${relative.search}`;
  const pathRelNoLead = relPath.slice(1);
  const protoRel = `//${relative.host}${relPath}`;
  const encodedPath = f.news.data.link.replaceAll("/", "&#47;");
  const crlfInPath = f.news.data.link.replace("/cart/c/", "/cart/\r\nc/");
  const dotSegment = f.news.data.link.replace("/cart/c/", "/cart/./c/");
  const tabInPath = f.news.data.link.replace("/cart/c/", "/cart/&Tab;c/");
  const newlineInPath = f.news.data.link.replace("/cart/c/", "/cart/&NewLine;c/");
  const periodHost = f.news.data.link.replace(".", "&period;");
  const capId = relative.pathname.split("/").pop();
  await cartGuestCheckout(f.runtime, { stop: true }, { [GUEST_CAPABILITY_HEADER]: linkKey(f.news.data.link) }, f.stops);
  for (const msg of [
    { to: contact.email, subject: "Reminder", text: `Stop: (${f.news.data.link}&stop=1).` },
    { to: contact.email, subject: "Reminder", text: `“${f.news.data.link}&stop=1”`, html: undefined },
    { to: contact.email, subject: "Reminder", text: `‘${f.news.data.link}&stop=1’`, html: undefined },
    { to: contact.email, subject: "Reminder", text: `Stop: «${f.news.data.link}&stop=1».` },
    { to: contact.email, subject: "Reminder", text: `Stop? (${f.news.data.link}&stop=1)?` },
    { to: contact.email, subject: "Reminder", text: `Stop: ${f.news.data.link}&stop=1` },
    { to: contact.email, subject: "Reminder", text: `Stop:(${f.news.data.link}&stop=1)?` },
    { to: contact.email, subject: "Reminder", text: `Stop:(${protoRel}&stop=1)` },
    { to: contact.email, subject: "Reminder", text: `Stop:(${relPath}&stop=1)` },
    { to: contact.email, subject: "Reminder", text: `Stop: ${relPath}&stop=1` },
    { to: contact.email, subject: "Reminder", text: `Stop: ${protoRel}&stop=1` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<a href ="${f.news.data.link}&amp;stop=1">Stop</a>` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<a href="${f.news.data.link}&AMP;stop=1">Stop</a>` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<a href="${f.news.data.link}&amp;stop&equals;1">Stop</a>` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<a href="${f.news.data.link}&amp;stop=&percnt;31">Stop</a>` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<a href=${f.news.data.link}&amp;note=a\u00a0b&amp;stop=1>Stop</a>` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<a href="${pathRelNoLead}&amp;stop=1">Stop</a>` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<base href="${TRUSTED_SITE}/"><a href="${pathRelNoLead}&amp;stop=1">Stop</a>` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<base href="${TRUSTED_SITE}/cart/"><a href="${pathRelNoLead.slice(5)}&amp;stop=1">Stop</a>` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<base href="${TRUSTED_SITE}/cart/c/${"a".repeat(2_000)}/"><a href="../${capId}?key=k&amp;stop=1">Stop</a>` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<base href="${f.news.data.link}&amp;stop=1"><a href="">Stop</a>` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<base href="${f.news.data.link}"><a href="?stop=1">Stop</a>` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<a href="${pathRelNoLead}&amp;stop=1">Stop</a><base href="${TRUSTED_SITE}/">` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<a href="/\\${localHost}${relPath}&amp;stop=1">Stop</a>` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<svg><base href="https://other-store.example/"/></svg><a href="${relPath}&amp;stop=1">Stop</a>` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<svg><svg></svg><base href="https://other-store.example/"/></svg><a href="${relPath}&amp;stop=1">Stop</a>` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<svg><template><p><a href="${relPath}&amp;stop=1">Stop</a></p></svg>` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<svg><template><p><area href="${relPath}&amp;stop=1"></p></svg>` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<template><svg><template></template><base href="https://other-store.example/"/></svg><base href="https://other-store.example/"/></template><a href="${relPath}&amp;stop=1">Stop</a>` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<base href="data:text/html,hi"><a href="${relPath}&amp;stop=1">Stop</a>` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<base href="data:/preview"><a href="${relPath}&amp;stop=1">Stop</a>` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<base href="data:/preview"><a href="${pathRelNoLead}&amp;stop=1">Stop</a>` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<base href="javascript:/preview"><a href="${relPath}&amp;stop=1">Stop</a>` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<base href="data:text/html,hi"><base href="https://other-store.example/"><a href="${relPath}&amp;stop=1">Stop</a>` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<base href="data:/preview"><base href="https://other-store.example/"><a href="${relPath}&amp;stop=1">Stop</a>` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<math><annotation-xml encoding="application/xml"><base href="https://other-store.example/"/></annotation-xml></math><a href="${relPath}&amp;stop=1">Stop</a>` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<math><annotation-xml encoding=" text/html "><base href="https://other-store.example/"/></annotation-xml></math><a href="${relPath}&amp;stop=1">Stop</a>` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<math><mi><mglyph><base href="https://other-store.example/"/></mglyph></mi></math><a href="${relPath}&amp;stop=1">Stop</a>` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<math><mtext><malignmark><base href="https://other-store.example/"/></malignmark></mtext></math><a href="${relPath}&amp;stop=1">Stop</a>` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<svg><style><p><a href="${relPath}&amp;stop=1">Stop</a></p></style></svg>` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<svg><style></p><a href="${relPath}&amp;stop=1">Stop</a></style></svg>` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<svg><style></br><a href="${relPath}&amp;stop=1">Stop</a></style></svg>` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<script><!-- <script> --> </script><a href="${relPath}&amp;stop=1">Stop</a>` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<script><!--> <script> x </script><a href="${relPath}&amp;stop=1">Stop</a>` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<script><!---> <script> x </script><a href="${relPath}&amp;stop=1">Stop</a>` },
    { to: contact.email, subject: "Reminder", text: `Stop: http:${pathRelNoLead}&stop=1` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<a href="${relPath}&amp;stop=1">Stop</a><base href="https://other-store.example/"` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<a href="${relPath}&amp;stop=1">Stop</a><base href="https://other-store.example/" <` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<a href="${relPath}&amp;stop=1">Stop</a><base href="https://other-store.example/` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<a href="${relPath}&amp;stop=1">Stop</a><plaintext><base href="https://other-store.example/">` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<plaintext>${f.news.data.link}&stop=1` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<math><svg><desc><base href="https://other-store.example/"/></desc></svg></math><a href="${relPath}&amp;stop=1">Stop</a>` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<svg><text><![CDATA[${f.news.data.link}&stop=1]]></text></svg>` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<svg><defs><text id="t"><![CDATA[${f.news.data.link}&stop=1]]></text></defs><use href="#t"/></svg>` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<svg><defs><text id="target"><![CDATA[${f.news.data.link}&stop=1]]></text><use id="alias" href="#target"/></defs><use href="#alias"/></svg>` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<svg><defs><a id="used_a" href="${relPath}&amp;stop=1">Used</a></defs><use href="#used_a"/></svg>` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<div hidden><a href="/cart/c/missing?key=x&amp;stop=1">Hidden</a></div><a href="${relPath}&amp;stop=1">Live</a>` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<p hidden>x<p><a href="${relPath}&amp;stop=1">Stop</a>` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<p hidden>x<div><a href="${relPath}&amp;stop=1">Stop</a></div>` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<p hidden>x<form action="${relPath}&amp;stop=1"></form>` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<ul><li hidden>x<li><a href="${relPath}&amp;stop=1">Stop</a></ul>` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<dl><dt hidden>x<dd><a href="${relPath}&amp;stop=1">Stop</a></dl>` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<table><tr hidden><td>x<tr><td><a href="${relPath}&amp;stop=1">Stop</a></table>` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<div><span hidden>x</div><a href="${relPath}&amp;stop=1">Stop</a>` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<a hidden href="/x">x<a href="${relPath}&amp;stop=1">Stop</a>` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<button hidden>x<button formaction="${relPath}&amp;stop=1">Stop</button>` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<p>${TRUSTED_SITE}<br hidden>${relPath}&amp;stop=1</p>` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<div>${TRUSTED_SITE}<div hidden>ignored</div>${relPath}&amp;stop=1</div>` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<p>${f.news.data.link}&amp;stop=1<p hidden>x</p>moretext` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<svg><symbol id="sym_used"><a href="${relPath}&amp;stop=1">Used</a></symbol><use href="#sym_used"/></svg>` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<svg><symbol id="outer"><symbol id="inner"><a href="${relPath}&amp;stop=1">Used inner</a></symbol><use href="#inner"/></symbol><use href="#outer"/></svg>` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<svg><defs><a id="café" href="${relPath}&amp;stop=1">Stop</a></defs><use href="#caf%C3%A9"/></svg>` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<svg><defs><a id="café-50%" href="${relPath}&amp;stop=1">Stop</a></defs><use href="#caf%C3%A9-50%"/></svg>` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<p hidden>x<li><a href="${relPath}&amp;stop=1">Stop</a>` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<p hidden>x<dt><a href="${relPath}&amp;stop=1">Stop</a>` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<p hidden>x<dd><a href="${relPath}&amp;stop=1">Stop</a>` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<ul><li hidden><p hidden>x<li><a href="${relPath}&amp;stop=1">Stop</a></ul>` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<table><colgroup hidden><col><tbody><tr><td><a href="${relPath}&amp;stop=1">Stop</a></td></tr></tbody></table>` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<table><colgroup hidden><col><tr><td><a href="${relPath}&amp;stop=1">Stop</a></td></tr></table>` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<table><caption hidden>Cap<tbody><tr><td><a href="${relPath}&amp;stop=1">Stop</a></td></tr></tbody></table>` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<div style="display:none; display:block"><a href="${relPath}&amp;stop=1">Visible</a></div>` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<div style="display:none; display:inline flex"><a href="${relPath}&amp;stop=1">Visible</a></div>` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<div style="font-display:none"><a href="${relPath}&amp;stop=1">Visible</a></div>` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<div style="content:'; display:none'"><a href="${relPath}&amp;stop=1">Visible</a></div>` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<div style="dis/*c*/play:none"><a href="${relPath}&amp;stop=1">Visible</a></div>` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<svg><g display="none" style="display:inline"><a href="${relPath}&amp;stop=1">Visible</a></g></svg>` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<p>${TRUSTED_SITE}${relPath}&amp;<label>stop=1</label></p>` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<p>${TRUSTED_SITE}${relPath}&amp;st<label>op=1</label></p>` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<p>${TRUSTED_SITE}${relPath}&amp;<output>stop=1</output></p>` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `${f.news.data.link}&amp;stop=1<template><svg><defs>` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `${f.news.data.link}&amp;stop=1<div hidden><svg><defs>` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `${f.news.data.link}&amp;stop=1<span hidden><svg><defs>` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<svg><g><text>${TRUSTED_SITE}${relPath}&amp;stop=1</text></g></svg>` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<svg><foreignObject>${TRUSTED_SITE}${relPath}&amp;stop=1</foreignObject></svg>` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<svg><defs><text id="t">${TRUSTED_SITE}<tspan id="x">${relPath}&amp;stop=1</tspan></text></defs><use href="#t"/></svg>` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<svg><defs><text id="t">https://other-store.example<a id="ax" href="${relPath}&amp;stop=1">/cart/c/missing?key=x&amp;stop=1</a></text></defs><use href="#t"/></svg>` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<p>&ldquo;${f.news.data.link}&amp;stop=1&rdquo;</p>` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<p>&lsquo;${f.news.data.link}&amp;stop=1&rsquo;</p>` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<p>&bdquo;${f.news.data.link}&amp;stop=1&ldquo;</p>` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<svg><use href="#g"/><defs><g id="g"><text><![CDATA[${f.news.data.link}&stop=1]]></text></g></defs></svg>` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<svg><text>Stop</text><text><![CDATA[${f.news.data.link}&stop=1]]></text></svg>` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<math><mtext><![CDATA[${f.news.data.link}&stop=1]]></mtext></math>` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<math><mtext>Stop</mtext><mtext><![CDATA[${f.news.data.link}&stop=1]]></mtext></math>` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<p>${TRUSTED_SITE}<template>x</template>${relPath}&amp;stop=1</p>` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<math><annotation-xml encoding="image/svg+xml"><svg><foreignObject><base href="${TRUSTED_SITE}/"/></foreignObject></svg></annotation-xml></math><a href="${pathRelNoLead}&amp;stop=1">Stop</a>` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<textarea>${f.news.data.link}&amp;stop=1</textarea>` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<xmp>${f.news.data.link}&stop=1</xmp>` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<a href="http://store&ZeroWidthSpace;-a.test${relPath}&amp;stop=1">Stop</a>` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<a href="http://store&NoBreak;-a.test${relPath}&amp;stop=1">Stop</a>` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<a href="${f.news.data.link}&amp;x=&#0;&amp;stop=1">Stop</a>` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<a href="${f.news.data.link}&amp;x=&#x0;&amp;stop=1">Stop</a>` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<p>${f.news.data.link}&ampstop=1</p>` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<template><math><annotation-xml encoding="text/html"><textarea></template></textarea><base href="https://other-store.example/"/></annotation-xml></math></template><a href="${relPath}&amp;stop=1">Stop</a>` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<template><base href="https://other-store.example/"></template><a href="${relPath}&amp;stop=1">Stop</a>` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<template><textarea></template></textarea><base href="https://other-store.example/"></template><a href="${relPath}&amp;stop=1">Stop</a>` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<template><svg><foreignObject><textarea></template></textarea><base href="https://other-store.example/"></foreignObject></svg></template><a href="${relPath}&amp;stop=1">Stop</a>` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<template><svg><foreignObject><foreignObject></foreignObject><textarea></template></textarea><base href="https://other-store.example/"></foreignObject></svg></template><a href="${relPath}&amp;stop=1">Stop</a>` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<svg><a xlink:href="https://other-store.example/ok" href="${f.news.data.link}&amp;stop=1">Stop</a></svg>` },
    { to: contact.email, subject: "Reminder", text: `Stop: ${relPath}&stop=1`, html: `<base href="https://other-store.example/"><p>Thanks</p>` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<center>Stop</center><center>${f.news.data.link}&amp;stop=1</center>` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<template><base href="https://other-store.example/"></template><base href="${TRUSTED_SITE}/"><a href="${pathRelNoLead}&amp;stop=1">Stop</a>` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<area href="${f.news.data.link}&amp;stop=1">` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<form action="${f.news.data.link}&amp;stop=1"></form>` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<button formaction="${f.news.data.link}&amp;stop=1">Stop</button>` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<svg><style/></svg><a href="${f.news.data.link}&amp;stop=1">Stop</a>` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<svg data-x=a/><style/></svg><a href="${f.news.data.link}&amp;stop=1">Stop</a>` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<svg><a xlink:href="${f.news.data.link}&amp;stop=1">Stop</a></svg>` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<p>${TRUSTED_SITE}<wbr>${relPath}&amp;stop=1</p>` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<p>${TRUSTED_SITE}<abbr title="c">${relPath}&amp;stop=1</abbr></p>` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<p>https://other-store.example/receipt&nbsp;${f.news.data.link}&amp;stop=1</p>` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<p>https://other-store.example/receipt&NonBreakingSpace;${f.news.data.link}&amp;stop=1</p>` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<p>https://other-store.example/receipt&hairsp;${f.news.data.link}&amp;stop=1</p>` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<p>https://other-store.example/receipt&emsp13;${f.news.data.link}&amp;stop=1</p>` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<p>https://other-store.example/receipt&ThickSpace;${f.news.data.link}&amp;stop=1</p>` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<p>https://other-store.example/receipt&nbsp${relPath}&amp;stop=1</p>` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<!-- note --!><a href="${f.news.data.link}&amp;stop=1">Stop</a>` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<a href="${crlfInPath}&amp;stop=1">Stop</a>` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<a href="${dotSegment}&amp;stop=1">Stop</a>` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<a href="${tabInPath}&amp;stop=1">Stop</a>` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<a href="${newlineInPath}&amp;stop=1">Stop</a>` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<a href="${periodHost}&amp;stop=1">Stop</a>` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<a href="${f.news.data.link}&amp;num&amp;stop=1">Stop</a>` },
    { to: contact.email, subject: "Reminder", text: "No link here", html: `<!--><a href="${f.news.data.link}&amp;stop=1">Stop</a>` },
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

  // Absent or malformed site.url fails closed with CART_EMAIL_UNREAD for absolute/protocol-relative/<base> stop links and mixed relative+absolute cart links, while allowing non-HTTP scheme confirmations.
  for (const siteUrl of ["", undefined, "not-a-url"]) {
    const ctx = { ...f.ctx, site: { ...f.ctx.site, url: siteUrl } };
    const unreadAbs = await f.send({ ...cartEmail(f.news.data.link), html: undefined }, ctx).then(() => null, (error) => error);
    assert.match(String(unreadAbs?.message), /^CART_EMAIL_UNREAD: /);
    const unreadBase = await f.send({ to: contact.email, subject: "Reminder", text: "No link", html: `<base href="${TRUSTED_SITE}/"><a href="${pathRelNoLead}&amp;stop=1">Stop</a>` }, ctx).then(() => null, (error) => error);
    assert.match(String(unreadBase?.message), /^CART_EMAIL_UNREAD: /);
    const unreadSyntheticBase = await f.send({ to: contact.email, subject: "Reminder", text: "No link", html: `<base href="http://a.invalid/"><a href="${pathRelNoLead}&amp;stop=1">Stop</a>` }, ctx).then(() => null, (error) => error);
    assert.match(String(unreadSyntheticBase?.message), /^CART_EMAIL_UNREAD: /);
    const unreadRelBaseAbsSynthetic = await f.send({ to: contact.email, subject: "Reminder", text: "No link", html: `<base href="/cart/"><a href="http://a.invalid${relPath}&amp;stop=1">Stop</a>` }, ctx).then(() => null, (error) => error);
    assert.match(String(unreadRelBaseAbsSynthetic?.message), /^CART_EMAIL_UNREAD: /);
    const unreadBackslashAuth = await f.send({ to: contact.email, subject: "Reminder", text: "No link", html: `<base href="/cart/"><a href="/\\x${relPath}&amp;stop=1">Stop</a>` }, ctx).then(() => null, (error) => error);
    assert.match(String(unreadBackslashAuth?.message), /^CART_EMAIL_UNREAD: /);
    const unreadBackslashNoBase = await f.send({ to: contact.email, subject: "Reminder", text: "No link", html: `<a href="/\\${localHost}${relPath}&amp;stop=1">Stop</a>` }, ctx).then(() => null, (error) => error);
    assert.match(String(unreadBackslashNoBase?.message), /^CART_EMAIL_UNREAD: /);
    const unreadBackslashDummy = await f.send({ to: contact.email, subject: "Reminder", text: "No link", html: `<base href="/cart/"><a href="/\\a.invalid${relPath}&amp;stop=1">Stop</a>` }, ctx).then(() => null, (error) => error);
    assert.match(String(unreadBackslashDummy?.message), /^CART_EMAIL_UNREAD: /);
    const refusedRelBase = await f.send({ to: contact.email, subject: "Reminder", text: "No link", html: `<base href="/cart/"><a href="${pathRelNoLead.slice(5)}&amp;stop=1">Stop</a>` }, ctx).then(() => null, (error) => error);
    assert.match(String(refusedRelBase?.message), /^CART_EMAIL_STOPPED: /);
    const unreadProto = await f.send({ to: contact.email, subject: "Reminder", text: `Stop: ${protoRel}&stop=1` }, ctx).then(() => null, (error) => error);
    assert.match(String(unreadProto?.message), /^CART_EMAIL_UNREAD: /);
    const unreadParenProto = await f.send({ to: contact.email, subject: "Reminder", text: `Stop:(${protoRel}&stop=1)` }, ctx).then(() => null, (error) => error);
    assert.match(String(unreadParenProto?.message), /^CART_EMAIL_UNREAD: /);
    const unreadMixed = await f.send({ to: contact.email, subject: "Reminder", text: `Stop: ${relPath}&stop=1`, html: `<a href="${f.news.data.link}&amp;stop=1">Stop</a>` }, ctx).then(() => null, (error) => error);
    assert.match(String(unreadMixed?.message), /^CART_EMAIL_UNREAD: /);
    const unreadMixedNonStop = await f.send({ to: contact.email, subject: "Reminder", text: `Stop: ${relPath}&stop=1`, html: `<a href="${f.news.data.link}">Cart</a>` }, ctx).then(() => null, (error) => error);
    assert.match(String(unreadMixedNonStop?.message), /^CART_EMAIL_UNREAD: /);
    const refusedRelative = await f.send({ ...cartEmail(f.news.data.link), text: `Stop: ${relPath}&stop=1`, html: undefined }, ctx).then(() => null, (error) => error);
    assert.match(String(refusedRelative?.message), /^CART_EMAIL_STOPPED: /);
    const refusedDocRelative = await f.send({ to: contact.email, subject: "Reminder", text: "No link", html: `<a href="${pathRelNoLead}&amp;stop=1">Stop</a>` }, ctx).then(() => null, (error) => error);
    assert.match(String(refusedDocRelative?.message), /^CART_EMAIL_STOPPED: /);
    const unreadSingleSlashHttps = await f.send({ to: contact.email, subject: "Reminder", text: "No link", html: `<a href="https:${relPath}&amp;stop=1">Stop</a>` }, ctx).then(() => null, (error) => error);
    assert.match(String(unreadSingleSlashHttps?.message), /^CART_EMAIL_UNREAD: /);
    const unreadSingleSlashHttp = await f.send({ to: contact.email, subject: "Reminder", text: "No link", html: `<a href="http:${relPath}&amp;stop=1">Stop</a>` }, ctx).then(() => null, (error) => error);
    assert.match(String(unreadSingleSlashHttp?.message), /^CART_EMAIL_UNREAD: /);
    const unreadSingleSlashHttpsBase = await f.send({ to: contact.email, subject: "Reminder", text: "No link", html: `<base href="https:/cart/"><a href="${pathRelNoLead.slice(5)}&amp;stop=1">Stop</a>` }, ctx).then(() => null, (error) => error);
    assert.match(String(unreadSingleSlashHttpsBase?.message), /^CART_EMAIL_UNREAD: /);
    const unreadSingleSlashText = await f.send({ to: contact.email, subject: "Reminder", text: `Stop: https:${relPath}&stop=1` }, ctx).then(() => null, (error) => error);
    assert.match(String(unreadSingleSlashText?.message), /^CART_EMAIL_UNREAD: /);
    const unreadSingleSlashHtmlText = await f.send({ to: contact.email, subject: "Reminder", text: "No link", html: `<p>Stop: https:${relPath}&amp;stop=1</p>` }, ctx).then(() => null, (error) => error);
    assert.match(String(unreadSingleSlashHtmlText?.message), /^CART_EMAIL_UNREAD: /);
    const unreadSingleSlashParen = await f.send({ to: contact.email, subject: "Reminder", text: `Stop:(https:${relPath}&stop=1)` }, ctx).then(() => null, (error) => error);
    assert.match(String(unreadSingleSlashParen?.message), /^CART_EMAIL_UNREAD: /);
    const unreadZeroSlashText = await f.send({ to: contact.email, subject: "Reminder", text: `Stop: https:${pathRelNoLead}&stop=1` }, ctx).then(() => null, (error) => error);
    assert.match(String(unreadZeroSlashText?.message), /^CART_EMAIL_UNREAD: /);
    assert.equal((await f.send({ ...orderEmail, text: `Download: ftp://${localHost}/cart/c/missing?key=x&stop=1`, html: `<a href="ftp://${localHost}/cart/c/missing?key=x&amp;stop=1">FTP</a>` }, ctx)).subject, "Order #1041 confirmed");
    assert.equal((await f.send({ ...orderEmail, text: `Calendar: webcal://${localHost}/cart/c/missing?key=x&stop=1` }, ctx)).subject, "Order #1041 confirmed");
    assert.equal((await f.send({ ...orderEmail, text: `Git: git+${TRUSTED_SITE}/cart/c/missing?key=x&stop=1` }, ctx)).subject, "Order #1041 confirmed");
  }
  // IDN store origins (Punycode) and ASCII ligature/compat entities match in HTML anchor hostnames.
  for (const [punyOrigin, host] of [
    ["https://xn--caf-dma.example", "caf&eacute;.example"],
    ["https://xn--caf-dma.example", "caf&Eacute;.example"],
    ["https://xn--caf-dma.example", "caf&eacute.example"],
    ["https://xn--ll-0ea.example", "l&centerdot;l.example"],
    ["https://xn--ll-0ea.example", "l&CenterDot;l.example"],
    ["https://xn--xka.example", "&gacute;.example"],
    ["https://store.example", "stor&expectation;.example"],
    ["https://xn--mxa.example", "&alpha;.example"],
    ["https://xn--bya.example", "&ohm;.example"],
    ["https://xn--5ca.example", "&angst;.example"],
    ["https://c.example", "&Copf;.example"],
    ["https://fj.example", "&fjlig;.example"],
    ["https://ff.example", "&fflig;.example"],
    ["https://fi.example", "&filig;.example"],
    ["https://xn--tfa.example", "&lstrok;.example"],
    ["https://xn--80a.example", "&acy;.example"],
  ]) {
    const idnCtx = { ...f.ctx, site: { ...f.ctx.site, url: punyOrigin } };
    const refusedIdn = await f.send({ to: contact.email, subject: "Reminder", text: "No link", html: `<a href="https://${host}${relPath}&amp;stop=1">Stop</a>` }, idnCtx).then(() => null, (error) => error);
    assert.match(String(refusedIdn?.message), /^CART_EMAIL_STOPPED: /, `${punyOrigin} / ${host}`);
  }
  assert.equal((await f.send({ ...orderEmail, html: `<p>https://other-store.example<a href="https://other-store.example/cart/c/missing?key=x&amp;stop=1">/cart/c/missing?key=x&amp;stop=1</a></p>` })).subject, "Order #1041 confirmed");
  assert.equal((await f.send({ ...orderEmail, html: `<div href="${f.news.data.link}&amp;stop=1">Receipt</div>` })).subject, "Order #1041 confirmed");

  const mixed = { ...cartEmail(f.news.data.link), text: `Other: https://other.example/cart/c/x?stop=1\nStop: ${f.news.data.link}&stop=1` };
  const refusedMixed = await f.send(mixed).then(() => null, (error) => error);
  assert.match(String(refusedMixed?.message), /^CART_EMAIL_STOPPED: /);
});

test("multiple capability IDs allow up to 16 aliases of one live cart, terminally refuse >16 without read-budget loop, and refuse distinct-cart/paid/HTML-encoded pairs", async (t) => {
  const f = await left(t);
  const mintAlias = async (label, cartId) => {
    const capId = `cap_${label}_${crypto.randomUUID().slice(0, 8)}`;
    await f.ctx.storage.checkout_guest_capabilities.put(capId, {
      recordKind: "guest-checkout-capability",
      capabilityId: capId,
      cartId,
      verifier: "v",
      siteBinding: TRUSTED_SITE,
      createdAt: new Date().toISOString(),
      expiresAt: String(NOW + 86_400),
    });
    return capId;
  };
  // 5 and 16 distinct capability aliases pointing to the SAME live cart resolve cleanly.
  const aliases = [];
  for (let i = 0; i < 17; i += 1) aliases.push(await mintAlias(`same_${i}`, f.cartId));
  const fiveAliasMsg = {
    to: contact.email,
    subject: "Reminder",
    text: aliases.slice(0, 5).map((id) => `${TRUSTED_SITE}/cart/c/${id}?key=k&stop=1`).join("\n"),
  };
  assert.equal((await f.send(fiveAliasMsg)).subject, "Reminder");
  const sixteenAliasMsg = {
    to: contact.email,
    subject: "Reminder",
    text: aliases.slice(0, 16).map((id) => `${TRUSTED_SITE}/cart/c/${id}?key=k&stop=1`).join("\n"),
  };
  assert.equal((await f.send(sixteenAliasMsg)).subject, "Reminder");

  // Store REAL second cart records (one paid, one live) + real stored capability records so mixed-cart tests truly exercise `cid !== cartId`.
  const liveStored = (await f.carts.getVersioned(f.cartId)).value;
  const paidCartId = `cart_paid_${crypto.randomUUID().slice(0, 8)}`;
  const paidRec = structuredClone(liveStored);
  paidRec.cartId = paidCartId;
  paidRec.attempts.at(-1).phase = "paid";
  await f.carts.put(paidCartId, paidRec);
  const paidCap = await mintAlias("paid", paidCartId);

  const otherLiveCartId = `cart_other_live_${crypto.randomUUID().slice(0, 8)}`;
  const otherLiveRec = structuredClone(liveStored);
  otherLiveRec.cartId = otherLiveCartId;
  await f.carts.put(otherLiveCartId, otherLiveRec);
  const otherLiveCap = await mintAlias("other_live", otherLiveCartId);

  // Comma-separated adjacent angle-bracketed URLs in plain text and entity-encoded HTML text are split and evaluated independently.
  const liveCap = new URL(f.news.data.link).pathname.split("/").pop();
  const paidLink = `${TRUSTED_SITE}/cart/c/${paidCap}?key=k1`;
  const otherLiveLink = `${TRUSTED_SITE}/cart/c/${otherLiveCap}?key=k2`;
  for (const msg of [
    // Two distinct LIVE carts (both capabilities stored and both carts live) MUST refuse via `cid !== cartId`.
    { to: contact.email, subject: "Reminder", text: `Stop A: ${f.news.data.link}&stop=1\nStop B: ${otherLiveLink}&stop=1` },
    { to: contact.email, subject: "Reminder", text: `<${f.news.data.link}>,<${paidLink}&stop=1>` },
    { to: contact.email, subject: "Reminder", text: "See HTML", html: `<p>&#60;/cart/c/${liveCap}?key=x&#62;,&#60;/cart/c/${paidCap}?key=y&amp;stop=1&#62;</p>` },
    { to: contact.email, subject: "Reminder", text: "See HTML", html: `<p>&lt;/cart/c/${liveCap}?key=x&gt;,&lt;/cart/c/${paidCap}?key=y&amp;stop=1&gt;</p>` },
    // Paid return-to-cart link (no stop=1) paired with a different live cart's stop link is refused.
    { to: contact.email, subject: "Reminder", text: `Return: ${paidLink}\nStop: ${f.news.data.link}&stop=1` },
    { to: contact.email, subject: "Reminder", text: "See HTML", html: `<a href="${paidLink}">Return to cart</a> <a href="${f.news.data.link}&amp;stop=1">Stop</a>` },
    // Live plaintext stop link + finished HTML stop link is refused.
    { to: contact.email, subject: "Reminder", text: `Stop: ${f.news.data.link}&stop=1`, html: `<a href="${paidLink}&amp;stop=1">Stop</a>` },
  ]) {
    const refused = await f.send(msg).then(() => null, (error) => error);
    assert.match(String(refused?.message), /^CART_EMAIL_FINISHED: /, JSON.stringify(msg));
  }

  // >16 distinct IDs (17 valid aliases OR 50 missing IDs) fail terminally with CART_EMAIL_FINISHED and 0 capability reads; <=16 missing IDs short-circuit at 1 read.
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
  const seventeenAliasMsg = {
    to: contact.email,
    subject: "Reminder",
    text: aliases.map((id) => `${TRUSTED_SITE}/cart/c/${id}?key=k&stop=1`).join("\n"),
  };
  const refusedOverCap = await f.send(seventeenAliasMsg, countedCtx).then(() => null, (error) => error);
  assert.match(String(refusedOverCap?.message), /^CART_EMAIL_FINISHED: /);
  assert.equal(capReads, 0);
  const manyLinks = Array.from({ length: 50 }, (_, i) => `${TRUSTED_SITE}/cart/c/cap_${i}?key=k&stop=1`).join("\n");
  const refusedMany = await f.send({ to: contact.email, subject: "Reminder", text: manyLinks }, countedCtx).then(() => null, (error) => error);
  assert.match(String(refusedMany?.message), /^CART_EMAIL_FINISHED: /);
  assert.equal(capReads, 0);
  const tenMissingLinks = Array.from({ length: 10 }, (_, i) => `${TRUSTED_SITE}/cart/c/cap_${i}?key=k&stop=1`).join("\n");
  const refusedTenMissing = await f.send({ to: contact.email, subject: "Reminder", text: tenMissingLinks }, countedCtx).then(() => null, (error) => error);
  assert.match(String(refusedTenMissing?.message), /^CART_EMAIL_FINISHED: /);
  assert.equal(capReads, 1);

  // Opt-out still takes precedence over >16 aliases (returns CART_EMAIL_STOPPED).
  await cartGuestCheckout(f.runtime, { stop: true }, { [GUEST_CAPABILITY_HEADER]: linkKey(f.news.data.link) }, f.stops);
  const stoppedOverCap = await f.send(seventeenAliasMsg, countedCtx).then(() => null, (error) => error);
  assert.match(String(stoppedOverCap?.message), /^CART_EMAIL_STOPPED: /);
  assert.equal(f.delivered.length, 2);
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

  // Also test expiry straddling the final consent read AFTER c1 succeeded (c2 observes expiry -> CART_EMAIL_FINISHED).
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
  assert.equal(finalStopReads, 3);

  // If the shopper extends expiry after c1 and before the old deadline, and stop() finishes after the old deadline, c2 sees the new revision and returns retryable CART_EMAIL_UNREAD (never terminal CART_EMAIL_FINISHED).
  clockMs = (NOW + 1) * 1000;
  let extStopReads = 0, extCartReads = 0;
  const extendedCtx = {
    ...f.ctx,
    storage: {
      ...f.ctx.storage,
      checkout_carts: {
        async getVersioned(id) {
          extCartReads += 1;
          return f.carts.getVersioned(id);
        },
      },
      cart_email_stops: {
        async get(key) {
          extStopReads += 1;
          const val = await f.stops.get(key);
          if (extStopReads === 2) {
            const cur = await f.carts.getVersioned(f.cartId);
            const extended = structuredClone(cur.value);
            extended.cartExpires = String(NOW + 100);
            assert.equal((await f.carts.compareAndSet(f.cartId, cur.revision, extended)).applied, true);
            clockMs = (NOW + 10) * 1000;
          }
          return val;
        },
      },
    },
  };
  const unreadExtended = await refuseStoppedCartEmail({ message: cartEmail(f.news.data.link), source: "dinkus-email" }, extendedCtx).then(() => null, (error) => error);
  assert.match(String(unreadExtended?.message), /^CART_EMAIL_UNREAD: /);
  assert.equal(extStopReads, 2);
  assert.equal(extCartReads, 2);

  // If c2 snapshots the old expiry before the deadline, the shopper extends expiry before the deadline, and c2 resumes after the old deadline, live(c2, t2) uses t2 (captured before c2) and does NOT return terminal CART_EMAIL_FINISHED.
  const s2 = await f.carts.getVersioned(f.cartId);
  const r2 = structuredClone(s2.value);
  r2.cartExpires = String(NOW + 5);
  assert.equal((await f.carts.compareAndSet(f.cartId, s2.revision, r2)).applied, true);
  clockMs = (NOW + 1) * 1000;
  let c2Reads = 0;
  const c2ExtendCtx = {
    ...f.ctx,
    storage: {
      ...f.ctx.storage,
      checkout_carts: {
        async getVersioned(id) {
          c2Reads += 1;
          const snap = await f.carts.getVersioned(id);
          if (c2Reads === 2) {
            const extended = structuredClone(snap.value);
            extended.cartExpires = String(NOW + 100);
            assert.equal((await f.carts.compareAndSet(f.cartId, snap.revision, extended)).applied, true);
            clockMs = (NOW + 10) * 1000;
          }
          return snap;
        },
      },
    },
  };
  const allowedC2 = await refuseStoppedCartEmail({ message: cartEmail(f.news.data.link), source: "dinkus-email" }, c2ExtendCtx);
  assert.equal(allowedC2.to, contact.email);
  assert.equal(c2Reads, 2);
});

test("double-collect getVersioned catches payment, stop+pay races, and live cart revision changes", async (t) => {
  const markPaid = async (f) => {
    const s = await f.carts.getVersioned(f.cartId);
    const rec = structuredClone(s.value);
    rec.attempts.at(-1).phase = "paid";
    await f.carts.compareAndSet(f.cartId, s.revision, rec);
  };

  // 1. Payment (without opt-out) occurring between c1 and c2 is caught by c2 -> CART_EMAIL_FINISHED (after re-checking stop list).
  const fPaid = await left(t);
  let payStopReads = 0, payCartReads = 0;
  const paidDuringFinalStopCtx = {
    ...fPaid.ctx,
    storage: {
      ...fPaid.ctx.storage,
      checkout_carts: {
        async getVersioned(id) {
          payCartReads += 1;
          return fPaid.carts.getVersioned(id);
        },
      },
      cart_email_stops: {
        async get(key) {
          payStopReads += 1;
          const val = await fPaid.stops.get(key);
          if (payStopReads === 2) await markPaid(fPaid);
          return val;
        },
      },
    },
  };
  const refusedPaidLate = await fPaid.send(cartEmail(fPaid.news.data.link), paidDuringFinalStopCtx).then(() => null, (error) => error);
  assert.match(String(refusedPaidLate?.message), /^CART_EMAIL_FINISHED: /);
  assert.equal(payStopReads, 3);
  assert.equal(payCartReads, 2);
  assert.equal(fPaid.delivered.length, 0);

  // 2. Opt-out + payment occurring between initial consent read and c1 returns CART_EMAIL_STOPPED (never CART_EMAIL_FINISHED).
  const fStopPay1 = await left(t);
  let sp1StopReads = 0, sp1CartReads = 0;
  const stopPayBeforeC1Ctx = {
    ...fStopPay1.ctx,
    storage: {
      ...fStopPay1.ctx.storage,
      checkout_carts: {
        async getVersioned(id) {
          sp1CartReads += 1;
          return fStopPay1.carts.getVersioned(id);
        },
      },
      cart_email_stops: {
        async get(key) {
          sp1StopReads += 1;
          const val = await fStopPay1.stops.get(key);
          if (sp1StopReads === 1) {
            await cartGuestCheckout(fStopPay1.runtime, { stop: true }, { [GUEST_CAPABILITY_HEADER]: linkKey(fStopPay1.news.data.link) }, fStopPay1.stops);
            await markPaid(fStopPay1);
          }
          return val;
        },
      },
    },
  };
  const refusedStopPay1 = await fStopPay1.send(cartEmail(fStopPay1.news.data.link), stopPayBeforeC1Ctx).then(() => null, (error) => error);
  assert.match(String(refusedStopPay1?.message), /^CART_EMAIL_STOPPED: /);
  assert.equal(sp1StopReads, 2);
  assert.equal(sp1CartReads, 1);
  assert.equal(fStopPay1.delivered.length, 0);

  // 3. Opt-out + payment occurring between stops.get #2 and c2 also returns CART_EMAIL_STOPPED (never CART_EMAIL_FINISHED).
  const fStopPay2 = await left(t);
  let sp2StopReads = 0, sp2CartReads = 0;
  const stopPayBeforeC2Ctx = {
    ...fStopPay2.ctx,
    storage: {
      ...fStopPay2.ctx.storage,
      checkout_carts: {
        async getVersioned(id) {
          sp2CartReads += 1;
          return fStopPay2.carts.getVersioned(id);
        },
      },
      cart_email_stops: {
        async get(key) {
          sp2StopReads += 1;
          const val = await fStopPay2.stops.get(key);
          if (sp2StopReads === 2) {
            await cartGuestCheckout(fStopPay2.runtime, { stop: true }, { [GUEST_CAPABILITY_HEADER]: linkKey(fStopPay2.news.data.link) }, fStopPay2.stops);
            await markPaid(fStopPay2);
          }
          return val;
        },
      },
    },
  };
  const refusedStopPay2 = await fStopPay2.send(cartEmail(fStopPay2.news.data.link), stopPayBeforeC2Ctx).then(() => null, (error) => error);
  assert.match(String(refusedStopPay2?.message), /^CART_EMAIL_STOPPED: /);
  assert.equal(sp2StopReads, 3);
  assert.equal(sp2CartReads, 2);
  assert.equal(fStopPay2.delivered.length, 0);

  // 4. Cart emptied and refilled (revision changes while remaining live) between c1 and c2 fails retryable CART_EMAIL_UNREAD.
  const fRev = await left(t);
  let revStopReads = 0, revCartReads = 0;
  const revMismatchCtx = {
    ...fRev.ctx,
    storage: {
      ...fRev.ctx.storage,
      checkout_carts: {
        async getVersioned(id) {
          revCartReads += 1;
          return fRev.carts.getVersioned(id);
        },
      },
      cart_email_stops: {
        async get(key) {
          revStopReads += 1;
          const val = await fRev.stops.get(key);
          if (revStopReads === 2) {
            const seen = await cartGuestCheckout(fRev.runtime, {}, fRev.headers);
            const emptied = await cartGuestCheckout(fRev.runtime, { version: seen.cart.version, lines: [] }, fRev.headers);
            await cartGuestCheckout(fRev.runtime, { version: emptied.cart.version, lines: [{ catalogItemId: "hat", quantity: 1 }] }, fRev.headers);
          }
          return val;
        },
      },
    },
  };
  const refusedRevMismatch = await fRev.send(cartEmail(fRev.news.data.link), revMismatchCtx).then(() => null, (error) => error);
  assert.match(String(refusedRevMismatch?.message), /^CART_EMAIL_UNREAD: /);
  assert.equal(revStopReads, 2);
  assert.equal(revCartReads, 2);
  assert.equal(fRev.delivered.length, 0);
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

  // Also test opt-out occurring during/after c1 on a fresh cart -> caught by stops.get #2 before c2 even runs.
  const f2 = await left(t);
  let cartReads = 0, stopReads2 = 0;
  const racedAfterCartCtx = {
    ...f2.ctx,
    storage: {
      ...f2.ctx.storage,
      checkout_carts: {
        async getVersioned(id) {
          cartReads += 1;
          const record = await f2.carts.getVersioned(id);
          if (cartReads === 1) {
            await cartGuestCheckout(f2.runtime, { stop: true }, { [GUEST_CAPABILITY_HEADER]: linkKey(f2.news.data.link) }, f2.stops);
          }
          return record;
        },
      },
      cart_email_stops: {
        async get(key) {
          stopReads2 += 1;
          return f2.stops.get(key);
        },
      },
    },
  };
  const refusedAfterCart = await f2.send(cartEmail(f2.news.data.link), racedAfterCartCtx).then(() => null, (error) => error);
  assert.match(String(refusedAfterCart?.message), /^CART_EMAIL_STOPPED: /);
  assert.equal(cartReads, 1);
  assert.equal(stopReads2, 2);
  assert.equal(f2.delivered.length, 0);
});
