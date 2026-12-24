---
"@dinkuskit/commerce": patch
---

A large cart now works on stores that run Commerce as a sandboxed plugin. Every product, price and availability was looked up on its own, so a cart of about 13 variants or 25 simple products went past the 30 calls EmDash allows one request and could not be saved, and checkout could fail on smaller carts than that. They are now read in batches: a cart of 100 lines takes no more calls than a cart of one, with the same prices, availability and refusals.
