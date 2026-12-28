import test from 'node:test';
import assert from 'node:assert/strict';
import { validateBlocks } from '@emdash-cms/blocks/server';
import {
  completeOrder,
  correctDelivery,
  createPaidOrderReceiver,
  listOrders,
  ordersBlocks,
  reopenOrder,
} from '../../../dist/features/orders/index.js';
import { ordersMemory } from '../../helpers/orders-memory.mjs';

const usd = minor => ({ currency: 'USD', minor });
const delivery = { name: 'Fixture Shopper', line1: '1 Example Way', city: 'Testville', region: 'NC', postalCode: '28906', country: 'US' };
const paidOrder = (id = 'o1', withAddress = true) => ({
  schema: 'dinkuskit.commerce.paid-order/v1',
  orderId: id,
  receiptId: 'r-' + id,
  attemptId: 'a-' + id,
  paidAt: '2026-10-10T01:00:00Z',
  paymentId: 'pi-' + id,
  lines: [{ catalogItemId: 'hat', quantity: 1, name: 'Hat', unitPrice: usd('1000') }],
  total: usd('1000'),
  ...(withAddress
    ? { contactSnapshot: { schema: 'dinkuskit.commerce.checkout-contact/v1', requirePhoneNumber: false, revision: null, contact: { email: 'shopper@example.com', delivery } } }
    : {}),
});
const fin = (state, seq, extra = {}) => ({ state, captured: 1000, refunded: 0, lost: 0, review: [], seq, ...extra });
const route = input => ({ user: { role: 50 }, ui: { surface: 'admin-page' }, input });
const services = { shippingCountries: async () => ['US'] };
const AT = '2026-10-10T18:00:00.000Z';

async function setup(id = 'o1', initialFinance) {
  const orders = ordersMemory();
  const numbers = ordersMemory();
  const receiver = createPaidOrderReceiver(orders, numbers);
  await receiver.receive(paidOrder(id), initialFinance);
  return {
    orders,
    numbers,
    receiver,
    ctx: { storage: { orders, order_numbers: numbers } },
    row: () => orders.rows.get(id)?.value,
  };
}

test('D2: missing initial revision defaults to 1 and bumps to 2 when entering stopped', async () => {
  const { orders, receiver, row } = await setup();
  // Simulate a pre-revision record without revision field.
  const current = orders.rows.get('o1');
  const { revision: _r, ...withoutRev } = current.value;
  orders.rows.set('o1', { ...current, value: withoutRev });
  await receiver.finance('o1', fin('refunded', 1, { refunded: 1000 }));
  assert.equal(row().revision, 2);
  assert.equal(row().shipKey, '');
});

test('D2/D5: partial refund stays shippable with no revision bump; stopped states bump revision and clear shipKey', async () => {
  for (const [state, extra] of [
    ['refunded', { refunded: 1000 }],
    ['voided', { refunded: 1000 }],
    ['disputed', {}],
    ['dispute_lost', { lost: 1000 }],
  ]) {
    const { receiver, orders, row } = await setup('o-' + state, fin('paid', 1));
    assert.equal(row().revision, 1);
    assert.ok(row().shipKey);

    // Partial refund does not stop fulfillment or bump revision.
    await receiver.finance('o-' + state, fin('partially_refunded', 2, { refunded: 200 }));
    assert.equal(row().revision, 1, state);
    assert.ok(row().shipKey, state);

    // Entering stopped state bumps revision by +1 and clears shipKey.
    await receiver.finance('o-' + state, fin(state, 3, extra));
    assert.equal(row().revision, 2, state);
    assert.equal(row().shipKey, '', state);

    // Duplicate seq makes no bump.
    await receiver.finance('o-' + state, fin(state, 3, extra));
    assert.equal(row().revision, 2, state);

    // Stopped -> stopped transition makes no bump.
    await receiver.finance('o-' + state, fin('dispute_lost', 4, { lost: 1000 }));
    assert.equal(row().revision, 2, state);

    // Complete is refused with "stopped" even with stale version or invalid carrier/tracking.
    assert.equal(await completeOrder(orders, 'o-' + state, 1, { carrier: 'x'.repeat(65), notifyCustomer: 'no' }, AT), 'stopped');
    assert.equal(await completeOrder(orders, 'o-' + state, 2, { tracking: 'bad\nline' }, AT), 'stopped');
    assert.equal(row().completed, undefined);
    assert.equal(row().shippedKey, undefined);
    assert.equal(row().trackKey, undefined);
    assert.equal(row().revision, 2);
  }
});

