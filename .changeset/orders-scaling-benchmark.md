---
"@dinkuskit/commerce": patch
---

Opening one order reads that order by id. It no longer reads a page of the list first. The list still reads one page through the `paidKey` index, and orders kept before that key are still numbered when the list or an order is opened.
