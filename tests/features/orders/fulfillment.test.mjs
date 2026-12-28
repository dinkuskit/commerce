// The private fulfillment door: orders waiting for Ship, and the labels Ship bought. In-memory storage; the installed
// plugin runs it over EmDash's real storage in tests/integration/registry-checkout-services.test.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { ORDERS_COLLECTION, SHIP_ORDER_SCHEMA, completeOrder, correctDelivery, courierOutbox, createPaidOrderReceiver, fulfillment, reopenOrder } from '../../../dist/features/orders/index.js';
import { shipCatalogLookup } from '../../../dist/admin/index.js';
import { ordersMemory } from '../../helpers/orders-memory.mjs';

const usd = minor => ({ currency: 'USD', minor });
const delivery = { name: 'Fixture Shopper', line1: '1 Example Way', city: 'Testville', region: 'CA', postalCode: '00000', country: 'US' };
const line = (catalogItemId, quantity = 1) => ({ catalogItemId, quantity, name: catalogItemId.toUpperCase(), unitPrice: usd('100') });
const order = (id, lines = [line('hat')], extra = {}) => ({ schema: 'dinkuskit.commerce.paid-order/v1', orderId: id, receiptId: 'r-' + id, attemptId: 'a-' + id,
  paidAt: '2026-10-10T01:00:00Z', paymentId: 'pay-' + id, lines, total: usd('100'),
  contactSnapshot: { schema: 'dinkuskit.commerce.checkout-contact/v1', requirePhoneNumber: false, revision: null,
    contact: { email: 'shopper@example.com', phone: '+15555550100', ...(extra.digital ? {} : { delivery }) } }, ...(extra.mode ? { mode: extra.mode } : {}) });
// Catalog's answer for each line: hat ships and weighs 4.5 oz, scarf ships with no weight set, ebook is digital.
const CATALOG = { hat: { physical: true, weightOz: 4.5 }, scarf: { physical: true }, ebook: { physical: false } };

/** The door over one store's orders; `calls` counts every storage read and write, each one of a sandboxed call's 30. */
function shop(catalog = CATALOG) {
  const orders = ordersMemory(), asked = [];
  let calls = 0;
  const counted = new Proxy(orders, { get: (kept, name) => typeof kept[name] === 'function' ? (...args) => { calls++; return kept[name](...args); } : kept[name] });
  const items = async ids => { asked.push([...ids]); return new Map(ids.map(id => [id, catalog[id] ?? null])); };
  const send = async (input, user) => { calls = 0; return fulfillment({ input, user }, { storage: { [ORDERS_COLLECTION]: counted } }, items); };
  const receiver = createPaidOrderReceiver(orders, ordersMemory());
  return { orders, asked, send, calls: () => calls, counted,
    async receive(...paid) { for (const one of paid) assert.equal(await receiver.receive(one), 'stored'); },
    pending: async () => (await send({ op: 'pending' })).orders,
    settle: (labels = [], taken = []) => send({ op: 'settle', labels, taken }).then(answer => answer.done),
    row: id => orders.rows.get(id)?.value };
}
const taken = sent => sent.map(({ orderId, version }) => ({ orderId, version }));
const label = (orderId, version, extra = {}) => ({ eventId: `lbl-${orderId}-${version}`, orderId, version, carrier: 'USPS', tracking: '9400 SYNTHETIC', ...extra });

