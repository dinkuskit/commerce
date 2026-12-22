# The host seam: checkout and the store's own code (v1)

Commerce asks for no network access, so it calls nobody. The store's own server
code (the host Worker) carries each message between Commerce, Payments and Ship
over private plugin routes. Checkout works with every `dinkuskit.com` address
blocked.

```text
once     Commerce  checkout/host          <- the payment account the store uses
         host                              writes host_proof_key into Commerce and Payments
checkout Commerce  checkout/addons/start  -> lock: the frozen payment request
         Payments                          opens a session for exactly that lock
         Commerce  checkout/session       <- the session, or that it ended unpaid
paid     Payments                          signs a financial event (D10)
         Commerce                          the only step that marks an order paid (not built yet)
minute   Commerce  fulfillment            <-> Ship's own plugin (commerce-handoffs.md)
```

**Until the financial event route exists, Commerce can lock an order but cannot
be told it was paid.** Do not release a build in that state.

## Who may call

`checkout/host`, `checkout/session`, `checkout/addons/start` and `fulfillment`
are private (`public: false`, `plugins:manage`), take POST only, and refuse every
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

`POST checkout/host` then names the account:

```json
{ "contract": 1, "provider": "stripe", "mode": "test", "merchantAccountId": "…", "storeId": "…" }
```

| Answer | Meaning |
| --- | --- |
| `{ contract: 1, ready: true, kid }` | Saved, or unchanged. Compare `kid` with the one Payments holds. |
| `{ contract: 1, ready: false }` | Commerce has no usable `host_proof_key`, or the caller speaks another contract version. Nothing was saved. |
| `BAD_HOST_BINDING` | A field is missing, unknown or malformed. `provider` is `stripe` or `authorize_net`, `mode` is `test` or `live`, and `merchantAccountId` holds no colon or space. |

It is safe to repeat and writes only a change. Without both the key and an
account, `checkout/guest/readiness` answers `unavailable` and starting checkout
answers `PAYMENTS_UNAVAILABLE`; nothing is locked and the cart stays editable.
Readiness names the account's `mode` when it is ready.

## Locking: `checkout/addons/start`

It takes what it always took (the shopper's cart key and origin, `contact`,
`addons`, `reviewToken`; add-ons are optional) and, for a checkout waiting for
payment, also answers:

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

## Attaching the session: `checkout/session`

```json
{ "orderId": "order:…", "lockVersion": 1, "outcome": "open",
  "session": { "sessionId": "…", "redirectUrl": "https://…", "createdAt": 0, "expiresAt": 0 } }
```

| `outcome` | Send it when | Effect |
| --- | --- | --- |
| `open` | Payments opened the session | The shopper's `redirectUrl` is set. The session lasts 1,800 to 1,860 seconds. |
| `expired-unpaid` (with that `session`) | Payments confirmed it ended and took no money | The cart is free again. |
| `not-created` (no `session`) | Payments guarantees no session exists for this lock **and none ever will** | The cart is free again. |

The answer is `{ orderId, phase, redirectUrl }`. Send the shopper on only when
`redirectUrl` is not null.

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
session frees the cart. Commerce cannot learn that it was paid; settle those
outside Commerce before switching.

## Proof of payment (D10)

`src/features/checkout/host-proof.ts` checks a financial event: HMAC-SHA256, hex,
by `keys[kid]`, over `dinkuskit.financial_event.v1`, a newline, and the JSON of
exactly these ten fields in this order: `amountMinor`, `currency`, `lockVersion`,
`merchantAccountId`, `mode`, `operationType`, `orderId`, `provider`,
`providerOpId`, `storeId`. Payments holds the same test vector. No route uses it yet.

## Limits

EmDash's sandbox allows 30 calls per invocation. Every call here stays under it,
the scheduler registration on an isolate's first call included; the tests count
them.
