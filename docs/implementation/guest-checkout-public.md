# Guest checkout public contract for Template Store

> **Note (1 Nov 2026):** the native entry (`createPlugin`, `dinkusCommerce`) this
> record mentions is removed; the package root is a library and EmDash sites
> install the Registry build (`commerce-remove-native-entry-20261101`). This is a
> historical record of the slice as built.

Commerce issue 32 public handoff. Template Store issue 20 consumes this
artifact and these routes. Template Store renders only these public outputs.
It does not become a pricing, payment, or order engine.

Package identity: `@dinkuskit/commerce@0.2.0` (release preparation; npm unpublished).
Public entry: `@dinkuskit/commerce/features/checkout`.
Native plugin: `createPlugin()` / `dinkusCommerce()`.
Registry/sandbox entry: `@dinkuskit/commerce/sandbox` built from
`emdash-plugin.jsonc` + `src/plugin.ts`.
Runtime slug: `dinkus-commerce`.
EmDash API peer: `1.7.1`.

## Routes

The Registry/sandbox descriptor mounts:

| Route name | Method | Public | URL |
| --- | --- | --- | --- |
| `checkout/guest/prepare` | `POST` | yes | `/_emdash/api/plugins/dinkus-commerce/checkout/guest/prepare` |
| `checkout/guest/cart` | `POST` | yes | `/_emdash/api/plugins/dinkus-commerce/checkout/guest/cart` |
| `checkout/guest/start` | `POST` | yes | `/_emdash/api/plugins/dinkus-commerce/checkout/guest/start` |

The library's route factories also offer `checkout/guest/status`. The Registry
build leaves it out: a cart read runs the same payment check and returns the
same `checkout` projection, so the status route would only cost Registry bytes.

Public routes skip host session auth and CSRF. They declare incoming headers
`origin`, `sec-fetch-site`, and `x-commerce-guest-capability`. EmDash 1.2.0
sandbox route adaptation exposes only those declared headers and strips
`cookie`, `set-cookie`, `authorization`, `proxy-authorization`, Cloudflare
Access credentials, and `x-emdash-request`. Successful and error responses
use `Cache-Control: private, no-store` unless the host later adds a public GET
cache policy, which these POST routes do not.

Host storage collections:

- Native: `checkoutCarts`, `checkoutGuestCapabilities`
- Sandbox: `checkout_carts`, `checkout_guest_capabilities`

`createCheckoutStore` uses host `getVersioned` / `compareAndSet`. There is no
second order writer.

## Same-origin write admission

Public guest writes are admitted only when:

1. A trusted canonical HTTP(S) site origin is present from host constructor
   `siteUrl` and/or runtime `ctx.site.url` (no `tenantId` on `ctx.site`).
2. The actual `request.url` origin equals that trusted origin.
3. A supported browser or wrapper header is present:
   - `Origin` equal to the trusted origin, or
   - `Sec-Fetch-Site: same-origin` when `Origin` is absent.

`Sec-Fetch-Site` values other than `same-origin` (`cross-site`, `same-site`,
`none`) fail closed. Missing both `Origin` and `Sec-Fetch-Site: same-origin`
fails closed. There is no blanket allow for missing `Origin`.

Canonical origin comparison normalizes safe `http:`/`https:` URL syntax,
strips path/query/hash, and rejects credentials, empty hosts, and unparseable
or non-HTTP(S) values. Do not treat `Host`, query, or body as tenant
authority.

Trusted same-origin server wrappers (Template Store retaining the capability
before responding) must send `Origin: <canonical site origin>` on the
Commerce request they make. The request URL they use must be that same
origin. Wrappers cannot mint authority with a guessed header flag.

Cross-origin and unsupported requests are rejected as `ORIGIN_DENIED` before
capability writes or provider calls.