test('a waiting order carries what a label needs, one physical line each, and no email, money total, payment or phone', async () => {
  const s = shop(), priced = (paid, minor) => ({ ...paid, unitPrice: usd(minor) });
  await s.receive(order('o1'), order('o2', [priced(line('hat', 2), '1250'), line('ebook'), priced(line('scarf'), '899'), line('gone')], { mode: 'live' }), order('o3', [line('ebook')], { digital: true }));
  const sent = await s.pending();
  assert.deepEqual(sent.map(one => one.orderId).sort(), ['o1', 'o2']);
  assert.deepEqual(sent.find(one => one.orderId === 'o2'), { schema: SHIP_ORDER_SCHEMA, orderId: 'o2', number: 1002, version: 1, status: 'processing', test: false,
    shipTo: delivery, email: null, completed: null,
    lines: [{ catalogItemId: 'hat', name: 'HAT', quantity: 2, unitPrice: usd('1250'), fulfillment: 'physical', weightOz: 4.5 },
      { catalogItemId: 'scarf', name: 'SCARF', quantity: 1, unitPrice: usd('899'), fulfillment: 'physical' },
      { catalogItemId: 'gone', name: 'GONE', quantity: 1, unitPrice: usd('100'), fulfillment: 'physical' }] });
  assert.equal(sent.find(one => one.orderId === 'o1').test, true);
  assert.doesNotMatch(JSON.stringify(sent), /shopper@|total|pay-|paymentId|phone|5555550100|receipt/);
  // One catalog read serves every order.
  assert.equal(s.asked.length, 1);
});

test('the door refuses anyone signed in and anything but its two requests', async () => {
  const s = shop();
  await s.receive(order('o1'));
  for (const user of [{ id: 'owner', role: 50 }, {}]) for (const input of [{ op: 'pending' }, { op: 'settle', labels: [label('o1', 1)] }]) {
    await assert.rejects(s.send(input, user), error => error.code === 'STORE_ONLY' && error.status === 403);
  }
  for (const input of [null, {}, { op: 'list' }, { op: 'pending', limit: 99 }, { op: 'settle', labels: {} }, { op: 'settle', taken: 'o1' }, { op: 'settle', orders: [] }, { op: 'settle', labels: Array(101).fill(label('o1', 1)) }]) {
    await assert.rejects(s.send(input), error => error.code === 'BAD_FULFILLMENT' && error.status === 400, JSON.stringify(input)?.slice(0, 60));
  }
  assert.equal(s.row('o1').completed, undefined);
});

test('waiting orders come oldest first, eight at a time, at the same cost however many orders the store has', async () => {
  const s = shop();
  // 3,000 orders Ship already took, and twenty it has not.
  const seed = (id, shipKey) => s.orders.rows.set(id, { revision: 'seed', value: { paidOrder: order(id), revision: 1, number: 1001, emailKey: '', paidKey: '2026-01-01 ' + id, shipKey } });
  for (let i = 0; i < 3000; i++) seed('old-' + i, '');
  for (let i = 0; i < 20; i++) seed('new-' + String(i).padStart(2, '0'), `2026-02-01T00:00:${String(i).padStart(2, '0')}.000Z new-${i}`);
  const seen = [];
  for (const size of [8, 8, 4, 0]) {
    const sent = await s.pending();
    assert.equal(sent.length, size);
    assert.ok(s.calls() <= 3, String(s.calls()));
    seen.push(...sent.map(one => one.orderId));
    assert.deepEqual(await s.settle([], taken(sent)), []);
  }
  assert.deepEqual(seen, Array.from({ length: 20 }, (_, i) => 'new-' + String(i).padStart(2, '0')));
});

test('every change the owner makes puts the new version back in line, and only the version Ship took leaves it', async () => {
  const s = shop();
  await s.receive(order('o1'));
  const first = await s.pending();
  // The address changes while Ship is taking version 1: version 2 still waits.
  assert.equal(await correctDelivery(s.orders, 'o1', 1, { ...delivery, line1: '2 Corrected Road' }, ['US']), 'saved');
  await s.settle([], taken(first));
  const [second] = await s.pending();
  assert.deepEqual([second.version, second.shipTo.line1], [2, '2 Corrected Road']);
  await s.settle([], taken([second]));
  assert.deepEqual(await s.pending(), []);
  // Completed by hand: Ship hears of it, so it offers no label for a parcel already sent.
  assert.equal(await completeOrder(s.orders, 'o1', 2, { carrier: 'USPS', tracking: '9400 BY HAND' }, '2026-10-10T18:00:00.000Z'), 'saved');
  const [third] = await s.pending();
  assert.deepEqual([third.version, third.status, third.completed], [3, 'completed', { at: '2026-10-10T18:00:00.000Z', carrier: 'USPS', tracking: '9400 BY HAND' }]);
  await s.settle([], taken([third]));
  assert.equal(await reopenOrder(s.orders, 'o1', 3), 'saved');
  assert.deepEqual((await s.pending()).map(one => [one.version, one.status, one.completed]), [[4, 'processing', null]]);
});

