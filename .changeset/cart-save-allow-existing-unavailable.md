---
"@dinkuskit/commerce": patch
---

Allow guest cart saves (`POST /checkout/guest/cart`) to keep or decrease existing unavailable lines while still validating newly added or quantity-increased lines, requiring full-cart quotes for `liveEstimateTotal`/`reviewToken`, and enforcing full-cart sellability on `checkout/guest/start`.
