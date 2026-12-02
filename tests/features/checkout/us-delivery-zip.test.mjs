import assert from 'node:assert/strict';
import test from 'node:test';
import { captureCheckoutContact, isCheckoutContactSnapshot, normalizeCheckoutDelivery } from '../../../dist/features/checkout-contact/index.js';
import { startCheckout } from '../../../dist/features/checkout/index.js';
import { openStore, fixture, cart, syntheticDelivery } from './fixture.mjs';

const email = 'zip-fixture@example.test';
const billing = { name: 'Bill Payer', line1: '9 Billing Way', city: 'Billtown', postalCode: '00009', country: 'US' };
const requirements = (shippingCountries = ['US']) => async () => ({ requirePhoneNumber: false, shippingCountries, revision: 'zip-v1' });
const deliveryWith = (postalCode, overrides = {}) => ({ ...syntheticDelivery, ...overrides, postalCode });
const capture = (delivery, countries) => captureCheckoutContact({ email, delivery, billing }, requirements(countries), true);
const validZips = ['90001', '96701', '00000', '90001-4321', '900014321', '  90001  ', ' 90001-4321 '];
const invalidZips = ['9001', '900012', 'ABCDE', '90001-12', '90001-12345', '1234-5678', '90001-',
  '-4321', '90 001', '90001 4321', '90001--4321'];

test('new US physical capture accepts 5-digit, ZIP+4 and 9-digit codes, preserving trimmed text', async () => {
  for (const postalCode of validZips) {
    const snapshot = await capture(deliveryWith(postalCode));
    assert.equal(snapshot.contact.delivery.postalCode, postalCode.trim(), postalCode);
    assert.ok(Object.isFrozen(snapshot.contact.delivery));
  }
});

test('US physical capture rejects malformed delivery ZIP codes with DELIVERY_INVALID', async () => {
  for (const postalCode of invalidZips) {
    await assert.rejects(capture(deliveryWith(postalCode)), { code: 'DELIVERY_INVALID' }, postalCode);
  }
  await assert.rejects(capture(deliveryWith('')), { code: 'DELIVERY_REQUIRED' });
});

test('shared normalization and snapshots keep the unrestricted postalCode contract', () => {
  for (const postalCode of ['9001', 'ABCDE', '90001-12', 'M5V 1A1']) {
    const delivery = deliveryWith(postalCode);
    const normalized = normalizeCheckoutDelivery(delivery);
    assert.equal(normalized.postalCode, postalCode);
    assert.equal(isCheckoutContactSnapshot({ schema: 'dinkuskit.commerce.checkout-contact/v1',
      contact: { email, delivery: normalized }, revision: null, requirePhoneNumber: false }), true);
  }
});

test('rejected US ZIP attempts cannot write, reserve stock or initiate payment', async t => {
  const opened = openStore(':memory:'); t.after(() => opened.db.close());
  const f = fixture(opened.store);
  let writes = 0, payments = 0, associations = 0;
  const compareAndSet = f.execution.store.compareAndSet;
  f.execution.store.compareAndSet = (...args) => { writes++; return compareAndSet(...args); };
  f.execution.payments.ensureSession = async () => { payments++; throw Error('unexpected payment'); };
  f.execution.paymentAssociations = { async claim() { associations++; return true; } };
  for (const postalCode of invalidZips) {
    await assert.rejects(startCheckout(f.execution, 'rejected', { lines: cart, contact: { email, delivery: deliveryWith(postalCode), billing } }), { code: 'DELIVERY_INVALID' });
    assert.equal(await f.execution.store.read('rejected'), null);
  }
  assert.deepEqual({ writes, payments, associations, reserves: f.counts().reserveCalls, holds: f.holds.size, sessions: f.sessions.size },
    { writes: 0, payments: 0, associations: 0, reserves: 0, holds: 0, sessions: 0 });
  // The same checkout still admits a valid ZIP and reaches payment.
  f.execution.payments.ensureSession = async () => ({ outcome: 'unknown' });
  const accepted = await startCheckout(f.execution, 'accepted', { lines: cart, contact: { email, delivery: deliveryWith('90001-4321'), billing } });
  assert.equal(accepted.contactSnapshot.contact.delivery.postalCode, '90001-4321');
  assert.ok(writes > 0);
  assert.equal(f.counts().reserveCalls, 1);
});

