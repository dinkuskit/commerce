import { withSyntheticCheckoutContact } from './fixture.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startCheckout, reconcileCheckout, reconcilePaymentWakes } from '../../../dist/features/checkout/index.js';
import { openStore, fixture, cart } from './fixture.mjs';

function setup(t,managed=true) {
  const dir=mkdtempSync(join(tmpdir(),'checkout-contract-'));
  const path=join(dir,'store.sqlite'); const opened=openStore(path);
  t.after(() => { opened.db.close(); rmSync(dir,{recursive:true,force:true}); });
  return {...fixture(opened.store,managed),path,opened};
}
function reversedSession(session) {
  const reordered={expiresAt:session.expiresAt,createdAt:session.createdAt,redirectUrl:session.redirectUrl,sessionId:session.sessionId};
  assert.deepEqual(session,reordered);
  assert.notEqual(JSON.stringify(session),JSON.stringify(reordered));
  return reordered;
}

test('reserved ticket ids persist on the order and a string reserved result still pays', async t => {
  const named = setup(t);
  named.inventory.reserve = async (request) => {
    assert.equal(request.requirements.length, 2);
    assert.equal(request.requirements.find(line => line.skuId === 'sku-one').quantity, 3);
    return { outcome: 'reserved', ticketIds: ['hat-ticket', 'shirt-ticket'] };
  };
  const started = await startCheckout(named.execution, 'guest-cart', withSyntheticCheckoutContact([...cart, { catalogItemId: 'one', quantity: 1 }]));
  assert.deepEqual(started.ticketIds, ['hat-ticket', 'shirt-ticket']);
  named.setPayment('paid');
  const paid = await reconcileCheckout(named.execution, 'guest-cart', started.attemptId);
  assert.deepEqual(paid.order.ticketIds, ['hat-ticket', 'shirt-ticket']);
  assert.equal(Object.hasOwn(paid.order, 'orderNumber'), false);
  const legacy = setup(t);
  legacy.setPayment('paid');
  const old = await startCheckout(legacy.execution, 'legacy-cart', withSyntheticCheckoutContact(cart));
  const done = await reconcileCheckout(legacy.execution, 'legacy-cart', old.attemptId);
  assert.equal(done.phase, 'paid');
  assert.equal(done.order.ticketIds, undefined);
  const split = setup(t);
  split.inventory.reserve = async () => ({ outcome: 'reserved', ticketIds: ['a', 'b', 'c'] });
  await assert.rejects(startCheckout(split.execution, 'split-cart', withSyntheticCheckoutContact(cart)), /Invalid reservation outcome/);
  assert.equal(split.sessions.size, 0);
});

test('canonical sale price, duplicate lines, guest checkout and complete basket before redirect',async t => {
  const f=setup(t); const a=await startCheckout(f.execution,'guest-cart',withSyntheticCheckoutContact([...cart,{catalogItemId:'one',quantity:1}]));
  assert.equal(a.payment.total.minor,'325'); assert.equal(a.payment.total.currency,'USD');
  assert.equal(a.phase,'paying'); assert.equal(a.session.expiresAt-a.session.createdAt,1800);
  assert.deepEqual(a.payment.paymentWindow,{minSeconds:1800,maxSeconds:1860});
  assert.equal('paymentWindowSeconds' in a.payment,false);
  assert.deepEqual(a.stock.requirements,[{skuId:'sku-one',quantity:3,allowBackorders:false},{skuId:'sku-two',quantity:1,allowBackorders:false}]);
  assert.equal(f.holds.size,1); assert.deepEqual(a.payment.paymentMethods,['card']);
});

test('concurrent start and durable restart reuse one reservation and one fixed session',async t => {
  const f=setup(t); const results=await Promise.all(Array.from({length:8},() => startCheckout(f.execution,'guest-cart',withSyntheticCheckoutContact(cart))));
  assert.equal(new Set(results.map(r => r.attemptId)).size,1); assert.equal(f.holds.size,1); assert.equal(f.sessions.size,1);
  const second=openStore(f.path); t.after(() => second.db.close()); f.setNow(1500);
  const restarted={...f.execution,store:second.store}; const a=await startCheckout(restarted,'guest-cart',withSyntheticCheckoutContact(cart));
  assert.deepEqual(a.session,results[0].session);
  f.setPayment('paid'); const paid=await reconcileCheckout(restarted,'guest-cart',a.attemptId);
  assert.equal(paid.phase,'paid'); assert.equal(paid.order.total.minor,'250');
  f.setPayment('expired-unpaid'); const duplicate=await reconcileCheckout(f.execution,'guest-cart',a.attemptId);
  assert.deepEqual(duplicate.order,paid.order); assert.equal(f.counts().releaseCalls,0);
});

test('local deadline and unknown payment never release; confirmed expiry releases then retry reprices',async t => {
  const f=setup(t); const a=await startCheckout(f.execution,'guest-cart',withSyntheticCheckoutContact(cart));
  f.setNow(3000); const elapsed=await startCheckout(f.execution,'guest-cart',withSyntheticCheckoutContact(cart));
  assert.equal(elapsed.session,undefined); assert.equal(f.counts().releaseCalls,0);
  f.setPayment('unknown'); assert.equal((await reconcileCheckout(f.execution,'guest-cart',a.attemptId)).phase,'paying');
  assert.equal(f.counts().releaseCalls,0);
  await assert.rejects(startCheckout(f.execution,'guest-cart',withSyntheticCheckoutContact([{catalogItemId:'one',quantity:1}]),a.attemptId),/frozen/);
  f.setPayment('expired-unpaid'); const released=await reconcileCheckout(f.execution,'guest-cart',a.attemptId);
  assert.equal(released.phase,'released'); assert.equal(f.holds.get(a.attemptId).state,'released');
  await assert.rejects(startCheckout(f.execution,'guest-cart',withSyntheticCheckoutContact(cart)),/Retry requires/);
  f.execution.catalog.prices.records.get('one').sale.minor='50'; f.setPayment('open');
  const next=await startCheckout(f.execution,'guest-cart',withSyntheticCheckoutContact(cart),a.attemptId);
  assert.notEqual(next.attemptId,a.attemptId); assert.equal(next.payment.total.minor,'200');
  assert.equal((await reconcileCheckout(f.execution,'guest-cart',a.attemptId)).phase,'released');
  assert.equal((await f.execution.store.read('guest-cart')).record.attempts.length,2);
});

test('ambiguous stock commit resumes same operation; partial hold never produces a session',async t => {
  const f=setup(t); f.setStock('ambiguous'); const a=await startCheckout(f.execution,'guest-cart',withSyntheticCheckoutContact(cart));
  assert.equal(a.phase,'reserving'); assert.equal(f.sessions.size,0);
  f.setStock('reserved'); const resumed=await startCheckout(f.execution,'guest-cart',withSyntheticCheckoutContact(cart));
  assert.equal(resumed.attemptId,a.attemptId); assert.equal(f.holds.size,1); assert.equal(resumed.phase,'paying');
  const g=setup(t);g.setStock('partial'); const partial=await startCheckout(g.execution,'other-cart',withSyntheticCheckoutContact(cart));
  assert.equal(partial.phase,'reserving'); assert.equal(g.sessions.size,0);
  // Inventory reconciles/rolls back its partial work before declaring terminal rejection.
  g.holds.set(partial.attemptId,{state:'rejected'});
  assert.equal((await startCheckout(g.execution,'other-cart',withSyntheticCheckoutContact(cart))).phase,'released');
});

test('shortage and provider outage fail closed; unmanaged checkout invokes no Inventory operations',async t => {
  const f=setup(t); f.setStock('rejected'); assert.equal((await startCheckout(f.execution,'guest-cart',withSyntheticCheckoutContact(cart))).phase,'released');assert.equal(f.sessions.size,0);
  const g=setup(t);g.execution.resolveInventory=async () => null;
  assert.equal((await startCheckout(g.execution,'guest-cart',withSyntheticCheckoutContact(cart))).phase,'reserving');assert.equal(g.sessions.size,0);
  const u=setup(t,false);u.execution.resolveInventory=async () => {throw Error('must not call');};u.execution.availability.resolveProvider=async () => {throw Error('must not read');};
  assert.equal((await startCheckout(u.execution,'guest-cart',withSyntheticCheckoutContact(cart))).phase,'paying');assert.deepEqual(u.counts(),{reserveCalls:0,releaseCalls:0});
});