Default Registry/sandbox invocation has no constructor `siteUrl`. Missing
runtime `ctx.site.url` is explicit host `UNAVAILABLE`, not a fake fallback.
EmDash 1.2.0 reads an existing `emdash:site_url` option during runtime cold
start before loading sandboxed plugins, so a trusted site URL stored before
that load populates `ctx.site.url`. Writing the option after the runtime has
loaded the sandbox plugin does not refresh that injected site context. The 1.2 browser fixture supplies `siteUrl` before plugin load, so sandbox
prepare can mint a capability. Start remains `PAYMENTS_UNAVAILABLE` without
configured Payments services; this local fixture does not prove a configured
shop or actual Registry installation. Native `createPlugin({ siteUrl })` / `dinkusCommerce({ siteUrl })` /
`createPlugin({ checkout: { siteUrl } })` may fill an empty runtime URL.
A present public, malformed, or conflicting runtime URL cannot be masked.

Kernel `prepareGuestCheckout` / `startGuestCheckout` / `statusGuestCheckout`
still require trusted site scope and, for start/status, a presented
capability when called directly. Direct mint and authorize check every known
host scope source together: constructor `siteUrl`, runtime `ctx.site.url`,
top-level `siteUrl`, and `checkout.siteUrl`, including the copy retained on
the runtime and the copy retained on the host. A present empty or malformed
copy is not replaced by another known copy. Conflicting or malformed known
sources fail closed before a capability write and before an existing secret
is authorized. HTTP same-origin is an additional route guard on both native
and Registry surfaces.

## Capability retention

Commerce mints a tenant-scoped guest capability on the trusted server. The
browser cannot choose tenant, site, cart, or attempt authority.

1. `POST checkout/guest/prepare` mints a capability under durable CAS. It
   does not create a cart attempt, reservation, payment session, or contact
   Payments/Inventory.
2. The mint response includes a JSON `capability` object:
   `{ capabilityId, capability, retention: "json-body", header: "x-commerce-guest-capability" }`.
3. Template Store retains `capability` (JSON body, or its own same-origin
   wrapper persisted before the response is returned) and sends it on later
   `cart`, `start` and `status` requests as header `x-commerce-guest-capability`.
4. `cart`, `start` and `status` are capability-required. No header or an invalid
   header never mints and never contacts Payments or stock.
5. Guessed cart, order, or attempt IDs do not authorize. The header is the
   only guest authority.

A lost prepare response may leave an unused capability record. It does not
create attempts, sessions, or holds. A capability lasts as long as its cart:
never past the cart's 30 days from its last change, and, while there is no
cart (none made yet, or one the background check cleared), 30 days from
minting (its indexed `expiresAt`; a capability minted before that field
existed counts from its `createdAt`). The retry date the background check puts
on a cleared cart that still holds an unfinished payment is for reconciling
that payment and never renews the capability. The background check deletes up
to 100 capabilities past their date per run, moving one whose cart still lives
to the cart's date (GrillTrack `commerce-cart-key-expiry-20261125`).
A refused capability means the host asks `prepare` for a new one. A lost first `start` response after a
pre-retained capability retries or restarts the same frozen attempt and
provider operation.

One capability identifies one cart. After that cart is paid, repeated `start`
calls remain idempotent for the original purchase. A later purchase needs a
fresh `prepare` capability; keep the prior capability separately if the UI
continues to show that purchase's receipt. Never replace the capability to
retry an unresolved attempt.

EmDash 1.2.0 public raw responses exclude `Set-Cookie` and reject external
`Location` values. Commerce therefore does not set cookies or redirect
through the plugin response. If Template Store wants HTTP-only cookie
retention, its own same-origin server wrapper stores the Commerce-issued
capability and replays the header. Commerce still mints and checks the
verifier. Do not put the capability in querystrings.

Host `ctx.site` has `url` and no `tenantId`. Plugin storage is already
site-scoped. Commerce binds a minted capability to the canonical site
origin. A capability from another site origin is denied. Unmanaged checkout
never creates the Inventory store-identity record.

## Request types

`POST checkout/guest/prepare` body may be empty JSON `{}`. Body fields are
not tenant, cart, or payment authority.

