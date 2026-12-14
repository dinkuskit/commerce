---
"@dinkuskit/commerce": patch
---

Parallelize `quoteCatalogBasket` line resolution in bounded batches (`CONCURRENCY_LIMIT = 4`) with request-scoped singleflight read memoization (`catalog.get`, `prices.get`, and non-Registry `settings.get` / `configurations.query`), reducing checkout cart-review and start storage round-trips and duplicate reads while preserving line order, error precedence, and cross-request freshness.