test('failed/ambiguous payment creation preserves holds until terminal creation fence or recovered session',async t => {
  const f=setup(t);f.setPayment('ambiguous');const a=await startCheckout(f.execution,'guest-cart',withSyntheticCheckoutContact(cart));
  assert.equal(a.phase,'paying');assert.equal(a.session,undefined);assert.equal(f.counts().releaseCalls,0);
  f.setNow(1500);f.setPayment('open');const recovered=await startCheckout(f.execution,'guest-cart',withSyntheticCheckoutContact(cart));
  assert.equal(recovered.session.createdAt,1000);assert.equal(f.sessions.size,1);
  const g=setup(t);g.setPayment('unknown'); const unknown=await startCheckout(g.execution,'guest-cart',withSyntheticCheckoutContact(cart));
  assert.equal(unknown.phase,'paying');assert.equal(g.counts().releaseCalls,0);
  g.setPayment('not-created'); assert.equal((await reconcileCheckout(g.execution,'guest-cart',unknown.attemptId)).phase,'released');assert.equal(g.counts().releaseCalls,1);
});

test('duplicate and out-of-order event hints race through authoritative paid state to one order',async t => {
  const f=setup(t);const a=await startCheckout(f.execution,'guest-cart',withSyntheticCheckoutContact(cart));f.setPayment('paid');
  const results=await Promise.all(Array.from({length:8},() => reconcileCheckout(f.execution,'guest-cart',a.attemptId)));
  assert.equal(new Set(results.map(r => r.order.orderId)).size,1);assert.equal(f.counts().releaseCalls,0);
  assert.deepEqual((await f.execution.store.read('guest-cart')).record.attempts[0].order,results[0].order);
});

test('release failure/restart remains retryable and blocks new checkout',async t => {
  const f=setup(t);const a=await startCheckout(f.execution,'guest-cart',withSyntheticCheckoutContact(cart));f.setPayment('expired-unpaid');
  const release=f.inventory.release;f.inventory.release=async () => 'unknown';
  assert.equal((await reconcileCheckout(f.execution,'guest-cart',a.attemptId)).phase,'releasing');
  assert.equal((await startCheckout(f.execution,'guest-cart',withSyntheticCheckoutContact(cart),a.attemptId)).phase,'releasing'); assert.equal(f.sessions.size,1);
  f.inventory.release=release;assert.equal((await reconcileCheckout(f.execution,'guest-cart',a.attemptId)).phase,'released');
});

test('reject browser totals, invalid quantities and mismatched authoritative payment identity/amount/window',async t => {
  const f=setup(t); await assert.rejects(startCheckout(f.execution,'guest-cart',withSyntheticCheckoutContact([{...cart[0],total:'1'}])),/Invalid cart/);
  await assert.rejects(startCheckout(f.execution,'guest-cart',withSyntheticCheckoutContact([{catalogItemId:'one',quantity:0}])),/Invalid cart/);
  const a=await startCheckout(f.execution,'guest-cart',withSyntheticCheckoutContact(cart));f.setPayment('paid');
  const lookup=f.execution.payments.lookup;
  for (const mutate of [r => ({...r,attemptId:'other'}),r => ({...r,total:{currency:'USD',minor:'1'}}),r => ({...r,session:{...r.session,expiresAt:r.session.expiresAt+1}})]) {
    f.execution.payments.lookup=async req => mutate(await lookup(req));
    await assert.rejects(reconcileCheckout(f.execution,'guest-cart',a.attemptId));
    assert.equal((await f.execution.store.read('guest-cart')).record.attempts[0].phase,'paying');
  }
  assert.equal(f.counts().releaseCalls,0);
});

test('independent processes converge on persisted providers, then a fresh process reconciles one durable order',async t => {
  const {fork}=await import('node:child_process'); const {durableFixture}=await import('./fixture.mjs');
  const f=setup(t);const durable=durableFixture(f.path);t.after(() => durable.db.close());
  async function run(mode,id,count=2) {
    const children=Array.from({length:count},() => fork(new URL('./process-worker.mjs',import.meta.url),[f.path,mode,...(id ? [id] : [])],{stdio:['ignore','ignore','pipe','ipc']}));
    const promises=children.map(child => new Promise((resolve,reject) => {
      let stderr='';child.stderr.on('data',chunk => stderr+=chunk);
      child.on('error',reject);child.on('exit',code => {if(code) reject(Error(stderr));});
      child.on('message',message => {if(message.type === 'ready') child.send('go');else if(message.error) reject(Error(message.error));else if(message.type === 'result') resolve(message.result);});
    }));
    return Promise.all(promises);
  }
  const started=await run('start');assert.equal(started[0].attemptId,started[1].attemptId);
  assert.equal(durable.db.prepare("SELECT count(*) AS n FROM effects WHERE kind='hold'").get().n,1);
  assert.equal(durable.db.prepare("SELECT count(*) AS n FROM effects WHERE kind='session'").get().n,1);
  durable.insert('payment',started[0].attemptId,{state:'paid'});
  const paid=await run('reconcile',started[0].attemptId);assert.deepEqual(paid[0].order,paid[1].order);
  const restarted=await run('reconcile',started[0].attemptId,1);assert.deepEqual(restarted[0].order,paid[0].order);
  assert.equal(durable.get('hold',started[0].attemptId).state,'reserved');
});

test('payment binding is frozen across configuration changes and missing old adapter preserves uncertainty',async t => {
  const f=setup(t); const a=await startCheckout(f.execution,'guest-cart',withSyntheticCheckoutContact(cart));
  f.execution.paymentBindingRef='replacement-binding';
  assert.equal((await startCheckout(f.execution,'guest-cart',withSyntheticCheckoutContact(cart))).payment.bindingRef,'stripe-test-binding');
  f.execution.resolvePayments=async () => null;
  assert.equal((await reconcileCheckout(f.execution,'guest-cart',a.attemptId)).phase,'paying');
  assert.equal(f.counts().releaseCalls,0);
});

test('an attempt keeps the payment mode it started in, and Payments is asked about it only in that mode',async t => {
  const counted=f => { let n=0; const resolve=f.execution.resolvePayments; f.execution.resolvePayments=async ref => { n++; return resolve(ref); }; return () => n; };
  const f=setup(t); f.execution.paymentMode='test';
  const a=await startCheckout(f.execution,'guest-cart',withSyntheticCheckoutContact(cart));
  assert.equal(a.paymentMode,'test');
  // The store and Payments switch to live while the test payment is open: no lookup, no order.
  const asked=counted(f); f.execution.paymentMode='live'; f.setPayment('paid');
  const waiting=await reconcileCheckout(f.execution,'guest-cart',a.attemptId);
  assert.equal(waiting.phase,'paying'); assert.equal(waiting.order,undefined);
  assert.equal((await startCheckout(f.execution,'guest-cart',withSyntheticCheckoutContact(cart))).phase,'paying');
  assert.equal(asked(),0); assert.equal((await f.execution.store.read('guest-cart')).record.attempts[0].phase,'paying');
  // Back in test, it finishes as the test order it always was.
  f.execution.paymentMode='test';
  const paid=await reconcileCheckout(f.execution,'guest-cart',a.attemptId);
  assert.equal(paid.order.mode,'test'); assert.equal(asked(),1);
  // A live attempt waits while the store is in test, or has no mode, and finishes live.
  const g=setup(t); g.execution.paymentMode='live';
  const b=await startCheckout(g.execution,'guest-cart',withSyntheticCheckoutContact(cart));
  assert.equal(b.paymentMode,'live'); g.setPayment('paid');
  for (const mode of ['test',undefined]) {
    g.execution.paymentMode=mode;
    assert.equal((await reconcileCheckout(g.execution,'guest-cart',b.attemptId)).phase,'paying');
  }
  g.execution.paymentMode='live';
  assert.equal((await reconcileCheckout(g.execution,'guest-cart',b.attemptId)).order.mode,'live');
  // An attempt saved before modes were kept is a test attempt.
  const old=setup(t); const c=await startCheckout(old.execution,'guest-cart',withSyntheticCheckoutContact(cart));
  assert.equal(Object.hasOwn(c,'paymentMode'),false); old.setPayment('paid'); old.execution.paymentMode='live';
  assert.equal((await reconcileCheckout(old.execution,'guest-cart',c.attemptId)).phase,'paying');
  old.execution.paymentMode='test';
  const legacy=await reconcileCheckout(old.execution,'guest-cart',c.attemptId);
  assert.equal(legacy.phase,'paid'); assert.equal(Object.hasOwn(legacy.order,'mode'),false);
  assert.equal(f.counts().releaseCalls+g.counts().releaseCalls+old.counts().releaseCalls,0);
});

