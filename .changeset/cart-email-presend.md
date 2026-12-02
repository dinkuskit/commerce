---
"@dinkuskit/commerce": patch
---

Commerce checks a queued cart reminder again at the moment of sending: a paid, empty, expired, or missing cart is refused with `CART_EMAIL_FINISHED`. That refusal is terminal from Commerce's side, signaling that the sender must not send or retry the reminder, but Store emails 0.1.0 does not yet honor it: it keeps the queued reminder and retries it, so the old reminder can still be sent if the cart is filled again, until Store emails is updated to drop a reminder on this terminal refusal. If the cart cannot be read, the send is refused with `CART_EMAIL_UNREAD` and nothing goes out; it can be tried again later. A cart that still has items and is unpaid is still sent, a shopper who stopped cart emails is still refused with `CART_EMAIL_STOPPED`, and order confirmations are unchanged. The store's own code can ask the same question at `POST checkout/cart-email`, where a terminal refusal answers `{ send: false, terminal: true, code }`.
