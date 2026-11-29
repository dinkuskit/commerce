---
"@dinkuskit/commerce": patch
---

A cart reminder that was already queued is no longer sent once the cart is paid or empty. Commerce checks again at the moment of sending: a paid, empty, expired, or missing cart is refused with `CART_EMAIL_FINISHED` and must not be tried again. If the cart cannot be read, the send is refused with `CART_EMAIL_UNREAD` and nothing goes out; it can be tried again later. A cart that still has items and is unpaid is still sent, a shopper who stopped cart emails is still refused with `CART_EMAIL_STOPPED`, and order confirmations are unchanged. The store's own code can ask the same question at `POST checkout/cart-email`.