test('a label completes its order only at the exact version it was bought for, and gives the shipping news', async () => {
  const s = shop();
  await s.receive(order('o1'));
  assert.equal(await correctDelivery(s.orders, 'o1', 1, { ...delivery, line1: '2 Corrected Road' }, ['US']), 'saved');
  const before = structuredClone(s.row('o1'));
  // Older, newer and malformed versions, and an order nobody has, complete nothing. Ship may forget those labels.
  assert.deepEqual(await s.settle([label('o1', 1), label('o1', 3), label('nobody', 1)]), ['lbl-o1-1', 'lbl-o1-3', 'lbl-nobody-1']);
  assert.deepEqual(await s.settle([label('o1', '2'), { ...label('o1', 2), eventId: 7 }, null, 'x']), []);
  assert.deepEqual(s.row('o1'), before);
  assert.equal((await s.pending()).length, 1, 'the corrected version still waits');

  assert.deepEqual(await s.settle([label('o1', 2)]), ['lbl-o1-2']);
  const done = structuredClone(s.row('o1'));
  assert.deepEqual([done.revision, done.completed.carrier, done.completed.tracking], [3, 'USPS', '9400 SYNTHETIC']);
  assert.equal(done.shippedKey, `${done.completed.at} o1`);
  // Repeats, late copies and a second label change nothing.
  assert.deepEqual(await s.settle([label('o1', 2), label('o1', 2, { eventId: 'lbl-again', tracking: 'OTHER' })], [{ orderId: 'o1', version: 2 }]), ['lbl-o1-2', 'lbl-again']);
  assert.deepEqual(s.row('o1'), done);
  // Nothing is left to label. Ship hears once that the order is Completed, so it sells no second label for it.
  const told = await s.pending();
  assert.deepEqual(told.map(one => [one.version, one.status, one.completed.tracking]), [[3, 'completed', '9400 SYNTHETIC']]);
  await s.settle([], taken(told));
  assert.deepEqual([await s.pending(), s.row('o1').shipKey, s.row('o1').revision], [[], '', 3]);
  // The store's courier gives order.shipped once it is a minute old, with the shopper's email for Store emails.
  s.orders.rows.get('o1').value.shippedKey = '2026-10-10T00:00:00.000Z o1';
  const news = await courierOutbox({ input: { courier: 1, op: 'since', topic: 'order.shipped' } }, { storage: { [ORDERS_COLLECTION]: s.orders } });
  assert.deepEqual(news.items.map(item => [item.id, item.data.email, item.data.tracking]), [['o1:shipped', 'shopper@example.com', '9400 SYNTHETIC']]);
});

