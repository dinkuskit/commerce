# Commerce handoffs

Commerce is three areas: **Catalog** (products, prices, whether an item can be
sold), **Checkout** (cart, totals, payment handoff) and **Orders** (paid orders,
packing, shipping). Payments, Inventory and Ship are outside the plugin; Coupons is its own plugin in the store, whose answer reaches Checkout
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
  `live` only when the store was bound to a live payment account then
  ([host seam](host-seam.md)); `test`, or no `mode` on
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
  (carrier and tracking optional, at most 64 characters each). Completing a
  Processing order whose payment is stopped (`refunded`, `voided`, or
  `dispute*`) is refused with `"stopped"` (evaluated before version and input
  validation) and writes nothing. The owner can move a Completed order back to
  Processing, which removes `completed`; cancelling a Ship label never does that
  on its own. Reopening a Completed order is likewise refused with `"stopped"`
  when its payment would be stopped once uncompleted. Both saved transitions are
  owner changes and raise the revision. A Completed order's delivery address is
  locked; delivery correction (`correctDelivery`) remains allowed on stopped
  Processing orders without restoring `shipKey` or emitting fulfillment events.
- **The order's money:** with the record, and again after every later payment
  operation, Checkout sends what the money adds up to (`OrderFinance`): `state`,
  `captured`, `refunded`, `lost`, the `review` codes of every checkout of that
  cart, and `seq`, the number of operations recorded, which only grows. Orders
  keeps it beside the copy as `finance` and never replaces a newer one with an
  older. It bumps the order `revision` by `+1` atomically if and only if
  `stopped` eligibility changes (`stopped(next) !== stopped(base)` on a
  Processing order, so entering `refunded`/`voided`/`dispute*` or recovering from
  a dispute to `paid`/`partially_refunded` invalidates stale forms and labels,
  while `paid` -> `partially_refunded`, `stopped` -> `stopped`, duplicate
  events, and post-completion reversals do not).
- **Private `orders` route eligibility:** `list` and `show` keep two-value
  `status` (`"processing" | "completed"`) and expose `version` (the order
  `revision`), `completed`, and `finance` (`OrderFinance | null`) so agents can
  inspect payment eligibility alongside fulfillment state. `complete` and
  `reopen` return `{ result: "stopped", order }` on stopped refusal.
- **Delivery:** Checkout hands the record over when it records the payment and
  again on every later check of that paid checkout, so a failed hand-off is retried and never changes the shopper's
  outcome. The background check retries each minute what a stopped payment event, or a stopped start of an order with
  nothing to pay, left ([host seam](host-seam.md)). Orders paid before this handoff, and any missed one, come over when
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
- **Ship** (`src/features/orders/fulfillment.ts`): Commerce calls nobody. Each
  minute the store's own code moves orders and labels between Commerce's private
  `fulfillment` route and Ship's own plugin, which alone talks to hosted Ship:

  ```text
  Commerce  fulfillment { op: "pending" }                -> { orders }  at most 8, longest waiting first
  Ship      sync { orders }                              -> { taken, labels, … }
  Commerce  fulfillment { op: "settle", labels, taken }  -> { done }    label event ids Ship may forget
  Ship      sync { done }
  ```

  The route takes POST only and refuses anyone signed in (`STORE_ONLY`).

  Each order is one `dinkuskit.commerce.ship-order/v1` record: the order id,
  short number, `version`, status, whether it is a test order, the current
  delivery address (the owner's correction, else the paid-order copy's), the
  completion once Completed, and the lines that go in the box (catalog item id,
  name, quantity, the price paid for one, `fulfillment: "physical"`, the options
  as the order page shows them, and today's shipping weight in ounces,
  `weightOz`, when set). `email` is always `null`: Store emails sends the one
  shipping email, from `order.shipped`. A matching paid variant snapshot decides
  whether a line is physical; lines without one use the catalog's fulfillment.
  Digital items, order totals, the shipping charge, payment details, emails and
  phone numbers are never sent. Text people typed goes as one line: each run of
  whitespace or control characters becomes one space, and a field with nothing
  left is left out. The order keeps what was typed.

  **Which orders wait.** Orders keeps an indexed `shipKey` on each order while
  Ship has not taken its current version, so reading the line costs the same
  however many orders the store has. An order joins when it is stored with a
  delivery address, and again with every new version: an address fix, Complete
  order, Move back to Processing, or a label completing it. Ship is told of a
  completed order too, because until it is it still offers a label for it.
  Orders kept by an earlier release join a few at a time. A Processing order
  whose money went back in full, or is disputed, leaves the line, and joins again
  if the dispute is won. Ship is not told about an order it already has: check
  the Orders page before buying its label.

  **Settling.**
  - `labels: [{ eventId, orderId, version, carrier, tracking }]`: a label
    completes its order, with Ship's carrier and tracking number, only while the
    order is Processing at exactly that version, in one conditional write that
    also gives the courier's `order.shipped` news. A repeat changes nothing.
  - `taken: [{ orderId, version }]`: that version stops waiting. An order that
    changed meanwhile keeps waiting.
  - `done` names every label Commerce has decided on, including one for an older
    version, a Completed order, a stopped order (`"stopped"` or `"outdated"`), or
    an order it does not have: those complete nothing, and Ship would otherwise
    offer them for ever. A label left out was not decided (the order was
    invalid, busy, or the call was full at 12 orders); send it again.

  Cancelling a label never moves an order back. Ship buys no postage for a test
  order.
- **Under a split:** unchanged. Inventory and Ship are already outside Commerce,
  and the store's own code carries the message to Ship's plugin.
