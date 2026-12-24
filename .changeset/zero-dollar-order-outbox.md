---
"@dinkuskit/commerce": patch
---

An order with nothing to pay now enters the checkout outbox in the same write that makes it, as a paid order does, so the background check hands it to Orders when the first try is cut short. Before, such an order could stay missing from the Orders page until the shopper came back or the owner pressed Bring in missing orders.