test('a label and a changed address racing for one order never complete the wrong version', async () => {
  for (const when of ['before the read', 'between its last read and its write', 'after the write']) {
    const s = shop(), { getMany, compareAndSet } = s.orders;
    await s.receive(order('o1'));
    let change;
    const correct = async () => { change = await correctDelivery(s.orders, 'o1', 1, { ...delivery, line1: '2 Corrected Road' }, ['US']); };
    if (when === 'before the read') s.orders.getMany = async ids => { await correct(); return getMany(ids); };
    if (when === 'between its last read and its write') s.orders.compareAndSet = async (...write) => { s.orders.compareAndSet = compareAndSet; await correct(); return compareAndSet(...write); };
    const done = await s.settle([label('o1', 1)], [{ orderId: 'o1', version: 1 }]);
    s.orders.getMany = getMany;
    if (when === 'after the write') await correct();
    // Beaten to the write, the label is left for the next minute, which finds it out of date.
    assert.deepEqual(done, when === 'between its last read and its write' ? [] : ['lbl-o1-1'], when);
    assert.deepEqual(await s.settle([label('o1', 1)]), ['lbl-o1-1']);
    const row = s.row('o1');
    assert.equal(row.revision, 2);
    if (when !== 'after the write') assert.deepEqual([change, row.completed, row.delivery.line1, row.shipKey !== ''], ['saved', undefined, '2 Corrected Road', true], when);
    else assert.deepEqual([change, row.completed.tracking, row.delivery], ['outdated', '9400 SYNTHETIC', undefined]);
  }
});

test('an order that stays busy keeps its label for the next minute, and holds up no other', async () => {
  const s = shop();
  await s.receive(order('busy'), order('free'));
  const cas = s.orders.compareAndSet;
  s.orders.compareAndSet = async (id, ...rest) => id === 'busy' ? { applied: false } : cas(id, ...rest);
  assert.deepEqual(await s.settle([label('busy', 1), label('free', 1)]), ['lbl-free-1']);
  s.orders.compareAndSet = cas;
  assert.equal(s.row('busy').completed, undefined);
  assert.deepEqual(await s.settle([label('busy', 1)]), ['lbl-busy-1']);
  assert.ok(s.row('busy').completed);
  // Every order busy at once still fits the 30 calls: each label gets one try.
  const all = shop();
  await all.receive(...Array.from({ length: 12 }, (_, i) => order('b' + i)));
  all.orders.compareAndSet = async () => ({ applied: false });
  assert.deepEqual(await all.settle(Array.from({ length: 12 }, (_, i) => label('b' + i, 1))), []);
  assert.ok(all.calls() + 2 <= 30, String(all.calls()));
});

test('a label Commerce cannot record stays with Ship instead of being forgotten', async () => {
  const s = shop();
  await s.receive(order('o1'));
  for (const bad of [{ tracking: '9'.repeat(65) }, { carrier: 'US\nPS' }, { tracking: 7 }]) assert.deepEqual(await s.settle([label('o1', 1, bad)]), []);
  assert.equal(s.row('o1').completed, undefined);
  assert.deepEqual(await s.settle([label('o1', 1)]), ['lbl-o1-1']);
});

test('orders kept by an older release join the line a few at a time, then cost nothing more', async () => {
  const s = shop();
  const old = (id, extra = {}) => s.orders.rows.set(id, { revision: 'seed', value: { paidOrder: order(id, undefined, extra), revision: 2, number: 1001, emailKey: '', paidKey: '2026-01-01 ' + id, ...extra.row } });
  old('waiting-1'); old('waiting-2');
  old('taken', { row: { shipVersion: 2 } });
  old('behind', { row: { shipVersion: 1 } });
  old('digital', { digital: true });
  old('pinned', { row: { shipPin: { profile: 'retired' } } });
  // Completed: one Ship never heard of, one it has, and one completed just before the upgrade, which Ship would still offer a label for.
  const done = id => ({ completed: { at: '2026-01-02T00:00:00.000Z' }, shippedKey: '2026-01-02T00:00:00.000Z ' + id });
  old('shipped', { row: done('shipped') });
  old('shipped-told', { row: { ...done('shipped-told'), shipVersion: 2 } });
  old('shipped-untold', { row: { ...done('shipped-untold'), shipVersion: 1 } });
  const seen = new Set();
  for (let minute = 0; minute < 5; minute++) {
    const sent = await s.pending();
    assert.ok(s.calls() <= 9, String(s.calls()));
    sent.forEach(one => seen.add(one.orderId));
    await s.settle([], taken(sent));
  }
  assert.deepEqual([...seen].sort(), ['behind', 'shipped-untold', 'waiting-1', 'waiting-2']);
  assert.deepEqual(['taken', 'digital', 'pinned', 'waiting-1'].map(id => s.row(id).shipKey), ['', '', '', '']);
  assert.deepEqual([s.row('shipped').shipKey, s.row('shipped-told').shipKey], ['', '']);
  // Marking an order is not a change the owner made.
  assert.deepEqual(['taken', 'waiting-1'].map(id => s.row(id).revision), [2, 2]);
  assert.deepEqual(await s.pending(), []);
  assert.equal(s.calls(), 2);
  // An order an older release pinned away from Ship never completes from it either.
  assert.deepEqual(await s.settle([label('pinned', 2)]), ['lbl-pinned-2']);
  assert.equal(s.row('pinned').completed, undefined);
});

