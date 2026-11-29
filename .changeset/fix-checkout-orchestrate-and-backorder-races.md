---
"@dinkuskit/commerce": patch
---

Short-circuit retries on paid siblings, append checkout attempts before claiming associations, require that claim before a resumed start reserves stock or opens a payment, keep an appended attempt when that claim throws or the stored association already matches it, drop an empty checkout row only when a claim misses and no matching association is stored, avoid version bumps on unchanged confirmations, fence stale background-check scheduler results, and compare-and-set backorder policy transitions when the adapter supports it.