test('stale open lookup racing a payment confirmation cannot overwrite the paid receipt',async t => {
  const f=setup(t);const a=await startCheckout(f.execution,'guest-cart',withSyntheticCheckoutContact(cart));
  let resume, captured; const blocked=new Promise(r => captured=r), gate=new Promise(r => resume=r);
  const original=f.execution.payments.lookup;let first=true;
  f.execution.payments.lookup=async request => {
    if(first) {first=false;const stale=await original(request);captured();await gate;return stale;}
    return original(request);
  };
  const stale=reconcileCheckout(f.execution,'guest-cart',a.attemptId);await blocked;
  f.setPayment('paid');const paid=await reconcileCheckout(f.execution,'guest-cart',a.attemptId);resume();
  assert.deepEqual((await stale).order,paid.order);assert.equal(f.counts().releaseCalls,0);
});

test('a known payment session cannot be released by a contradictory not-created response',async t => {
  const f=setup(t);const a=await startCheckout(f.execution,'guest-cart',withSyntheticCheckoutContact(cart));f.setPayment('not-created');
  await assert.rejects(reconcileCheckout(f.execution,'guest-cart',a.attemptId),/Known payment session/);
  assert.equal(f.counts().releaseCalls,0);
});

test('a recovered expired open session persists so restart cannot release on contradictory not-created',async t => {
  const f=setup(t);f.setPayment('ambiguous');const a=await startCheckout(f.execution,'guest-cart',withSyntheticCheckoutContact(cart));
  assert.equal(a.phase,'paying');assert.equal(a.session,undefined);
  assert.equal((await f.execution.store.read('guest-cart')).record.attempts[0].session,undefined);
  f.setNow(2801);f.setPayment('open');const recovered=await startCheckout(f.execution,'guest-cart',withSyntheticCheckoutContact(cart));
  assert.equal(recovered.phase,'paying');assert.equal(recovered.session,undefined);assert.equal(f.counts().releaseCalls,0);
  const original=f.sessions.get(a.attemptId).session;
  const persisted=(await f.execution.store.read('guest-cart')).record.attempts[0].session;
  assert.deepEqual(persisted,original);assert.equal(persisted.sessionId,original.sessionId);
  assert.equal(persisted.createdAt,1000);assert.equal(persisted.expiresAt,2800);
  const restarted=openStore(f.path);t.after(() => restarted.db.close());
  f.setPayment('not-created');
  await assert.rejects(reconcileCheckout({...f.execution,store:restarted.store},'guest-cart',a.attemptId),/Known payment session/);
  const after=(await restarted.store.read('guest-cart')).record.attempts[0];
  assert.equal(after.phase,'paying');assert.deepEqual(after.session,original);
  assert.equal(f.holds.get(a.attemptId).state,'reserved');assert.equal(f.counts().releaseCalls,0);
});

test('paid lookup with reversed session keys retains the paid order',async t => {
  const f=setup(t);const a=await startCheckout(f.execution,'guest-cart',withSyntheticCheckoutContact(cart));
  const original=f.sessions.get(a.attemptId).session;const reordered=reversedSession(original);
  f.setPayment('paid');const lookup=f.execution.payments.lookup;
  f.execution.payments.lookup=async req => ({...await lookup(req),session:reordered});
  const paid=await reconcileCheckout(f.execution,'guest-cart',a.attemptId);
  assert.equal(paid.phase,'paid');assert.deepEqual(paid.order.total,a.payment.total);
  assert.deepEqual(paid.session,original);assert.equal(f.counts().releaseCalls,0);
  assert.deepEqual((await f.execution.store.read('guest-cart')).record.attempts[0].order,paid.order);
});

test('paying retry ensure with reversed session keys preserves the same session and deadline',async t => {
  const f=setup(t);const a=await startCheckout(f.execution,'guest-cart',withSyntheticCheckoutContact(cart));
  const original=a.session;const reordered=reversedSession(original);
  const ensure=f.execution.payments.ensureSession;
  f.execution.payments.ensureSession=async req => ({...await ensure(req),session:reordered});
  const retry=await startCheckout(f.execution,'guest-cart',withSyntheticCheckoutContact(cart));
  assert.equal(retry.attemptId,a.attemptId);assert.equal(retry.phase,'paying');
  assert.deepEqual(retry.session,original);assert.equal(retry.session.createdAt,1000);assert.equal(retry.session.expiresAt,2800);
  assert.equal(f.sessions.size,1);assert.equal(f.counts().releaseCalls,0);
});

test('late recovered open then reordered paid lookup retains one order',async t => {
  const f=setup(t);f.setPayment('ambiguous');const a=await startCheckout(f.execution,'guest-cart',withSyntheticCheckoutContact(cart));
  assert.equal(a.phase,'paying');assert.equal(a.session,undefined);
  const original=f.sessions.get(a.attemptId).session;const reordered=reversedSession(original);
  f.setNow(2801);f.setPayment('open');const recovered=await startCheckout(f.execution,'guest-cart',withSyntheticCheckoutContact(cart));
  assert.equal(recovered.phase,'paying');assert.equal(recovered.session,undefined);assert.equal(f.counts().releaseCalls,0);
  const persisted=(await f.execution.store.read('guest-cart')).record.attempts[0].session;
  assert.deepEqual(persisted,original);assert.equal(persisted.createdAt,1000);assert.equal(persisted.expiresAt,2800);
  f.setPayment('paid');const lookup=f.execution.payments.lookup;
  f.execution.payments.lookup=async req => ({...await lookup(req),session:reordered});
  const paid=await reconcileCheckout(f.execution,'guest-cart',a.attemptId);
  assert.equal(paid.phase,'paid');assert.deepEqual(paid.order.total,a.payment.total);assert.equal(f.counts().releaseCalls,0);
});

test('late recovered open then reordered expired-unpaid releases once',async t => {
  const f=setup(t);f.setPayment('ambiguous');const a=await startCheckout(f.execution,'guest-cart',withSyntheticCheckoutContact(cart));
  assert.equal(a.phase,'paying');assert.equal(a.session,undefined);
  const original=f.sessions.get(a.attemptId).session;const reordered=reversedSession(original);
  f.setNow(2801);f.setPayment('open');const recovered=await startCheckout(f.execution,'guest-cart',withSyntheticCheckoutContact(cart));
  assert.equal(recovered.phase,'paying');assert.equal(recovered.session,undefined);
  const persisted=(await f.execution.store.read('guest-cart')).record.attempts[0].session;
  assert.deepEqual(persisted,original);assert.equal(persisted.createdAt,1000);assert.equal(persisted.expiresAt,2800);
  f.setPayment('expired-unpaid');const lookup=f.execution.payments.lookup;
  f.execution.payments.lookup=async req => ({...await lookup(req),session:reordered});
  const released=await reconcileCheckout(f.execution,'guest-cart',a.attemptId);
  assert.equal(released.phase,'released');assert.equal(f.holds.get(a.attemptId).state,'released');assert.equal(f.counts().releaseCalls,1);
});

test('real session field changes remain rejected while paying holds stay',async t => {
  const f=setup(t);const a=await startCheckout(f.execution,'guest-cart',withSyntheticCheckoutContact(cart));const lookup=f.execution.payments.lookup;
  for (const mutate of [
    s => ({...s,sessionId:'other-session'}),
    s => ({...s,redirectUrl:'https://checkout.stripe.com/other'}),
    s => ({...s,createdAt:s.createdAt+60,expiresAt:s.expiresAt+60}),
  ]) {
    f.execution.payments.lookup=async req => {
      const outcome=await lookup(req);
      return {outcome:'paid',attemptId:req.attemptId,total:outcome.total,session:mutate(outcome.session),paymentId:'payment-'+req.attemptId};
    };
    await assert.rejects(reconcileCheckout(f.execution,'guest-cart',a.attemptId),/Payment session changed/);
    assert.equal((await f.execution.store.read('guest-cart')).record.attempts[0].phase,'paying');
    assert.equal(f.holds.get(a.attemptId).state,'reserved');assert.equal(f.counts().releaseCalls,0);
  }
});