test('unreadable orders, old or new, leave the line instead of holding it up', async () => {
  const s = shop(), ids = Array.from({ length: 9 }, (_, i) => 'bad-' + i);
  await s.receive(...ids.map(id => order(id)), order('good'));
  for (const id of ids) s.orders.rows.get(id).value.paidOrder.total.minor = '1.00';
  // As an older release may have left one: no key, and no paid order at all.
  s.orders.rows.set('hollow', { revision: 'seed', value: { revision: 1 } });
  const seen = [];
  for (let minute = 0; minute < 3; minute++) {
    seen.push(...(await s.pending()).map(one => one.orderId));
    assert.ok(s.calls() + 6 + 2 <= 30, String(s.calls()));
  }
  assert.ok(seen.includes('good') && seen.every(id => id === 'good'), seen.join());
  assert.deepEqual([...ids, 'hollow'].map(id => s.row(id).shipKey), [...ids, 'hollow'].map(() => ''));
});

test('the paid choice decides what goes in the box, with today\'s weight and the options as the order page shows them', async () => {
  const chose = (catalogItemId, fulfillment, ...pairs) => ({ schema: 'dinkuskit.commerce.checkout-variant-selection/v1', productId: 'book', catalogItemId, fulfillment,
    selections: pairs.map(([optionLabel, valueLabel]) => ({ optionId: optionLabel, optionLabel, valueId: valueLabel, valueLabel })) });
  const catalog = { printed: { physical: true, weightOz: 6 }, download: { physical: false }, box: { physical: true, weightOz: 2 }, file: { physical: false } };
  const s = shop(catalog);
  await s.receive({ ...order('o1', [line('printed'), line('download', 2), line('box'), line('file')]),
    variantSelections: [chose('printed', 'physical', ['Format', 'Print'], ['Cover', 'Smoke\nGrey']), chose('download', 'digital', ['Format', 'File'])] });
  const lines = async () => (await s.pending())[0].lines.map(sent => [sent.catalogItemId, sent.options, sent.weightOz]);
  assert.deepEqual(await lines(), [['printed', 'Format: Print · Cover: Smoke Grey', 6], ['box', undefined, 2]]);
  assert.deepEqual(s.asked[0].sort(), ['box', 'file', 'printed'], 'an item paid for as digital needs no lookup');
  catalog.printed = { physical: false, weightOz: 8 };
  catalog.download = { physical: true, weightOz: 4 };
  assert.deepEqual(await lines(), [['printed', 'Format: Print · Cover: Smoke Grey', 8], ['box', undefined, 2]]);
  delete catalog.printed;
  assert.deepEqual((await lines())[0], ['printed', 'Format: Print · Cover: Smoke Grey', undefined]);
});

