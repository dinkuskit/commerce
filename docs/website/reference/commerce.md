---
article: reference/commerce
title: "Commerce"
summary: "Understand catalog identity, authoritative prices, availability, checkout, and orders."
audience: "Store owners and developers"
product: "DinkusKit Commerce"
version_scope: "Commerce {{version}}"
---

## What Commerce owns

Commerce adds products, prices, cart and checkout orchestration, receipts, orders and an order lookup to an EmDash site. The storefront supplies the customer-facing pages; installing Commerce does not create those pages automatically. Commerce owns product identity and the amount a customer pays. [Payments](/docs/reference/payments) owns processor connections, [Ship](/docs/reference/ship) owns shipping labels, and [Inventory](/docs/reference/inventory) owns physical stock when a product is managed.

This reference describes Commerce `{{version}}`, released on the EmDash Registry as `dinkus-commerce` on {{release_date}} (tag `v{{version}}`). It is built and tested on EmDash `1.7.1` and also runs on `1.5.0` and `1.6.0`. Changes merged after that release are not described here until they ship in a stable release.

## Connect to DinkusKit

Commerce connects to DinkusKit.com with a button, and nothing is pasted. An Administrator opens **Store > Commerce settings** and, under **Connect Commerce**, presses **Connect**. The business owner opens the link it shows, signs in at DinkusKit.com and presses **Approve**; anyone helping can send the owner the same link. Commerce then gets its own store key and keeps it, with the Store ID, in its encrypted DinkusKit connection setting.

Commerce connects first: its Connect makes the store at DinkusKit.com, and Payments and Ship then join that store with their own Connect. After Connect, Commerce fetches its checkout settings from DinkusKit.com itself, when you press **Get checkout settings** and again on every background check. Choose shipping and TEST or live mode in **Set up Commerce** on DinkusKit.com. Shipping is free or a flat charge; a flat charge can also be free once an order's goods, after any discount, reach an amount you set there. A checkout with only digital items pays no shipping, whichever you choose; one physical item in the basket brings the charge back, once per checkout. If DinkusKit.com no longer knows the store key, the page asks you to Connect again.

Once connected, Commerce settings names the business the store is connected to on DinkusKit and the DinkusKit plugins on this store. To disconnect one, open Your stores at DinkusKit.com. Uninstalling Commerce cancels only Commerce's store key at DinkusKit.com; the store, its Store ID and the other plugins' keys stay.

Stores that upgraded from `0.4.0` press Connect once; the old Checkout settings and Store key boxes are gone. Connect accepts only Registry installs.

## Admin screens

The store admin uses EmDash's built-in Block Kit screens only. Commerce adds two pages to the sidebar's **Store** folder, which Payments, Ship and the store's Products share:

