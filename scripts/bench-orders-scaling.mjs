// Reproducible Orders scaling measurements for the admin list, a later page, a full
// walk of the pages, one order, listOrders and pageOrders. Run after `npm run build`:
//   node scripts/bench-orders-scaling.mjs
//
// The stand-in stores paidKey order the way EmDash does (a missing paidKey sorts
// first when newest-kept is first, then the key, then the id) and returns at most
// 100 records a query. A page does not sort the whole history. Counts are the
// comparable result; elapsed milliseconds include building the Blocks answer.

import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { listOrders, ordersBlocks, pageOrders } from "../dist/features/orders/index.js";

export const SIZES = [25, 250, 1000];
export const SHAPES = ["modern", "legacy", "mixed"];
export const OPS = ["first-page", "later-page", "full-traversal", "detail", "listOrders", "pageOrders-first", "pageOrders-later"];

const money = { currency: "USD", minor: "100" };
const delivery = { name: "Shopper", line1: "1 Example Way", city: "Testville", postalCode: "00000", country: "US" };

export function orderId(index) {
  return "order-" + String(index).padStart(5, "0");
}

export function lastOffset(count) {
  return Math.floor((Math.max(count, 1) - 1) / 25) * 25;
}

function paidOrder(id, paidAt) {
  return {
    schema: "dinkuskit.commerce.paid-order/v1",
    orderId: id,
    receiptId: "receipt-" + id,
    attemptId: "attempt-" + id,
    mode: "test",
    paidAt,
    lines: [{ catalogItemId: "synthetic-hat", name: "Synthetic hat", quantity: 1, unitPrice: money }],
    total: money,
    contactSnapshot: {
      schema: "dinkuskit.commerce.checkout-contact/v1",
      requirePhoneNumber: false,
      revision: null,
      contact: { email: "shopper@buyer.test", delivery },
    },
  };
}

/** legacy: no paidKey and no number. modern: both. mixed: every 10th order is legacy. */
export function historyRecord(shape, index) {
  const id = orderId(index);
  const paidAt = new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString();
  const legacy = shape === "legacy" || (shape === "mixed" && index % 10 === 0);
  return {
    id,
    data: {
      paidOrder: paidOrder(id, paidAt),
      emailKey: "shopper@buyer.test",
      revision: 1,
      ...(legacy ? {} : { number: 1000 + index, paidKey: paidAt + " " + id }),
    },
  };
}

function blankStats() {
  return {
    queries: 0,
    counts: 0,
    gets: 0,
    writes: 0,
    recordsRead: 0,
    recordsValidated: 0,
    recordsSorted: 0,
    ship: 0,
    labels: 0,
    shapes: [],
  };
}

function cmpDesc(a, b) {
  const aNull = a.paidKey == null;
  const bNull = b.paidKey == null;
  if (aNull !== bNull) return aNull ? -1 : 1;
  if (!aNull && a.paidKey !== b.paidKey) return a.paidKey > b.paidKey ? -1 : 1;
  if (a.id !== b.id) return a.id > b.id ? -1 : 1;
  return 0;
}

function matches(value, where = {}) {
  return Object.entries(where).every(([key, want]) =>
    want && typeof want === "object" ? value[key] != null && value[key] > want.gt : (value[key] ?? null) === want);
}

/**
 * Indexed orders collection. `stats` counts what the handler asks storage for.
 * A record is validated when its paid order body is first read, which is what
 * checkOrder does, and not when a later field of that same copy is read.
 */
export function createOrders(stats) {
  const rows = new Map();
  const desc = [];
  let version = 0;
  let nulls = 0;

  function lower(entry) {
    let lo = 0;
    let hi = desc.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (cmpDesc(desc[mid], entry) < 0) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }
  function removeIndex(id) {
    const index = desc.findIndex((entry) => entry.id === id);
    if (index < 0) return;
    if (desc[index].paidKey == null) nulls -= 1;
    desc.splice(index, 1);
  }
  function touch(value) {
    let counted = false;
    return new Proxy(value, {
      get(target, prop, receiver) {
        if (!counted && prop === "paidOrder") {
          counted = true;
          stats.recordsValidated += 1;
        }
        return Reflect.get(target, prop, receiver);
      },
    });
  }
  function universe(where, asc) {
    if (where && Object.keys(where).length === 1 && Object.hasOwn(where, "paidKey") && where.paidKey === null) {
      return { length: nulls, idAt: (index) => desc[asc ? nulls - 1 - index : index].id };
    }
    if (where && Object.keys(where).length) {
      const matched = [];
      for (const entry of desc) if (matches(rows.get(entry.id).value, where)) matched.push(entry);
      const ordered = asc ? matched.reverse() : matched;
      return { length: ordered.length, idAt: (index) => ordered[index].id };
    }
    return { length: desc.length, idAt: (index) => desc[asc ? desc.length - 1 - index : index].id };
  }

  return {
    get rows() { return rows; },
    async get(id) {
      stats.gets += 1;
      const row = rows.get(id);
      if (!row) return null;
      stats.recordsRead += 1;
      return touch(structuredClone(row.value));
    },
    async getVersioned(id) {
      stats.gets += 1;
      const row = rows.get(id);
      if (!row) return null;
      stats.recordsRead += 1;
      return structuredClone(row);
    },
    async compareAndSet(id, expected, value) {
      const current = rows.get(id);
      if ((current?.revision ?? null) !== expected) return { applied: false };
      if (current) removeIndex(id);
      const revision = "r" + (++version);
      const stored = structuredClone(value);
      rows.set(id, { value: stored, revision });
      const paidKey = stored.paidKey ?? null;
      if (paidKey == null) nulls += 1;
      desc.splice(lower({ id, paidKey }), 0, { id, paidKey });
      stats.writes += 1;
      return { applied: true, revision };
    },
    async query({ where, orderBy, limit = 50, cursor } = {}) {
      stats.queries += 1;
      const field = orderBy ? Object.keys(orderBy)[0] : "";
      const direction = field ? orderBy[field] : "";
      stats.shapes.push((where && Object.keys(where).length ? JSON.stringify(where) : "*") + (field ? " " + field + " " + direction : ""));
      const page = universe(where, direction === "asc");
      const start = cursor ? Number(cursor) : 0;
      const end = Math.min(start + Math.min(limit, 100), page.length);
      const items = [];
      for (let index = start; index < end; index += 1) {
        const id = page.idAt(index);
        items.push({ id, data: touch(structuredClone(rows.get(id).value)) });
      }
      stats.recordsRead += items.length;
      const hasMore = end < page.length;
      return { items, hasMore, ...(hasMore ? { cursor: String(end) } : {}) };
    },
    async count(where) {
      stats.counts += 1;
      if (!where || !Object.keys(where).length) return rows.size;
      if (Object.keys(where).length === 1 && Object.hasOwn(where, "paidKey") && where.paidKey === null) return nulls;
      let total = 0;
      for (const row of rows.values()) if (matches(row.value, where)) total += 1;
      return total;
    },
  };
}

