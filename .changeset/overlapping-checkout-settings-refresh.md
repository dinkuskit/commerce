---
"@dinkuskit/commerce": patch
---

Overlapping **Get checkout settings** refreshes no longer leave stale shipping saved while reporting success. When another refresh saves first, the conflicting refresh reads the hosted settings once more with its original settings pass and saves against the fresh stored revision; settings already saved unchanged still succeed without that re-read, and a second conflict reports that the checkout settings were not updated instead of "Checkout settings are up to date".
