---
"@dinkuskit/commerce": minor
---

**Breaking for storefronts that call `buildGoogleMerchantFeed` without `channel`.** Every Google Merchant feed now has the title, link and description RSS requires, because the builder no longer accepts the older `(rows, now?)` call that left them out: it throws a `TypeError` instead of returning an item-only feed. Before you upgrade, pass `buildGoogleMerchantFeed(rows, { channel: { title, link, description } })` with the store's public name, home page URL and a short feed description, which Commerce accepts from 0.9.0. Product rows and the Meta CSV are unchanged.