function createNumbers(next) {
  let revision = "n0";
  let value = { next };
  return {
    async getVersioned() { return structuredClone({ value, revision }); },
    async compareAndSet(_id, expected, update) {
      if (expected !== revision) return { applied: false };
      revision = "n" + (Number(revision.slice(1)) + 1);
      value = structuredClone(update);
      return { applied: true, revision };
    },
  };
}

export async function createHistory(shape, count) {
  const stats = blankStats();
  const orders = createOrders(stats);
  const numbers = createNumbers(1001 + count);
  for (let index = 1; index <= count; index += 1) {
    const record = historyRecord(shape, index);
    if (!(await orders.compareAndSet(record.id, null, record.data)).applied) throw new Error("seed failed");
  }
  Object.assign(stats, blankStats());
  return { orders, numbers, stats };
}

function host(input) {
  return { user: { role: 50 }, ui: { surface: "admin-page" }, input };
}

function nextOffset(view) {
  for (const block of view.blocks ?? []) {
    for (const element of block.elements ?? []) {
      if (element.label === "Next" && element.action_id === "orders.list") return element.value;
    }
  }
  return undefined;
}

async function run(op, history, count) {
  Object.assign(history.stats, blankStats());
  const ctx = { storage: { orders: history.orders, order_numbers: history.numbers } };
  const services = {
    ship: async () => { history.stats.ship += 1; },
    labelPage: async () => { history.stats.labels += 1; return "https://ship.example.test/orders"; },
  };
  if (op === "first-page") await ordersBlocks(host({ type: "page_load", page: "/orders" }), ctx, services);
  else if (op === "later-page") await ordersBlocks(host({ type: "block_action", action_id: "orders.list", value: lastOffset(count) }), ctx, services);
  else if (op === "full-traversal") {
    let offset = 0;
    const pages = Math.ceil(count / 25) + 1;
    for (let page = 0; page < pages; page += 1) {
      const view = await ordersBlocks(host(page === 0
        ? { type: "page_load", page: "/orders" }
        : { type: "block_action", action_id: "orders.list", value: offset }), ctx, services);
      const next = nextOffset(view);
      if (next === undefined) break;
      offset = next;
    }
  } else if (op === "detail") await ordersBlocks(host({ type: "block_action", action_id: "orders.open:" + orderId(1) }), ctx, services);
  else if (op === "listOrders") {
    const orders = await listOrders(history.orders);
    history.stats.recordsSorted = orders.length;
  } else if (op === "pageOrders-first") await pageOrders(history.orders, 0);
  else if (op === "pageOrders-later") await pageOrders(history.orders, lastOffset(count));
  else throw new Error("Unknown op");
  return {
    ...history.stats,
    shapes: [...history.stats.shapes],
  };
}

async function timed(fn) {
  const started = performance.now();
  const stats = await fn();
  return { ...stats, ms: Math.round((performance.now() - started) * 100) / 100 };
}

/** Cold is the first call on a fresh history. Warm is the next call on that same history. */
export async function measureOne(shape, count) {
  const rows = [];
  for (const op of OPS) {
    const history = await createHistory(shape, count);
    const cold = await timed(() => run(op, history, count));
    const warm = await timed(() => run(op, history, count));
    rows.push({ n: count, shape, op, phase: "cold", ...cold });
    rows.push({ n: count, shape, op, phase: "warm", ...warm });
  }
  return rows;
}

export async function measureAll() {
  const rows = [];
  for (const count of SIZES) {
    for (const shape of SHAPES) rows.push(...await measureOne(shape, count));
  }
  return rows;
}

function table(rows) {
  const header = ["n", "shape", "op", "phase", "queries", "counts", "gets", "writes", "read", "validated", "sorted", "ship", "labels", "ms"];
  const body = rows.map((row) => [row.n, row.shape, row.op, row.phase, row.queries, row.counts, row.gets, row.writes, row.recordsRead, row.recordsValidated, row.recordsSorted, row.ship, row.labels, row.ms]);
  const widths = header.map((name, index) => Math.max(name.length, ...body.map((line) => String(line[index]).length)));
  const format = (line) => line.map((cell, index) => String(cell).padStart(widths[index])).join("  ");
  return [format(header), ...body.map(format)].join("\n");
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const rows = await measureAll();
  console.log(table(rows));
  console.log(JSON.stringify(rows));
}