test('what people typed goes to Ship as one line, and the order keeps what was typed', async () => {
  const s = shop(), paid = order('o1', [{ ...line('hat'), name: 'Wool Hat\u0085Blue' }]);
  const typed = { ...delivery, name: 'Fixture Shopper', line1: '1 Example Way    Unit 2', line2: '\u0085' };
  paid.contactSnapshot.contact.delivery = typed;
  await s.receive(paid);
  const [sent] = JSON.parse(JSON.stringify(await s.pending()));
  assert.deepEqual(sent.shipTo, { ...delivery, name: 'Fixture Shopper', line1: '1 Example Way Unit 2' });
  assert.equal(sent.lines[0].name, 'Wool Hat Blue');
  assert.deepEqual(s.row('o1').paidOrder.contactSnapshot.contact.delivery, typed);
});

test('the largest orders and the busiest minute stay within a sandboxed call\'s 30 storage calls', async () => {
  // Eight orders of a hundred different sizes each, every size with its own parent product: the most catalog reads there are.
  let reads = 0;
  const rows = new Map(), catalog = { async get(id) { reads++; return rows.get(id) ?? null; }, async getMany(ids) {
    reads++;
    assert.ok(ids.length <= 80, 'one read names at most 80 items');
    return new Map(ids.filter(id => rows.has(id)).map(id => [id, rows.get(id)]));
  } };
  const s = shop(), big = Array.from({ length: 8 }, (_, o) => order('big-' + o, Array.from({ length: 100 }, (_, i) => line(`item-${o}-${i}`))));
  await s.receive(...big);
  for (const one of big) for (const { catalogItemId } of one.lines) rows.set(catalogItemId, { recordKind: 'catalog-item', itemId: catalogItemId, variantProductId: 'parent-' + catalogItemId });
  const send = () => { reads = 0; return fulfillment({ input: { op: 'pending' } }, { storage: { [ORDERS_COLLECTION]: s.counted } }, shipCatalogLookup(catalog)); };
  await s.send({ op: 'settle' });
  const began = s.calls(), { orders: sent } = await send();
  assert.ok(sent.length >= 1 && sent[0].lines.length === 100);
  assert.ok(reads >= 4, 'items and their parents, in reads of 80');
  assert.ok(s.calls() - began + reads + 2 <= 30, `${s.calls() - began} + ${reads}`);
  // Those left out are not lost: once these are taken, the rest follow.
  const seen = new Set();
  for (let minute = 0; minute < 10 && seen.size < 8; minute++) {
    const { orders } = await send();
    orders.forEach(one => seen.add(one.orderId));
    await s.settle([], taken(orders));
  }
  assert.equal(seen.size, 8);

  // A hundred labels and a hundred taken orders at once: as many as fit are settled, and the rest are offered again.
  const many = shop();
  await many.receive(...Array.from({ length: 40 }, (_, i) => order('o' + i)));
  const labels = Array.from({ length: 20 }, (_, i) => label('o' + i, 1)), took = Array.from({ length: 20 }, (_, i) => ({ orderId: 'o' + (20 + i), version: 1 }));
  let left = labels, minutes = 0;
  while ((left.length || took.some(one => many.row(one.orderId).shipKey)) && minutes++ < 10) {
    const done = await many.settle(left, took);
    assert.ok(many.calls() + 2 <= 30, String(many.calls()));
    left = left.filter(one => !done.includes(one.eventId));
  }
  assert.ok(minutes <= 5, String(minutes));
  assert.ok(labels.every(one => many.row(one.orderId).completed) && took.every(one => many.row(one.orderId).shipKey === '' && !many.row(one.orderId).completed));
});