`POST checkout/guest/cart` holds the shopper's cart on the server
(GrillTrack `commerce-server-cart-20261113`). An empty body `{}` reads it.
When Payments is available, a cart read reconciles the current pending payment
attempt, whether it is the first attempt or a retry. If an earlier attempt
settles during that check, the response shows the paid attempt's receipt with
no payment link or cart lines, even if the newer retry is still open. If the
same attempt was released during the check, the cart offers a retry without
the old payment link; if a new retry already started, it shows that retry
instead. Reads and writes return checkout and cart version from the same
saved record, so a retry that starts after a write commits is shown with
that version. A write replaces the whole cart and must quote the version it
read (`null` for a cart never saved):

```json
{
  "version": "<data.cart.version or null>",
  "lines": [
    { "catalogItemId": "item-id", "quantity": 1 },
    { "productId": "shirt", "options": { "Size": "M", "Color": "Blue" }, "quantity": 2 }
  ],
  "key": "<optional idempotency key>"
}
```

- A line names a concrete `catalogItemId`, or a product plus the option labels
  the shopper picked; Commerce works out the variant
  (`template-cart-size-picker-20261113`). Lines for the same item are added
  together. An empty `lines` array empties the cart.
- Every write is checked against the catalog. A sold-out, unknown or unpriced
  item is refused with `PRODUCT_UNAVAILABLE` and nothing changes.
- A stale `version` changes nothing and answers `CONTENTION`; read the cart
  again (`commerce-cart-agent-writes-20261113`). A retried write that repeats
  the last saved `key` changes nothing and answers the current cart.
- While a checkout attempt is open or paid, writes answer `CHECKOUT_FROZEN`.
  After a paid order, start a new cart with a fresh `prepare`.
- A cart untouched for 30 days reads as empty; each write restarts the clock.
  The one-minute background check then deletes it, up to 100 carts a run
  (WooCommerce-style); a paid cart keeps its attempts for Orders and loses only
  the cart
  (`commerce-cart-expiry-20261113`). A paid cart also reads as empty.

- `{ "stop": true }` stops cart emails to the address the left cart's link
  was made for. Only that link's own key can send it (any other key answers
  `CHECKOUT_NOT_FOUND`), and a later checkout with another email does not
  change which address it stops. It answers like a read
  (`commerce-abandoned-cart-email-20261122`; since
  `store-emails-plugin-20261122` the link reaches the shopper through the
  Store emails plugin's abandoned cart email, from the courier's `cart.left`).
  Since `cart-email-stop-at-send-20261123` Commerce's `email:beforeSend` hook
  also refuses, with `CART_EMAIL_STOPPED`, an email carrying a cart stop link
  to a stopped address, so a cart email already waiting or being retried when
  the shopper stops is never sent. The same hook refuses a paid, empty, expired,
  or missing cart with `CART_EMAIL_FINISHED` (and likewise refuses an email
  carrying more than 16 distinct store cart capability IDs or capability IDs
  pointing to different carts, after checking the stop list): Commerce's terminal refusal (do
  not send, and a sender honoring it must not retry). Commerce does not control
  the sender's retry queue, and Store emails 0.1.0 does not yet honor this
  refusal: it keeps the queued reminder and retries it, so the old reminder can
  still be sent if the cart is filled again, until Store emails is updated to
  drop a reminder on this terminal refusal. When the stop list or the cart
  cannot be read, the hook refuses with `CART_EMAIL_UNREAD` (do not send; ask
  again later). Order confirmations are not refused.
  `POST checkout/cart-email` (`{ to, text, html? }`, private, nobody signed in)
  answers the same check for the store's own code: `{ send: true }`,
  `{ send: false, terminal: true, code }`, or `CART_EMAIL_UNREAD` at status 503.

The answer carries `data.cart`:
`{ lines: [{ catalogItemId, quantity }], version, expiresAt }`, with
`expiresAt` in Unix seconds, beside the usual `checkout` projection.

`POST checkout/guest/start` starts checkout from the saved cart. The browser
sends no lines. The body is `{}` or `{ "contact": { ... } }` (plus
`couponCode` on self-hosted stores), with `"news": true` when the shopper
ticked "Email me with news and offers". An empty cart answers `INVALID_CART`.

