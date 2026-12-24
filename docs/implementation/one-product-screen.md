# One product screen

Locks: `catalog-one-product-screen-20261023`, `catalog-products-page-removed-20261023`,
`catalog-product-states-20261023`, `admin-sidebar-plugin-folders-20261023`,
`catalog-page-link-in-commerce-20261029`, `catalog-product-needs-page-20261031`,
`catalog-panel-cards-20261031`, `catalog-first-save-creates-20261031`.

## Product page panel (Registry build)

`emdash-plugin.jsonc` declares one editor panel, `product`, on the `products`
collection. It is titled "Dinkus Commerce" and served by the private `product-panel` route
(`content:edit_any`, POST). To name a new product the panel reads the saved
page's `title` with `content:read`, and it never changes the page. On a
collection with revisions that is the title the page was created with or last
published under; publishing sends the current one. When that title is empty the
form adds a "Product name" field and the Save uses it, so a page created
untitled gets its product before it is published; a Save with neither is
refused. A page with a title has no such field, and its title wins over any
name submitted. Reading the saved draft itself would need the
`content:revisions:read` capability.
The panel declares no `draft` access, and Commerce declares no
`network:request`: the two together make EmDash warn that unsaved content may
leave the site.
Commerce holds the link between a page and its product
(`catalog-page-link-in-commerce-20261029`): a product page has no Commerce
product field, so there is nothing on the page to type into or save.

- A page with no product opens on its price form: Regular, Sale, an optional
  SKU, Stock status (In stock preselected), a "Physical product" switch and,
  for a physical product, Weight (oz), with one Save
  (`catalog-first-save-creates-20261031`). Every product is made for its page
  (`catalog-product-needs-page-20261031`), so there is no list of products
  without a page to pick from: the catalog API's `create` requires the page's
  `entryId` and refuses a page that already sells a product, and the CLI's
  `products create` finds or makes the page first.
- That Save calls `createProductForPage`, the one kernel function the panel,
  the catalog API's `create` and the CLI all use: it checks the weight first,
  makes the product named from the page title, or from the form's Product name
  when the page has none (the SKU typed, or one made from that name), claims
  the page in `product_pages`, then saves the price and stock status and the
  weight. The product starts as a Draft (`offSale: true`) in its first write,
  so a stop before linking never leaves it on the shop, and a retry with the
  same create command finds that same Draft and saves the price again. A price
  Commerce refuses (a typo, or Sale above Regular) leaves the Draft made and
  linked and comes back with the reason and the typing in the Pricing & stock
  form, so the owner fixes it there. Nothing waits on the page's Save.
- A linked page shows a status grid (Status, SKU and Name, which comes from the
  page title, `catalog-page-title-is-name-20261026`), then cards drawn as Block
  Kit accordions, like a Shopify product form (`catalog-panel-cards-20261031`):
  **Pricing & stock** open (Regular, Sale, SKU, Stock status and the feed
  channels, one Save; a changed SKU is saved first, so one another product has
  is refused before anything changes), then **Variants**, **Shipping** (weights
  of the physical items) and **Identifiers** (GTIN, MPN, Brand) collapsed.
  Opening a card is client-side: no state, field or route. The panel has no
  Archive or Restore: archiving is the page's own **Move to trash**
  (`catalog-archive-is-page-trash-20261115`, see Product states).
- A product with no Regular price says "Add a Regular price to sell it" under
  its status, and a published page's unpriced product reads "Published:
  off the shop", never On sale. A Save that leaves Regular empty answers with
  the same words as an info notice instead of "Product saved"
  (`catalog-unpriced-product-warning-20261027`). A product with options is
  unpriced when none of its variants has a Regular price.
- A product is simple until it has an option (`product-variant-model-20261008`).
  Its Variants card is collapsed, labelled "Variants · simple product", and
  asks for an Option name (Size) and comma-separated Option values; Add options
  makes the product variable with the product itself as the first variant and a
  new variant for each other value, named from the product, with the product's
  SKU plus the value as its SKU and the product's fulfillment. A product with
  options opens its Variants card: one card per variant (the first open) with
  Regular, Sale, SKU and Stock status and its own Save, then Edit options
  (labels and each variant's fulfillment), Add another option (up to three,
  comma-separated values plus which value each existing variant has) and Add a
  variant (up to fifty). The words are options, values and variants, as on
  Shopify and in UCP; "choice" and "version" are gone from merchant-facing copy,
  the catalog API's op is `option` and the CLI's command `add-option`.
- Pictures have their own panel, "Product image & gallery"
  (`product-media-panel`, `catalog-media-panel-20261027`). It opens from the
  page's `product_pages` link and needs no draft access; picks, reorders and
  removals go through the same handler as the Dinkus Commerce panel and answer
  with the pictures again. The library's Cancel is `media.open`. A page with no
  product points to the Dinkus Commerce panel.