async function lateAttemptCart(t) {
  const {
    cartGuestCheckout,
    prepareGuestCheckout,
    reconcileGuestPaymentWakes,
    startGuestCheckout,
    statusGuestCheckout,
  } = await import('../../../dist/features/checkout/index.js');
  const { remindCarts } = await import('../../../dist/features/checkout/remind.js');
  const makeCol = () => {
    const map = new Map();
    let rev = 0;
    return {
      map,
      async get(id) { return structuredClone(map.get(id)?.value ?? null); },
      async put(id, value) { map.set(id, { revision: String(++rev), value: structuredClone(value) }); },
      async getVersioned(id) { const e = map.get(id); return e ? { revision: e.revision, value: structuredClone(e.value) } : null; },
      async compareAndSet(id, revision, value) {
        const cur = map.get(id);
        if ((cur?.revision ?? null) !== revision) return { applied: false };
        map.set(id, { revision: String(++rev), value: structuredClone(value) });
        return { applied: true };
      },
      async query() { return { items: [...map].map(([id, e]) => ({ id, data: structuredClone(e.value) })), hasMore: false }; },
    };
  };
  const opened = openStore(':memory:');
  t.after(() => opened.db.close());
  const f = fixture(opened.store, false);
  const carts = makeCol(), capabilities = makeCol(), stops = makeCol();
  const assoc = new Map(), sessions = new Map(), payByAttempt = new Map();
  let clock = 10_000, seq = 0;
  const payments = {
    async ensureSession(req) {
      let entry = sessions.get(req.attemptId);
      if (!entry) {
        entry = { request: structuredClone(req), session: { sessionId: `sess-${req.attemptId}`, redirectUrl: 'https://checkout.stripe.com/test', createdAt: clock, expiresAt: clock + 1800 } };
        sessions.set(req.attemptId, entry);
      }
      const out = payByAttempt.get(req.attemptId) ?? 'open';
      return { outcome: out, attemptId: req.attemptId, total: entry.request.total, session: entry.session, ...(out === 'paid' ? { paymentId: `pay-${req.attemptId}` } : {}) };
    },
    async lookup(req) {
      const entry = sessions.get(req.attemptId);
      if (!entry) return { outcome: 'unknown' };
      const out = payByAttempt.get(req.attemptId) ?? 'open';
      return { outcome: out, attemptId: req.attemptId, total: entry.request.total, session: entry.session, ...(out === 'paid' ? { paymentId: `pay-${req.attemptId}` } : {}) };
    },
  };
  const runtime = {
    siteUrl: 'https://shop.example',
    carts, capabilities,
    catalog: f.execution.catalog,
    paymentAssociations: {
      async claim(rec) { if (assoc.has(rec.attemptId)) return false; assoc.set(rec.attemptId, structuredClone(rec)); return true; },
      async get(id) { return structuredClone(assoc.get(id) ?? null); },
    },
    paidOrders: { async receive() { return 'stored'; } },
    host: {
      siteUrl: 'https://shop.example',
      paymentBindingRef: 'stripe-test-binding',
      resolvePayments: async () => payments,
      resolveAvailabilityProvider: f.execution.availability.resolveProvider,
      loadCheckoutContactRequirements: f.execution.loadCheckoutContactRequirements,
      createAttemptId: () => `att_${++seq}`,
      now: () => clock,
    },
  };
  const prep = await prepareGuestCheckout(runtime, {});
  const headers = { [prep.capability.header]: prep.capability.capability };
  const savedCart = await cartGuestCheckout(runtime, { lines: [{ catalogItemId: 'one', quantity: 1 }], version: null }, headers);
  assert.equal(savedCart.ok, true);
  return { cartGuestCheckout, prepareGuestCheckout, reconcileGuestPaymentWakes, startGuestCheckout, statusGuestCheckout, remindCarts, carts, capabilities, stops, payByAttempt, runtime, headers, clock: () => clock };
}

test('late payment on an earlier attempt closes cart, surfaces paid status, blocks new attempts, and suppresses reminders',async t => {
  const { cartGuestCheckout, reconcileGuestPaymentWakes, startGuestCheckout, statusGuestCheckout, remindCarts, carts, capabilities, stops, payByAttempt, runtime, headers, clock: now } = await lateAttemptCart(t);
  const clock = now();

  // Attempt 1 starts and expires unpaid.
  const first = await startGuestCheckout(runtime, withSyntheticCheckoutContact({}), headers);
  assert.equal(first.checkout.attemptId, 'att_1');
  payByAttempt.set('att_1', 'expired-unpaid');
  assert.equal((await statusGuestCheckout(runtime, {}, headers)).checkout.state, 'released-retry');

  // Shopper retries -> Attempt 2 starts and also expires unpaid.
  const second = await startGuestCheckout(runtime, withSyntheticCheckoutContact({}), headers);
  assert.equal(second.checkout.attemptId, 'att_2');
  payByAttempt.set('att_2', 'expired-unpaid');
  assert.equal((await statusGuestCheckout(runtime, {}, headers)).checkout.state, 'released-retry');

  // Late payment wake arrives for Attempt 1 -> revives Attempt 1 as paid (paidAfterEnd).
  payByAttempt.set('att_1', 'paid');
  const wakes = [{ eventId: 'evt_late_1', attemptId: 'att_1', bindingRef: 'stripe-test-binding', deliveryGeneration: 1, wokeAt: clock }];
  const wakeRes = await reconcileGuestPaymentWakes(runtime, {
    async list() { return [...wakes]; },
    async acknowledge() { wakes.length = 0; return true; },
  });
  assert.equal(wakeRes[0].status, 'acknowledged');
  assert.equal(wakeRes[0].attempt.phase, 'paid');
  assert.equal(wakeRes[0].attempt.order.paidAfterEnd, true);

  // 1. Default status surfaces the paid order (att_1), not released att_2.
  const status = await statusGuestCheckout(runtime, {}, headers);
  assert.equal(status.ok, true);
  assert.equal(status.checkout.state, 'paid');
  assert.equal(status.checkout.attemptId, 'att_1');

  // 2. Cart read returns empty lines, and cart write refuses mutation.
  const read = await cartGuestCheckout(runtime, {}, headers);
  assert.equal(read.ok, true);
  assert.deepEqual(read.cart.lines, []);
  const mutated = await cartGuestCheckout(runtime, { lines: [{ catalogItemId: 'one', quantity: 2 }], version: read.cart.version }, headers);
  assert.equal(mutated.ok, false);
  assert.equal(mutated.error.code, 'CHECKOUT_FROZEN');

  // 3. Starting checkout again replays paid att_1 and never mints att_3.
  const again = await startGuestCheckout(runtime, withSyntheticCheckoutContact({}), headers);
  assert.equal(again.ok, true);
  assert.equal(again.checkout.state, 'paid');
  assert.equal(again.checkout.attemptId, 'att_1');
  const storedRecord = [...carts.map.values()][0].value;
  assert.equal(storedRecord.attempts.length, 2);

  // 4. Abandoned-cart reminder clears remindAt without emitting leftKey for a paid cart.
  await remindCarts({ site: { url: 'https://shop.example' }, storage: { checkout_carts: carts, checkout_guest_capabilities: capabilities, cart_email_stops: stops } }, clock + 40_000);
  const afterRemind = [...carts.map.values()][0].value;
  assert.equal(afterRemind.remindAt, undefined);
  assert.equal(afterRemind.leftKey, undefined);
});

test('a cart read still checks the newest attempt after an earlier one was paid late', async t => {
  const { cartGuestCheckout, reconcileGuestPaymentWakes, startGuestCheckout, statusGuestCheckout, carts, payByAttempt, runtime, headers, clock: now } = await lateAttemptCart(t);
  const clock = now();
  await startGuestCheckout(runtime, withSyntheticCheckoutContact({}), headers);
  payByAttempt.set('att_1', 'expired-unpaid');
  assert.equal((await statusGuestCheckout(runtime, {}, headers)).checkout.state, 'released-retry');
  // The shopper retries; attempt 2 is still on its payment page when attempt 1's late payment arrives.
  const second = await startGuestCheckout(runtime, withSyntheticCheckoutContact({}), headers);
  assert.equal(second.checkout.attemptId, 'att_2');
  payByAttempt.set('att_1', 'paid');
  const wakes = [{ eventId: 'evt_late_1', attemptId: 'att_1', bindingRef: 'stripe-test-binding', deliveryGeneration: 1, wokeAt: clock }];
  await reconcileGuestPaymentWakes(runtime, { async list() { return [...wakes]; }, async acknowledge() { wakes.length = 0; return true; } });
  const phases = () => [...carts.map.values()][0].value.attempts.map(attempt => attempt.phase);
  assert.deepEqual(phases(), ['paid', 'paying']);
  // Attempt 2 then ends unpaid at the provider, and its wake never comes: the cart read is what notices.
  payByAttempt.set('att_2', 'expired-unpaid');
  const read = await cartGuestCheckout(runtime, {}, headers);
  assert.equal(read.checkout.attemptId, 'att_1');
  assert.equal(read.checkout.state, 'paid');
  assert.deepEqual(phases(), ['paid', 'released']);
});

