import { withSyntheticCheckoutContact } from './fixture.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createCheckoutStore, createCheckoutPaymentAssociationPort, startCheckout } from '../../../dist/features/checkout/index.js';
import { fixture, cart } from './fixture.mjs';

// A collection whose every method requires its receiver: an unbound call throws.
class ReceiverCollection {
  constructor() {
    this.records = new Map();
    this.counter = 0;
  }
  nextRevision() {
    return String(++this.counter);
  }
  async get(id) {
    if (this === undefined) throw new Error('get called without receiver');
    const entry = this.records.get(id);
    return entry ? structuredClone(entry.value) : null;
  }
  async put(id, value) {
    if (this === undefined) throw new Error('put called without receiver');
    this.records.set(id, { revision: this.nextRevision(), value: structuredClone(value) });
  }
  async getVersioned(id) {
    if (this === undefined) throw new Error('getVersioned called without receiver');
    const entry = this.records.get(id);
    return entry ? { revision: entry.revision, value: structuredClone(entry.value) } : null;
  }
  async compareAndSet(id, revision, value) {
    if (this === undefined) throw new Error('compareAndSet called without receiver');
    const entry = this.records.get(id);
    if (revision === null) {
      if (entry) return { applied: false };
      this.records.set(id, { revision: this.nextRevision(), value: structuredClone(value) });
      return { applied: true };
    }
    if (!entry || entry.revision !== revision) return { applied: false };
    this.records.set(id, { revision: this.nextRevision(), value: structuredClone(value) });
    return { applied: true };
  }
  async compareAndDelete(id, revision) {
    if (this === undefined) throw new Error('compareAndDelete called without receiver');
    const entry = this.records.get(id);
    if (!entry || entry.revision !== revision) return { applied: false };
    this.records.delete(id);
    return { applied: true };
  }
}

test('receiver-dependent collections delete the new aggregate on a failed association claim and allow retry', async () => {
  const carts = new ReceiverCollection();
  const associations = new ReceiverCollection();
  const store = createCheckoutStore(carts);
  const port = createCheckoutPaymentAssociationPort(associations);
  const f = fixture(store);
  f.execution.paymentAssociations = port;
  f.execution.createAttemptId = () => 'attempt-receiver-one';
  // A conflicting row for the attempt id makes the real port's claim miss.
  await associations.put('attempt-receiver-one', {
    recordKind: 'checkout-payment-association',
    attemptId: 'attempt-receiver-one',
    cartId: 'another-cart',
    bindingRef: 'stripe-test-binding',
  });
  await assert.rejects(
    startCheckout(f.execution, 'guest-cart', withSyntheticCheckoutContact(cart)),
    /Checkout contention; retry/,
  );
  assert.equal(f.holds.size, 0);
  assert.equal(f.sessions.size, 0);
  assert.equal(await store.read('guest-cart'), null);
  assert.equal(carts.records.size, 0);
  f.execution.createAttemptId = () => 'attempt-receiver-two';
  const started = await startCheckout(f.execution, 'guest-cart', withSyntheticCheckoutContact(cart));
  assert.equal(started.attemptId, 'attempt-receiver-two');
  assert.equal(started.phase, 'paying');
  assert.equal((await store.read('guest-cart')).record.attempts.length, 1);
  const claimed = await port.get('attempt-receiver-two');
  assert.equal(claimed.cartId, 'guest-cart');
});