| Page | What it does |
| --- | --- |
| **Orders** | Lists orders. **Inspect #N** opens one: when it was paid and its status, then **Ship to** (with **Correct address**) beside **Customer** (email and phone) and **Bill to**. Below them, a line such as "3 items ready to ship" carries **Create shipping label** (when the store has Ship) or **Complete order**. Then comes the items table, with each item's recorded variant choices (such as Size: M; later option renames do not change them), price, quantity and line total, and then items subtotal, the discount with the codes the shopper used, shipping and order total. Order ID, version, receipt, checkout attempt, provider payment and catalog IDs are in the **Order record** fold. Times show in UTC. |
| **Commerce settings** | Connect, checkout settings, and catalog choices (hide out-of-stock products, list the store's products in the DinkusKit catalog that AI shopping assistants search, a placeholder image for products without one). |

There is no separate Commerce Products page. Products are managed on the site's own product pages, described next.

Staff with the EmDash **Editor** role can manage products and merchant store settings and work **Orders**: inspect, Complete order, Move back to Processing and Correct address. Connecting DinkusKit and checkout setup need an **Administrator**. Orders shows each customer's email, phone and addresses, so give the Editor role only to people you trust with them.

## Merchant store settings

In **Commerce settings**, choose the store country and the physical
shipping destinations. On the first country save, blank destinations default
to that country. Later changes to the store country preserve the destinations;
a saved empty list enables none. The phone requirement can be saved before a
country is chosen. If another tab saves settings after you open the form,
your form keeps its draft and offers **Reload saved settings**.

Checkout checks the shipping destinations for a new physical checkout. With no
destinations enabled, a physical basket cannot proceed to payment. There is no
separate selling/customer country list, and billing may be in any country. These settings do not collect a
billing address or determine taxes or currency.

## One product screen

**Content > Products** is the one place to manage a product. Each product page has three panels beside the editor: **Dinkus Commerce**, **Product image & gallery** and **Product category**.

- A page with no product opens on its price form: Regular, Sale, an optional SKU (made from the title if left blank), Stock status, a **Physical product** switch and Weight. Give the page a title before saving so Commerce can name the product and derive its SKU, and save product details here before publishing the page. **Save** makes a Draft product named from the page title, with those values, and links it to the page. Commerce keeps the link, so there is no product box on the page to fill in or save. Every product is made for its page this way, and a page sells one product, so there are no products without a page to sort out.
- A linked page shows the product's status (Draft, On sale or Published: off the shop), SKU and name, then cards like a Shopify product form. A simple product has **Pricing & stock** (Regular, Sale, SKU and Stock status, one Save) open, then **Variants**, **Shipping** (weight in ounces, for physical products) and **Identifiers** (GTIN, MPN and Brand) collapsed. A product with options has no product-level price: its **Variants** card is open with the first variant's card inside it, and the other variants, Shipping and Identifiers are collapsed. Opened cards retain their state after a save or refusal, so validation feedback does not close Shipping while its typed weights are being corrected. A Save from a form loaded before another editor's save is refused whole, SKU included, and a variant's card is refused when its SKU changed under it; reload the product to see their change first. If a new SKU saves but the price is refused, the panel says **SKU saved** alongside the price error. Correct the price and save again without re-entering the SKU. To archive it, move the page to the trash (below).
- A product is simple until it has an option. The collapsed **Variants** card asks for an option name, such as Size, and its values, comma-separated: **Add options** makes the product variable, with the product itself as the first variant and a new variant for each other value, its SKU made from the product's SKU and the value; one Save makes up to seven new variants, and **Add a variant** adds more. Each variant is then its own card with Regular, Sale, SKU and Stock status; **Edit options** renames options and values and sets each variant's fulfillment; **Add another option** (up to three) and **Add a variant** (up to fifty) extend it.
- Feed channels are product-level choices. A simple product saves its **Google Merchant** and **Meta catalog** switches with **Pricing & stock**. A product with options has one **Feeds** card with the same switches and **Save feeds**; it applies to the whole product, not one size. Feed saves do not change member prices, SKUs or stock status. Reload before saving a stale form.
- To archive a product, choose **Move to trash** on its page. It leaves the shop, keeps its orders and its link to the page, and **Restore** in the trash brings the page back as a Draft; publish it to sell it again. A product archived with the Archive button of Commerce 0.8.0 or earlier is no longer kept off the shop after you update; move its page to the trash to archive it again. **Delete permanently** in the trash deletes the product for good, with all its variants, prices, stock, photos and feed choices, so its SKU can be used again; its orders keep their own copy of what was bought. If a permanent delete stops partway, the product stays off the shop and Commerce's background check finishes the delete, one stopped delete each 5-minute run, along with any product the panel had picked for that page. It never touches a product another page holds. The Commerce panel has no Archive or Delete button of its own.
- **Product image & gallery** chooses the product's picture and up to eight gallery pictures from the Media Library, in order. It works once the page sells a product; until then it points to **Dinkus Commerce**, and **Refresh** reloads the panel without reloading the browser tab.
- **Product category** picks the product's standard category from Shopify's Standard Product Taxonomy (2026-11), as Shopify's Category box does, for the Google, Meta and agent feeds and for tax. A page with no category is offered the closest match to its saved title and description, with a **Use** button; **Search categories** lists matches, and **Use** puts one in the box. EmDash lets a panel change the page only when someone clicks in it, so the suggestion waits for that one click instead of arriving filled in. Only people who can edit any page (Editors and Admins) can use the panel. Saving the page keeps the pick in its **product_category** field; leaving it empty sends no category. The list is too big to ship in Commerce, so the search and the category's name come from catalog.dinkuskit.com, which keeps nothing it is sent. When it does not answer, the box still searches again later and shows a saved category by its id. For this panel Commerce asks for the `admin.editor-draft:patch` permission, to fill only that field, and for `catalog.dinkuskit.com` as a network host when it is installed or upgraded.
- A product with no Regular price is not for sale, so the panel says **Add a Regular price to sell it**, and a published page's product reads **Published: off the shop** until it has one. Saving with Regular empty answers with the same words instead of **Product saved**.
- The page title is the product's name. Publishing the page copies the title to the product, so the shop, cart, checkout and new orders show it. Paid orders keep the name they were bought under. To rename a product, change the page title and publish. A store must have the publish check that sends the title (DinkusKit Template Store from template-store#158) before it upgrades to this Commerce; until then products keep their current names.

Publishing the page puts the product on sale, and unpublishing or deleting the page takes it off. A new product is a Draft, not buyable, until its page is published. The store's publish check makes this change through a private Commerce route. Commerce reads a page itself only for a sale on EmDash's own timer, below, to check that the page is still published.

When EmDash publishes a scheduled product page on its own timer, Commerce puts the page's product on sale then, with nobody signed in, if an Editor or Administrator scheduled it. An Author's schedule leaves the product a Draft, as an Author's own publish does, and so does an Author asking for the same moment as an Editor, because either request may be the one EmDash keeps. If the sale cannot be saved when the page publishes, the five-minute background check tries again, one page a run, while the page stays published. The sale is only of the product as it was when the timer published the page: if anything changes that product first, such as the page being taken off the shop, the held sale is dropped and the product stays as that later change left it. To see who schedules a page and when the timer publishes it, Commerce asks for the `content:read` and `hooks.content-policy:register` permissions when it is installed or upgraded.

To show this panel, Commerce asks for the `admin.editor-draft:read` permission when it is installed or upgraded, to read the page's title. Commerce `0.6.0` also asked for `admin.editor-draft:patch`, to fill the page's **Commerce product** field; later versions keep the link themselves, and only the **Product category** panel patches a page, its **product_category** field alone. Update the store's template along with Commerce: a template that still reads the page's **Commerce product** field when it publishes puts only pages with that field filled on sale, and new pages no longer get it.

## Saving and upgrading catalog data

Price and stock-status saves, including submitted feed channels, commit together.
A competing product edit refuses the staged rows for that product without a
partial save. A **Save weight** action commits all submitted variant weights
together. These
actions work within EmDash's default ten-subrequest sandbox limit. If another
editor changes the product after a form opens, reload before saving again.

If a save succeeds but the panel cannot refresh, Commerce says the changes were
saved and offers **Reload product**. If the write outcome cannot be confirmed,
it says **Save outcome unknown**; reload to check the values before submitting
again. An error is not a reason to assume nothing was stored.

Existing product IDs, SKUs and order snapshots remain unchanged. Old values are
read until each field is saved in the new product record. Cleared values stay
cleared. This transition retains old records but does not write changes back to
them. Run one Commerce version at a time; downgrading after these saves requires
an explicit data conversion. Do not run old and new binaries as concurrent writers.

To move a store from EmDash 1.4 to 1.5, update Commerce first, while the store
still runs EmDash 1.4, then upgrade EmDash. EmDash 1.5's database step renames
the store's unique indexes, and earlier Commerce releases cannot recognize the
new names, so they refuse to add a product ("uniqueness unproven"). This
release accepts both names, and its upgrade proof checks a duplicate SKU is
still refused before and after the EmDash upgrade.

Moving from EmDash 1.5 to 1.6, or from 1.6 to 1.7.1, needs nothing from
Commerce, in either order. The Registry build is the same across those releases,
and EmDash's database steps (`098_user_last_login`, `099_editorial_comments`,
`100_options_prefix_index`) touch only EmDash's own tables and indexes.

