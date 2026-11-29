---
"@dinkuskit/commerce": patch
---

Short-circuit retries on paid siblings, append checkout attempts before claiming associations, require that claim before a resumed start reserves stock or opens a payment, drop an empty checkout row when the claim is rolled back, avoid version bumps on unchanged confirmations, fence stale background-check scheduler results, and compare-and-set backorder policy transitions when the adapter supports it.
