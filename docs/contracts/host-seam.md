# The host seam: checkout and the store's own code (v1)

Commerce asks for no network access, so it calls nobody. The store's own server
code (the host Worker) carries each message between Commerce, Payments and Ship
over private plugin routes. Checkout works with every `dinkuskit.com` address
blocked, so a store on its owner's own Cloudflare account installs the same
`dinkus-commerce` listing as every other store.

The Template Store's host is
[`@dinkuskit/host`](https://github.com/dinkuskit/template-store/tree/main/packages/host),
a package in that repository, not on npm. Another host can follow this contract
instead.

```text
once     Commerce  checkout/host          <- the payment account + optional capabilities
         host                              writes host_proof_key into Commerce and Payments
checkout Commerce  checkout/addons/start  -> lock: the frozen payment request
         Payments                          opens a session for exactly that lock
         Commerce  checkout/session       <- the session, hold/in-flight/checkpoint, or unpaid end
cancel   Commerce  checkout/cancel        -> CAS cancelling + generation lease + lock
         Payments                          cancels / verifies terminal unpaid state
         Commerce  checkout/session       <- expired-unpaid / not-created / release-checkpoint
paid     Payments                          signs a financial event (D10)
         Commerce  checkout/financial-event  <- the event: the only step that marks an order paid
minute   Commerce  fulfillment            <-> Ship's own plugin (commerce-handoffs.md)
```

## Who may call

`checkout/host`, `checkout/session`, `checkout/financial-event`,
`checkout/addons/start`, `checkout/cancel` and `fulfillment` are private (`public: false`, `plugins:manage`), take POST only, and refuse every
call that carries a signed-in person, an Administrator or an API token included,
with `STORE_ONLY`. Over HTTP EmDash lets only a signed-in person reach a private
route, so a call with nobody is the store's own code.

A refusal's message starts with its code, because EmDash's sandbox passes on only
the message.

## Setting up: `host_proof_key` and `checkout/host`

The host derives the key with HKDF-SHA256 from the store's EmDash encryption key
(salt `dinkuskit/host-proof`, info the key id, 256 bits) and writes the same JSON
string into both plugins' encrypted `host_proof_key` setting:

```json
{ "activeKid": "v1", "keys": { "v1": "<64 lowercase hex characters>" } }
```

`POST checkout/host` then names the account and optional host capabilities:

```json
{
  "contract": 1, "provider": "stripe", "mode": "test", "merchantAccountId": "…", "storeId": "…",
  "capabilities": { "paymentsCancel": true, "pinnedHolds": true, "boundForms": true, "acceptUi": true }
}
```

| Answer | Meaning |
| --- | --- |
| `{ contract: 1, ready: true, kid, capabilities? }` | Saved, or unchanged. Compare `kid` with the one Payments holds. `capabilities` is echoed when supplied; omitting it keeps legacy mode (supersede disabled). |
| `{ contract: 1, ready: false }` | Commerce has no usable `host_proof_key`, or the caller speaks another contract version. Nothing was saved. |
| `BAD_HOST_BINDING` | A field is missing, unknown or malformed. `provider` is `stripe` or `authorize_net`, `mode` is `test` or `live`, `merchantAccountId` holds no colon or space, and optional `capabilities` carries four booleans (`paymentsCancel`, `pinnedHolds`, `boundForms`, `acceptUi`). |

Supersede (`checkout/cancel` and `cancel_checkout` in `permittedActions`) activates only when `paymentsCancel && pinnedHolds && boundForms` are all `true`. Rolling capabilities back disables new cancels while keeping fences, pinned holds, signed financial events, and in-progress recovery drains intact.

It is safe to repeat and writes only a change. Without both the key and an
account, `checkout/guest/readiness` answers `unavailable` and starting checkout
answers `PAYMENTS_UNAVAILABLE`; nothing is locked and the cart stays editable.
Readiness names the account's `mode` when it is ready.

## Locking: `checkout/addons/start`

It takes what it always took (the shopper's cart key and origin, `contact`,
`addons`, `reviewToken`; add-ons are optional) plus optional bound fields when
`capabilities.boundForms` is enabled or supplied:

- `expectedAttemptId` (`null` for new start, active `attemptId` for Continue),
  `expectedCartVersion`, `idempotencyKey`, and `displayedTotal` (USD minor units,
  required on Continue).
- `instrument` (`"stripe" | "accept_ui" | "accept_hosted"`), `couponDeadlineAt`
  (fixed Unix-second coupon lineage deadline; refuses `< 2160s` remaining with
  `409 COUPON_WINDOW_TOO_SHORT`), and `pinnedHolds` (`{ couponRef?, stockRef? }`).

For a checkout waiting for payment, it also answers:

```ts
lock: {
  orderId, lockVersion,                          // name the order in every later message
  provider, mode, merchantAccountId, storeId,    // the account it was locked to
  payment,                                       // the frozen request: lines, total, pricing, payment window
}
```

- The lock never changes: prices, the shipping rate, the bound account and the
  cart may all move on, and the same lock comes back.
- **An empty call (`{}`) gives back the lock of the checkout under way**, whoever
  started it and whatever add-ons priced it. Use it after a lost answer or a
  crash, or when a browser started checkout through the public route.
- There is no `lock` once the order is paid, has ended, or had nothing to pay. An
  order with nothing to pay is complete at once, as before.
- `payment` never carries the shopper's email, phone or addresses.
- The public routes never answer a lock.

## Cancelling and recovering: `checkout/cancel`

Explicit shopper-initiated cancel or stale-operation recovery (private,
store-only, same guest capability & origin headers as `checkout/addons/start`):

```json
{ "expectedAttemptId": "…", "expectedCartVersion": "…", "idempotencyKey": "…", "op": "begin" }
```

- Refuses combined cancel+edit payloads with `409 CHECKOUT_FROZEN`.
- Refuses legacy `Accept Hosted` sessions before `earliestVerificationAt`
  (`max(expiresAt, createdAt + 900) + 300`) **without mutating state** (`409 PAYMENT_HELD`).
- CAS-transitions `paying -> cancelling` with `{ key, generation, leaseAt }`
  (or bumps `generation` when `op: "recover"`) and returns `{ ok: true, capabilityId, checkout, cancel, lock }`.

## Attaching the session: `checkout/session`

```json
{ "orderId": "order:…", "lockVersion": 1, "outcome": "open",
  "session": { "sessionId": "…", "redirectUrl": "https://…", "createdAt": 0, "expiresAt": 0 } }
```

| `outcome` | Send it when | Effect |
| --- | --- | --- |
| `open` (optional `instrument`) | Payments opened the session | The shopper's `redirectUrl` is set. The session lasts 1,800 to 1,860 seconds. |
| `expired-unpaid` (with that `session`, optional `generation`) | Payments confirmed it ended and took no money | Moves to `releasing` (if pinned holds remain) or `released`. |
| `not-created` (no `session`, optional `generation`) | Payments guarantees no session exists for this lock **and none ever will** | Moves to `releasing` (if pinned holds remain) or `released`. |
| `held` (`earliestVerificationAt?`, `reason?`, `generation?`) | Processor placed payment on hold (e.g. fraud review) | CAS-reverts `cancelling -> paying`, clears cancel lease, and blocks cancel until verification. |
| `in_flight` (`generation?`) | Direct card submission is in flight | Marks attempt `inFlight` (`lifecyclePhase: "in_flight"`) so cancel/edit stay blocked until reconciled. |
| `abort-preparing` (`generation?`) | Preparing step failed before provider issuance | Sets durable issuance ban and releases the attempt. |
| `release-checkpoint` (`checkpoint: "coupon" | "stock"`, required `generation`) | Pinned external hold released | Records checkpoint (`coupon` before `stock`); transitions `releasing -> released` once all pinned holds clear. |

The answer is `{ orderId, phase, redirectUrl, pendingReleases?, earliestVerificationAt?, held?, inFlight? }`. Send the shopper on only when
`redirectUrl` is not null. Stale `generation` values are rejected with `409 SESSION_REFUSED`.

- **Nothing sent here can mark an order paid.** `paid` is not an outcome it takes,
  the amount and attempt come from Commerce's own record, and an order with
  nothing to pay is refused.
- Repeating a message changes nothing. A second, different session is refused
  with `SESSION_REFUSED`; an order ID and lock version that do not match are
  `LOCK_NOT_FOUND`.
- **Every locked checkout needs an ending.** Commerce never frees a cart because
  time passed or the account changed, so the host reports each unpaid end. It
  works for an order locked to an account that is no longer bound.
- An unclear answer from Payments is not an ending: send nothing and ask again.

A checkout opened by an earlier release, through the hosted relay, has no lock.
Its page link keeps working until it expires, and `expired-unpaid` with its
session frees the cart. A payment for
it goes to review as `MERCHANT_MISMATCH` and makes no order; settle those
outside Commerce before switching.

## Money: `checkout/financial-event`

The only door that makes an order paid. Send one signed operation at a time, exactly these two fields:

```json
{ "evidence": { "amountMinor": 2500, "currency": "USD", "lockVersion": 1, "merchantAccountId": "…", "mode": "test",
                "operationType": "capture", "orderId": "order:…", "provider": "stripe", "providerOpId": "…", "storeId": "…" },
  "proof": { "kid": "v1", "signature": "<64 lowercase hex characters>" } }
```

**The proof (D10).** HMAC-SHA256, hex, by `keys[kid]`, over `dinkuskit.financial_event.v1`, a newline, and the JSON of
those ten evidence fields in that order. Commerce checks it before it looks anything up. Payments holds the same test
vector. A retired key keeps proving older events for as long as it stays in the ring.

`operationType` is `authorization`, `capture`, `partial_refund`, `full_refund`, `void`, `dispute_opened`, `dispute_won`
or `dispute_lost`. `amountMinor` is what that one operation moved, more than 0; an authorization, a capture and a void are
always for the whole order. `providerOpId` is the operation's own ID, and **every event of one dispute carries that
dispute's ID**, or the dispute stays open here.

| Answer | Meaning |
| --- | --- |
| `{ orderId, result, state, captured, refunded, lost, review }` | The event is recorded. **Payments may acknowledge it**, whatever `result` says. |
| `BAD_PROOF` (403) | Not proven: altered, signed by another key or for another purpose, a field missing or added, or Commerce holds no usable key ring. Nothing was read or written. |
| `LOCK_NOT_FOUND` (404) | No locked order has this ID. Nothing was written. |
| `BUSY` (503), or any other failure | Not known to be recorded. Send the same event again. |

- `result` is `applied`, `duplicate` (this exact event was recorded before) or `review` (recorded, and `review` is not empty).
- `state` is what the money did: `pending`, `authorized`, `paid`, `partially_refunded`, `refunded`, `voided`, `disputed`
  or `dispute_lost`. `captured`, `refunded` and `lost` are totals in minor units. **An order exists only for the checkout
  Commerce made it from**, so read the order, not `state`, to learn whether the shopper's order was made.
- **Arrival order never matters.** `state`, the totals and `review` depend only on which events were recorded
  (`SECOND_PAYMENT` also on which checkout of the cart made its order).
- An order is made the first time money is held: captured, and not all given back or lost already. A capture whose full
  refund was recorded first makes no order and frees the cart. A capture for a checkout that ended unpaid still makes the
  order, marked **Paid after checkout ended**.

**Payment review.** These need a person. Show them to the owner: when an order exists its page lists them, but a payment
that never became an order is visible only in this answer.

| `review` code | Meaning |
| --- | --- |
| `LOCK_MISMATCH`, `MERCHANT_MISMATCH`, `MODE_MISMATCH`, `STORE_MISMATCH`, `CURRENCY_MISMATCH`, `AMOUNT_MISMATCH` | The event is authentic but is not for what was locked. It is kept and never counted, so it never pays an order. |
| `SECOND_PAYMENT` | Another checkout of the same cart already made the order. No second order is made. Give this payment back; the code then goes away. |
| `EXCESS_CAPTURE` | One order was captured more than once. |
| `REFUND_BEFORE_CAPTURE` | A refund arrived first. It goes away when the capture arrives. |
| `REFUND_MISMATCH`, `OVER_REFUND` | A full refund did not cover the payment, or refunds add up to more than it. |
| `CONFLICTING_REPLAY` | One operation ID was sent with two amounts. The smaller counts. |
| `VOID_AND_CAPTURE` | An authorization, a capture and a void: nothing says which was voided, so the capture stands. |
| `DISPUTE_MISMATCH` | A dispute was closed that never opened (it goes away when the opening arrives), or was both won and lost. |
| `ORDER_CONFLICT` | On the order only: Orders holds a different first copy, which it keeps. |

**One write.** The event, its effect, the paid order and the cart's `outboxKey` (`<time> <cartId>`, indexed text) are one
compare-and-set of the cart's row, tried at most five times. Commerce then tells Orders and clears `outboxKey`. If the run
dies in between, the background check, now every minute, tells Orders of the two rows waiting longest. A row Orders cannot
take goes to the back of the line. A cart with any payment recorded is never deleted. An order with nothing to pay has no
event: checkout start makes it, with `outboxKey` in the same write, and the same background check finishes what a stopped
start left.

## Limits

EmDash's sandbox allows 30 calls per invocation. Every call here stays under it,
the scheduler registration on an isolate's first call included; the tests count
the real bridge calls (a first capture makes 9, a refund 8, a repeat 3). A cart's
lines are read in batches, so 100 lines cost what one does: at most 10 calls to
write the cart, 8 to read it and 16 to start checkout. A financial event and the
background check also count their own calls and stop at the limit, so the money
is recorded first and unfinished work waits a minute.