test('valid 5-digit and ZIP+4 delivery ZIPs proceed to a payment session', async t => {
  for (const [i, postalCode] of ['90001', '96701', '90001-4321', '900014321'].entries()) {
    const opened = openStore(':memory:'); t.after(() => opened.db.close());
    const f = fixture(opened.store);
    const accepted = await startCheckout(f.execution, `valid-${i}`, { lines: cart, contact: { email, delivery: deliveryWith(postalCode), billing } });
    assert.equal(accepted.contactSnapshot.contact.delivery.postalCode, postalCode);
    assert.equal(accepted.phase, 'paying');
    assert.equal(f.sessions.size, 1);
    assert.equal(f.counts().reserveCalls, 1);
  }
});

test('separate billing and non-US delivery ZIPs are unaffected', async () => {
  for (const postalCode of ['9001', 'ABCDE', '90001-12']) {
    const malformedBilling = { ...billing, postalCode };
    const withBilling = await captureCheckoutContact({ email, delivery: deliveryWith('90001'), billing: malformedBilling }, requirements(), true);
    assert.equal(withBilling.contact.billing.postalCode, postalCode);
    assert.equal(withBilling.contact.delivery.postalCode, '90001');
  }
  const canadian = { ...deliveryWith('M5V 1A1'), country: ' ca ' };
  assert.equal((await capture(canadian, ['CA'])).contact.delivery.postalCode, 'M5V 1A1');
  const british = { ...deliveryWith('SW1A 1AA'), country: 'GB' };
  assert.equal((await capture(british, ['GB'])).contact.delivery.postalCode, 'SW1A 1AA');
});

test('digital-only checkout discards delivery without ZIP or region checks', async t => {
  const opened = openStore(':memory:'); t.after(() => opened.db.close());
  const f = fixture(opened.store, false);
  for (const item of f.execution.catalog.catalog.records.values()) item.fulfillment = 'digital';
  f.execution.loadCheckoutContactRequirements = requirements([]);
  f.setPayment('paid');
  for (const [i, delivery] of [deliveryWith('9001'), deliveryWith('ABCDE'), deliveryWith('90001-12')].entries()) {
    const paid = await startCheckout(f.execution, `digital-${i}`, { lines: cart, contact: { email, delivery, billing } });
    assert.equal(paid.phase, 'paid');
    assert.deepEqual(paid.order.contactSnapshot.contact, { email, billing });
  }
});

test('legacy active physical attempts replay with stored malformed ZIP untouched', async t => {
  const opened = openStore(':memory:'); t.after(() => opened.db.close());
  const f = fixture(opened.store);
  const first = await startCheckout(f.execution, 'active', { lines: cart, contact: { email, delivery: deliveryWith('90001'), billing } });
  assert.equal(first.phase, 'paying');
  const stored = await f.execution.store.read('active');
  stored.record.attempts[0].contactSnapshot.contact.delivery = deliveryWith('9001');
  assert.equal(await f.execution.store.compareAndSet('active', stored.version, stored.record), true);
  let requirementReads = 0;
  f.execution.loadCheckoutContactRequirements = async () => { requirementReads++; return { requirePhoneNumber: true, shippingCountries: [], revision: 'changed' }; };
  f.setPayment('paid');
  const replay = await startCheckout(f.execution, 'active', { lines: cart });
  assert.equal(replay.attemptId, first.attemptId);
  assert.equal(replay.phase, 'paid');
  assert.equal(replay.order.contactSnapshot.contact.delivery.postalCode, '9001');
  assert.equal(requirementReads, 0);
  assert.equal(f.counts().reserveCalls, 1);
});
