import type { PluginContext, StorageCollection } from "emdash";
import { utcTimestamp } from "../../shared/clock.js";
import { cut, lineOptions, oneLine } from "../../shared/line-text.js";
import { readMany } from "../../shared/read-many.js";
import { isRecord, sortedKeys } from "../../shared/record.js";
import { refuse } from "../../shared/refuse.js";
import { checkOrder, completeOrder, orderFacts, shipKeyOf, ORDERS_COLLECTION, type OrderRecord, type OrdersCollection } from "./store.js";

/**
 * Orders to Ship, carried by the store's own code each minute (docs/contracts/commerce-handoffs.md):
 * `{ op: "pending" }` gives the orders Ship has not taken, Ship's plugin sends them on and answers what it took and the
 * labels it bought, and `{ op: "settle" }` records both. Commerce itself calls nobody.
 */
export const FULFILLMENT_ROUTE = "fulfillment";
/** One order version as Ship takes it. */
export const SHIP_ORDER_SCHEMA = "dinkuskit.commerce.ship-order/v1";
export const FULFILLMENT_PENDING_LIMIT = 8;
/** Orders kept before `shipKey` existed that one read marks, and the most orders one settle changes: a sandboxed call may make 30 storage calls. */
const MARKED = 3, SETTLED = 12;
/** The most catalog items one read looks up. Orders past it wait for the next minute; one order holds at most 100. */
const LOOKED_UP = 160;

/** Whether a catalog item goes in the box, and its shipping weight in ounces when set; null when it is gone. */
export interface ShipItemFacts { physical: boolean; weightOz?: number }
/** Every named catalog item, read together. */
export type ShipItemLookup = (catalogItemIds: readonly string[]) => Promise<ReadonlyMap<string, ShipItemFacts | null>>;

type Orders = OrdersCollection & Pick<StorageCollection<OrderRecord>, "getMany">;

const readable = (id: string, data: OrderRecord) => { try { return checkOrder({ id, data }); } catch { return undefined; } };

/** The orders waiting longest, read through `shipKey` alone, however many orders the store has. */
async function waiting(orders: Orders): Promise<OrderRecord[]> {
  const found: OrderRecord[] = [];
  /** Gives one order its place in line as it is stored now; an unreadable one leaves the line, so it never holds up the others. */
  const mark = async (id: string) => {
    const kept = await orders.getVersioned(id), record = kept?.value;
    if (!record || record.shipKey !== undefined && readable(id, record)) return;
    // Ship has this version, or never heard of an order already completed without it.
    const known = !readable(id, record) || record.shipVersion === (record.revision ?? 1) || record.completed && !record.shipVersion;
    const next = { ...record, shipKey: known ? "" : shipKeyOf(record, record.paidOrder.paidAt ?? "0") };
    if ((await orders.compareAndSet(id, kept!.revision, next)).applied && next.shipKey) found.push(next);
  };
  const due = (await orders.query({ where: { shipKey: { gt: "" } }, orderBy: { shipKey: "asc" }, limit: FULFILLMENT_PENDING_LIMIT })).items;
  for (const { id, data } of due) if (readable(id, data)) found.push(data); else await mark(id);
  // Orders kept by an older release have no key. Each read marks a few, those still Processing first, until none are left.
  // The first look goes in `shipKey` order, or D1 would read every order the store has each minute to find none.
  const room = Math.min(MARKED, FULFILLMENT_PENDING_LIMIT - due.length);
  const unmarked = async (more: object) => (await orders.query({ where: { shipKey: null }, limit: room, ...more })).items.map(({ id }) => id);
  const left = room > 0 ? await unmarked({ orderBy: { shipKey: "asc" } }) : [];
  if (left.length) for (const id of [...new Set([...await unmarked({ where: { shipKey: null, shippedKey: null } }), ...left])].slice(0, room)) await mark(id);
  return found;
}

/**
 * Each waiting order as Ship takes it. The paid variant decides what goes in the box and the catalog gives today's
 * weight. What people typed goes as one line. `email` is null so Ship emails nobody: Store emails sends the one
 * shipping email, from the courier's `order.shipped` news.
 */
