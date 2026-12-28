---
"@dinkuskit/commerce": minor
---

Add dedicated `order.tracking_updated` courier outbox topic, material-change tracking normalization, reopen rollback, lazy pre-upgrade backfill, manual re-completion notification toggle (capped at 5 updates per order), and optional `notifyCustomer` boolean on the private `orders` completion API while keeping `order.shipped` unchanged.
