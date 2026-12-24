---
"@dinkuskit/commerce": minor
---

Include `catalogItemId`, resolved `productId`, and `sku` (batch-loaded from `catalog_items`, or `null` when absent) on `order.paid` courier outbox lines, and export typed courier outbox payload interfaces from the package root.
