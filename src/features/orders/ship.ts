import { utcTimestamp } from "../../shared/clock.js";
import { authenticatedJsonHeaders, DIRECT } from "../../shared/json-request.js";
import { isRecord } from "../../shared/record.js";
import { completeOrder, orderFacts, walkOrders, type OrdersCollection } from "./store.js";
import { cut, lineOptions, oneLine } from "../../shared/line-text.js";

/** One order version as Orders sends it to Ship's hosted service (docs/contracts/commerce-handoffs.md). */
export const SHIP_ORDER_SCHEMA = "dinkuskit.commerce.ship-order/v1";
/** At most this many orders go to Ship per sync, so a backlog never holds up the Orders page for long. */
export const SHIP_ORDERS_PER_SYNC = 10;

/** Ship's hosted service for this store, bound by the entry. */
export interface ShipConnection {
  /** Bare https origin, such as https://ship.dinkuskit.com. */
  origin: string;
  /** The store's id at Ship, the same as in its passes. */
  site: string;
  /** The store's name for Ship's emails: EmDash's Site title, as the host gives it. */
  name?: string;
  fetch: (url: string, init: RequestInit) => Promise<Response>;
  /** Reads a JSON answer, refusing one too large to be Ship's. */
  read: (response: Response) => Promise<unknown>;
  /** A current ship:orders pass for this store. */
  credential: () => Promise<string>;
  /** Re-admit current settings before accepting a result from this invocation's connection. */
  current?: () => Promise<boolean>;
}

/** Whether a catalog item goes in the box, and its shipping weight in ounces when set; null when it is gone. */
export interface ShipItemFacts { physical: boolean; weightOz?: number }
/**
 * One catalog item, or every distinct item on one order when `getMany` is set.
 * A lookup without `getMany` is still read one id at a time.
 */
export type ShipItemLookup = ((catalogItemId: string) => Promise<ShipItemFacts | null>) & {
  getMany?: (catalogItemIds: readonly string[]) => Promise<ReadonlyMap<string, ShipItemFacts | null>>;
};

async function loadShipItems(item: ShipItemLookup, ids: readonly string[]): Promise<ReadonlyMap<string, ShipItemFacts | null>> {
  if (!ids.length) return new Map();
  if (item.getMany) {
    const rows = await item.getMany(ids);
    return new Map(ids.map(id => [id, rows.get(id) ?? null]));
  }
  const rows = new Map<string, ShipItemFacts | null>();
  for (const id of ids) rows.set(id, await item(id));
  return rows;
}

function unavailable(): never {
  throw new Error("Ship unavailable");
}

/** Ship's label page for one order. The owner signs in there with DinkusKit.com; the link carries no pass. */
export function shipLabelPage(ship: Pick<ShipConnection, "origin" | "site">, orderId: string): string {
  return new URL(ship.origin).origin + "/stores/" + encodeURIComponent(ship.site) + "/orders/" + encodeURIComponent(orderId);
}

/**
 * Brings Orders and Ship up to date. Each label Ship bought marks its order Completed with
 * Ship's carrier and tracking number, but only while the order is still Processing at the
 * version Ship labeled; either way the label is acknowledged. Then each order with a delivery
 * address goes to Ship whenever its version is one Ship has not taken. Throws when Ship cannot
 * be reached; anything not acknowledged or sent is picked up by the next sync.
 */
export async function syncShip(collection: OrdersCollection, ship: ShipConnection, item: ShipItemLookup): Promise<void> {
  const active = async () => ship.current ? await ship.current() : true;
  if (!await active()) unavailable();
  const call = async (path: string, body?: unknown) => {
    const token = await ship.credential();
    // Credentials and settings may wait on I/O, so settings are re-admitted after both,
    // with no further await before dispatch. Already dispatched requests still drain.
    if (!await active()) unavailable();
    return ship.fetch(new URL(ship.origin).origin + path, {
      method: body ? "POST" : "GET", ...DIRECT,
      headers: authenticatedJsonHeaders("Bearer " + token),
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  };
  const listed = await call("/v1/labels");
  const labels = listed.ok ? await ship.read(listed) : unavailable();
  if (!Array.isArray(labels) || labels.length > 100) unavailable();
  for (const label of labels) {
    if (!isRecord(label) || typeof label.eventId !== "string") unavailable();
    const record = typeof label.orderId === "string" ? await collection.get(label.orderId) : null;
    // An order pinned by the retired isolated Ship profile never completes from Ship.
    if (record?.shipPin) continue;
    if (!await active()) unavailable();
    // A label for an order Orders does not have, an older version or a Completed order changes nothing.
    if (record) await completeOrder(collection, label.orderId as string, label.version as number, label, utcTimestamp());
    if (!(await call("/v1/labels/ack", { eventId: label.eventId })).ok) unavailable();
  }
  // Each order carries the store's name for Ship's emails: one line, at most 200 UTF-16 units
  // without splitting a character, and left out when nothing is left.
  const storeName = cut(ship.name ?? "");
  let room = SHIP_ORDERS_PER_SYNC;
  // Oldest payment first, so the longest-waiting orders reach Ship first.
  await walkOrders(collection, async record => {
    const facts = orderFacts(record);
    if (!facts.shipTo || record.shipPin || record.shipVersion === facts.version) return;
    if (!room--) return false;
    const lines = [];
    // The paid variant decides what goes in the box. An already-digital line needs no catalog read.
    const candidates = record.paidOrder.lines.map(line => ({
      line, fulfillment: record.paidOrder.variantSelections?.find(choice => choice.catalogItemId === line.catalogItemId)?.fulfillment,
    })).filter(({ fulfillment }) => fulfillment !== "digital");
    // Keep one lookup for distinct candidates. Catalog still supplies current weight and legacy fulfillment.
    const loaded = await loadShipItems(item, [...new Set(candidates.map(({ line }) => line.catalogItemId))]);
    for (const { line: { catalogItemId, name, quantity, unitPrice }, fulfillment } of candidates) {
      const found = loaded.get(catalogItemId);
      if (fulfillment !== "physical" && found?.physical === false) continue;
      const options = cut(lineOptions(record.paidOrder, catalogItemId));
      lines.push({ catalogItemId, name: oneLine(name), quantity, unitPrice, ...(options ? { options } : {}), ...(found?.weightOz ? { weightOz: found.weightOz } : {}) });
    }
    // What people typed (the address, item names, carrier and tracking number) goes as one line, and an
    // address field, carrier or tracking number with nothing left is left out. The order keeps what was typed.
    const { completed } = facts;
    const response = await call("/v1/orders", {
      schema: SHIP_ORDER_SCHEMA, ...facts,
      shipTo: Object.fromEntries(Object.entries(facts.shipTo).map(([field, text]) => [field, oneLine(text) || undefined])),
      completed: completed && { ...completed, carrier: oneLine(completed.carrier) || undefined, tracking: oneLine(completed.tracking) || undefined },
      ...(storeName ? { storeName } : {}), lines,
    });
    // 422 means Ship can never label this version, so it waits for the order's next change.
    if (!response.ok && response.status !== 422) unavailable();
    if (!await active()) unavailable();
    const current = await collection.getVersioned(facts.orderId);
    if (current && (current.value.revision ?? 1) === facts.version) {
      await collection.compareAndSet(facts.orderId, current.revision, { ...current.value, shipVersion: facts.version });
    }
  }, undefined, "asc");
}
