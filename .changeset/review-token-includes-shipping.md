---
"@dinkuskit/commerce": patch
---

Include the store's active shipping configuration (`configurationId`, `revision`, `mode`, `amount`, and `freeOver`) in `computeReviewedCartToken` and return `reviewToken` from `cartGuestCheckout` for live carts. If shipping pricing changes between cart review and checkout start on a physical cart, `startGuestCheckout` fails closed with HTTP `409 REVIEWED_CART_MISMATCH` before contacting Payments, while digital-only carts continue skipping shipping configuration reads and never fail on physical shipping changes.
