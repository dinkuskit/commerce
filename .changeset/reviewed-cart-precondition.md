---
"@dinkuskit/commerce": minor
---

Guest checkout start now accepts an optional `reviewToken`, the fingerprint of the cart the shopper reviewed. When a token is supplied, checkout recomputes it from the saved cart version, lines, and quoted unit prices while freezing the attempt, and refuses with the new `REVIEWED_CART_MISMATCH` error (409, "Your cart changed. Review your cart and try checkout again.") when the cart no longer matches the reviewed one. Omitting the token keeps existing storefronts working, and a malformed token is refused as an invalid cart. The checkout kernel also exports `computeReviewedCartToken`, `REVIEW_TOKEN_PATTERN`, and the `ReviewedCartLine` type so storefronts can mint the token for the reviewed cart.
