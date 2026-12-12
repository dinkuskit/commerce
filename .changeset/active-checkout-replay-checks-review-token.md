---
"@dinkuskit/commerce": patch
---

Validate `reviewToken` before replaying an active unpaid checkout attempt so a stale tab with an outdated cart fingerprint receives `409 REVIEWED_CART_MISMATCH` instead of being redirected to another tab's updated payment session.