test('a retry whose driver reads a paid sibling never initiates another payment session', async t => {
  const f = setup(t);
  const a = await startCheckout(f.execution, 'guest-cart', withSyntheticCheckoutContact(cart));
  f.setPayment('expired-unpaid');
  assert.equal((await reconcileCheckout(f.execution, 'guest-cart', a.attemptId)).phase, 'released');
  let retryId, flipped = false;
  const reserve = f.inventory.reserve;
  f.inventory.reserve = async request => {
    if (!flipped && request.operationId !== a.attemptId) {
      flipped = true; retryId = request.operationId;
      // The first attempt's late payment lands while the retry reserves stock.
      f.setPayment('paid');
      assert.equal((await reconcileCheckout(f.execution, 'guest-cart', a.attemptId, { handoff: 'stored' })).phase, 'paid');
      f.setPayment('open');
    }
    return reserve(request);
  };
  const result = await startCheckout(f.execution, 'guest-cart', withSyntheticCheckoutContact(cart), a.attemptId);
  assert.equal(flipped, true);
  assert.equal(result.attemptId, a.attemptId);
  assert.equal(result.phase, 'paid');
  assert.equal(f.sessions.has(retryId), false);
  assert.equal(f.holds.get(retryId)?.state, 'released');
  const attempts = (await f.execution.store.read('guest-cart')).record.attempts;
  assert.equal(attempts.filter(x => x.phase === 'paid').length, 1);
  assert.equal(attempts.find(x => x.attemptId === retryId).phase, 'released');
  assert.equal(attempts.find(x => x.attemptId === retryId).session, undefined);
});

test('a sibling that pays during association claim in paying opens no second session and retains the retry until Payments confirms not-created', async t => {
  const f = setup(t);
  const associations = new Map();
  let siblingPaid = false;
  let firstId;
  const a = await startCheckout(f.execution, 'guest-cart', withSyntheticCheckoutContact(cart));
  firstId = a.attemptId;
  f.setPayment('expired-unpaid');
  assert.equal((await reconcileCheckout(f.execution, 'guest-cart', firstId)).phase, 'released');
  let retryGets = 0;
  f.execution.paymentAssociations = {
    async claim(rec) {
      if (!associations.has(rec.attemptId)) associations.set(rec.attemptId, structuredClone(rec));
      return true;
    },
    async get(id) {
      const existing = associations.get(id) ?? null;
      if (id !== firstId && existing) {
        retryGets++;
        // On the paying-phase association check, commit the sibling as paid during the await.
        if (retryGets === 2 && !siblingPaid) {
          siblingPaid = true;
          f.setPayment('paid');
          assert.equal((await reconcileCheckout(f.execution, 'guest-cart', firstId, { handoff: 'stored' })).phase, 'paid');
          f.setPayment('open');
        }
      }
      return structuredClone(existing);
    },
  };
  const result = await startCheckout(f.execution, 'guest-cart', withSyntheticCheckoutContact(cart), firstId);
  assert.equal(siblingPaid, true);
  assert.equal(result.attemptId, firstId);
  assert.equal(result.phase, 'paid');
  const attempts = (await f.execution.store.read('guest-cart')).record.attempts;
  const retry = attempts.find(x => x.attemptId !== firstId);
  assert.equal(retry.phase, 'paying');
  assert.equal(retry.paymentReleaseReason, undefined);
  assert.equal(retry.session, undefined);
  assert.equal(f.sessions.has(retry.attemptId), false);
  assert.equal(f.holds.get(retry.attemptId)?.state, 'reserved');
  // Once Payments authoritatively confirms not-created, reconciliation releases the retry hold.
  f.setPayment('not-created');
  const reconciled = await reconcileCheckout(f.execution, 'guest-cart', retry.attemptId);
  assert.equal(reconciled.phase, 'released');
  assert.equal(reconciled.paymentReleaseReason, 'not-created');
  assert.equal(f.holds.get(retry.attemptId)?.state, 'released');
});

test('a paying retry whose ensureSession loses CAS to a late-paid sibling is not marked never-started and still reconciles on payment wake', async t => {
  const f = setup(t);
  const associations = new Map();
  f.execution.paymentAssociations = {
    async claim(rec) {
      if (!associations.has(rec.attemptId)) associations.set(rec.attemptId, structuredClone(rec));
      return true;
    },
    async get(id) { return structuredClone(associations.get(id) ?? null); },
  };
  const first = await startCheckout(f.execution, 'guest-cart', withSyntheticCheckoutContact(cart));
  f.setPayment('expired-unpaid');
  assert.equal((await reconcileCheckout(f.execution, 'guest-cart', first.attemptId)).phase, 'released');
  f.setPayment('open');
  const basePayments = f.execution.payments;
  let retryId;
  let retrySessionCreated = false;
  let retryLookupCalls = 0;
  f.execution.payments = {
    async ensureSession(request) {
      const outcome = await basePayments.ensureSession(request);
      if (request.attemptId !== first.attemptId && !retrySessionCreated) {
        retrySessionCreated = true;
        retryId = request.attemptId;
        // Commit attempt 1 as paid before attempt 2 persists its session, so attempt 2's CAS loses.
        f.setPayment('paid');
        assert.equal((await reconcileCheckout(f.execution, 'guest-cart', first.attemptId, { handoff: 'stored' })).phase, 'paid');
        f.setPayment('open');
      }
      return outcome;
    },
    async lookup(request) {
      if (request.attemptId === retryId) retryLookupCalls++;
      return basePayments.lookup(request);
    },
  };
  const result = await startCheckout(f.execution, 'guest-cart', withSyntheticCheckoutContact(cart), first.attemptId);
  assert.equal(retrySessionCreated, true);
  assert.equal(result.attemptId, first.attemptId);
  assert.equal(result.phase, 'paid');
  assert.equal(f.sessions.has(retryId), true);
  assert.equal(f.holds.get(retryId)?.state, 'reserved');
  const storedRetry = (await f.execution.store.read('guest-cart')).record.attempts.find(x => x.attemptId === retryId);
  assert.equal(storedRetry.phase, 'paying');
  assert.equal(storedRetry.paymentReleaseReason, undefined);
  assert.equal(storedRetry.session, undefined);
  // A subsequent payment wake for attempt 2 must still query Payments and create its paid order.
  f.setPayment('paid');
  const wakes = [{ eventId: 'evt-retry-paid', attemptId: retryId, bindingRef: 'stripe-test-binding', deliveryGeneration: 1, wokeAt: 1005 }];
  const acknowledged = [];
  const wakeResults = await reconcilePaymentWakes(f.execution, f.execution.paymentAssociations, {
    async list() { return [...wakes]; },
    async acknowledge(wake) { acknowledged.push(wake.eventId); return true; },
  });
  assert.equal(retryLookupCalls, 1);
  assert.equal(wakeResults.length, 1);
  assert.equal(wakeResults[0].status, 'acknowledged');
  assert.equal(wakeResults[0].attempt.phase, 'paid');
  assert.equal(wakeResults[0].attempt.order?.attemptId, retryId);
  assert.equal(wakeResults[0].attempt.order?.paymentId, `payment-${retryId}`);
  assert.deepEqual(acknowledged, ['evt-retry-paid']);
});

