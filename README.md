# DinkusKit Commerce

DinkusKit Commerce is the open-source commerce layer for EmDash sites. It is
being built in public for stores whose humans want to orchestrate the business
through EmDash while agents handle repeatable operations through the same
explicit contracts.

## Kit direction

The canonical [vision](https://github.com/dinkuskit/.github/blob/main/VISION.md)
and [scope and planning](https://github.com/dinkuskit/.github/blob/main/ROADMAP.md)
set the direction of independently useful, connected tools. For the current
[v1 store baseline](https://github.com/dinkuskit/.github/blob/main/ROADMAP.md#v1-store-baseline),
Inventory and basic coupons are optional: a store can use manual availability
and check out without a coupon code. Managed products still use exactly one
inventory provider and fail closed when it is unavailable. This repository's
contracts and status below describe current scope; the wider direction is not
a release-readiness claim or an automatic restart of Inventory work.

## Install type

See [what ships and where it runs](https://dinkuskit.com/docs/developers/contribute#what-ships-and-where-it-runs)
for the boundaries between Registry plugins, hosted services, the template,
the playground and developer-only test tools. Beta and stable plugin artifacts
do not include those developer preview controls.

DinkusKit plugins ship as EmDash Registry plugins: sandboxed and installed
from the plugin Registry, which is how most EmDash sites add plugins. The
Registry build is the supported product, and features are designed, tested and
documented for it. The project owner set this rule on 2026-10-08.

Commerce runs one build everywhere, the Registry (sandboxed) build
(`commerce-one-build-registry-20261031`, Ronald, 31 Oct 2026). It comes from
`emdash-plugin.jsonc` and `src/plugin.ts` (see Sandbox distribution below), and
an EmDash site installs it from the Registry or from `@dinkuskit/commerce/sandbox`
with `@dinkuskit/commerce/descriptor`. That includes a store on its owner's own
Cloudflare account: there is one listing, `dinkus-commerce`, and no self-hosted
edition (`dinkus-commerce-beta` is its test channel). Commerce runs inside the
store's own Worker, declares no network access and no allowed hosts, and needs
no `dinkuskit.com` address. It serves Block Kit admin only (no React
admin screens; `commerce-admin-block-kit-only-20261024`): the product panels,
the Orders and Commerce settings pages, the private `catalog` and `orders`
routes, the store's publish check, the public catalog reads, checkout, the order
lookup and the private doors for the store's own code (`checkout/host`,
`checkout/session`, `checkout/financial-event`, `fulfillment`). In the Template
Store that code is
[`@dinkuskit/host`](https://github.com/dinkuskit/host);
the contract is [the host seam](https://github.com/dinkuskit/commerce/blob/main/docs/contracts/host-seam.md). The Template
Store's local dev, demo, playground and browser tests all install the Registry
build.

The package root (`@dinkuskit/commerce`) is a library, not an EmDash plugin
entry: it exports Commerce's feature libraries (catalog, checkout,
orders, feeds, structured data, store settings, storefront availability,
inventory provider and setup, fixed bundles) for host apps such as storefronts
and feed builders, and the `./features/*` subpaths export the same libraries one
feature at a time. The native entry it used to carry (`createPlugin`, its
default export and the `dinkusCommerce` descriptor) is gone
(`commerce-remove-native-entry-20261101`, Ronald, 1 Nov 2026); a site that
mounted it installs the Registry build instead. Native camelCase storage gets no
migration to the Registry build's snake_case.

Coupons: Commerce carries no coupon code. Coupons are their own Registry plugin
in the store (`dinkus-coupons`), and the store's own code hands its answer to
Commerce's private add-ons door, `checkout/addons/start`, which checks it against
Commerce's own prices and does the totals
([addons-door](https://github.com/dinkuskit/commerce/blob/main/docs/implementation/addons-door.md),
`commerce-addons-door-20261124`). The coupon library, the hosted coupon port and
the `./features/coupons` export are removed.

## Status

Current release: Commerce `0.10.0` ([changes](https://github.com/dinkuskit/commerce/blob/main/CHANGELOG.md)). It declares no
network access and no allowed hosts, as described above. Pending changes are in
[`.changeset/`](https://github.com/dinkuskit/commerce/tree/main/.changeset). They reach stores through a beta and then a final
release, each on the owner's go; see [docs/RELEASING.md](https://github.com/dinkuskit/commerce/blob/main/docs/RELEASING.md).
Older release records are in
[docs/implementation/releases.md](https://github.com/dinkuskit/commerce/blob/main/docs/implementation/releases.md).

Development and the private package's runtime peer are pinned to exact
`emdash@1.8.0`. The first feature is the `dinkus.catalog` draft-item creation
pilot, registered under the EmDash runtime slug `dinkus-commerce`. It refuses
writes unless the live EmDash storage collection proves unique `commandId`
and site-wide canonical `skuKey` constraints.

The `dinkus.inventory-provider` foundation now gives Commerce one opaque
store-binding value—provider reference, pool ID, and default fulfillment
location ID—and pure managed-stock state transitions. A catalog item created
with `manageStock: true` is persisted as `managed` and `setup-required`, with
no Commerce-local quantity. Its provider-neutral registration contract then
builds a pool-scoped identity request from the canonical Commerce SKU and uses
the current Commerce title once as the new Inventory display-name default,
falling back to the SKU when the title is absent. Commerce persists one hidden
registration operation before calling its provider port. Ambiguous failures
remain `setup-pending` and are retried only through an explicit action with the
same operation identity; terminal provider rejection becomes
`setup-needs-attention`, and corrected submission requires a new identity. A
newly registered SKU stores only its permanent Inventory identity; an existing
pooled SKU remains `needs-review` until explicit confirmation. Legacy or
malformed managed records fail safe to `setup-required` on read. Live Inventory
transport, current-stock review, pool discovery, and admin UI remain later
slices.

Registry installs have no **Configure Inventory** action or route and cannot
turn on **Manage stock**. For new products, set manual availability (In stock,
Out of stock, or On backorder) in the product's **Pricing & stock** card.

The `@dinkuskit/commerce/features/inventory-setup` library persists a store-level
provider binding with a permanent Commerce-generated site ID and coordinates
registration through an injected `InventoryProviderPort`. It does not add an
EmDash action or route. Provider or pool changes require an explicit migration;
managed products are not silently repointed.

The `dinkus.storefront-availability` backend resolves an active managed
product into stable `status`, `sellable`, and optional `displayQuantity`
facts. Commerce reads only Inventory's authoritative `available` quantity at
the store's configured default fulfillment location. Status-only display is
the compatibility default; store owners may opt into exact quantities or a
positive low-stock threshold. Backorders are a separate per-product policy
that defaults off. Missing setup, missing stock, malformed provider output, or
an unavailable provider returns `availability-unavailable` and is never
treated as zero stock or a backorder. The package stores no fallback quantity.

Products with Manage Stock disabled use a separate Commerce-owned manual
availability value: `in-stock`, `out-of-stock`, or
`available-on-backorder`. A missing value defaults to `in-stock` for new and
legacy products. The product panel's price form (the private `catalog` route's
`prices` op, with its stock status) can change it only while the product is
unmanaged. The value remains dormant
while Inventory manages the product and returns if management is later
disabled. `resolveStorefrontAvailability` selects the managed or unmanaged
authority and always returns the same structured storefront contract;
unmanaged products never expose an invented quantity or contact Inventory.

Catalog products persist an isolated Regular price and optional Sale as Money
`{ currency: "USD", minor }`. Missing Regular is not listable and is never
`$0`. An explicit `$0` Regular is a free product that may appear on the
storefront. Sale requires Regular and must be strictly lower; invalid Sale is
refused rather than silently cleared. `resolveStorefrontAvailability` returns
`listable: false` when Regular is missing.

Each Content > Products page has a Dinkus Commerce editor
panel. A page with no product opens on its price form, and its first Save makes
a Draft catalog product for the page with that price, stock status, fulfillment
and weight, and links it; the product goes on sale when the store publishes the
page. Every product is made for its page; there are no products without one. Name is the customer-facing title
(the product page H1 contract); this plugin does not render a storefront page.
A linked page shows the product's status, then cards: Pricing & stock (Regular,
Sale, SKU, a Manage stock notice, and In stock / Out of stock / On backorder when
the product is unmanaged), Variants (collapsed until the owner adds an option
such as Size, then one card per variant), Shipping (an optional weight in ounces for each physical
product or physical variant, which Ship will read for labels) and Identifiers. Manage stock is
shown as Coming soon and cannot be changed. Those three stock statuses stay hidden on managed products. New products stay
unmanaged and do not need Inventory. Existing managed products stay managed:
clerks can edit prices, but omitted tracking fields preserve claims, bindings,
and fail-closed sellability. The kernel still accepts future Manage stock
transitions; the panels and the `catalog` route refuse them in v1. Registry/sandbox
Block Kit 1.8.0 cannot render a true disabled slider, so the Coming-soon notice
is a temporary fallback pending host support. Commerce still stores Money.
Commerce → Settings → Catalog lets the shop owner show out-of-stock products on the
live site or hide them. The default is to show them. Hide is opt-in and
applies to clerk Out of stock and Inventory-at-zero. On backorder stays
visible. Unpriced products stay hidden. Admin still lists every product.

Product images follow WooCommerce's model on EmDash's Media Library: a product
references one primary image and an ordered gallery (up to 8) by media id, a
store placeholder lives in Commerce → Settings → Catalog, and Commerce stores
no file, URL, alt text or size. The sandbox admin lists the library itself
(Block Kit 1.8.0 renders no `media_picker` on plugin pages) through the
`media:read` capability; `GET catalog/public` returns image ids with alt
(media alt, caption, then product name) and dimensions read live, and the
storefront maps ids to public URLs and `srcset` with the exported preset
helpers. See
[docs/implementation/product-media.md](https://github.com/dinkuskit/commerce/blob/main/docs/implementation/product-media.md).

Mounted-site work remains a private pilot; this package does not publish
Commerce or claim a trusted Registry installation. This migration targets the
official public `emdash@1.8.0` package and verifies the local
workerd/sandbox host with synthetic SQLite fixtures. A real Registry
publication/install remains separately authorized. Commerce still fails
managed-stock writes closed when its configured provider is unavailable.

Public guest checkout prepare/start/status routes are mounted on the
Registry/sandbox build. Commerce mints a
server-owned capability on `checkout/guest/prepare` with no payment or hold,
returns it in JSON, and requires the declared
`x-commerce-guest-capability` header on start/status. Public writes also
require same-origin `Origin` or `Sec-Fetch-Site: same-origin` against the
trusted site origin. Template Store retains that capability; EmDash public
responses cannot set cookies. Default production Payments adapters stay
unavailable. Synthetic fixture injection proves transport. Actual Stripe is
not run. See
[docs/implementation/guest-checkout-public.md](https://github.com/dinkuskit/commerce/blob/main/docs/implementation/guest-checkout-public.md).

Commerce Orders provides authenticated order inspection in the sandbox admin. It reads Orders' own copies of paid orders, retains recorded prices and receipt identities, and distinguishes provider-paid from zero-payable orders. Orders not taken in live mode are marked TEST. Each order has a short number, a version, and a status: Processing until it ships, then Completed (shipped, never delivered). The owner can correct the delivery address while an order is Processing, complete it by hand with an optional carrier and tracking number, and move it back to Processing; each change raises the version. Agents and the CLI read orders, complete or reopen them, and correct their delivery address through the private `orders` route with an Editor's or Administrator's API token; staff with the Editor role work the Orders page too. With Ship installed, the store's own code hands it each order and every change, and a label completes its order with the carrier and tracking number ([handoffs](https://github.com/dinkuskit/commerce/blob/main/docs/contracts/commerce-handoffs.md)). It exposes no payment mutation and sends no email; Store emails does. See [installed Orders inspection](https://github.com/dinkuskit/commerce/blob/main/docs/implementation/orders-inspection.md) for bounds and local-proof limits.

The current product boundary is recorded in [docs/CHARTER.md](https://github.com/dinkuskit/commerce/blob/main/docs/CHARTER.md).

## Sandbox distribution

`npm run build` produces `dist/sandbox/{plugin.mjs,manifest.json,index.mjs}`
with the released EmDash plugin CLI. The publisher is `@smokyco.bsky.social`;
publication requires separate approval. No npm publication is needed for the
Registry path. No plugin-supplied JavaScript runs in the browser: EmDash renders
Block Kit JSON and sends authenticated private interactions to the sandbox.
The only runtime access is declared plugin storage; no network hosts or
Inventory service are required for unmanaged products. The Registry build
leaves out the paths it cannot reach (`src/shared/registry-build.ts`): Manage
stock cannot be turned on there and no Inventory provider is wired, so the
managed-stock availability read, checkout stock reservation and the order Pack
command are dropped from `backend.js` to stay under the Registry's per-file
size limit. The library build (`dist/`, which host apps import) keeps them
all.

The released CLI requires lowercase storage collection names. Fresh sandbox
installs use snake_case names, preserving the kernel record shapes and actual
unique-index checks. Earlier releases' native entry kept camelCase storage;
**there is no native-to-sandbox upgrade path:** a populated native installation's
data is not migrated. Data migration and live Inventory service wiring are
separate work.
The Cloudflare development limitation above remains; proof uses a disposable
SQLite site with a real workerd runner, not an in-process fallback.

See [sandbox admin implementation](https://github.com/dinkuskit/commerce/blob/main/docs/implementation/sandbox-admin.md) for
the build, local installation and proof steps.

## Command-line client

`bin/dinkus-commerce.mjs`, installed as the `dinkus-commerce` bin, is a small
CLI. It reads the public catalog (`catalog list`, `catalog show`), with an
Editor's or Administrator's `EMDASH_TOKEN` the admin product list (`products list`) and the orders
(`orders list`, `orders show`), which it can also mark Completed or move back
to Processing, or correct where they go, at a confirmed order version
(`orders complete`, `orders reopen`, `orders address`), over the same EmDash plugin routes. Price, SKU and settings
commands are listed as planned until Commerce has the routes they need. The CLI lives in
`cli/`, outside `src/`, and adds nothing to `dist/sandbox/plugin.mjs`.

```bash
bin/dinkus-commerce.mjs --url https://shop.example catalog list --json
```

The draft contract is [docs/CLI-SPEC.md](https://github.com/dinkuskit/commerce/blob/main/docs/CLI-SPEC.md).

## Direction

- Commerce owns sellable product and variant identity, price, sellability,
  cart, checkout orchestration, receipts, and orders.
- A product may opt into managed stock. Commerce then uses one configured
  inventory provider and never stores a fallback quantity.
- Storefront display and backorder behavior are Commerce policy. Inventory
  remains the only authority for the quantity those rules evaluate.
- DinkusKit Inventory is the default first-party inventory system; it remains
  the authority for physical quantities, locations, reservations, and stock
  movements.
- Checkout is processor-agnostic across Stripe, Authorize.Net, and agentic
  rails; Payments handles processor calls and webhooks while Commerce owns
  pricing math and final totals.
- Humans remain in charge. The EmDash admin and agent surfaces must expose the
  same durable operations and understandable recovery states.

## Development

```bash
npm ci
bin/verify-commerce quick
bin/verify-commerce full
```

The quick verifier covers types, unit contracts, feature boundaries, public
repository hygiene, and the official published EmDash 1.8.0 package with its
recorded npm integrity. The full verifier additionally runs cross-process SQLite atomicity
proof against EmDash's real 1.8.0 storage repository and a two-process local
Wrangler/D1 expression-index proof, plus the real workerd + SQLite
admin/browser flow (`npm run test:sandbox` to run that boundary alone). Install Chromium first with
`npx playwright install chromium`. No live site or Registry publication is used.

Under construction. MIT licensed.

## Local verification

Run `bin/verify-commerce quick` during edits and `bin/verify-commerce full` before
delivery. See [the project verification skill](https://github.com/dinkuskit/commerce/blob/main/skills/commerce-verification/SKILL.md)
for prerequisites, checks, and proof limits.

### Single-host browser diagnostics

The main Playwright config starts one Astro host, the Registry build's
`sandbox` lane (the native lanes went with the native entry).
`COMMERCE_BROWSER_PROOF_PROFILE=sandbox` selects that lane explicitly; any
other value fails before creating artifact directories:

```sh
npm run build
mkdir -p .tmp/astro-config
ASTRO_TELEMETRY_DISABLED=1 XDG_CONFIG_HOME="$PWD/.tmp/astro-config" \
  COMMERCE_BROWSER_PROOF_PROFILE=sandbox \
  COMMERCE_PROOF_RUN="sandbox-diagnostic-$(date +%s)" \
  npx playwright test tests/sandbox/guest-checkout.spec.mjs --project=sandbox
```

This is **diagnostic proof only**, not full verification. The canonical
`storefront`, `core`, and `full` verifier modes refuse a nonempty override with
exit `64`, before any child gate; unset it to run those modes. `quick`/`checks`
and the separate `packaged` browser config are not narrowed by this variable.
Other Playwright configs, including merchant settings, keep their existing
selection mechanisms. No reduced run should be reported as a full gate.
