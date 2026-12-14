---
"@dinkuskit/commerce": patch
---

Remove inline payment wake reconciliation from the Orders admin page load so opening **Orders** with Ship connected and pending payment wakes stays strictly inside Cloudflare's 30-subrequest sandbox limit instead of failing with "Orders unavailable". Paid checkout return still reconciles up to 2 pending wakes for that checkout inline, and the 5-minute background check settles closed-tab payments and drains any remaining wakes.
