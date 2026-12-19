---
"@dinkuskit/commerce": patch
---

Reduce redundant storage round-trips on the guest checkout hot path (cart reads/writes, unmanaged checkout start/release, status reconciliation, payment association claims, and managed basket quotes) and surface deterministic field-level contact validation messages on `INVALID_CART`.
