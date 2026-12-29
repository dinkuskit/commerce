---
"@dinkuskit/commerce": patch
---

Omit `tax` from `publicPricing` in guest checkout and confirmation receipt projections when the checkout snapshot has no `tax`, while preserving explicit `p.tax` objects (including explicit `$0.00` taxed snapshots).