test('a cart or status check never settles a pending $0 retry into a duplicate order after an earlier $30 attempt pays late', async t => {
  const { cartGuestCheckout, reconcileGuestPaymentWakes, startGuestCheckout, statusGuestCheckout, carts, payByAttempt, runtime, headers, clock: now } = await lateAttemptCart(t);
  const clock = now();
  const receivedOrders = [];
  runtime.paidOrders = {
    async receive(order) {
      if (!receivedOrders.some(existing => existing.orderId === order.orderId)) receivedOrders.push(structuredClone(order));
      return 'stored';
    },
  };
  // Price item "one" at $30 (3000 minor units).
  runtime.catalog.prices.records.set('one', { recordKind: 'catalog-price', recordId: 'one', catalogItemId: 'one', regular: { currency: 'USD', minor: '3000' } });

  // Attempt 1 starts at $30 and expires unpaid.
  const first = await startGuestCheckout(runtime, withSyntheticCheckoutContact({}), headers);
  assert.equal(first.ok, true);
  assert.equal(first.checkout.attemptId, 'att_1');
  assert.equal(first.checkout.total.minor, '3000');
  payByAttempt.set('att_1', 'expired-unpaid');
  assert.equal((await statusGuestCheckout(runtime, {}, headers)).checkout.state, 'released-retry');

  // Inject a pending $0 retry (att_2, phase: 'paying') alongside released att_1 before att_1's late payment wake arrives.
  const [cartId, entry] = [...carts.map.entries()][0];
  const zeroRetry = {
    attemptId: 'att_2',
    cart: [{ catalogItemId: 'one', quantity: 1 }],
    phase: 'paying',
    payment: {
      attemptId: 'att_2',
      bindingRef: 'stripe-test-binding',
      lines: [{ catalogItemId: 'one', quantity: 1, name: 'one', unitPrice: { currency: 'USD', minor: '0' } }],
      total: { currency: 'USD', minor: '0' },
      paymentWindow: { minSeconds: 1800, maxSeconds: 1860 },
      paymentMethods: ['card'],
    },
  };
  entry.value.attempts.push(zeroRetry);

  // Late payment wake revives Attempt 1 as paid ($30).
  payByAttempt.set('att_1', 'paid');
  const wakes = [{ eventId: 'evt_late_30', attemptId: 'att_1', bindingRef: 'stripe-test-binding', deliveryGeneration: 1, wokeAt: clock }];
  const wakeRes = await reconcileGuestPaymentWakes(runtime, {
    async list() { return [...wakes]; },
    async acknowledge() { wakes.length = 0; return true; },
  });
  assert.equal(wakeRes[0].status, 'acknowledged');
  assert.equal(wakeRes[0].attempt.phase, 'paid');
  assert.equal(wakeRes[0].attempt.order.total.minor, '3000');
  assert.equal(receivedOrders.length, 1);

  // Cart read (which runs read-only reconcileCheckout on newest attempt att_2) must NOT complete att_2 as a duplicate $0 order.
  const cartRead = await cartGuestCheckout(runtime, {}, headers);
  assert.equal(cartRead.ok, true);
  assert.equal(cartRead.checkout.state, 'paid');
  assert.equal(cartRead.checkout.attemptId, 'att_1');
  assert.equal(cartRead.checkout.order.orderId, 'order:att_1');
  assert.equal(cartRead.checkout.order.total.minor, '3000');
  assert.deepEqual(cartRead.cart.lines, []);

  // Status checks (default and hinted to att_2) must also surface Attempt 1's $30 receipt with zero duplicate orders.
  for (const input of [{}, { attemptId: 'att_2' }]) {
    const status = await statusGuestCheckout(runtime, input, headers);
    assert.equal(status.ok, true);
    assert.equal(status.checkout.state, 'paid');
    assert.equal(status.checkout.attemptId, 'att_1');
    assert.equal(status.checkout.order.orderId, 'order:att_1');
    assert.equal(status.checkout.order.total.minor, '3000');
  }

  // Exactly one order exists; Attempt 2 was cleanly released without an order.
  const storedAttempts = carts.map.get(cartId).value.attempts;
  assert.equal(storedAttempts.filter(a => a.phase === 'paid' || a.order).length, 1);
  const att2 = storedAttempts.find(a => a.attemptId === 'att_2');
  assert.equal(att2.phase, 'released');
  assert.equal(att2.paymentReleaseReason, 'never-started');
  assert.equal(att2.order, undefined);
  assert.equal(receivedOrders.length, 1);
  assert.equal(receivedOrders[0].orderId, 'order:att_1');
  assert.equal(receivedOrders[0].total.minor, '3000');
});

test('a pending $0 retry in reserving or paying releases its stock hold and creates no second order when a sibling is already paid', async t => {
  const f = setup(t);
  const receivedOrders = [];
  f.execution.paidOrders = {
    async receive(order) {
      if (!receivedOrders.some(existing => existing.orderId === order.orderId)) receivedOrders.push(structuredClone(order));
      return 'stored';
    },
  };
  const associations = new Map();
  let firstId;
  let siblingPaid = false;
  let retryGets = 0;
  f.execution.catalog.prices.records.set('one', { recordKind: 'catalog-price', recordId: 'one', catalogItemId: 'one', regular: { currency: 'USD', minor: '3000' } });
  const singleCart = [{ catalogItemId: 'one', quantity: 1 }];

  // Attempt 1 starts at $30 and expires unpaid.
  const first = await startCheckout(f.execution, 'guest-cart', withSyntheticCheckoutContact(singleCart));
  firstId = first.attemptId;
  f.setPayment('expired-unpaid');
  assert.equal((await reconcileCheckout(f.execution, 'guest-cart', firstId)).phase, 'released');

  // Price drops to $0 before retry; during Attempt 2's paying-phase association check, Attempt 1 pays late.
  f.execution.catalog.prices.records.set('one', { recordKind: 'catalog-price', recordId: 'one', catalogItemId: 'one', regular: { currency: 'USD', minor: '0' } });
  f.execution.paymentAssociations = {
    async claim(rec) { if (!associations.has(rec.attemptId)) associations.set(rec.attemptId, structuredClone(rec)); return true; },
    async get(id) {
      const existing = associations.get(id) ?? null;
      if (id !== firstId && existing) {
        retryGets++;
        if (retryGets === 2 && !siblingPaid) {
          siblingPaid = true;
          f.setPayment('paid');
          assert.equal((await reconcileCheckout(f.execution, 'guest-cart', firstId, { handoff: 'stored' })).phase, 'paid');
        }
      }
      return structuredClone(existing);
    },
  };

  const result = await startCheckout(f.execution, 'guest-cart', withSyntheticCheckoutContact(singleCart), firstId);
  assert.equal(siblingPaid, true);
  assert.equal(result.attemptId, firstId);
  assert.equal(result.phase, 'paid');
  assert.equal(result.order.total.minor, '3000');

  const stored = (await f.execution.store.read('guest-cart')).record.attempts;
  const retry = stored.find(a => a.attemptId !== firstId);
  assert.equal(retry.phase, 'released');
  assert.equal(retry.paymentReleaseReason, 'never-started');
  assert.equal(retry.order, undefined);
  assert.equal(f.holds.get(retry.attemptId)?.state, 'released');
  assert.equal(stored.filter(a => a.phase === 'paid' || a.order).length, 1);
  assert.equal(receivedOrders.length, 1);
  assert.equal(receivedOrders[0].orderId, `order:${firstId}`);

  // A read-only reconcileCheckout on a $0 attempt still in reserving also releases it without reserving stock or creating a second order.
  const reservingRetry = {
    attemptId: 'att-zero-reserving',
    cart: singleCart,
    phase: 'reserving',
    stock: structuredClone(retry.stock),
    payment: {
      attemptId: 'att-zero-reserving',
      bindingRef: 'stripe-test-binding',
      lines: [{ catalogItemId: 'one', quantity: 1, name: 'one', unitPrice: { currency: 'USD', minor: '0' } }],
      total: { currency: 'USD', minor: '0' },
      paymentWindow: { minSeconds: 1800, maxSeconds: 1860 },
      paymentMethods: ['card'],
    },
  };
  const beforeReserving = await f.execution.store.read('guest-cart');
  const reserveCallsBefore = f.counts().reserveCalls;
  assert.equal(await f.execution.store.compareAndSet('guest-cart', beforeReserving.version, { ...beforeReserving.record, attempts: [...beforeReserving.record.attempts, reservingRetry] }), true);
  const reconciled = await reconcileCheckout(f.execution, 'guest-cart', 'att-zero-reserving');
  assert.equal(reconciled.attemptId, firstId);
  assert.equal(reconciled.phase, 'paid');
  assert.equal(reconciled.order.total.minor, '3000');
  assert.equal(f.counts().reserveCalls, reserveCallsBefore);
  const finalAttempts = (await f.execution.store.read('guest-cart')).record.attempts;
  assert.equal(finalAttempts.find(a => a.attemptId === 'att-zero-reserving').phase, 'released');
  assert.equal(finalAttempts.find(a => a.attemptId === 'att-zero-reserving').order, undefined);
  assert.equal(finalAttempts.filter(a => a.phase === 'paid' || a.order).length, 1);
  assert.equal(receivedOrders.length, 1);
});

test('currentAttempt prefers the canonical first paid attempt over a later duplicate paid attempt', async () => {
  const { currentAttempt } = await import('../../../dist/features/checkout/orchestrate.js');
  const paidFirst = { attemptId: 'att_1', phase: 'paid', order: { orderId: 'order:att_1', total: { currency: 'USD', minor: '3000' } } };
  const paidSecond = { attemptId: 'att_2', phase: 'paid', order: { orderId: 'order:att_2', total: { currency: 'USD', minor: '0' } } };
  assert.equal(currentAttempt([paidFirst, paidSecond]).attemptId, 'att_1');
  assert.equal(currentAttempt([paidFirst, paidSecond]).order.total.minor, '3000');
});

