---
"@dinkuskit/commerce": patch
---

A new physical US checkout now rejects a malformed delivery ZIP before payment, with the same delivery-address error as the region check. Five digits, ZIP+4, or nine contiguous digits are accepted; anything else (such as a four-digit ZIP) is refused while the cart is still editable, since Ship cannot rate the parcel otherwise. Billing, non-US delivery, digital-only and already-started checkouts are unchanged.
