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
import { refuseStoppedCartEmail, remindCarts } from "../../../dist/features/checkout/remind.js";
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

