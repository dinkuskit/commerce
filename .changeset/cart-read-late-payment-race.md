---
"@dinkuskit/commerce": patch
---

A cart read that was checking a retry checkout when an earlier checkout's late payment was stored now returns that paid order with its receipt in the same response, instead of the retry's payment link. The newest checkout is still checked with Payments, and no provider session or refund behavior changes.