async function pending(orders: Orders, items: ShipItemLookup) {
  const ids = new Set<string>();
  const due = (await waiting(orders)).map(record => ({ record, lines: record.paidOrder.lines.map(line => ({ line,
    paid: record.paidOrder.variantSelections?.find(choice => choice.catalogItemId === line.catalogItemId)?.fulfillment })).filter(({ paid }) => paid !== "digital") })).filter(({ lines }, index) => {
    const all = new Set([...ids, ...lines.map(({ line }) => line.catalogItemId)]);
    if (index && all.size > LOOKED_UP) return false;
    all.forEach(id => ids.add(id));
    return true;
  });
  const catalog = ids.size ? await items([...ids]) : new Map<string, ShipItemFacts | null>();
  return due.map(({ record, lines }) => {
    const facts = orderFacts(record), { completed } = facts;
    return {
      schema: SHIP_ORDER_SCHEMA, ...facts, email: null,
      shipTo: Object.fromEntries(Object.entries(facts.shipTo!).map(([field, text]) => [field, oneLine(text) || undefined])),
      completed: completed && { ...completed, carrier: oneLine(completed.carrier) || undefined, tracking: oneLine(completed.tracking) || undefined },
      lines: lines.flatMap(({ line: { catalogItemId, name, quantity, unitPrice }, paid }) => {
        const item = catalog.get(catalogItemId), options = cut(lineOptions(record.paidOrder, catalogItemId));
        // Digital items are never sent; every line says it is physical so a reader need not assume it.
        return !paid && item?.physical === false ? [] : [{ catalogItemId, name: oneLine(name), quantity, unitPrice, fulfillment: "physical",
          ...(options ? { options } : {}), ...(item?.weightOz ? { weightOz: item.weightOz } : {}) }];
      }),
    };
  });
}

interface Taken { orderId: string; version: number }
type Label = Taken & { eventId: string; carrier?: unknown; tracking?: unknown };
const taken = (value: unknown): value is Taken => isRecord(value) && typeof value.orderId === "string" && !!value.orderId && Number.isSafeInteger(value.version);
const label = (value: unknown): value is Label => taken(value) && typeof (value as Partial<Label>).eventId === "string";

/**
 * Completes each labeled order, only while it is still Processing at the exact version the label was bought for, and
 * takes each order Ship has off the waiting list, only at the version Ship took: one changed since keeps waiting.
 * Completing makes a new version, which Ship is offered once like any other: until it has it, Ship still counts the
 * order as one to label and would let the owner buy postage for it again.
 * `done` names every label Ship may forget: a label for an older version, an order already Completed or one Orders does
 * not have changes nothing and is done too, or Ship would offer it for ever. A label left out is offered again.
 */
async function settle(orders: Orders, labels: unknown[], took: unknown[]): Promise<string[]> {
  const bought = labels.filter(label), sent = took.filter(taken), done: string[] = [];
  const kept = await readMany(ids => orders.getMany(ids), [...bought, ...sent].map(({ orderId }) => orderId));
  const current = ({ orderId, version }: Taken) => { const record = kept.get(orderId); return record && (record.revision ?? 1) === version ? record : undefined; };
  let room = SETTLED;
  for (const { eventId, ...entry } of bought) {
    const record = current(entry);
    if (record && !record.completed && !record.shipPin) {
      if (!room--) break;
      // One try: an order written to meanwhile keeps its label for the next minute, inside this call's storage budget.
      try { if (await completeOrder(orders, entry.orderId, entry.version, entry, utcTimestamp(), 1) === "invalid") continue; } catch { continue; }
    }
    done.push(eventId);
  }
  for (const entry of sent) {
    if (!current(entry)?.shipKey) continue;
    if (room-- < 1) break;
    const row = await orders.getVersioned(entry.orderId);
    if (row && (row.value.revision ?? 1) === entry.version) await orders.compareAndSet(entry.orderId, row.revision, { ...row.value, shipKey: "" });
  }
  return done;
}

/** `POST fulfillment`, for the store's own code only. */
export async function fulfillment(route: { input: unknown; user?: unknown }, ctx: PluginContext, items: ShipItemLookup) {
  if (route.user) throw refuse("STORE_ONLY", "Only the store's own code may use this door.", 403);
  const input = isRecord(route.input) ? route.input : {}, orders = ctx.storage[ORDERS_COLLECTION] as Orders, { op, labels = [], taken = [] } = input;
  if (op === "pending" && sortedKeys(input) === "op") return { orders: await pending(orders, items) };
  if (op === "settle" && /^(labels,)?op(,taken)?$/.test(sortedKeys(input)) && Array.isArray(labels) && Array.isArray(taken) && labels.length <= 100 && taken.length <= 100) {
    return { done: await settle(orders, labels, taken) };
  }
  throw refuse("BAD_FULFILLMENT", "Send { op: \"pending\" } or { op: \"settle\", labels, taken }.", 400);
}