For direct kernel consumers, price, manual-availability and feed-eligibility
readers now require the catalog reader as their third argument. Use these
readers or the catalog API, rather than reading the legacy collections directly;
raw legacy records may no longer be current. A product supports at most fifty
variants, and saves exceeding the host's 1 MiB record limit are refused before
writing.

## Product identity and pricing

Use the permanent Commerce item ID to look up a product and submit a cart line. The merchant's SKU is a separate editable attribute; a page URL is a host-owned publishing decision.

Prices use USD integer minor units represented as strings. For example, USD 12.00 is `{ "currency": "USD", "minor": "1200" }`. Regular price is required for a simple product to be listable. A missing price does not mean free. An explicit zero Regular price can be listed, but the paid-checkout path must be verified separately. A Sale price requires Regular and must be strictly lower. The customer-facing price is Sale when present, otherwise Regular. The public catalog shows only the customer-facing price; when that price is a Sale price, the product (or variant member) also carries `"onSale": true`, and a Regular price carries no flag. The store reads this flag to tell an add-on such as Coupons which items are on sale, for a coupon set to exclude sale items. The Regular price behind a sale stays private.

The public catalog filters Draft and nonlistable products, including any whose page is in the trash. A product can have up to three options (such as Color and Size), up to fifty values per option, and up to fifty variant members. Product families with options expose variant members without a top-level price. Each projected member also carries its own current `sku` (older releases omit it); use that member's SKU with its price and availability, never the family's SKU for a different choice. SKU edits leave the permanent member ID and frozen orders unchanged. Choose a sellable member and use its `catalogItemId` for checkout. Looking up a concrete member through `catalog/public/item?itemId=…` returns its public family, whose `id` can differ from the requested member. When refreshing a cart, find that member in `variants.members` and use its own price, availability and fulfillment; do not substitute a sibling or the family's top-level facts. Paginated catalog rows are grouped the same way. Do not assume every catalog object has a price or that a family ID can be purchased without choosing a variant.