test('the largest settle, 100 labels and 100 taken orders all different, reads at most 80 orders at a time within 30 storage calls', async () => {
  const s = shop(), names = (kind, count) => Array.from({ length: count }, (_, i) => `${kind}-${String(i).padStart(3, '0')}`);
  const labeled = names('label', 100), took = names('taken', 100), reads = [];
  await s.receive(...[...labeled, ...took].map(id => order(id)));
  const getMany = s.orders.getMany;
  s.orders.getMany = async ids => { reads.push(ids); return getMany(ids); };
  let labels = labeled.map(id => label(id, 1)), sent = took.map(orderId => ({ orderId, version: 1 })), minutes = 0, most = 0;
  while (labels.length || sent.length) {
    assert.ok(++minutes <= 17, 'twelve orders a minute, whatever the size of the batch');
    reads.length = 0;
    const done = await s.settle(labels, sent);
    if (minutes === 1) assert.deepEqual(reads.map(ids => ids.length), [80, 80, 40]);
    assert.ok(reads.every(ids => ids.length <= 80));
    assert.equal(new Set(reads.flat()).size, labels.length + sent.length, 'every order is read, and read once');
    assert.equal(reads.flat().length, labels.length + sent.length);
    most = Math.max(most, s.calls());
    labels = labels.filter(one => !done.includes(one.eventId));
    sent = sent.filter(one => s.row(one.orderId).shipKey);
  }
  assert.equal(most, 27, 'three reads and twelve orders of two calls each');
  assert.ok(most + 2 <= 30);
  assert.ok(labeled.every(id => s.row(id).completed?.tracking === '9400 SYNTHETIC' && s.row(id).revision === 2));
  assert.ok(took.every(id => s.row(id).shipKey === '' && !s.row(id).completed));
  // Labels and taken entries for one order name it once.
  reads.length = 0;
  await s.settle(labeled.map(id => label(id, 1)), labeled.map(orderId => ({ orderId, version: 1 })));
  assert.deepEqual(reads.map(ids => ids.length), [80, 20]);
  console.log(`largest settle: reads 80+80+40, storage calls ${most}, minutes ${minutes}`);
});

test('D8: stopped orders leave pending, settle acks stopped/outdated labels while retrying invalid/busy, and recovery re-queues at new version', async () => {
  const s = shop();
  const receiver = createPaidOrderReceiver(s.orders, ordersMemory());
  await receiver.receive(order('o1'), { state: 'paid', captured: 100, refunded: 0, lost: 0, review: [], seq: 1 });
  assert.equal((await s.pending()).map(o => o.version).join(), '1');

  // Entering dispute bumps revision to 2 and removes o1 from pending().
  await receiver.finance('o1', { state: 'disputed', captured: 100, refunded: 0, lost: 0, review: [], seq: 2 });
  assert.deepEqual(await s.pending(), []);
  assert.equal(s.row('o1').revision, 2);

  // Pre-stop label (v1) and mid-stop label (v2) both ack terminally without completing.
  assert.deepEqual(await s.settle([label('o1', 1), label('o1', 2)]), ['lbl-o1-1', 'lbl-o1-2']);
  assert.equal(s.row('o1').completed, undefined);

  // Even when a label matches current version on a stopped order, invalid/transient retry still skips ack, while "stopped" acks.
  s.orders.rows.get('o1').value.revision = 2;
  assert.deepEqual(await s.settle([label('o1', 2)]), ['lbl-o1-2']);
  assert.equal(s.row('o1').completed, undefined);

  // Winning dispute bumps revision to 3 and restores shipKey.
  await receiver.finance('o1', { state: 'paid', captured: 100, refunded: 0, lost: 0, review: [], seq: 3 });
  const pendingAfter = await s.pending();
  assert.deepEqual(pendingAfter.map(o => [o.orderId, o.version]), [['o1', 3]]);

  // Pre-stop v1 & mid-stop v2 are still acked without completing; invalid carrier at v3 keeps retrying; valid v3 settles.
  assert.deepEqual(await s.settle([label('o1', 1), label('o1', 2), label('o1', 3, { carrier: 'x'.repeat(65) })]), ['lbl-o1-1', 'lbl-o1-2']);
  assert.equal(s.row('o1').completed, undefined);
  assert.deepEqual(await s.settle([label('o1', 3)]), ['lbl-o1-3']);
  assert.equal(s.row('o1').revision, 4);
  assert.equal(s.row('o1').completed.tracking, '9400 SYNTHETIC');
});
