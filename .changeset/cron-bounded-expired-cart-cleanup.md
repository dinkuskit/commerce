---
"@dinkuskit/commerce": patch
---

Bound expired-cart and expired-key cleanup in the five-minute checkout background check (`EXPIRED_CART_CLEANUP_LIMIT = 3`, at most 14 storage calls per tick instead of up to 402) and run `reconcileWakes` and `remindCarts` before `clearExpiredCarts` so paid-order settlement runs first and an expired-cart backlog drains across ticks without starving wake reconciliation.
