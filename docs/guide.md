# Commerce integration and development

[Back to Commerce](../README.md)

[Install type](#install-type) ·
[Versions and scope](#versions-and-scope) ·
[Sandbox distribution](#sandbox-distribution) ·
[Command-line client](#command-line-client) ·
[Development](#development) ·
[Local verification](#local-verification)

## Install type

The Registry build runs on both managed and self-hosted EmDash sites.
Install `dinkus-commerce` from the Registry, or use the package entry
`@dinkuskit/commerce/sandbox` with `@dinkuskit/commerce/descriptor`.
Use `dinkus-commerce-beta` for testing. The build comes from
`emdash-plugin.jsonc` and `src/plugin.ts`.

Commerce runs inside the store's Worker with no network hosts or
DinkusKit.com service. EmDash renders the Block Kit product panels,
Orders and Commerce settings. Commerce provides the private `catalog`
and `orders` routes, a publish check, public catalog and checkout routes,
order lookup and private endpoints for the store's server
(`checkout/host`, `checkout/session`, `checkout/financial-event` and
`fulfillment`). The [Store Template](https://github.com/dinkuskit/template-store)
uses [Host](https://github.com/dinkuskit/host) for these integrations.
Read the [contract](contracts/host-seam.md) before connecting your own server.

The package root (`@dinkuskit/commerce`) is a library, not an EmDash plugin
entry: it exports Commerce's feature libraries (catalog, checkout,
orders, feeds, structured data, store settings, storefront availability,
inventory provider and setup, fixed bundles) for host apps such as storefronts
and feed builders, and the `./features/*` subpaths export the same libraries one
feature at a time. The native entry it used to carry (`createPlugin`, its
default export and the `dinkusCommerce` descriptor) is gone; a site that
mounted it installs the Registry build instead. Native camelCase storage gets no
migration to the Registry build's snake_case.

Coupons: Commerce carries no coupon code. Coupons are their own Registry plugin
in the store (`dinkus-coupons`), and the store's own code hands its answer to
Commerce's private add-ons door, `checkout/addons/start`, which checks it against
Commerce's own prices and does the totals
([add-ons contract](implementation/addons-door.md)). The coupon library, the hosted coupon port and
the `./features/coupons` export are removed.

## Versions and scope

See the [changelog](../CHANGELOG.md), [pending changes](../.changeset),
[release process](RELEASING.md) and
[older release records](implementation/releases.md).
Development uses `emdash@1.8.0`. Draft-item creation in `dinkus.catalog`
requires unique `commandId` and site-wide canonical `skuKey` constraints
in the EmDash storage collection.

### Managed stock in the library

The Registry build leaves out stock reservations and packing. The following
behavior applies to code integrating a stock provider with the library.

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

### Manual availability, prices and images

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
[docs/implementation/product-media.md](implementation/product-media.md).

### Guest checkout

Local verification uses EmDash 1.8.0, workerd and synthetic SQLite data.
A configured but unavailable stock provider blocks managed-stock writes.

The Registry plugin exposes `checkout/guest/prepare`, `checkout/guest/cart`
and `checkout/guest/start`. The prepare route returns an opaque capability in
JSON without starting a payment or holding stock. The store keeps this value
and supplies it in the `x-commerce-guest-capability` header on cart and start
requests. EmDash public responses cannot set cookies.

Guest writes require a trusted site origin and a matching `Origin` header
or, when that header is absent, `Sec-Fetch-Site: same-origin`. Read the cart
to check a pending payment. The separate status route belongs to the library.
See the [guest checkout contract](implementation/guest-checkout-public.md)
for the full checks. Local fixtures simulate the payment provider.

### Orders

The Orders page retains a copy of each paid order, including prices, receipt
identifiers and whether a provider took payment or the balance was zero.
Orders outside live mode show **TEST**. Each has a short number and a version
that increases with each change.

Editors and Administrators can inspect orders, correct a delivery address
while the order is **Processing**, mark it **Completed** with an optional
carrier and tracking number, or reopen it. Completed means shipped. It
doesn't confirm delivery. The CLI uses the private `orders` route with an
Editor’s or Administrator’s API token.

When the store connects Ship, its server forwards orders and changes,
then returns the carrier and tracking number from a purchased label.
[That handoff](contracts/commerce-handoffs.md) completes the order.
Payments handles payment operations. Store emails handles notifications.
See [order inspection](implementation/orders-inspection.md) for test coverage.

The current product boundary is recorded in [docs/CHARTER.md](CHARTER.md).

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

Local tests use a disposable SQLite site with a real workerd runner.

See [sandbox admin implementation](implementation/sandbox-admin.md) for
the build, local installation and proof steps.

## Command-line client

Run the CLI as `dinkus-commerce` after installation. From a source checkout
you can list the public catalog with the following command.

```bash
bin/dinkus-commerce.mjs --url https://shop.example catalog list --json
```

`catalog list` and `catalog show` read public information. `products list`,
`orders list` and `orders show` use an Editor’s or Administrator’s
`EMDASH_TOKEN`. The commands `orders complete`, `orders reopen` and
`orders address` require the confirmed order version. The CLI lives in
`cli/`, outside `src/`, and adds nothing to the sandbox bundle.

For available commands, see [docs/CLI-SPEC.md](CLI-SPEC.md).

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

## Local verification

Run `bin/verify-commerce quick` during edits and `bin/verify-commerce full` before
delivery. See [the project verification skill](../skills/commerce-verification/SKILL.md)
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
