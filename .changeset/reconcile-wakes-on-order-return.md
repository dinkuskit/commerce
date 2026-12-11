---
"@dinkuskit/commerce": patch
---

Reconcile pending payment wakes immediately on a paid checkout return and when opening Store > Orders, instead of waiting up to five minutes for the background check. The five-minute cron remains the fallback, and wake errors never block checkout or Orders.