- The panel opens from the stored link alone. A `commerce_item_id` that an
  older store's page still carries is never read, whatever it says. Add price
  and stock on a linked page opens its product. The publish check also writes
  the link (`p:`, below).
- The sell form carries its create command in its action id (`sell:<uuid>`),
  and a made-up SKU takes its tail from that command. A retry after a partial
  failure resumes the product the first try made instead of making another.
- The bulk "Apply same price" form is not in the panel, to stay under the
  Registry's 128 KiB backend limit. Each variant keeps its own Save.
- A refused Add price and stock keeps the typed SKU and its buttons.

## Catalog API (catalog-api-20261027)

The private `catalog` route (`content:edit_any`, POST) lets any agent or tool
with an EmDash API token do what the product page panels do, one `op` per
request: list, get, create, prices, option, labels, sku, weight,
identifiers, media and feeds (no archive: an agent trashes the product's page through
EmDash's content API or `emdash content delete`, as an owner does). It calls the same catalog functions as the panels, so
it has their checks and answers. `create` makes a physical Draft and only takes
`commandId`, `name` and `sku`; Manage stock stays off. `create` with `entryId` and `link`
write the panel's `e:` link row, and the page's next publish sells that product, so an
agent links a page exactly as the panel does and never sets a page field. `get` with
`entryId` in place of `catalogItemId` answers that page's product (its `e:` pick, else its
`p:` sale), or `product: null`; the store's publish check reads a page's product this way,
Drafts included, where the public item route shows only products on the shop. `sku` changes the SKU through the same
conditional write as the other product edits, keeping the first create
command, and, as `setCatalogItemSku`, only once the store proves its unique
indexes are active; that index refuses a SKU another product has. The
`dinkus-commerce` CLI wraps every op but `labels` (`docs/CLI-SPEC.md`). A write
may carry `expected`, a preview's code (12 hex digits of SHA-256 over the
`get` answer: product, pictures and feed channels); the route rereads the product and refuses the write with
`COMMAND_CONFLICT` when it no longer matches. Its room came from a
build step that cuts nothing: after the literal-sharing step, repeated global
names (`Object`, `Error`, `JSON` and others) and `void 0` are read once into
short bindings, skipping any name the code declares or tests with `typeof`.

## Products page removed

Commerce no longer mounts `/products`. Its "Products without a page" section
in Commerce settings is gone too: every product is made for its page
(`catalog-product-needs-page-20261031`), so there are none to list.

## Block Kit only (commerce-admin-block-kit-only-20261024)

Native installs (stores running Commerce from source, such as the playground,
until the native entry was removed in `commerce-remove-native-entry-20261101`)
got the same admin as Registry stores: the Orders and Commerce settings pages
and the product page panel, all Block Kit, so the sidebar reads the same
everywhere. Commerce has no React admin entry any more (EmDash 1.2.0 serves no
Block Kit editor panel for a plugin that has one). The native build serves the
same Block Kit handlers over its own storage names (`catalogItems` is also
reachable as `catalog_items`), through the `admin` and `product-panel` routes
with `content:edit_any`.

Removed with it: the React Products, Store and Coupons screens, the
`@dinkuskit/commerce/admin` export, the `react` peer dependency, and the local
Manage stock browser check. Coupon records stay in storage; coupons are built in
dinkuskit/coupons. Local stock comes back with Inventory, in Block Kit.

