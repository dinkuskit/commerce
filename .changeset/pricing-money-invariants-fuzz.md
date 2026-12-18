---
"@dinkuskit/commerce": patch
---

Harden checkout pricing validation (empty-line add-on contention, positive safe integer line quantities, and non-negative safe integer tax rates) and money/calendar-day/structured-price input guards, backed by deterministic seeded property-based fuzz suites.