test('a normal single $0 checkout with no paid sibling completes cleanly on start and reconcile', async t => {
  const f = setup(t);
  f.execution.catalog.prices.records.set('one', { recordKind: 'catalog-price', recordId: 'one', catalogItemId: 'one', regular: { currency: 'USD', minor: '0' } });
  const singleCart = [{ catalogItemId: 'one', quantity: 1 }];
  const paid = await startCheckout(f.execution, 'free-start-cart', withSyntheticCheckoutContact(singleCart));
  assert.equal(paid.phase, 'paid');
  assert.equal(paid.order.total.minor, '0');
  assert.equal(f.sessions.size, 0);

  // Also verify read-only reconcileCheckout still completes a lone pending $0 attempt when no paid sibling exists.
  const lonePending = {
    attemptId: 'att-lone-zero',
    cart: singleCart,
    phase: 'paying',
    payment: {
      attemptId: 'att-lone-zero',
      bindingRef: 'stripe-test-binding',
      lines: [{ catalogItemId: 'one', quantity: 1, name: 'one', unitPrice: { currency: 'USD', minor: '0' } }],
      total: { currency: 'USD', minor: '0' },
      paymentWindow: { minSeconds: 1800, maxSeconds: 1860 },
      paymentMethods: ['card'],
    },
  };
  assert.equal(await f.execution.store.compareAndSet('free-reconcile-cart', null, { attempts: [lonePending] }), true);
  const completed = await reconcileCheckout(f.execution, 'free-reconcile-cart', 'att-lone-zero');
  assert.equal(completed.phase, 'paid');
  assert.equal(completed.order.orderId, 'order:att-lone-zero');
  assert.equal(completed.order.total.minor, '0');
});

test('a lost attempt append leaves no payment association claim for the unpersisted attempt', async t => {
  const f = setup(t);
  let seq = 0;
  f.execution.createAttemptId = () => `att-claim-${++seq}`;
  const claims = new Map();
  f.execution.paymentAssociations = {
    async claim(rec) { if (!claims.has(rec.attemptId)) claims.set(rec.attemptId, structuredClone(rec)); return true; },
    async get(id) { return structuredClone(claims.get(id) ?? null); },
  };
  const store = f.execution.store;
  let writes = 0;
  f.execution.store = {
    read: id => store.read(id),
    async compareAndSet(id, version, record) {
      writes++;
      if (writes === 1) return false; // the first append loses a race
      return store.compareAndSet(id, version, record);
    },
  };
  const started = await startCheckout(f.execution, 'guest-cart', withSyntheticCheckoutContact(cart));
  const persisted = (await store.read('guest-cart')).record.attempts.map(x => x.attemptId);
  assert.deepEqual(persisted, [started.attemptId]);
  assert.deepEqual([...claims.keys()], persisted);
});

function holdClaim(f) {
  let claims = 0;
  let releaseFirst, releaseSecond, markSecond;
  const firstHeld = new Promise(resolve => { releaseFirst = resolve; });
  const secondHeld = new Promise(resolve => { releaseSecond = resolve; });
  const secondEntered = new Promise(resolve => { markSecond = resolve; });
  f.execution.paymentAssociations = {
    async get() { return null; },
    async claim() {
      claims += 1;
      if (claims === 1) await firstHeld;
      if (claims === 2) { markSecond(); await secondHeld; }
      return 'pending';
    },
  };
  return {
    claims: () => claims,
    secondEntered: Promise.race([
      secondEntered,
      new Promise((_, reject) => setTimeout(() => reject(new Error('resumed start drove before the association claim')), 1000)),
    ]),
    releaseSecond: () => releaseSecond(),
    releaseFirst: () => releaseFirst(),
  };
}

test('a resumed start reserves and opens payment only after the association claim', async t => {
  const f = setup(t);
  const gate = holdClaim(f);
  const associations = new Map();
  const claim = f.execution.paymentAssociations.claim;
  f.execution.paymentAssociations.claim = async rec => {
    const gateResult = await claim();
    if (gateResult === 'pending') {
      const existing = associations.get(rec.attemptId);
      if (existing) return existing.cartId === rec.cartId && existing.bindingRef === rec.bindingRef;
      associations.set(rec.attemptId, structuredClone(rec));
      return true;
    }
    return false;
  };
  const reserve = f.inventory.reserve.bind(f.inventory);
  f.inventory.reserve = async request => {
    assert.equal(associations.has(request.operationId), true);
    return reserve(request);
  };
  const ensure = f.execution.payments.ensureSession.bind(f.execution.payments);
  f.execution.payments.ensureSession = async request => {
    assert.equal(associations.has(request.attemptId), true);
    return ensure(request);
  };
  const runs = Promise.all([
    startCheckout(f.execution, 'guest-cart', withSyntheticCheckoutContact(cart)),
    startCheckout(f.execution, 'guest-cart', withSyntheticCheckoutContact(cart)),
  ]);
  await gate.secondEntered;
  assert.equal(f.counts().reserveCalls, 0);
  assert.equal(f.sessions.size, 0);
  gate.releaseSecond();
  gate.releaseFirst();
  const results = await runs;
  assert.equal(results[0].attemptId, results[1].attemptId);
  assert.equal(results[0].phase, 'paying');
  assert.equal(f.holds.size, 1);
  assert.equal(f.sessions.size, 1);
  assert.equal(associations.size, 1);
});

test('a thrown association claim reserves nothing and keeps the appended attempt for a later start', async t => {
  const f = setup(t);
  let claims = 0;
  let release, markSecond;
  const blocked = new Promise(resolve => { release = resolve; });
  const secondEntered = new Promise(resolve => { markSecond = resolve; });
  f.execution.paymentAssociations = {
    async get() { return null; },
    async claim() {
      claims += 1;
      if (claims === 2) markSecond();
      await blocked;
      throw new Error('association storage down');
    },
  };
  const runs = Promise.allSettled([
    startCheckout(f.execution, 'guest-cart', withSyntheticCheckoutContact(cart)),
    startCheckout(f.execution, 'guest-cart', withSyntheticCheckoutContact(cart)),
  ]);
  await Promise.race([
    secondEntered,
    new Promise((_, reject) => setTimeout(() => reject(new Error('resumed start drove before the association claim')), 1000)),
  ]);
  assert.equal(f.counts().reserveCalls, 0);
  assert.equal(f.sessions.size, 0);
  assert.equal(f.holds.size, 0);
  release();
  const settled = await runs;
  assert.deepEqual(settled.map(result => result.status), ['rejected', 'rejected']);
  assert.equal(f.counts().reserveCalls, 0);
  assert.equal(f.sessions.size, 0);
  assert.equal(f.holds.size, 0);
  const kept = await f.execution.store.read('guest-cart');
  assert.equal(kept.record.attempts.length, 1);
  assert.equal(kept.record.attempts[0].phase, 'reserving');
  f.execution.paymentAssociations = {
    async get() { return null; },
    async claim() { return true; },
  };
  const started = await startCheckout(f.execution, 'guest-cart', withSyntheticCheckoutContact(cart));
  assert.equal(started.attemptId, kept.record.attempts[0].attemptId);
  assert.equal(started.phase, 'paying');
  assert.equal(f.holds.size, 1);
  assert.equal(f.sessions.size, 1);
  assert.equal((await f.execution.store.read('guest-cart')).record.attempts.length, 1);
});

test('a false claim with no stored association keeps the attempt so a resumed driver cannot have its live hold orphaned', async t => {
  const f = setup(t);
  f.execution.paymentAssociations = {
    async get() { return null; },
    async claim() { return false; },
  };
  await assert.rejects(
    startCheckout(f.execution, 'guest-cart', withSyntheticCheckoutContact(cart)),
    /Checkout contention; retry/,
  );
  assert.equal(f.holds.size, 0);
  assert.equal(f.sessions.size, 0);
  const kept = await f.execution.store.read('guest-cart');
  assert.equal(kept.record.attempts.length, 1);
  assert.equal(kept.record.attempts[0].phase, 'reserving');
  f.execution.paymentAssociations = {
    async get() { return null; },
    async claim() { return true; },
  };
  const started = await startCheckout(f.execution, 'guest-cart', withSyntheticCheckoutContact(cart));
  assert.equal(started.attemptId, kept.record.attempts[0].attemptId);
  assert.equal(started.phase, 'paying');
  assert.equal((await f.execution.store.read('guest-cart')).record.attempts.length, 1);
});

test('a foreign claim collision on a previously absent cart without compareAndDelete still rolls back and retries cleanly', async t => {
  const f = setup(t);
  const baseStore = f.execution.store;
  let reads = 0;
  f.execution.store = {
    read: id => { reads++; return baseStore.read(id); },
    compareAndSet: (id, version, record) => baseStore.compareAndSet(id, version, record),
  };
  let seq = 0;
  f.execution.createAttemptId = () => `att-nocad-${++seq}`;
  const associations = new Map([[
    'att-nocad-1',
    { recordKind: 'checkout-payment-association', attemptId: 'att-nocad-1', cartId: 'other-cart', bindingRef: 'stripe-test-binding' },
  ]]);
  f.execution.paymentAssociations = {
    async get(id) { return structuredClone(associations.get(id) ?? null); },
    async claim(rec) {
      const existing = associations.get(rec.attemptId);
      if (existing) return existing.cartId === rec.cartId && existing.bindingRef === rec.bindingRef;
      associations.set(rec.attemptId, structuredClone(rec));
      return true;
    },
  };
  const started = await startCheckout(f.execution, 'guest-cart', withSyntheticCheckoutContact(cart));
  assert.equal(started.attemptId, 'att-nocad-2');
  assert.equal(started.phase, 'paying');
  assert.equal(f.holds.size, 1);
  assert.equal(f.sessions.size, 1);
  assert.ok(reads < 15, `expected bounded reads without 20-iteration rollback spin, got ${reads}`);
  const stored = await baseStore.read('guest-cart');
  assert.deepEqual(stored.record.attempts.map(a => a.attemptId), ['att-nocad-2']);
});

