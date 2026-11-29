---
"@dinkuskit/commerce": patch
---

Keep the physical or digital fulfillment recorded on a paid order when sending it to Ship, so a later catalog edit cannot drop the item that was paid for or add one that was digital. Orders paid before variant snapshots, and products with no variant snapshot, still follow the catalog. The weight sent is still the catalog's current weight.
