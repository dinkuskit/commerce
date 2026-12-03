# Orders scaling benchmark

`node scripts/bench-orders-scaling.mjs` (after `npm run build`) runs the real Orders handlers on synthetic histories of 25, 250 and 1,000 orders. Shapes:

- **modern** — every order has `paidKey` and a number
- **legacy** — no `paidKey` and, on the cold call, no number (the pre-`paidKey` set)
- **mixed** — every 10th order is legacy; the rest are modern

The stand-in keeps `paidKey` order the way EmDash does (a missing key sorts first when the list is newest-kept first, then the key, then the id) and returns at most 100 records a query. A page does not sort the whole history. **Read** is records returned by `query` plus records returned by `get` / `getVersioned`. **Validated** is records whose paid-order body is checked. **Sorted** is records ordered by `listOrders` in process. Cold is the first call on a fresh history. Warm is the next call on that same history. Milliseconds include building the Block Kit answer on one local Node 24.22.0 run; the counts are the comparable result. Ship is the reconciliation callback. Labels is the one label-page lookup.

## What the list already does

`pageOrders` / `walkOrders` (commerce#266) read the `paidKey` index, 100 records a query, and stop at the page. Counts come from storage. The admin list is 25 orders, newest kept first. These numbers did not change.

Modern history, warm:

| N | First-page queries | Read | Validated | Ship | Later-page queries | Read | Validated | Ship |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 25 | 2 | 25 | 25 | 1 | 2 | 25 | 25 | 0 |
| 250 | 2 | 100 | 25 | 1 | 4 | 250 | 250 | 0 |
| 1,000 | 2 | 100 | 25 | 1 | 11 | 1,000 | 1,000 | 0 |

The first page is one batch plus the empty `paidKey: null` numbering read. Past 100 orders it does not grow. The batch returns 100 records and the page validates 25. The later page is the last page (`offset` 0, 225, 975). It re-reads and re-validates every order up to that page, then does the same empty numbering read. Ship runs on the list open only, including the first page of a full walk, and not on Next/Previous.

A full walk of the modern 1,000-order list is 260 queries, 22,000 reads and 20,500 validations (40 pages, each restarting from the first order). `listOrders` still scans and sorts every order (1,000 orders: 10 queries, 1,000 read, 1,000 validated, 1,000 sorted). The admin page, the private `orders` list and the Ship sync do not call it. `pageOrders` alone, first page of 1,000, is 1 query, 1 count, 100 read, 25 validated.

## Detail lookup before this change

Opening one order (`orders.open`) called `pageOrders` for the first page, counted the collection, walked `paidKey: null`, then `get` the order. The page it had just built was discarded. Ship was not called. One label lookup was. Modern detail, warm and cold counts match:

| N | Queries | Counts | Gets | Read | Validated | Ship | Labels | Warm ms |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 25 | 2 | 1 | 1 | 26 | 26 | 0 | 1 | 0.27 |
| 250 | 2 | 1 | 1 | 101 | 26 | 0 | 1 | 0.49 |
| 1,000 | 2 | 1 | 1 | 101 | 26 | 0 | 1 | 0.46 |

Legacy detail also walked every pre-`paidKey` order (numbering). Warm, after they already had numbers, that walk remained, plus the discarded page: N=1,000 was 11 queries, 1 count, 1,101 read, 1,026 validated. Mixed N=1,000 (100 legacy orders) was 2 queries, 201 read, 126 validated.

## Change

Opening an order, its forms, or packing reads that order by id. It does not rebuild the list page, and it does not ask Ship to sync. A successful saved change (`orders.save`, `orders.complete`) still syncs with Ship after the save, before the order is read again. The fixed `paidKey: null` set is still numbered, oldest payment first. An order that has a `paidKey` and no number is numbered directly alongside that fixed set when that order itself is opened, without reading a list page. Opening a different order that already has a number does not number those; the list page still does, when it shows them.

Malformed records on the page being shown still make that page unavailable. The order that was opened is still checked, and a malformed pre-`paidKey` order still fails the visit that numbers that set. A malformed order that is not on the page being shown, and is not the one opened, no longer makes that one order unavailable.

## Detail lookup after

Modern detail, every N, cold and warm: 1 query (`paidKey: null`, empty), 0 counts, 1 get, 1 read, 1 validated, 0 sorted, 0 ship, 1 label.

| N | Queries | Counts | Read | Validated | Warm ms |
| --- | ---: | ---: | ---: | ---: | ---: |
| 25 | 2 → 1 | 1 → 0 | 26 → 1 | 26 → 1 | 0.27 → 0.11 |
| 250 | 2 → 1 | 1 → 0 | 101 → 1 | 26 → 1 | 0.49 → 0.08 |
| 1,000 | 2 → 1 | 1 → 0 | 101 → 1 | 26 → 1 | 0.46 → 0.07 |

Legacy detail no longer reads a list page on top of the numbering walk. Warm:

| N | Queries | Counts | Read | Validated | Warm ms |
| --- | ---: | ---: | ---: | ---: | ---: |
| 25 | 2 → 1 | 1 → 0 | 51 → 26 | 51 → 26 | 0.30 → 0.20 |
| 250 | 4 → 3 | 1 → 0 | 351 → 251 | 276 → 251 | 1.64 → 1.32 |
| 1,000 | 11 → 10 | 1 → 0 | 1,101 → 1,001 | 1,026 → 1,001 | 5.14 → 7.06 |

Cold legacy detail still numbers all N orders (N writes). Mixed warm detail reads the legacy subset plus the one order: N=1,000 is 201 → 101 read and 126 → 101 validated, in 1 query and 0 counts. The N=1,000 legacy warm time moved the wrong way on this single run; the counts are the stable comparison.

No list, later-page, full-walk, `pageOrders` or `listOrders` count changed.

## Left as they are

A later page still validates every earlier record. That is what makes a malformed order before the page fail closed, and what keeps the 10,050-order last page at 101 queries of 100. Skipping those records, or remembering a client cursor that does not re-check them, would weaken that check. The extra records in a 100-record batch (75 on a first page that only shows 25) are bounded by one batch; shrinking the batch would add queries on a deep page.

Numbering does not write a `paidKey`. Doing so would move orders kept before that key off the front of the newest-first list. The set does not grow, and each list open and each order open still reads it. `listOrders` remains a full scan for callers that ask for every order.
