---
"@dinkuskit/commerce": patch
---

Read each order's catalog items together when sending it to Ship, so one large paid order no longer spends a storage query per line and blocks Orders on the Workers Free plan.
