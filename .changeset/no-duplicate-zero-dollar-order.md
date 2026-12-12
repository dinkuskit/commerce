---
"@dinkuskit/commerce": patch
---

Prevent a cart or checkout status check from turning a pending $0 retry into a duplicate second order when an earlier paid attempt on the same cart revives via a late payment wake. Commerce now releases the superseded $0 retry (and any stock hold it reserved) and keeps the canonical paid order as the shopper's receipt.
