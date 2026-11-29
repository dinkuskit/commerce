# Commerce handoffs

Commerce is three areas: **Catalog** (products, prices, whether an item can be
sold), **Checkout** (cart, totals, payment handoff) and **Orders** (paid orders,
packing, shipping). Payments and Inventory are hosted services outside the
plugin; Coupons is its own plugin in the store, whose answer reaches Checkout
through the add-ons door. This document names the three messages that cross between
the areas, so each area can change on its own and the same messages survive
however Commerce is packaged later.

## Why the messages come first

Commerce's Registry backend has to fit EmDash's per-file limit. Two later
directions are open, and they differ only in how the areas talk:

| Packaging | How a handoff travels |
| --- | --- |
| One Registry plugin (today, or a raised size limit) | a plain function call inside the plugin |
| Separate Registry plugins | the same message posted across plugins (for example a content entry another plugin's save hook answers), or a future upstream plugin-to-plugin channel |

The message shape, its validation and the rule for repeats are the same in
every row. Only the transport changes, so code written against these messages
carries over whichever way Commerce goes.

## The rule each area follows

- An area reads and writes only its own storage. The feature audit
  (`npm run audit:features`, `scripts/check-features.mjs`) fails when a file
  names another feature's Registry storage collection or imports another
  feature's private files instead of its `index.ts`.
- The composition roots (`src/plugin.ts`, `src/index.ts`) and the admin shell
  (`src/admin/`) wire areas together. Under a split each admin page moves with
  its area and each plugin gets its own small shell.
- Message types live in `src/handoffs/`, which every area may import. Both
  sides validate what they receive.

## 1. Catalog to Checkout: the basket quote

Checkout asks once per basket; Catalog answers.

- **Request:** the cart's catalog item ids, in cart order.
- **Reply** (`CatalogQuote`, `src/handoffs/catalog-quote.ts`): for each item
  its name, the price the customer pays now, its option choices when it is one
  choice of a product with options, and, when Inventory tracks it, the
  Inventory SKU and whether backorders are allowed. When any item is tracked,
  the reply also carries the store's Inventory binding. If an item cannot be
  sold the reply is a refusal with the first reason: `unavailable`,
  `unpriced`, `inventory-setup` or `inventory-unavailable`.
- **Where:** `quoteCatalogBasket` in `dinkus.storefront-availability`, which
  owns the sellable-or-not answer. Checkout freezes the reply into its attempt
  and never reads catalog storage for pricing again.
- **Under a split:** a same-moment request and reply. Checkout waits for the
  answer before it freezes the basket.
- **Known crossing still open:** Checkout's runtime binds the Catalog-side
  storage collections that answer the quote (`src/features/checkout/runtime.ts`,
  listed in the audit's `KNOWN_STORAGE_CROSSINGS`). A split moves that binding
  into the Catalog plugin; the audit list may only shrink.

## 2. Checkout to Orders: the paid order

Checkout sends one record when it records an order as paid. Locked as
GrillTrack decision `commerce-paid-order-handoff-001`.

- **Message** (`PaidOrder`, schema `dinkuskit.commerce.paid-order/v1`,
  `src/handoffs/paid-order.ts`): order id, receipt id, checkout attempt id,
  provider payment id when a provider took the payment, when Checkout recorded
  the payment (absent on orders paid before this field existed), the frozen
  lines (catalog item id, quantity, name, unit price), the order total, the
  frozen pricing snapshot when present, option choices, Inventory ticket ids
  when reserve returned them, and the frozen shopper contact. For a basket
  with a physical item the contact carries the delivery address
  (`contactSnapshot.contact.delivery`, commerce#33); digital-only orders and
  orders paid before addresses were collected have none. `mode` (GrillTrack
  `commerce-payment-mode-001`) is the mode the checkout started in, and it is
  `live` only when the store's checkout setting and Payments' binding were
  both live then and when the payment was looked up; `test`, or no `mode` on
  orders paid before it was recorded, is a test order: no money moved, Orders
  shows it as TEST and Ship must not buy postage for it. `addons` names each
  add-on whose answer priced the order (`from`, its `ref`, and the `codes` the
  shopper used, or for Tax its one Orders note code; GrillTrack `commerce-addons-door-20261124`); orders priced by
  no add-on have none.
- **Receiving:** Orders first checks the whole record; a contact snapshot
  must be exactly what Checkout freezes, judged by Checkout-contact's own
  rules (`isCheckoutContactSnapshot`), so nothing Checkout would refuse is
  kept. Orders then keeps it under the order id as its own copy
  (`orders` collection, record `{ paidOrder }`). A repeat with the same
  contents is a no-op (`duplicate`); different contents are refused and the
  first copy is kept (`conflict`). Later order facts (packed, shipped,
  refunded, notes) belong to Orders beside the copy, never back in Checkout.
- **Order identity** (GrillTrack `commerce-order-identity-001`): the order id
  is permanent. Beside the copy Orders keeps a short `number` for people
  (from 1001, taken from the `order_numbers` counter when the copy is first
  kept; never reused, may skip; older copies are numbered oldest paid first
  when the Orders page opens) and a `revision` that starts at 1 and goes up on
  every owner change. An owner's corrected `delivery` address also sits beside
  the copy, checked like a checkout address against the store's shipping
  countries; the frozen contact snapshot never changes. Handoffs use the
  corrected address when there is one and name the revision they used.
- **Order status** (GrillTrack `commerce-order-status-001`): an order is
  Processing until it ships, then Completed. Completed means a label was bought
  or the owner pressed Complete order; it never means delivered. Completing by
  hand records `completed: { at, carrier?, tracking? }` beside the copy
  (carrier and tracking optional, at most 64 characters each). The owner can
  move it back to Processing, which removes `completed`; cancelling a Ship
  label never does that on its own. Both are owner changes and raise the
  revision. A Completed order's delivery address is locked.
- **Delivery:** Checkout hands the record over when it records the payment and
  again on every later check of that paid checkout (status checks and payment
  wakes), so a failed hand-off is retried and never changes the shopper's
  outcome. Orders paid before this handoff, and any missed one, come over when
  the Orders page opens with no copies and from its Bring in missing orders
  button, which asks Checkout for every paid order (`listPaidOrders`).
- **Under a split:** Checkout posts the same record; Orders' receiver applies
  the same repeat rule. Bring in missing orders becomes a request Checkout
  answers by re-posting.

## 3. Orders to Inventory and Ship: pack and ship this

Orders asks Inventory to pack an order's held stock, and sends Ship each
order so it can be labeled.

- **Pack** (in place today, `src/features/orders/pack.ts`): Orders builds
  Inventory's `stock.pack` (one ticket) or `stock.pack_all` (every ticket)
  command from the ticket ids on its paid-order copy, with a command id that
  is a digest of the command so a retry replays Inventory's stored answer. No
  order number is sent. Only Inventory's confirmation of that exact command
  counts as packed; Orders records nothing itself.
- **Ship** (GrillTrack `commerce-ship-sync-001`, `src/features/orders/ship.ts`,
  [details](../implementation/registry-ship-sync.md)): Orders sends Ship's
  hosted service one `dinkuskit.commerce.ship-order/v1` record per order
  version: the order id, short number, version, status, whether it is a test
  order, the current delivery address (the owner's correction, else the
  paid-order copy's), the shopper's email, the completion once Completed, the
  store's name for Ship's emails (`storeName`, EmDash's Site title, left out
  when empty), and the lines that go in the box (catalog item id, name,
  quantity, the price the shopper paid for one, `unitPrice`, the options the
  shopper chose as the order page shows them, `options` such as `Size: M`,
  when the line has any (GrillTrack `commerce-ship-line-options-20261113`), and
  each product's current shipping weight in ounces, `weightOz`, when set). A
  line with a frozen variant selection for that catalog item id is physical or
  digital as that snapshot says, so a catalog fulfillment edit after payment
  does not change the box; a line without one still follows the catalog.
  Digital items, order totals, the shipping charge, payment details and phone
  numbers are never sent. Text people typed (the address, item names, carrier and
  tracking number, and the store's name) goes as one line, as Ship requires:
  each run of whitespace or control characters, line breaks and the Unicode
  line and paragraph separators included, becomes one space and the ends are
  trimmed, and an address field, carrier or tracking number with nothing left
  is left out. The order keeps what was typed.
  Each new version goes to Ship: when the order arrives, and after an address
  fix, Complete order or Move back to Processing. Ship labels only the latest
  version and buys no postage for a test order. Ship reports each label it
  bought as `{ eventId, orderId, version, carrier, tracking }`; Orders asks for
  them on its background check and when the Orders page opens, acknowledges
  each one, and completes the order with Ship's carrier and tracking number
  when it is still Processing at that version. Cancelling a label never moves
  an order back. Each Processing order with an address links to Ship's label
  page for it, `<ship origin>/stores/<siteId>/orders/<orderId>` (each part
  URL-encoded), where the owner signs in with DinkusKit.com; the link carries
  no pass (GrillTrack `commerce-ship-label-link-001`). Ship emails the
  shopper under the store's name when an order becomes Completed; Commerce
  sends no email. Ship is
  its own plugin and service, so this message is the same in every packaging.
- **Under a split:** unchanged. Inventory and Ship are already outside
  Commerce, so this handoff is HTTP to a hosted service in every direction.
