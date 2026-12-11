# Installed checkout service assembly

The default Commerce Registry entrypoint constructs invocation-local services
from the runtime-supplied `PluginContext`. It uses owner-scoped settings,
declared storage, trusted site URL and scoped HTTP. Functions stay inside the
package; they do not cross descriptor JSON or invoke another plugin. The
resolver neither replaces the context nor caches services or credentials
across installations or invocations. Existing canonical catalog/prices, availability,
coupon aggregates, carts, associations and paid order/receipt writers remain
the owners. No stock or money ledger is added.

## Unconfigured and ungranted behavior

The shipped manifest declares `network:request` with exactly
`allowedHosts: ["payments.dinkuskit.com", "coupons.dinkuskit.com", "ship.dinkuskit.com", "dinkuskit.com"]` (GrillTrack `commerce-allowed-hosts-payments-dinkuskit-com`, locked by the project owner on 2026-10-09, `commerce-allowed-hosts-coupons-dinkuskit-com`, `commerce-allowed-hosts-ship-dinkuskit-com` and `commerce-allowed-hosts-dinkuskit-com`); no wildcard and no other
host. The coupon host serves only coupon checkouts
([registry-hosted-coupons](registry-hosted-coupons.md); unhooked in v1), the Ship host only
Orders ([registry-ship-sync](registry-ship-sync.md)), and `dinkuskit.com` only
the store-key trade ([Connect and the store key](#connect-and-the-store-key)). The behavior below
applies whenever the Payments grant is not active.
Absent or explicitly disabled configuration preserves prepare/capability
minting and makes start return `PAYMENTS_UNAVAILABLE`, without reading the
store key, trading it, requesting Payments, creating an attempt/order, or
scheduling. Malformed or conflicting configuration returns `UNAVAILABLE` before
the store key is read.

In-process hosts omit `ctx.http` without a network capability. Workerd exposes
an HTTP proxy even with empty grants; its bridge denies the request before
outbound transport. Therefore HTTP presence cannot establish permission. With
a valid configuration and store key but missing grants, checkout retains its canonical
unconfirmed attempt without a paid order, and wakes cannot acknowledge it.
The resolver does not probe grants, bypass host/SSRF policy, or infer provider
not-created from transport failure. Without an active grant the artifact
cannot complete an external checkout. Declaring the host does not activate it
on any site; activation stays a host and owner step.

## Versioned owner configuration

`installedCheckout` is a string setting containing JSON that Commerce writes
itself from DinkusKit.com ([Connect](#connect-and-the-store-key)); it is not in
the settings form and nobody pastes it. It is read
with the SDK's `getVersioned`; the resulting configuration snapshot and opaque
revision belong to this invocation. Every enabled field below is required;
unknown fields, unsupported schema and invalid shipping fail closed.

```json
{
  "schema": "dinkuskit.commerce.registry-checkout/v1",
  "enabled": true,
  "commerceOrigin": "https://shop.example.test",
  "siteId": "owner-supplied-site-id",
  "paymentsOrigin": "https://payments.example.test",
  "bindingRef": "owner-supplied-binding",
  "providerId": "stripe",
  "stripeAccountId": "owner-supplied-account",
  "pricingSchema": "dinkuskit.commerce.checkout-pricing/v1",
  "issuer": "https://identity.example.test",
  "audience": "owner-supplied-audience",
  "shipping": {
    "configurationId": "owner-supplied-shipping",
    "revision": 1,
    "mode": "free"
  }
}
```

Disabled configuration is exactly `{ "schema":
"dinkuskit.commerce.registry-checkout/v1", "enabled": false }`.
The enabled `commerceOrigin` must match the runtime's canonical site origin;
copying another site's configuration does not rebind the installation.
Payments uses a bare HTTPS origin, exact site/binding/provider/account and
explicit paired `pricing/v1` support. Shipping is free or flat with a positive
configuration revision; flat requires canonical nonnegative USD `amount`,
and a supplied free amount must be zero. The shipping reader supplies this
trusted snapshot to the existing evaluator. Browser amounts are never read.
A checkout with nothing physical in it does not read the shipping
configuration at all: its frozen pricing records shipping as
`{ "configurationId": "not-shipped", "revision": 1, "mode": "free" }` with a
zero charge, so a host that ships nothing may answer the shipping reader with
`null`. One physical item brings the configuration, and its checks, back.

The configuration is scoped by the runtime plugin ID. Native and Registry
IDs have different settings namespaces; no automatic migration or foreign
coupon collection is accepted.

## Connect and the store key

Commerce gets its Store ID and its own store key from **Connect to DinkusKit**
(GrillTrack `store-connect-per-plugin-key-080` to `store-connect-checkout-settings-083`),
never from a paste. An Administrator presses Connect on Commerce Settings; Commerce
starts a protocol-2 connection (`client_id: "dinkus-commerce-emdash"`,
`service: "commerce"`, PKCE S256, callback `/_emdash/admin/plugins/<installed id>/settings`),
serves the waiting connection's receipt on its public `store-proof` route, and polls
`/api/store-connections/token` on Check or on the Settings page load. The business owner
approves at DinkusKit.com, and the answer `{ store_key, site_id }` is saved in the
encrypted secret setting `connection` as `{ siteId, storeKey }`. Commerce connects
first: its Connect makes the store at DinkusKit.com, and Payments and Ship join it.
Connect again keeps the current key until the new one arrives; Cancel keeps it too.
EmDash owns the setting's encryption and redaction. Commerce uses the key only when
it is a well-formed `dk_store_` key for the same `siteId` as the checkout settings,
and sends it nowhere but the trades below.

After Connect, on **Get checkout settings** and on every background check, Commerce
trades the key for a `commerce:settings` pass (audience `dinkuskit`) and reads
`GET https://dinkuskit.com/api/commerce-settings`. Settings that fail admission, or
name another store or web address, are refused and the saved ones stay; unchanged
settings are not written again. So a change made in Set up Commerce reaches checkout
within one background check, with nothing to paste.

On a plain Settings page load (not after a save, nor when Connect has just finished)
Commerce trades the key for a `store:connection` pass (audience `dinkuskit`) and reads
`GET https://dinkuskit.com/api/store-connection`. The business name and the plugin list
(`commerce`, `payments`, `ship`) become the connected line on Settings
(connect-shows-siblings-133). Any failure leaves the line off, and nothing is saved.
The `plugin:uninstall` hook sends the key to `POST https://dinkuskit.com/api/store-keys/cancel`
with `{ "site_id" }` (connect-uninstall-cancels-key-134). That cancels only Commerce's key;
the store, its Store ID and the other plugins' keys stay, and a failure changes nothing.

Each Payments, Coupons or Ship call trades the key for a short pass scoped to
that one service: `POST https://dinkuskit.com/api/store-passes`, an address
fixed in Commerce that no setting changes, with `Authorization: Bearer <store
key>`, no cookies, `redirect: "error"` and exactly `{ "site_id", "scope",
"audience" }`. Payments, Coupons and Ship are allowed hosts too, so
settings that name one of them as the `issuer` still send the key only to
DinkusKit.com; its passes then fail admission and no call is made.
The pairs are `payments:checkout` with the configured `audience`,
`coupons:checkout` with `coupons.audience`, and `ship:orders` with
`ship.audience`; while coupons are unhooked for v1
([registry-hosted-coupons](registry-hosted-coupons.md)), the Registry build
never trades `coupons:checkout`. An invocation trades only when it first needs a service, at
most once per scope; prepare never trades. The answer is read through the same
128 KiB bounded JSON reader as Payments' answers, and only `access_token` is
used.

Any answer other than 200, and any pass that fails admission, means no pass,
so that call is not made: start returns `checkout.state: "recoverable-failure"`
without reaching Payments, a coupon is refused as unavailable to try later, and
Orders leaves Ship for its next sync. Commerce does not retry in a loop and does
not show DinkusKit.com's error codes (`invalid_store_key`, `site_mismatch`,
`service_not_enabled`, `service_cut_off`, `store_suspended`, `rate_limited`,
`merchant_unavailable`, `signing_unavailable`); they are for its logs and the
owner. A configured checkout without a Connect key is `UNAVAILABLE` before any
trade.

Stores that saved passes in `installedCheckoutCredential`,
`installedCheckoutCouponsCredential` or `installedShipCredential` before the
store key keep those saved values, but Commerce no longer reads or sends them:
checkout stays `UNAVAILABLE`, and Orders and the background check call nothing,
until the owner presses Connect.

Each store turns on any of Payments, Coupons and Ship on DinkusKit.com.
Payments counts as on while its Connect grant is active, Coupons and Ship are
switches there, and DinkusKit.com mints passes only for services that are on.
Commerce calls only the services its fetched checkout settings name, and a switch
change reaches it with the next fetch. Connect again or Disconnect on DinkusKit.com
stops the old key at once: its next trade answers 401, and pressing Connect again is
the only step in Commerce.

The local token reader requires the configured issuer, the audience asked for,
a nonempty subject, the matching signed-claim site, the scope asked for in the
standard space-delimited `scope`, and valid integral `iat`/`exp`/optional `nbf`.
Only RS256/ES256 token shapes are admitted; expired, future-issued, older-than-
one-hour or mismatched claims fail before transport. Audience arrays are
supported. This parsing filters inputs; it does **not** verify a signature or
attest an issuer/site grant. Each paired service remains the authority
for signature, issuer, audience, scope and site ownership.

Each traded pass is rechecked before every authenticated call. No key or pass
enters browser projections, manifests, ordinary KV, logs or proof.

## Payments and wake transport

The resolver binds scoped `ctx.http.fetch` to the existing trusted payment
port, preserving binding checks, original immutable requests, explicit pricing
schema, response bounds and unknown-outcome recovery. The configuration's
optional `mode` (`test` when absent, or `live`) must match the mode Payments
reports for the binding before every session or lookup. Each checkout
attempt keeps the mode it started in (absent on older attempts, meaning test)
and is looked up only while the configuration is in that mode, so a test
payment never becomes a live order or the reverse; each paid order, including
a zero-payable one, records the attempt's mode (GrillTrack
`commerce-payment-mode-001`). Historical payment
requests are not repriced or migrated by resolver assembly.

Payments' `GET /v1/checkout-binding` returns a successful binding only after
checking readiness. Its response has no `ready` property. After HTTP success
and exact binding/provider/account/mode validation, Commerce normalizes this
response to its internal `ready: true` result. An explicit non-true `ready`
value still fails closed, both when checking readiness and immediately before
creating a payment session: only an omitted flag or the boolean `true` is
accepted, never strings, numbers, `null`, arrays or objects. This check applies
to both providers in test and live mode. `GET /v1/existing-binding` does not assert
current readiness and is never used for this normalization; historical lookup
still works when the binding reports `ready: false`.

The wake port uses `GET /v1/checkout/wakes?bindingRef=...&limit=100` and
`POST /v1/checkout/wakes/ack`. Both reject redirects and use the shared 128 KiB
streamed-byte response bound. Lists contain at most 100 exact five-field
snapshots; binding/event/generation/time fields are validated. ACK sends the
original complete snapshot and requires a boolean acknowledgment envelope.
The existing canonical reconciler settles durable order/coupon effects before
ACK; unknown or malformed results retain recovery state. No public wake route
is added. The named cron hook consumes wakes every 5 minutes once EmDash has
switched the plugin on and the site's scheduler runs
([background check](installed-checkout-context.md#background-check),
GrillTrack `commerce-background-check-001`).

Managed availability and reservation remain unavailable without the configured
Inventory provider. Its binding and managed product state are preserved.
Inventory's current checkout kernel has no Worker reserve/release HTTP boundary;
ordinary admin stock mutation is not a substitute. Unmanaged checkout can be
proved independently. Zero-payable canonical orders use the same owner aggregate without Payments
transport; see [zero-payable orders](checkout-zero-payable-orders.md).
Configuration and store-key admission remain required, including without an active grant.

## Checkout readiness

Call through the same installed EmDash dispatcher and Registry plugin identity used for `catalog/public`. A native alias or separately constructed context is not an installation attestation. This is configuration readiness, not approval of a particular cart or a checkout capability.

The Registry-only public endpoint `checkout/guest/readiness` (`GET`) provides a bounded, non-secret check of checkout readiness. It returns a versioned closed response:

- Supported: `{ "schema": "dinkuskit.commerce.checkout-readiness/v1", "status": "supported", "mode": "test" }`
- Unavailable: `{ "schema": "dinkuskit.commerce.checkout-readiness/v1", "status": "unavailable" }`

### Bounded caching and upstream protection

To protect upstream DinkusKit pass minting and Payments verification endpoints from amplification attacks and public crawl traffic, readiness implements a durable bounded refresh policy backed by the dedicated, declared `checkout_readiness` storage collection:

- **15-minute UI-advisory freshness TTL**: A successful `supported` check is cached durably for at most 15 minutes (900 seconds) from the refresh attempt. Subsequent requests within this TTL are served directly from cache without trading keys or calling Payments.
- **60-second failure cooldown**: The durable claim initially stores `unavailable` with a 60-second TTL, matching the global floor so failed, unready, or abandoned attempts retry after 60 seconds instead of locking checkout out for 15 minutes when configuration revisions stay unchanged. When verification succeeds, the published `supported` record extends `expiresAt` to 900 seconds.
- **Durable rolling rate limit (300 attempts / 24 hours)**: Across any rolling 24-hour window, at most 300 refresh attempts are permitted per installed store. When this budget is exhausted, readiness fails closed immediately to `unavailable` without upstream calls.
- **60-second global floor**: A strict 60-second floor separates consecutive upstream refresh attempts. Any request arriving sooner than 60 seconds after the last attempt fails closed to `unavailable` if unexpired cached state is not present.
- **Immediate owner invalidation**: Genuine changes to owner-controlled configuration or store credentials advance the configuration generation, invalidating the cached readiness state immediately. Explicitly running **Get checkout settings** in Commerce settings also invalidates the cached readiness entry even when the settings JSON did not change. In both cases, the next refresh may proceed once the 60-second global floor is satisfied, while never resetting or clearing the rolling 24-hour attempt budget.
- **Short leased CAS claims (30 seconds)**: Concurrent requests acquire a 30-second leased CAS claim in `checkout_readiness` before resolving services or contacting upstream. Contending requests either return current unexpired cached state or fail closed to `unavailable` without redundant upstream load. A supported result can be published only within 30 seconds and by a successful CAS using the original claim revision, with the owner settings generation unchanged. This is a publication deadline; an abandoned claim still retains its 60-second failure cooldown. A superseded writer cannot adopt a newer revision or return supported after losing its write.
- **Corrupt state fail-closed**: Unparseable or corrupt storage records fail closed safely to `unavailable` without wiping durable quota tracking or resetting attempt history.
- **Unsolved Connect platform aggregate allocation**: Rate limits and attempt budgets are enforced strictly per installed store repository. The per-store ceiling is 3000 refresh attempts over 30 days; normal quarter-hour traffic uses at most 96 per day. This is not a reserved share of Stripe’s allocation. Platform-wide aggregate allocation remains outside this repair; its sufficiency for a fleet is not established. See [Stripe limits](https://docs.stripe.com/rate-limits).

DinkusKit source [5c206369](https://github.com/dinkuskit/dinkuskit/blob/5c206369949dcf807607ed274ecb93849b8b65dc/src/account/config.ts) allows 1200 store-pass requests per fixed minute per key, shared across audiences. Payments source [d0e7115c](https://github.com/dinkuskit/payments/blob/d0e7115cd03c22c31e9674b1d8a7bd72eecf5252/src/hosted/connection.ts) checks the provider account during binding lookup. A 30-second cache alone would permit 86400 checks over 30 days, so the separate durable budget matters. The response remains HTTP `no-store`; only Commerce’s bounded internal record is reused. Query variations cannot select a different record.

### Semantics and boundaries

- **Actual binding check**: Readiness verifies actual existing owner-controlled Payments binding (`ready === true`, exact provider/merchant/site/origin/mode) via scoped service assembly.
- **Read-time service effect**: Trading the store key for a `payments:checkout` pass during readiness inspection is strictly a read-time service effect. It performs no mutation of orders, capabilities, carts, or settings.
- **Strictly advisory vs. genuine checkout isolation**: Readiness is strictly advisory. Genuine checkout operations (`checkout/guest/prepare`, `start`, and `status`) retain completely independent service resolution and authoritative validation against Payments. Genuine checkouts **never** consume, read, or depend on the readiness advisory budget or cache. `prepare` issues a capability without attesting Payments readiness; `start` authoritatively validates the binding during session creation; unresolved `status` validates it before authoritative lookup. Replaying a previously settled order needs no new provider call.
- **Supported mode**: Only `test` mode is supported for positive readiness in this version; non-test or mismatched modes fail closed to `unavailable`.
- **Closed guest-safe response**: No secrets, tokens, store keys, account identifiers, or binding references are exposed in the readiness response or cached in storage. Any configuration error, storage mismatch, refused store pass, or network failure safely results in `{ "schema": "dinkuskit.commerce.checkout-readiness/v1", "status": "unavailable" }`.
- **No browser flags or preparation inference**: Readiness does not infer status from schema existence, prepare calls, or browser headers (e.g. `Sec-Fetch-Site`). If an `Origin` header is supplied, it must match the canonical site origin.

## Runtime fixtures and next gate

`tests/integration/registry-checkout-services.test.mjs` invokes the actual
compiled default backend through the pinned `WorkerdSandboxRunner`, original
bridge context, SDK encrypted settings and SQLite repositories. Its isolated
schema mirrors the relevant SDK tables and manifest uniqueness; CAS uses
real atomic SDK SQL. The fixture gives a clearly synthetic manifest variant
`network:request` plus public IP hosts solely to avoid DNS. Its host HTTP
callback intercepts **every** request: a stand-in for DinkusKit.com's trade
checks the synthetic store key and hands out ephemeral synthetic signed JWTs,
and the service stand-ins verify them; no network service/provider is
contacted. The shipped manifest is asserted to declare exactly
`network:request` with `payments.dinkuskit.com`, `coupons.dinkuskit.com`,
`ship.dinkuskit.com` and `dinkuskit.com` and is never replaced by that test
variant.

These tests prove local runtime service assembly, canonical free/flat shipping
pricing and paid replay, coupon codes refused while coupons are unhooked,
denied grants, configuration/token failures, refused
and replaced store keys, one trade per service per invocation, managed
unavailability and exact cron wake ACK ordering. They are not official Registry
installation/publication, production scheduler, a real DinkusKit.com trade or
Stripe TEST purchase proof. The existing Template owner consumes immutable package
artifacts and performs its own installed-host proof.

The declaration is `network:request` with the four exact approved HTTPS hosts
above; `dinkuskit.com` serves only the store-key trade (GrillTrack
`commerce-allowed-hosts-dinkuskit-com`). No wildcard/unrestricted grant, private operational
hostname, deployed configuration or permission activation is provided here.
External checkout is not claimed ready until actual installed Registry and
identity/provider proof exists.