The start saves `remindAt` (10 hours on, indexed) and the tick on the cart
record. The one-minute background check reads up to 5 carts past `remindAt` a
run: a checkout still open is put back an hour; otherwise `remindAt` is
removed and, when the owner's setting, the tick, an unpaid ended checkout, a
non-empty cart and no stop for the email all allow it, the cart is marked
`emailed` in the same write and one email goes through EmDash email with a
freshly minted capability for the same cart as the `/cart/c/<id>?key=<secret>`
link. That capability keeps the hash of the address it was sent to and the
checkout attempt the email was about, and it lasts only while its cart lives
and still holds that attempt: once the cart's `cartExpires` has passed, the
cart is gone, or a new cart was made under the same id, every guest route
refuses it with `CAPABILITY_DENIED`. The check runs on the very record each
request reads, answers from and conditionally writes (and inside checkout
start's own read), so a cleanup or a new cart in the middle of a request
changes nothing, and the email's key never takes the new-cart path. It can neither read a kept paid order,
bring back a deleted cart, nor reach a cart made again later. The
shopper's own capability is unchanged. A cart marked `emailed` never gets
`remindAt` again.
Extra fields, including `lines`, `price`, `total`, `paymentState`,
`provider`, `binding`, `redirect`, `cartId`, `paid`, and `attemptId`, are
rejected.

`POST checkout/guest/status` body may be empty or include a wake hint
`{ "wake": true, "attemptId": "<server-issued>" }`. `attemptId` is a locator
for an attempt already on the authorized cart. `paid`, webhook bodies,
success URLs, timers, and provider fields are not authority.

## Response types

Portable JSON result (also wrapped by the host as `{ success, data }` on
JSON routes):

```ts
type GuestCheckoutResult =
  | {
      ok: true;
      capabilityId: string;
      capability?: {
        capabilityId: string;
        capability: string;
        retention: "json-body";
        header: "x-commerce-guest-capability";
      };
      checkout: GuestCheckoutProjection;
    }
  | { ok: false; error: { code: GuestCheckoutErrorCode; message: string } };
```

`capability` is present on prepare mint. Later start/status calls return
`capabilityId` without re-issuing the secret.

Projection schema `dinkuskit.commerce.guest-checkout-projection/v1`:

| Field | Meaning |
| --- | --- |
| `state` | `pending`, `paid`, `recoverable-failure`, or `released-retry` |
| `attemptId` | Server-issued current attempt, not authority; null before start |
| `lines`, `total` | Frozen Commerce USD minor-unit amounts |
| `redirectUrl` | Hosted-payment handoff URL when a session exists; never proof of paid/unpaid |
| `order` | `{ orderId, receiptId, lines, total, contact, test }` only after a persisted paid Commerce order; `contact` is the order's frozen email, phone and addresses (`commerce-thank-you-contact-20261113`), and `test` is `true` unless the paid order was recorded in live mode (`false`). A cart read also adds `number` (Orders' short number when assigned, or `null` before numbering), `status` (`processing` or `completed`), and `completed` (`{ at, carrier?, tracking? }` or `null`) from Orders as the order stands now (`commerce-guest-order-status-20261115`) |
| `retryAfter` | Released attempt id required to start the next attempt |
| `unavailable` | Guest-safe code/message for genuine unavailable attempt state; never raw provider errors |

### Coupons that can't be used

`COUPON_UNAVAILABLE` (HTTP 409) answers a start whose coupon can't be used. It
carries a `reason`, and `minimum` with `minimum-not-met`. Commerce sends the
reason; the storefront writes the shopper's words (and can translate them).

| `reason` | Meaning | Example wording for a storefront |
| --- | --- | --- |
| `not-found` | No such code, or the merchant turned it off | "That code isn't valid." |
| `not-started` | The coupon's start date has not come | "That coupon isn't active yet." |
| `expired` | The coupon's end date has passed | "That coupon has expired." |
| `minimum-not-met` | Qualifying items total less than `minimum` (USD minor units) | "Spend $50.00 on qualifying items to use this coupon." |
| `no-qualifying-items` | No item in the cart qualifies (product list, sale items) | "That coupon doesn't apply to the items in your cart." |
| `used-up` | Its use limit was reached when checkout tried to hold a use | "That coupon has been fully used." |
| `try-later` | The coupon service can't be reached, isn't set up, or answered inconsistently | "We can't check coupons right now. Try again, or remove it." |
| `not-applicable` | Fallback when the coupon owner gives no finer reason | "That coupon can't be used for this order." |