test('D2/D5: dispute open -> win recovers to paid or partially_refunded, rejecting v1 & v2 and accepting v3 once', async () => {
  for (const recovery of ['paid', 'partially_refunded']) {
    const id = 'o-' + recovery;
    const { orders, receiver, row } = await setup(id, fin('paid', 1));
    assert.equal(row().revision, 1);

    await receiver.finance(id, fin('disputed', 2));
    assert.equal(row().revision, 2);
    assert.equal(row().shipKey, '');
    assert.equal(await completeOrder(orders, id, 1, {}, AT), 'stopped');
    assert.equal(await completeOrder(orders, id, 2, {}, AT), 'stopped');

    await receiver.finance(id, fin(recovery, 3, recovery === 'partially_refunded' ? { refunded: 200 } : {}));
    assert.equal(row().revision, 3);
    assert.ok(row().shipKey);

    // Pre-stop v1 and mid-stop v2 are rejected as outdated; v3 succeeds once.
    assert.equal(await completeOrder(orders, id, 1, {}, AT), 'outdated');
    assert.equal(await completeOrder(orders, id, 2, {}, AT), 'outdated');
    assert.equal(await completeOrder(orders, id, 3, { carrier: 'UPS', tracking: '1Z' }, AT), 'saved');
    assert.equal(row().revision, 4);
    assert.equal(await completeOrder(orders, id, 3, {}, AT), 'outdated');
  }
});

test('D2/D4/D7: post-completion reversals never bump revision, never reopen, and gate reopenOrder', async () => {
  const { orders, receiver, row } = await setup('o1', fin('paid', 1));
  assert.equal(await completeOrder(orders, 'o1', 1, { carrier: 'USPS', tracking: 'T1' }, AT), 'saved');
  assert.equal(row().revision, 2);

  // Completed order still returns "outdated" on completeOrder (even after refund), and never bumps or re-queues Ship.
  const shipKeyBefore = row().shipKey;
  await receiver.finance('o1', fin('refunded', 2, { refunded: 1000 }));
  assert.equal(row().revision, 2);
  assert.equal(row().shipKey, shipKeyBefore);
  assert.ok(row().completed);
  assert.equal(await completeOrder(orders, 'o1', 2, {}, AT), 'outdated');
  // Once Ship takes a completed order (shipKey === ''), post-completion reversal keeps shipKey === ''.
  const cur = orders.rows.get('o1');
  orders.rows.set('o1', { ...cur, value: { ...cur.value, shipKey: '' } });
  await receiver.finance('o1', fin('dispute_lost', 3, { refunded: 1000, lost: 1000 }));
  assert.equal(row().shipKey, '');
  assert.equal(row().revision, 2);

  // Reopen is refused with "stopped" at both current and stale revisions.
  assert.equal(await reopenOrder(orders, 'o1', 2), 'stopped');
  assert.equal(await reopenOrder(orders, 'o1', 1), 'stopped');
  assert.ok(row().completed);
  assert.equal(row().revision, 2);

  // Partial refund after completion allows reopen.
  const partial = await setup('o2', fin('paid', 1));
  assert.equal(await completeOrder(partial.orders, 'o2', 1, { carrier: 'USPS', tracking: 'T2' }, AT), 'saved');
  await partial.receiver.finance('o2', fin('partially_refunded', 2, { refunded: 200 }));
  assert.equal(partial.row().revision, 2);
  assert.equal(await reopenOrder(partial.orders, 'o2', 2), 'saved');
  assert.equal(partial.row().completed, undefined);
  assert.equal(partial.row().revision, 3);
  assert.ok(partial.row().shipKey);
});

test('D6: delivery correction stays allowed on stopped orders without restoring shipKey or emitting events', async () => {
  const { orders, receiver, row } = await setup('o1', fin('paid', 1));
  await receiver.finance('o1', fin('disputed', 2));
  assert.equal(row().revision, 2);
  assert.equal(row().shipKey, '');

  const moved = { ...delivery, line1: '2 Corrected Road' };
  assert.equal(await correctDelivery(orders, 'o1', 1, moved, ['US']), 'outdated');
  assert.equal(await correctDelivery(orders, 'o1', 2, moved, ['US']), 'saved');
  assert.equal(row().delivery.line1, '2 Corrected Road');
  assert.equal(row().revision, 3);
  assert.equal(row().shipKey, '');
  assert.equal(row().shippedKey, undefined);
  assert.equal(row().trackKey, undefined);
});