Public catalog list and item responses also carry the feed channels the merchant approved for each product, so a storefront host can build public product feeds without admin reads. A product with no approved channel is never included. The host-side Google/Meta builders export option-bearing products as concrete member rows with their own permanent IDs, effective prices and availability, grouped by the family ID; a root/from price is not an offer. Variant identifiers are omitted when the public member does not supply them, never copied from the default member. Hosts can pass `content.variantUrls` keyed by member ID to link to the corresponding selected landing page; without one the supplied family canonical URL is retained for compatibility, not a claim of selected-variant parity. See [feed serving and variant fields](https://github.com/dinkuskit/commerce/blob/v{{version}}/docs/implementation/product-feeds.md). `@dinkuskit/commerce/features/feeds` exports `buildGoogleMerchantFeed`, `buildMetaCatalogFeed`, `buildAgentCatalogFeed`, `buildStorefrontLlmsTxt`, `buildStorefrontLlmsFullTxt`, and `buildStorefrontAgentsMd` along with optional `ProductAiProjection` fields (`summary`, `highlights`, `specs`, `shippingSummary`, `returnPolicySummary`) on `ProductFeedContent.aiProjection`, so hosts can mount `/llms.txt`, `/llms-full.txt`, and `/agents.md` from the same approved catalog and policy facts. The generated agent guide treats optional checkout DOM totals as pre-start estimates: size a payment card only from Commerce's frozen `data.checkout.pricing.finalTotal.minor` after start. A `recoverable-failure` retains the active purchase; replaying start with the same capability and cart resumes its frozen attempt. Start a newly priced successor only after `released-retry` with `retryAfter` matching the released `attemptId`.

For a complete Google Merchant RSS document, pass `buildGoogleMerchantFeed(rows, { channel: { title, link, description } })` using public store metadata and the canonical home link. The channel fields remain present even with no eligible products. The older call without `channel` retains its item-only output for existing callers. The Meta CSV contract is unchanged.

## Availability

Unmanaged products use Commerce's manual availability: `in-stock`, `out-of-stock`, or `available-on-backorder`. They do not require an Inventory connection or expose an invented quantity.

When **Stock status** is On backorder, an **Expected ship date** box appears under it, one for each variant (or one for a product with no options). The public catalog sends the date as `availability.shipBy` (YYYY-MM-DD) on that variant while it is on backorder. `backorderShipDate(availability)` from `@dinkuskit/commerce/features/feeds` gives the date while it is still ahead and at most a year away, and nothing once it has passed: the Google feed sends it as `availability_date`, and leaves out a backorder row with no such date, because Google requires one. The Meta feed is unchanged. Once the date passes, the box's label says so; there is no email. If a price is refused, correct it in the same form: the selected stock status and typed ship date remain in the form but do not change the offer until a successful save.

Inventory is planned after v1, and the Registry build has no Manage stock switch. Begin with unmanaged products. Missing setup, malformed provider results, or an unavailable provider must not be interpreted as zero stock or silently replaced with local stock. Treat `availability-unavailable` as unavailable and respect the separate `sellable` and `listable` facts. See the [Inventory reference](/docs/reference/inventory).

## Public storefront routes

Prefix these routes with `/_emdash/api/plugins/<installed-plugin-id>/`. Resolve the actual installed identity; the stable Registry runtime ID is `r_gshdrqaldna3r7sn` and the beta package's is `r_fjzjvld3ssb4j63o`. Commerce runs one build, the Registry build, and it serves every route below.

| Route | Method | Contract |
| --- | --- | --- |
| `catalog/public` | GET | A page of public products and an optional opaque cursor. Each product carries `page`, the entry id of the page that sells it, once that page is published. |
| `catalog/public/item?itemId=…` or `?pageId=…` | GET | One projected product or `null`; no canonical page URL. With `pageId`, the product that published page sells. |
| `checkout/guest/readiness` | GET | The installed checkout readiness response. |
| `checkout/guest/prepare` | POST | An empty request creates a server-issued guest capability. |
| `checkout/guest/cart` | POST | The shopper's cart, held by Commerce. `{}` reads it and runs the payment check, returning the cart, the current checkout projection, and (for a live quotable cart) a `reviewToken`. `{ version, lines }` replaces it whole: a stale version changes nothing, and every line is checked against the catalog. A line names a `catalogItemId`, or a `productId` with the chosen option labels. A replace may also carry `attributes`, the store's own facts about the cart, such as an account to credit: at most 10, each key 1 to 40 characters of `a-z`, `0-9`, `_`, `.` and `-` and never starting with `dinkus_` or `_`, each value text of at most 255 characters, and the whole bag at most 1,000 bytes as JSON; anything else refuses the whole write. A replace that names `attributes` replaces them all (`{}` leaves none), one that does not keeps them, and a read returns them. Checkout start freezes them onto the order; they are never sent to Payments and are not on the shopper's receipt. Whoever holds the cart sets them, as with Shopify's cart attributes, so Commerce does not verify them: read `account_id` as the account the buyer named, not as proof of who the buyer is. A cart lasts 30 days from its last change; the background check then deletes it. The cart's key lasts as long as the cart: past those 30 days every request with it is refused (`CAPABILITY_DENIED`), and before a cart is made the key lasts 30 days from `prepare`. The background check deletes keys past their date whose cart is gone, so ask `prepare` for a new key when one is refused. A replace of more than 100 lines is refused before any line is looked up. `{ stop: true }`, sent with the abandoned cart link's key, stops cart emails to the address that link was made for. |
| `checkout/guest/start` | POST | Required contact details, authorized by that capability. Checkout starts from the saved cart; the browser sends no lines. `news: true` records that the shopper ticked **Email me with news and offers**. Optional `reviewToken` is the fingerprint of the cart the shopper reviewed; omit it and a storefront from before this check still starts checkout. A mismatch is `409 REVIEWED_CART_MISMATCH`. |
| `orders/lookup` | POST | `{ orderNumber, email }` from the store's own page: that one order, or one not-found answer. |

`checkout/guest/start` accepts an optional `reviewToken`. Storefronts should send the `reviewToken` returned by `POST checkout/guest/cart` for a live cart, or mint it with `await computeReviewedCartToken(...)` from `@dinkuskit/commerce/features/checkout`, passing the saved cart `version`, its lines (`catalogItemId` and quantity), the quoted USD unit minor prices the shopper reviewed, and — when the cart contains physical items and shipping pricing is configured — the store's active shipping configuration (`configurationId`, `revision`, `mode`, `amount`, and `freeOver`) to produce a `v3` token. Digital-only carts (and runtimes without shipping pricing) omit shipping and keep the `v2` token without reading the shipping configuration. `REVIEW_TOKEN_PATTERN` (`/^review:[0-9a-f]{64}:\d+$/u`), exported beside that helper, is the accepted shape: `review:`, 64 lowercase SHA-256 hex digits, `:`, then the line count. Omitting `reviewToken` leaves checkout as it was for storefronts that do not send one. A value that fails the pattern is `400 INVALID_CART` and freezes nothing. When a token is sent, checkout checks it before starting or replaying an unpaid attempt: while freezing a new attempt it recomputes the token from the saved cart version, the catalog lines, the quoted unit prices, and (for physical carts with shipping pricing configured) the resolved shipping configuration, and while replaying an active unpaid attempt it accepts only the token frozen with that attempt or recomputed from the current cart version and the attempt's frozen lines, unit prices, and shipping configuration. A mismatch — including a shipping fee or policy change, or a pre-upgrade `v2` token held on a physical cart with shipping pricing configured — fails closed with HTTP `409` `REVIEWED_CART_MISMATCH`, with the message "Your cart changed. Review your cart and try checkout again." No new attempt is frozen, an active attempt is left intact, no payment redirect is returned, and Payments is not contacted. Read `checkout/guest/cart` again to obtain a fresh `v3` `reviewToken` (or re-mint with the active shipping configuration), review the updated cart and shipping, and start checkout again.

A store's shipping and returns policies are its own EmDash pages; Commerce keeps no policy records and has no policy route.

The catalog accepts only its documented query keys. Continue pagination until no cursor remains, including pages whose filtered product list is empty. Media entries carry EmDash media IDs; the host resolves public image URLs.

Checkout rereads authoritative prices and availability. Never send a browser-computed price, tenant, provider choice, or order status as authority. See [site integration](/docs/developers/integrate) for the purchase flow.

For guest checkout, check both the HTTP response and EmDash's JSON `success` flag, then Commerce's `data.ok`. A successful `prepare` returns a **presentation object** at `data.capability`, not a token string. For example (illustrative values, not a usable credential):

<!-- guest-prepare-capability-example -->
```json
{
  "capabilityId": "example-capability",
  "capability": "example-capability.example-secret",
  "retention": "json-body",
  "header": "x-commerce-guest-capability"
}
```

Retain the token at `data.capability.capability` privately and send that string in the `x-commerce-guest-capability` header on `cart` and `start`. Do not send the presentation object or `capabilityId` as the header value, or put the token in a URL or log. Read `data.contactRequirements.requirePhoneNumber` when preparing the contact form. Preparation only issues a capability; it does not attest Payments readiness or create a payment session. On `start` and on a `cart` read (`{}`, which is also the payment status check), `data.checkout.pricing` exposes `merchandiseSubtotal`, `couponDiscount`, `netMerchandise`, `shipping`, `tax` (the sales tax Commerce worked out from the Tax plugin's rates, or `{ "currency": "USD", "minor": "0" }` when nothing was taxed), and `finalTotal` in integer USD minor units for deterministic checkout and single-use virtual card sizing.

Once the order is paid, `data.checkout.order.contact` carries the order's email, phone (when given) and `delivery` and `billing` addresses, as the shopper entered them at checkout, so the store's thank-you page can show them. Only a request with that cart's own capability, from the store's own origin, gets it; nothing before payment carries contact, and Payments never receives it. Treat it as personal data: draw it on the page, never cache, log or put it in a URL.

A cart read of a paid order also carries where the order is now, from Orders: `data.checkout.order.number` is the short order number when assigned (or `null` before numbering; omitted when Orders cannot answer), `data.checkout.order.test` is `true` for a test order and `false` for a live order (from the paid order itself, never inferred from current store settings), `data.checkout.order.status` is `processing` or `completed`, and `data.checkout.order.completed` is `{ at, carrier, tracking }` (carrier and tracking only when the owner recorded them) or `null`. Completed means the owner marked it shipped, not that it was delivered. Reopening an order clears its tracking, so the next read shows Processing with no tracking. The same cart-key rule applies, and the payment and receipt facts never change.

Agents and command-line tools read and complete orders through the private `orders` route with an EmDash API token of an Editor or Administrator (EmDash still requires the token's `admin` scope). Its `list` action lists oldest first, in order-number order, 50 a page; send `"order": "newest"` (the CLI's `--order newest`) for the Orders page's newest-first order instead, or `"order": "oldest"` to name the default. Pass the returned opaque `nextCursor` back as `cursor` (which the CLI uses by default for `--cursor` and `--all`) so paging stays stable when new orders arrive; `offset` remains supported when `cursor` is omitted. Each order carries `shipTo` and `billTo` as full addresses and `billToMatchesShipTo`, true when the two are the same. The `address` action is the Orders page's Correct address: it replaces `shipTo` on a Processing order at the order version it read, with the same checks as checkout and only to a country the store ships to, and never changes billing. Move a Completed order back to Processing first.

Agents and command-line tools manage products through the private `catalog` route (POST) with an EmDash API token that can edit content. Each request names one `op` and runs the same checks as the product page panels:

| `op` | Does |
| --- | --- |
| `list` | Lists products: id, name and SKU. |
| `get` | One product (`catalogItemId`) with its options, variants, prices, pictures and feed channels. With `entryId` instead, the product that page sells: the one its panel picked, else the one it last sold; `product: null` when it sells none. |
| `create` | Makes a Draft from `name` and `sku` for the product page `entryId`, which is required: make the page first. It is the panel's first Save: `fulfillment` (`physical`, the default, or `digital`), `regular`, `sale`, `stockStatus` and `weightOz` are saved in the same call when given (a digital product's weight is refused before anything is made), and the answer carries the price form (`price`, with `saved: false` and a message when the price was refused). A page that already sells a product is refused. Send a `commandId` so a retry finds the same product. |
| `prices`, `option`, `labels`, `sku`, `weight`, `identifiers`, `media`, `feeds` | Change prices and stock status, options and their labels, the SKU, weight, GTIN/MPN/Brand, pictures, and product feed eligibility. To archive a product, move its page to the trash through EmDash (`emdash content delete`); restoring the page brings it back as a Draft. |

Publishing the page still puts the product on sale, so an agent sells a product by making its page through EmDash, creating the product with the page's `entryId`, pricing it and publishing its page through EmDash. Commerce keeps the link, as it does for the panel, and the page has no product field to set. A store whose template predates this still reads the page's own **Commerce product** field (`commerce_item_id`) when it publishes; there, the agent also sets that field to the product's `catalogItemId`, or the store is updated first. Manage stock stays off, as in the panels. A refused write answers with the reason.

A write may carry `expected`: the first 12 hex digits of the SHA-256 of the product's `get` answer as JSON (for a variant, of its product, named as `productId`). Commerce then saves only while the product still reads that way, so an agent never overwrites a change it did not see.

The `dinkus-commerce` command-line tool wraps these as `products show`, `create`, `set-price`, `set-sale-price`, `set-stock-status`, `set-sku`, `set-weight`, `set-identifiers`, `save-media`, `set-feeds` and `add-option`. `products create` makes the Content > Products page too (found by slug, or made as a Draft from the name), then the product for it, priced with `--regular`, `--sale`, `--stock-status` and `--weight-oz` when given, so one command does it all. When Commerce refuses that price, the command still reports the Draft it made and exits with `price_refused`. Each change shows a preview with `--dry-run` and is sent only with the `--confirm` value it printed, which Commerce checks before it saves.

Select CLI configuration with `--profile <name>` or `DINKUS_COMMERCE_PROFILE`. A requested name must be explicitly defined in a config file's `profiles` object; inherited names do not count. A missing name or malformed selected profile stops with exit `2` before any HTTP request, rather than silently sending a change to the base site. Profile maps and matching entries must be JSON objects; an explicitly defined empty object still inherits that file's base metadata. Existing configuration precedence and restrictions on sending credentials to project-configured sites are unchanged. See the repository's [CLI specification](https://github.com/dinkuskit/commerce/blob/main/docs/CLI-SPEC.md#configuration-and-authentication) for paths and examples.

The CLI's `--timeout` covers each request through reading its response body. A timeout or dropped connection while receiving a response exits with code `3`, even after response headers arrive, and is not automatically retried. For a write, read the product or order before submitting again: an incomplete response does not prove nothing was saved.

Ctrl-C before a change request starts dispatch exits with code `4`. After a catalog or order change starts dispatch, Ctrl-C exits with code `3` and reports that the outcome is unknown, rather than claiming nothing was sent. Read back the product or order before resubmitting; starting a request is not proof that it reached the store or was saved.

## Billing addresses

Every checkout needs a billing address. The storefront asks for it with "Billing address same as delivery address" ticked by default and sends a full copy; a basket with only digital items asks for it directly. The billing address may be in any country, including when delivery is US only. It is kept with the order as the shopper gave it and cannot be changed after payment; **Correct address** on an order changes only the delivery address. Orders paid before billing addresses were recorded show **Not recorded**.

## US delivery addresses

A new checkout that ships a physical order to the United States needs a supported US state or the District of Columbia. Commerce accepts the two-letter abbreviation or the full name. The delivery ZIP must also be well-formed — five digits, or ZIP+4 — so Ship can rate and label the parcel; a malformed ZIP is refused before payment, and the cart stays editable. Destinations outside the United States that the merchant configured, saved addresses and checkouts already started are not affected.

## Order lookup

Shoppers find an order with its order number and the email used at checkout, like WooCommerce's Track your order. The store's own server page sends both to `orders/lookup` and shows that one order: its status, items, totals, delivery address and phone, and the carrier and tracking number once it has shipped. If nothing matches, the answer is "No order matches that order number and email" and never says which box was wrong. After 5 wrong tries for one email, or for one order number, that box is refused for an hour after its last try. Each try is counted before any order is read, so lookups sent all at once get no more than 5 reads; a right guess gives its try back.

Shopper sign-in and saved addresses are in DinkusKit Accounts, a separate plugin. Commerce has no shopper accounts.

## Abandoned carts

When a shopper gives their email at checkout and leaves without paying, Commerce notes the cart as left 10 hours later, like Shopify's abandoned checkout. Commerce sends no email itself: the **Store emails** plugin sends the abandoned cart email from the store's own sender, and its page holds the **Off / Shoppers who ticked the box / All customers** choice, which starts Off.

Commerce still owns everything the email points at:

- The unticked **Email me with news and offers** box at checkout. Commerce records the tick with the cart.
- The cart link `/cart/c/<id>?key=<secret>`. Commerce makes a fresh key to the same cart once, when the cart is left. It is never the shopper's own cookie key and never the payment page. It works only while the cart lasts (30 days from its last change); after that the link opens an empty cart.
- The stop list. The stop link (`&stop=1` on the same link) asks the shopper to confirm, and from then on that address's carts are never noted as left by this store. Commerce keeps only a hash of a stopped address.
- The last check before sending. At the moment a cart email would be sent, Commerce reads the cart again. An email is a cart email when it carries the store's cart stop link. A stopped address is refused with `CART_EMAIL_STOPPED`, and Store emails records that as not sent and does not try again. A cart that is paid, empty, expired, or gone is refused with `CART_EMAIL_FINISHED`. An email carrying more than 16 distinct store cart capability IDs, or capability IDs pointing to different carts, is also refused with `CART_EMAIL_FINISHED` once the stop list has been checked. That refusal is terminal from Commerce's side: Commerce signals that the reminder must not be sent or tried again, but Commerce does not control the sender's retry queue. Store emails 0.1.0 does not yet honor `CART_EMAIL_FINISHED`: it keeps the queued reminder and tries again later, so if the same cart is filled again a later try can still send the old reminder. That stays true until Store emails is updated to drop a reminder on this terminal refusal. If the stop list or the cart cannot be read, the send is refused with `CART_EMAIL_UNREAD` and nothing goes out; a later try can send it once the cart can be read and still holds unpaid items. A cart that still holds items and is not paid is sent. Order confirmations are not part of this check. The store's own code can ask first, with nobody signed in, by `POST checkout/cart-email` with `{ to, text, html? }`. Someone signed in is refused with `STORE_ONLY`. The answer is `{ send: true }`, or `{ send: false, terminal: true, code }` when Commerce's refusal is terminal and the caller must not send or try that reminder again. When the cart cannot be read the route fails with `CART_EMAIL_UNREAD` and status 503, which means do not send and ask again later. Commerce asks for EmDash's `hooks.email-events:register` permission when it is installed or upgraded.

A cart is noted as left only once the checkout ended unpaid, the cart still holds something, and the address has not stopped cart emails. A checkout still open is looked at again an hour later. Each cart is noted at most once, even after another unpaid checkout. Commerce hands the news to Store emails through the store's courier as `cart.left` (see [News for other plugins](#news-for-other-plugins)). Stripe and DinkusKit Payments are not involved, and Commerce does not ask for EmDash's `email:send` permission.

## Installed checkout and orders

The Registry build may reach exactly three hosts: `dinkuskit.com`, `payments.dinkuskit.com` and `ship.dinkuskit.com`, and installing it calls none of them: pressing **Connect** starts the connection at DinkusKit.com, and Payments and Ship are called only once the store is connected and its settings name them. It trades its own store key at DinkusKit.com for short-lived scoped passes and calls hosted Payments and Ship with them. The key never goes to Payments, Ship or a store page. A store that is not connected, or whose checkout settings are missing or turned off, keeps checkout unavailable. An explicit readiness flag from Payments other than the boolean `true` blocks creation of a new payment session. Historical payment lookups do not require current payment readiness.

Each item Commerce sends Payments carries the shopper's choices as the order page shows them, such as "Size: M", so Stripe's payment page shows them under the item name; items without options send none.

Commerce runs a background check every five minutes while it is switched on. It settles payments a shopper never returned from, refreshes the checkout settings, then brings Orders and Ship up to date. Returning to a paid checkout also settles its pending payment notices right away, while the five-minute check handles payments a shopper never returned from. If the site's scheduler fails or stalls when Commerce is switched on, the next request to Commerce registers the check instead, so the plugin does not need switching off and on.

Commerce keeps a payment notice from Payments until Orders has stored the paid order. If Orders cannot be reached, or refuses the order, the notice stays and the next background check tries again, so a paid order is not lost when Orders is briefly unavailable. A browser return cannot establish payment success. Use the [test-order checks](/docs/store-owners/test-order) and confirm the order in Commerce's Orders screen.

A shopper can finish paying after their checkout ended unpaid, for example when a Stripe payment page was left open past its time. When Payments confirms that payment, Commerce makes the order anyway, with the same items and total, and the order page shows **Paid after checkout ended**. Check you can still fill it, or refund it by hand. WooCommerce does the same: a late payment moves a cancelled unpaid order to Processing. The shopper's status check is not proof of payment. Once Commerce records the paid order, the next cart response that sees it shows its receipt, not a link to pay a newer retry. If the order is still unpaid and the shopper starts a new retry in another tab, the cart uses that retry's payment link instead of the expired one.

## Add-ons door

Coupons and sales tax are their own plugins, and EmDash plugins cannot call each other. So the store's own code asks each add-on first and then starts checkout through one private Commerce route, `checkout/addons/start`, with their answers. Like the courier's route, it refuses anyone signed in, the Administrator included, so only the store itself can use it. A shopper or agent starting checkout through the public `checkout/guest/start` cannot send add-on answers, and discount codes are typed on the store's own checkout page.

The door takes what `checkout/guest/start` takes, including the optional `reviewToken`, the same cart capability and origin, and `addons`: at most 4 answers, one per add-on. Each answer names the add-on (`from`, its plugin id, at most 64 characters), an optional reference of its own (`ref`, at most 200), the codes the shopper typed (`codes`, at most 6, each at most 64), `ship: "free"` when it waives shipping, and, for every checkout line in Commerce's order, the item, unit price and quantity it saw and the amount it takes off, in whole cents (`lines: [{ item, price, qty, off }]`, at most $10,000,000 a line). These names, references, codes and items are printable ASCII only, and the `from`, `ref` and codes of all answers together are at most 1,500 characters as written in JSON (`[[from, ref, codes], …]`, punctuation included), so the order's `order.paid` news always fits the courier. Commerce does the totals itself:

The door checks `reviewToken` before add-on pricing and before replaying an active unpaid attempt. `POST checkout/guest/cart` returns `reviewToken` for a live cart, and the store can also mint it with `await computeReviewedCartToken(...)` from `@dinkuskit/commerce/features/checkout`, from the saved cart version, its lines, the quoted USD unit minor prices the shopper reviewed, and — when the cart contains physical items and shipping pricing is configured — the store's active shipping configuration (`configurationId`, `revision`, `mode`, `amount`, and `freeOver`). Digital-only carts do not read or hash the shipping configuration. `REVIEW_TOKEN_PATTERN` (`/^review:[0-9a-f]{64}:\d+$/u`), exported with that helper, is `review:` plus 64 lowercase SHA-256 hex digits, a colon and the line count. Omitting the token keeps a storefront that does not send one working. A mismatch — including a shipping fee or policy change between review and checkout start — is HTTP `409` `REVIEWED_CART_MISMATCH`, with the message "Your cart changed. Review your cart and try checkout again." No new attempt is frozen, an active attempt is left intact, no payment redirect is returned, and Payments is not contacted. Read the cart again, review the lines, prices and shipping now on it, use the fresh token and start again. A malformed token is `400 INVALID_CART` before freeze.

- An item, price or quantity the add-on did not see means the catalog or the cart changed since the store asked, and the door answers `CONTENTION`, so the store asks again.
- The amounts off on a line, from all answers together, can never take it below $0. Anything else malformed leaves checkout unavailable, and nothing is frozen.
- The discount is per line, as Payments charges it, and the subtotal minus the discount decides free shipping over the owner's amount. An answer with `ship: "free"` makes shipping free.
- While a checkout's payment is open, its add-ons and codes are frozen with its cart: asking with other codes, or none, is refused with `CHECKOUT_FROZEN`.
- The order keeps each add-on's `from`, `ref` and `codes`. The Orders page shows the codes shoppers typed on the discount line; Tax's code is its note on the Sales tax row instead.

Sales tax comes through the same door. The Tax plugin picks the rates and Commerce does the math, after discounts:

- A tax answer adds `to`, the address it priced, and a rate for shipping (`shipRate`) and for every line (`lines[].rate`), each in millionths: `"97500"` is 9.75%, and a rate is under 100%. Anything else, or a rate on an answer without `to`, leaves checkout unavailable.
- `to` is the delivery address, or the billing address when nothing ships, as Commerce keeps it: street line 1, line 2, city, state, ZIP and country, one to a line. An answer for any other address answers `CONTENTION`, so the store asks Tax again.
- Each line's tax is its amount after discounts times its rate, rounded to the cent once, halves up. Shipping's tax is the shipping charge times its rate, rounded the same way. The order's tax is those added up, and it goes on the total.
- The pricing then records `tax` for the order and for each line, Payments charges it as one **Sales tax** line, and the Orders page, the thank-you page, the order lookup and `order.paid` show it. A checkout without a tax answer records no tax at all. On the Orders page, the Sales tax row also shows Tax's note, kept with the order as its code, with each dash as a space: "by ZIP, check address" when the address matched only its ZIP, or "rate typed by owner". Tax's code never joins the Discount row's codes. An order taxed at $0 still shows the row.
- The order keeps Tax's `from`, `ref` and, when there is a note, its one code. The districts, the rates and the match level stay in Tax's own records, under that `ref`.

## Completing and correcting an order

Open **Orders**, then **Inspect #N**. The list shows the newest order first, by
when Orders kept it, 25 orders a page, and reads only the page it shows, so a
store with any number of orders can open it. Orders kept before Commerce
recorded that time (before 22 November 2026) list first. The private Orders API
lists oldest first by default, so in order-number order, 50 a page; a caller can
ask for this same newest-first order with `"order": "newest"`, legacy orders
first included, and continue with the returned opaque `nextCursor` as `cursor`
so concurrent new orders do not shift pages.

Addresses read as parcel lines and long IDs, contact details and item choices wrap rather than being cut off. **Create shipping label** (when the store has Ship) or **Complete order** sits on the ready-to-ship line under the addresses. New orders are **Processing**;
**Completed** means shipped, not delivered. Test orders stay in the normal list
and are marked **TEST**; do not use them for real fulfillment or postage.

- Before shipment, use **Correct address** on a Processing order that has a
  delivery address. The corrected country must be one of the store's shipping
  destinations. This changes where the order goes, not its frozen checkout or
  billing address.
- With Ship, each physical item's variant choices (such as Size: M) go with the
  order, so two sizes of one product show apart when you pack there. For lines
  with a saved variant choice, later catalog edits do not change whether the
  paid item goes in the box. Ship still gets the current catalog weight, when set.
  Orders Ship already has are not resent until the order changes.
- Without Ship, use **Complete order** to record shipment by hand. Carrier and
  tracking number are optional, at most 64 characters each. Commerce records the
  completion time and shows the order as Completed; this does not buy a label.
  Commerce sends no email itself: with the Store emails plugin installed, the
  shopper gets its shipping confirmation, with the carrier and tracking number.
  Shoppers can also see the status, carrier and tracking number on the order
  lookup page when the storefront provides it.
- A Completed order's address is locked. To correct a mistake, choose **Move back
  to Processing** and confirm. This clears the completion time, carrier and
  tracking number, but keeps any corrected delivery address. It does not cancel
  a shipping label. Correct the order and complete it again as appropriate.

If an order changed after you opened its form, the stale save changes nothing.
Open the order again and check its current details before retrying.

## News for other plugins

EmDash plugins cannot call each other, so Commerce hands news to the store's other plugins through the store's courier, which reads Commerce's private `courier/outbox` route about once a minute with nobody signed in. Commerce refuses anyone who is signed in, the Administrator included. The news never leaves the store. An item is news once it is a minute old, and each topic is read oldest first from the reader's bookmark. Test orders are news like live orders, marked `test`.

| Topic | When | Who reads it | Item id |
| --- | --- | --- | --- |
| `order.paid` | Commerce stored a paid order | Store emails, for the order confirmation | `<order id>:paid` |
| `order.shipped` | An order was marked Completed, by **Complete order** or by a Ship label | Reviews, and Store emails for the shipping confirmation | `<order id>:shipped` |
| `cart.left` | A cart was noted as left (see [Abandoned carts](#abandoned-carts)) | Store emails, for the abandoned cart email | `<cart id>:left` |

- `order.paid` carries the order number, the checkout email, the name and delivery address, each item's name, chosen options (such as "Size: M"), quantity and price, the subtotal, discount, shipping and total, and `addons`: each add-on whose answer priced the order, with its reference and the codes the shopper used, so the Coupons plugin can count each use. It also carries `attributes`: the cart's attributes as checkout start froze them, or `null` when the cart had none. A plugin that credits an account or grants access reads them here, once the order is stored as paid, and uses the item id to do it only once. An order paid before the version of Commerce that added it is not news, so upgrading sends no confirmations for old orders.
- `order.shipped` carries the order number, the time it was marked Completed, the checkout email, the name on the delivery address (or the billing address), the carrier and tracking number when the owner gave them, and each product's catalog ID, name and quantity. Moving an order back to Processing and completing it again sends the same id again, which a receiving plugin already has. An order Completed before the version of Commerce that added this is not news.
- `cart.left` carries the checkout email, whether the shopper ticked the box, the cart link and its stop link, and the items when the cart still holds what went to checkout. All of these come from the checkout the cart was noted for. A later checkout of the same cart under another email changes neither the address in the news nor the address its stop link stops.
- An item of any topic lists at most 50 items, and drops items from the end while the whole item is over 7,500 bytes, so it stays under the courier's 8 KB; `moreLines` counts the ones left out.

## Package for host apps

EmDash sites install Commerce only as the Registry build: from the Registry, or from the npm package's `@dinkuskit/commerce/sandbox` entry with its `@dinkuskit/commerce/descriptor`. The package root, `@dinkuskit/commerce`, is a library for host apps such as storefronts and feed builders: it exports Commerce's catalog, checkout, orders, feeds, structured data, store settings, storefront availability, inventory and fixed-bundle functions and types (shopper accounts live in the DinkusKit Accounts plugin), and the `@dinkuskit/commerce/features/*` entries export the same libraries one feature at a time. It is not an EmDash plugin: the native entry earlier packages carried (`createPlugin`, its default export, and `dinkusCommerce`) is removed, so a site that mounted it installs the Registry build instead. Its camelCase storage is not migrated.

### Volume pricing and repeat orders for host apps

The native checkout library exports `resolveVolumePrice` and `buildReorderCart`. These functions have no Registry settings or routes. On the trusted server, set `pricing.volumePricing` to a map keyed by sellable catalog item ID. Each entry has a `minimumUnitPrice` and `tiers` of `{ minQuantity, unitPrice }`. Use USD amounts with integer cents as strings. Quantities count the item's units. For an item sold by the gram, use 5, 25, 100, 500 and 1000 for breaks up to one kilogram.

`resolveVolumePrice(livePrice, quantity, schedule)` uses the highest qualifying break for every unit and keeps a lower catalog sale price. Breaks must have distinct positive whole quantities and prices that stay flat or decrease. A catalog or tier price below the floor fails validation. Checkout rejects combined discounts that take a line below its floor times its quantity, before tax or shipping. It checks the reviewed price again when starting a new attempt.

After authorizing access to the previous order, call `await buildReorderCart(execution, orderOrLines, cartVersion)` with the same catalog, availability and pricing as checkout. Use the cart's current version, or `null` for a new cart. Review `diffs` in prior line order. Each has the previous and current unit price before add-ons, `priceChanged` (null when no price is available), `outOfStock` and the live status. Duplicate items qualify together. Allowed backorders stay in the cart. Missing and unavailable items drop out. Pass only `cart` to the cart replacement operation, which replaces all existing lines. A null cart means nothing can be reordered. The preview reserves no stock and starts no payment.

## Next steps

Start with [your first product](/docs/store-owners/first-product), or build the host in [Integrate DinkusKit into a site](/docs/developers/integrate).

## Sources and verification limits

This article lives in the Commerce repository, is reviewed with the code it describes, and was published from the `v{{version}}` tag. Each stable release's beta passes the live test journeys on the beta store before release. No provider transaction is run for this article.

- [Release notes](https://github.com/dinkuskit/commerce/releases/tag/v{{version}}) and [changelog](https://github.com/dinkuskit/commerce/blob/v{{version}}/CHANGELOG.md)
- [Plugin manifest](https://github.com/dinkuskit/commerce/blob/v{{version}}/emdash-plugin.jsonc)
- [Registry routes and background check](https://github.com/dinkuskit/commerce/blob/v{{version}}/src/plugin.ts)
- [One product screen](https://github.com/dinkuskit/commerce/blob/v{{version}}/docs/implementation/one-product-screen.md)
- [Connect to DinkusKit](https://github.com/dinkuskit/commerce/blob/v{{version}}/src/features/checkout/registry-connect.ts)
- [Order lookup](https://github.com/dinkuskit/commerce/blob/v{{version}}/src/features/orders/lookup.ts)
- [Product variant model](https://github.com/dinkuskit/commerce/blob/v{{version}}/docs/contracts/product-variant-model.md)
- [Public catalog projection](https://github.com/dinkuskit/commerce/blob/v{{version}}/src/features/catalog/public.ts)
- [Price rules](https://github.com/dinkuskit/commerce/blob/v{{version}}/src/features/catalog/price.ts)