test('a thrown claim keeps an attempt another driver has already started reserving', async t => {
  const f = setup(t);
  const associations = new Map();
  let claims = 0;
  let releaseAppender;
  let releaseReserve;
  let markInReserve;
  const appenderHeld = new Promise(resolve => { releaseAppender = resolve; });
  const reserveHeld = new Promise(resolve => { releaseReserve = resolve; });
  const reserveEntered = new Promise(resolve => { markInReserve = resolve; });
  f.execution.paymentAssociations = {
    async get(id) { return structuredClone(associations.get(id) ?? null); },
    async claim(rec) {
      claims += 1;
      if (claims === 1) {
        await appenderHeld;
        throw new Error('association claim timed out');
      }
      const existing = associations.get(rec.attemptId);
      if (existing) return existing.cartId === rec.cartId && existing.bindingRef === rec.bindingRef;
      associations.set(rec.attemptId, structuredClone(rec));
      return true;
    },
  };
  const reserve = f.inventory.reserve.bind(f.inventory);
  f.inventory.reserve = async request => {
    markInReserve(request);
    await reserveHeld;
    return reserve(request);
  };
  const tracked = [0, 1].map(() => startCheckout(f.execution, 'guest-cart', withSyntheticCheckoutContact(cart)).then(
    value => ({ status: 'fulfilled', value }),
    error => ({ status: 'rejected', error }),
  ));
  const inReserve = await Promise.race([
    reserveEntered,
    new Promise((_, reject) => setTimeout(() => reject(new Error('resumed start did not enter stock reservation')), 1000)),
  ]);
  const during = await f.execution.store.read('guest-cart');
  assert.equal(during.record.attempts.length, 1);
  assert.equal(during.record.attempts[0].phase, 'reserving');
  assert.equal(during.record.attempts[0].attemptId, inReserve.operationId);
  assert.equal(associations.has(inReserve.operationId), true);
  assert.equal(f.holds.size, 0);
  releaseAppender();
  const appender = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('appender did not reject while stock reservation was in flight')), 1000);
    for (const promise of tracked) {
      promise.then(result => {
        if (result.status !== 'rejected') return;
        clearTimeout(timer);
        resolve(result);
      });
    }
  });
  assert.match(appender.error.message, /association claim timed out/);
  const kept = await f.execution.store.read('guest-cart');
  assert.equal(kept.record.attempts.length, 1);
  assert.equal(kept.record.attempts[0].attemptId, inReserve.operationId);
  assert.equal(kept.record.attempts[0].phase, 'reserving');
  assert.equal(associations.size, 1);
  releaseReserve();
  const settled = await Promise.all(tracked);
  const fulfilled = settled.filter(result => result.status === 'fulfilled');
  const rejected = settled.filter(result => result.status === 'rejected');
  assert.equal(fulfilled.length, 1);
  assert.equal(rejected.length, 1);
  assert.equal(fulfilled[0].value.attemptId, inReserve.operationId);
  assert.equal(fulfilled[0].value.phase, 'paying');
  assert.equal(f.holds.size, 1);
  assert.equal(f.holds.get(inReserve.operationId).state, 'reserved');
  assert.equal(f.sessions.size, 1);
  const done = await f.execution.store.read('guest-cart');
  assert.equal(done.record.attempts.length, 1);
  assert.equal(done.record.attempts[0].attemptId, inReserve.operationId);
  assert.equal(done.record.attempts[0].phase, 'paying');
  assert.equal(associations.size, 1);
});

test('a false claim drives the attempt when the stored association matches it', async t => {
  const f = setup(t);
  const associations = new Map();
  f.execution.paymentAssociations = {
    async get(id) { return structuredClone(associations.get(id) ?? null); },
    async claim(rec) {
      associations.set(rec.attemptId, structuredClone(rec));
      return false;
    },
  };
  const started = await startCheckout(f.execution, 'guest-cart', withSyntheticCheckoutContact(cart));
  assert.equal(started.phase, 'paying');
  assert.equal(f.holds.size, 1);
  assert.equal(f.sessions.size, 1);
  assert.equal(associations.has(started.attemptId), true);
  const stored = await f.execution.store.read('guest-cart');
  assert.equal(stored.record.attempts.length, 1);
  assert.equal(stored.record.attempts[0].attemptId, started.attemptId);
  assert.equal(stored.record.attempts[0].phase, 'paying');
});

test('a false claim rolls back when the association belongs to a different attempt', async t => {
  const f = setup(t);
  f.execution.paymentAssociations = {
    async get() {
      return {
        recordKind: 'checkout-payment-association',
        attemptId: 'other-attempt',
        cartId: 'other-cart',
        bindingRef: 'stripe-test-binding',
      };
    },
    async claim() { return false; },
  };
  await assert.rejects(
    startCheckout(f.execution, 'guest-cart', withSyntheticCheckoutContact(cart)),
    /Checkout contention; retry/,
  );
  assert.equal(f.holds.size, 0);
  assert.equal(f.sessions.size, 0);
  assert.equal(await f.execution.store.read('guest-cart'), null);
});

test('a v0.8.0 stored checkout aggregate with an existing attempt loads and updates', async t => {
  const f = setup(t);
  const attemptId = 'att-v080';
  const session = {
    sessionId: 'session-' + attemptId,
    redirectUrl: 'https://checkout.stripe.com/test',
    createdAt: 1000,
    expiresAt: 2800,
  };
  const lines = [{ catalogItemId: 'one', quantity: 1 }];
  const record = {
    attempts: [{
      attemptId,
      cart: lines,
      phase: 'paying',
      payment: {
        attemptId,
        bindingRef: 'stripe-test-binding',
        lines: [{ catalogItemId: 'one', quantity: 1, name: 'one', unitPrice: { currency: 'USD', minor: '75' } }],
        total: { currency: 'USD', minor: '75' },
        paymentWindow: { minSeconds: 1800, maxSeconds: 1860 },
        paymentMethods: ['card'],
      },
      session,
    }],
    cart: { lines },
    cartExpires: '2000000000',
  };
  f.opened.db.prepare('INSERT INTO checkout VALUES (?,?,?)').run('legacy-cart', 'rev-v080', JSON.stringify(record));
  const loaded = await f.execution.store.read('legacy-cart');
  assert.equal(loaded.version, 'rev-v080');
  assert.equal(loaded.record.attempts[0].attemptId, attemptId);
  assert.equal(loaded.record.attempts[0].phase, 'paying');
  const resumed = await startCheckout(f.execution, 'legacy-cart', withSyntheticCheckoutContact(lines));
  assert.equal(resumed.attemptId, attemptId);
  assert.equal(resumed.phase, 'paying');
  assert.deepEqual(resumed.session, session);
  f.setPayment('paid');
  const paid = await reconcileCheckout(f.execution, 'legacy-cart', attemptId);
  assert.equal(paid.phase, 'paid');
  assert.equal(paid.order.attemptId, attemptId);
  assert.deepEqual(paid.cart, lines);
  const updated = await f.execution.store.read('legacy-cart');
  assert.equal(updated.record.attempts.length, 1);
  assert.equal(updated.record.attempts[0].attemptId, attemptId);
  assert.equal(updated.record.attempts[0].phase, 'paid');
  assert.deepEqual(updated.record.cart.lines, lines);
});

test('confirming an unchanged open session does not consume a cart version', async t => {
  const f = setup(t);
  const a = await startCheckout(f.execution, 'guest-cart', withSyntheticCheckoutContact(cart));
  const before = await f.execution.store.read('guest-cart');
  const confirmed = await reconcileCheckout(f.execution, 'guest-cart', a.attemptId);
  assert.equal(confirmed.phase, 'paying');
  assert.deepEqual(confirmed.session, a.session);
  assert.equal((await f.execution.store.read('guest-cart')).version, before.version);
  const retried = await startCheckout(f.execution, 'guest-cart', withSyntheticCheckoutContact(cart));
  assert.equal(retried.attemptId, a.attemptId);
  assert.deepEqual(retried.session, a.session);
  assert.equal((await f.execution.store.read('guest-cart')).version, before.version);
});