The panel carries the GTIN, MPN and Brand form the native Products screen had,
for every store (the owner's call, 24 Oct). It runs the identifiers route's own
checks (GS1 check digit, 256 characters) and an empty box clears its field. Its
room in the Registry build came from size work that cuts nothing: native-only
error status tables and the Manage stock write are left out of the Registry
build behind `REGISTRY_BUILD`, the storefront and private routes share one route
shape each, a dead coupon declaration is marked pure, and the literal-sharing
step now also shares destructured property names. DinkusKit Connect only accepts Registry installs, so a native
store's Commerce settings shows a note marked "(DEV)" in place of Connect.

## Product states

`offSale` on a catalog item means Draft: public catalog reads, item lookups,
basket quotes and storefront availability treat it like an archived product.
Products made before this flag existed have no `offSale`, so a product whose
page is already published stays on sale.

The page's own EmDash status is the one status menu
(`catalog-archive-is-page-trash-20261115`): Published is on sale, a page that
is not published is a Draft, and **Move to trash** archives it. Trashing the
page takes its product off sale and keeps the page's link to it; **Restore**
from the trash brings the page back as a draft (EmDash sets `status = 'draft'`),
so the product stays off sale until the page is published again, like Shopify's
unarchive and WooCommerce's untrash. **Delete permanently** deletes the
product for good, like WooCommerce's Delete Permanently
(`catalog-permanent-delete-20261122`): the store's publish check already tells
Commerce, which drops the link and deletes the product, every variant and their
prices, stock, backorder, media and feed rows, so the SKU is free again. Orders
keep their own copy; a product another page sells is left alone. Commerce has no Archive or Restore of its own, so its Draft can never
sit under a live page with no Publish button (commerce#276). Commerce keeps
no archive state of its own (`commerce-archive-state-removed-20261118`): the
Draft that loses a create race for a page simply stays a Draft with no page.

The store's publish check calls the private route `catalog-items/set-on-sale`
(`content:publish_any`, POST) with the page alone; Commerce finds its product
(`catalog-page-link-in-commerce-20261029`). A publish sells the panel's pick
(`e:`), else the page's last sale (`p:`). An unpublish, a delete and a
title-only write act on what the page last sold (`p:`), else the panel's pick,
so an unsaved relink never moves what an unpublish takes off. A page Commerce
holds no link for is refused with `CATALOG_ITEM_NOT_FOUND`, which the store
reads as a plain page. A store whose template predates this still sends the
`catalogItemId` it read from the page's own field, and Commerce acts on that
product as before. The bodies:

- `{ entryId, onSale: true, name }` when the product page is
  published, where `name` is the published page title (Add product's name
  rules; a title that breaks them is refused and the product stays a Draft).
  The name is saved in the same conditional write, keeping the first
  `creationPayload`; a store that sends no `name` leaves it as it was;
- `{ entryId, name }` (no `onSale`) when a published page's
  title changed under an overlapping publish: it renames only the product
  this page already sells and never changes its sale state or link, so a
  late title fix cannot put a product back on sale;
- `{ entryId, onSale: false }` when it is unpublished;
- `{ entryId, onSale: false, deleted: true }` when it is deleted, which also
  drops the page's link.

One product has one page, and only the publish check decides which. The
product itself records the page that sells it (`pageId`), and the check
changes that page and the sale state in one conditional write on the product.
A check from any other page is refused there with `PRODUCT_PAGE_CONFLICT` (409
from the native route; a sandboxed route answers 400 with the same reason), so
a page that lost its product, even with a request already in flight, can never
change it again.

`product_pages` holds two kinds of row:

- `e:<entryId>`: the panel's note of the product an editor picked. It reopens
  the panel and never decides who sells it.
- `p:<entryId>`: the product the page's last publish check sold, and the
  claim that check wrote on it. Each check moves it with one conditional
  write from the revision it read before claiming, so of two overlapping
  checks for one page only one lands; the other gives its product back and is
  refused.

The page id is required, and the whole request is checked before any write;
a variant member is refused as not found. Each check writes a fresh claim
(`pageClaim`) on its product. The product the page sold before goes back to
Draft with no page before the pointer moves, and only while the claim that
took it still holds: a newer check by the same page that took it again keeps
it, and a check that stops halfway leaves the pointer unmoved, so the next
check finishes the release. A deleted page's product goes back to Draft in the
same write that removes its page. A page with no recorded product (for
example one published before links existed) claims its product on its next
check, so it can always withdraw it.

Known limits (no page version is sent, so Commerce cannot order two checks
for the same page):

- Two publish checks for the same page that overlap within one request's time
  and name the same product can leave the page's pointer holding a different
  claim from the product; a later move of the page then leaves that product
  with the page instead of giving it back.
- A Worker that stops after putting a new product on sale and before moving
  the pointer leaves that product recorded only on the product; if the page
  then moves elsewhere or is deleted, that product is not given back.

In both cases the product keeps its page record, and another page asking for
it is refused; trashing or unpublishing the page takes it off the shop. Commerce
has no Archive of its own (catalog-archive-is-page-trash-20261115), so a page-only
check that takes the page off the shop also withdraws the panel's pick when that
pick still records this page: the product a stopped check sold is always the
pick it read. Only if the editor picks yet another product before that check
does a stale product stay on sale; the route still takes it off when named with
its page (`catalogItemId` with `entryId` and `onSale: false`).
Ordering checks by the page's version would close both, at the cost of a
template change and bundle room this build does not have. Commerce never reads the CMS. The store template owns that call.

## The link in the public catalog

The storefront and agents read a page's product from Commerce, not from the
page. Each product in `catalog/public` and `catalog/public/item` carries
`page`, the entry id of the page that sells it (its `pageId`), once a publish
check has recorded one. `catalog/public/item?pageId=<entryId>` answers the
product that page's last publish check sold (`p:<entryId>`), and only while
that product still names the page and is on the shop; otherwise `null`. A
request names exactly one `itemId` or exactly one `pageId`. Commerce still
never reads the CMS: the page id is the one its publish check sent.

## Sidebar folders

Commerce pages carry `group: "Store"`, and Settings is labelled
"Commerce settings". Payments (Store > Payment settings) and Ship
(Store > Shipments) use the same group, so all three share one Store folder
with the template store's Products and Product categories
(admin-one-store-folder-128 in dinkuskit/dinkuskit).
