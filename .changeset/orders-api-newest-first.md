---
"@dinkuskit/commerce": minor
---

Callers of the private `orders` route can ask for newest orders first (commerce#268). `list` accepts an optional `order`: omitted or `"oldest"` keeps the existing oldest-first, order-number order exactly; `"newest"` returns the Orders page's own newest-first order (newest kept first, orders kept before that time was recorded first, ties by order id), with the same status filter, 50-a-page offset paging, `total` and `next`. Any other `order` is refused like a bad `status`. The CLI gains `orders list --order <newest|oldest>`, sent on every page and repeated in the next-page hint; an invalid value exits 2 with `invalid_order` and sends nothing.