test('D2: receiver.finance recomputes against freshly read record on CAS conflict', async () => {
  const { orders, receiver, row } = await setup('o1', fin('paid', 1));
  const cas = orders.compareAndSet.bind(orders);
  let raced = false;
  orders.compareAndSet = async (id, rev, value) => {
    if (!raced) {
      raced = true;
      await correctDelivery(orders, 'o1', 1, { ...delivery, line1: '9 Race Way' }, ['US']);
    }
    return cas(id, rev, value);
  };
  await receiver.finance('o1', fin('refunded', 2, { refunded: 1000 }));
  assert.equal(raced, true);
  assert.equal(row().delivery.line1, '9 Race Way');
  assert.equal(row().revision, 3);
  assert.equal(row().shipKey, '');

  // When completeOrder wins the CAS race, finance retry sees completed order and does not bump revision.
  const second = await setup('o2', fin('paid', 1));
  const cas2 = second.orders.compareAndSet.bind(second.orders);
  let raced2 = false;
  second.orders.compareAndSet = async (id, rev, value) => {
    if (!raced2) {
      raced2 = true;
      await completeOrder(second.orders, 'o2', 1, { carrier: 'UPS', tracking: 'RACE' }, AT);
    }
    return cas2(id, rev, value);
  };
  await second.receiver.finance('o2', fin('refunded', 2, { refunded: 1000 }));
  assert.equal(raced2, true);
  assert.ok(second.row().completed);
  assert.equal(second.row().revision, 2);
});

test('D7/D11: admin blocks suppress finish form, handle stale submit with payment cue, keep address edit, and hide unsafe reopen', async () => {
  const { orders, receiver, ctx } = await setup('o1', fin('paid', 1));
  // Owner opens the complete form at v1 before refund arrives.
  const form = await ordersBlocks(route({ type: 'block_action', action_id: 'orders.finish:o1' }), ctx, services);
  const submit = form.blocks.find(b => b.type === 'form').submit.action_id;
  assert.equal(submit, 'orders.complete:1:o1');

  // Order is refunded in full before submit.
  await receiver.finance('o1', fin('refunded', 2, { refunded: 1000 }));

  // Direct form open is blocked and renders detail with #393 payment cue and no Complete order button.
  const directOpen = await ordersBlocks(route({ type: 'block_action', action_id: 'orders.finish:o1' }), ctx, services);
  assert.equal(validateBlocks(directOpen.blocks).valid, true);
  assert.equal(directOpen.blocks.some(b => b.type === 'form'), false);
  const openText = JSON.stringify(directOpen);
  assert.match(openText, /Payment refunded/);
  assert.doesNotMatch(openText, /Complete order|orders\.finish:/);

  // Stale submit goes through existing non-saved path and re-renders payment cue with zero success banner.
  const stale = await ordersBlocks(route({ type: 'form_submit', action_id: submit, values: { carrier: 'UPS', tracking: '1Z' } }), ctx, services);
  assert.equal(validateBlocks(stale.blocks).valid, true);
  const staleText = JSON.stringify(stale);
  assert.match(staleText, /Order not completed/);
  assert.match(staleText, /This order changed since you opened it/);
  assert.match(staleText, /Payment refunded/);
  assert.doesNotMatch(staleText, /Order completed|Complete order|orders\.finish:/);
  assert.equal((await listOrders(orders))[0].completed, undefined);

  // Correct address form remains open and saves on stopped order.
  const addrForm = await ordersBlocks(route({ type: 'block_action', action_id: 'orders.address:o1' }), ctx, services);
  assert.equal(addrForm.blocks.some(b => b.type === 'form'), true);
  const addrSubmit = addrForm.blocks.find(b => b.type === 'form').submit.action_id;
  assert.equal(addrSubmit, 'orders.save:2:o1');
  const savedAddr = await ordersBlocks(route({ type: 'form_submit', action_id: addrSubmit, values: { ...delivery, line1: '2 New Way', line2: '' } }), ctx, services);
  assert.match(JSON.stringify(savedAddr), /Address saved/);
  assert.equal((await listOrders(orders))[0].shipKey, '');

  // Completed order with post-completion refund suppresses reopen button and refuses stale reopen click.
  const done = await setup('o2', fin('paid', 1));
  await completeOrder(done.orders, 'o2', 1, { carrier: 'UPS', tracking: '1Z' }, AT);
  await done.receiver.finance('o2', fin('refunded', 2, { refunded: 1000 }));
  const completedView = await ordersBlocks(route({ type: 'block_action', action_id: 'orders.open:o2' }), done.ctx, services);
  assert.doesNotMatch(JSON.stringify(completedView), /Move back to Processing|orders\.reopen:/);
  const staleReopen = await ordersBlocks(route({ type: 'block_action', action_id: 'orders.reopen:2:o2' }), done.ctx, services);
  const reopenText = JSON.stringify(staleReopen);
  assert.match(reopenText, /Order not changed/);
  assert.doesNotMatch(reopenText, /Moved back to Processing|Move back to Processing/);
});
