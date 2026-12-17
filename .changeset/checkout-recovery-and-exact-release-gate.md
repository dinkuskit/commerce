---
"@dinkuskit/commerce": patch
---

A checkout whose payment page has passed its deadline now reads the same on the cart as on the status check: a recoverable failure that keeps the purchase, instead of a pending checkout with no way to pay. A background payment check that cannot read its pending notices reports itself unavailable instead of reporting nothing to do. Orders' **Bring in missing orders** says how many orders it could not keep and still brings in the rest.

The release gate matches a beta's proof by its whole version, so a run for `X.Y.Z-beta.80` no longer passes for `X.Y.Z-beta.8`, and refuses a proof that reports a failure, an unfinished run or a non-zero exit status.
