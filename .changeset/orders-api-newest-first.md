---
"@dinkuskit/commerce": minor
---

Callers of the private `orders` route can ask for newest orders first and page with Shopify-style opaque keyset cursors (commerce#268). `list` accepts an optional `order` (`"oldest"` by default, or `"newest"` for the Orders page's newest-first chronology, legacy orders without `paidKey` included) and returns an opaque, direction-bound `nextCursor` whenever more orders remain; passing `cursor` seeks straight past the last order on the previous page so concurrent new orders never duplicate or skip rows (while `offset` stays supported when `cursor` is omitted; combining `cursor` and `offset`, or sending a malformed or wrong-direction cursor, is refused). The CLI gains `orders list --order <newest|oldest>`, follows `nextCursor` by default for `--cursor` and `--all` (falling back to numeric `next` on older stores), preserves both `--status` and `--order` in the human next-page hint, and exits 2 on invalid or mismatched cursors.