On sandbox routes the reason is in the result's `error` (`{ ok: false, error:
{ code, message, reason, minimum? } }`); native routes put it in the host
error's `details`. A `released-retry` attempt whose coupon hold was refused
carries the same fields in `unavailable`; its `pricing` is the released
attempt's history, not a discount that still applies.

Checkout never continues at full price on its own: the storefront drops the
coupon and the shopper starts again without it, which is their explicit
acceptance of the full price. Raw coupon service messages never reach the
shopper.

`order` never includes `paymentId`, internal `mode`, or provider secrets. Its only shopper data is
the paid order's own `contact`, its frozen `test` flag (`true` unless the order was paid in live mode),
and, on a cart read, Orders' current `number` (the assigned short number or `null`, never parsed from UUIDs or assigned by a guest read), `status`,
and `completed` (carrier and tracking when the owner recorded them; cleared
again when the order is reopened), all read only by the holder of that cart's
key. `completed` means the owner marked the order shipped, never that it was
delivered. When Orders cannot answer, the receipt is still returned without
`number` or `status`. The payment, `test` fact, and receipt facts stay the frozen checkout copy.
Unexpected provider or storage failures return guest-safe `UNAVAILABLE` and
never raw provider, storage, or secret strings. A pre-retained capability
keeps a durable recoverable attempt; terminal failures are not swallowed
into fake paid.

Error codes: `CAPABILITY_DENIED`, `CHECKOUT_FROZEN`, `CHECKOUT_NOT_FOUND`,
`CONTENTION`, `COUPON_UNAVAILABLE`, `INVALID_CART`, `INVENTORY_UNAVAILABLE`, `ORIGIN_DENIED`,
`PAYMENTS_UNAVAILABLE`, `PRODUCT_UNAVAILABLE`, `RETRY_REQUIRED`,
`UNAVAILABLE`.

Native route dispatch throws those codes as HTTP 400/403/404/409/503
`PluginRouteError` values. Sandbox/workerd handlers return the same
`{ ok: false, error }` object because the sandbox runner does not rehydrate
native `PluginRouteError`. Template Store should honor `error.code` /
`data.error.code` on both surfaces.

## Payments and Inventory

Default `createPlugin()` and the Registry sandbox plugin have no production
Payments adapter. Start then returns `PAYMENTS_UNAVAILABLE`. There is no
shipped fake provider.

Hosts that have a Payments adapter inject it only through
`createPlugin({ checkout: { paymentBindingRef, resolvePayments, resolveInventory } })`.
That option uses the existing public `CheckoutPaymentPort` /
`CheckoutInventoryPort` shapes. Registry/sandbox cannot invoke another
plugin as a Payments provider; that is a host gate, not a silent fallback.

Unmanaged baskets never resolve Inventory and do not require Inventory
configuration. Managed baskets stay fail-closed without an authoritative
provider. Accepted window is the provider-reported inclusive 1800..1860-second
hosted card session (`paymentWindow:{minSeconds:1800;maxSeconds:1860}`),
card/USD, positive totals. Frozen `paymentWindowSeconds: 1800` originals stay
exact. See [checkout-payment-window.md](checkout-payment-window.md).

## Fixture versus production

Synthetic Payments ports exist only in trusted test injection. They prove
transport, capability, and projection. They are not Stripe. Actual Stripe
is separately not run. Real provider `createdAt`/`expiresAt` remain an adapter
obligation. Contact, delivery, shipping, tax, countries, carriers, phone,
and receipt delivery remain unresolved follow-up work (issue 33). Coupon
failure handling (issue 34) is in
[registry-hosted-coupons.md](registry-hosted-coupons.md).

Every Commerce route declares `public` or `admin`; the exact public paths are
published in `dist/sandbox/route-manifest.json`. See
[route-auth-manifest.md](route-auth-manifest.md) (issue #79).
