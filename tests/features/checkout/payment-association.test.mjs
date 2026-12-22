import assert from "node:assert/strict";
import test from "node:test";

import { createCheckoutPaymentAssociationPort, startCheckout } from "../../../dist/features/checkout/index.js";
import registryPlugin from "../../../dist/sandbox/plugin.mjs";
import registryDescriptor from "../../../dist/sandbox/index.mjs";
import { cart, fixture, withSyntheticCheckoutContact } from "./fixture.mjs";

test("the Registry build keeps the public guest routes and additive association storage", () => {
  assert.ok(registryDescriptor.storage.checkout_payment_associations);
  assert.ok(registryPlugin.routes["checkout/guest/prepare"]);
  assert.ok(registryPlugin.routes["checkout/guest/start"]);
  assert.ok(registryPlugin.routes["checkout/guest/cart"]);
  assert.equal(registryPlugin.routes["checkout/guest/status"], undefined);
});

test("failed association claim makes no payment session or inventory hold", async () => {
  let saved = null, revision = 0;
  const f = fixture({
    async read() { return saved ? { version: String(revision), record: structuredClone(saved) } : null; },
    async compareAndSet(id, version, record) {
      if ((saved ? String(revision) : null) !== version) return false;
      saved = structuredClone(record); revision++; return true;
    },
  }, false);
  f.execution.paymentAssociations = {
    async claim() { throw new Error("association CAS unavailable"); },
    async get() { return null; },
  };
  await assert.rejects(() => startCheckout(f.execution, "association-failure-cart", withSyntheticCheckoutContact(cart)), /association CAS unavailable/);
  assert.equal(f.sessions.size, 0);
  assert.equal(f.holds.size, 0);
  assert.equal(saved.attempts.length, 1);
  assert.equal(saved.attempts[0].phase, "reserving");
});

test("association storage rejects malformed and stored-key-mismatched records", async () => {
  const records = new Map([[
    "attempt-1",
    { recordKind: "checkout-payment-association", attemptId: "attempt-other", cartId: "cart-1", bindingRef: "binding-1" },
  ]]);
  const port = createCheckoutPaymentAssociationPort({
    async get(key) { return records.get(key) ?? null; },
    async compareAndSet(key, expected, value) {
      if (expected !== null || records.has(key)) return { applied: false };
      records.set(key, value);
      return { applied: true };
    },
  });
  assert.equal(await port.get("attempt-1"), null);
  assert.equal(await port.claim({ recordKind: "checkout-payment-association", attemptId: "attempt-1", cartId: "cart-1", bindingRef: "binding-1" }), false);
  assert.equal(await port.claim({ recordKind: "checkout-payment-association", attemptId: "attempt-2", cartId: "", bindingRef: "binding-1" }), false);
});

test("a lost association insert still counts when the stored claim matches", async () => {
  const stored = new Map();
  const record = { recordKind: "checkout-payment-association", attemptId: "attempt-1", cartId: "cart-1", bindingRef: "binding-1" };
  const port = createCheckoutPaymentAssociationPort({
    async get(key) { return stored.get(key) ?? null; },
    async compareAndSet(key, expected, value) {
      stored.set(key, value);
      return { applied: false };
    },
  });
  assert.equal(await port.claim(record), true);
  assert.deepEqual(await port.get("attempt-1"), record);
  stored.set("attempt-2", { ...record, attemptId: "attempt-2", cartId: "other-cart" });
  const mismatch = createCheckoutPaymentAssociationPort({
    async get(key) { return stored.get(key) ?? null; },
    async compareAndSet() { return { applied: false }; },
  });
  assert.equal(await mismatch.claim({ ...record, attemptId: "attempt-2" }), false);
});
