import type { PluginContext, StorageCollection } from "emdash";
import { admitSameOriginWrite, resolveTrustedSiteOrigin } from "../checkout/kernel/index.js";
import { wholeEpochSeconds } from "../../shared/clock.js";
import { isRecord } from "../../shared/record.js";
import { sha256Hex } from "../../shared/secret.js";
import { ORDERS_COLLECTION, findOrderByNumberAndEmail, projectShopperOrder, type OrdersCollection, type ShopperOrderSummary } from "./store.js";

/**
 * The order lookup page, like WooCommerce's Track your order (templates/order/form-tracking.php): order number
 * plus checkout email shows that one order, and the not-found answer never says which box was wrong
 * (accounts-v1-scope-20261121). Wrong guesses are limited: 5 for one email or one order number, then that
 * box is refused for an hour after its last try (order-lookup-guess-limit-20261122). A try is claimed before the
 * order is read and given back when the guess is right.
 */
export const ORDER_LOOKUP_ROUTE = "orders/lookup";
export const ORDER_LOOKUP_GUESSES_COLLECTION = "order_lookup_guesses";
export const ORDER_LOOKUP_TRIES = 5;
export const ORDER_LOOKUP_WAIT_SECONDS = 3600;

interface GuessRecord { tries: number; expiresAt: number }
type Guesses = Pick<StorageCollection<GuessRecord>, "getVersioned" | "compareAndSet" | "compareAndDelete" | "query">;

const MESSAGES = {
  INVALID_INPUT: "Enter your order number and the email used at checkout.",
  ORDER_NOT_FOUND: "No order matches that order number and email. Check both and try again.",
  LOOKUP_LIMITED: "Too many tries. Try again in an hour.",
  ORIGIN_DENIED: "That request did not come from this store.",
  UNAVAILABLE: "Order lookup is unavailable right now. Try again in a moment.",
} as const;
type LookupErrorCode = keyof typeof MESSAGES;

export type OrderLookupResult =
  | { ok: true; order: ShopperOrderSummary }
  | { ok: false; error: { code: LookupErrorCode; message: string } };

class Refused extends Error {
  constructor(readonly code: LookupErrorCode) { super(code); }
}
const refuse = (code: LookupErrorCode): never => { throw new Refused(code); };

function admitInput(input: unknown): { number: number; emailKey: string } {
  if (!isRecord(input) || Object.keys(input).sort().join() !== "email,orderNumber") refuse("INVALID_INPUT");
  const { email, orderNumber } = input as { email: unknown; orderNumber: unknown };
  const digits = typeof orderNumber === "number" ? String(orderNumber) : typeof orderNumber === "string" ? orderNumber.trim().replace(/^#/, "") : "";
  const emailKey = typeof email === "string" ? email.trim().toLowerCase() : "";
  if (!/^[1-9][0-9]{0,14}$/.test(digits) || !Number.isSafeInteger(+digits) || emailKey.length > 254 || !/^[^@\s]+@[^@\s]+$/.test(emailKey)) {
    refuse("INVALID_INPUT");
  }
  return { number: +digits, emailKey };
}

async function adjustTry(guesses: Guesses, id: string, delta: 1 | -1, now = 0): Promise<void> {
  for (let i = 0; i < 3; i++) {
    const row = await guesses.getVersioned(id);
    if (delta > 0) {
      if (row && row.value.tries >= ORDER_LOOKUP_TRIES && now < row.value.expiresAt) refuse("LOOKUP_LIMITED");
      const tries = row && now < row.value.expiresAt ? row.value.tries + 1 : 1;
      if ((await guesses.compareAndSet(id, row?.revision ?? null, { tries, expiresAt: now + ORDER_LOOKUP_WAIT_SECONDS })).applied) return;
    } else {
      if (!row || row.value.tries < 1 || (await guesses.compareAndSet(id, row.revision, { ...row.value, tries: row.value.tries - 1 })).applied) return;
    }
  }
  if (delta > 0) refuse("UNAVAILABLE");
}

/** One order for its number and checkout email, from a same-origin write on the store's own server page. */
export async function lookUpOrder(route: { input: unknown; request: { url: string; headers?: Headers | Record<string, string> } },
  ctx: PluginContext, now = wholeEpochSeconds()): Promise<OrderLookupResult> {
  try {
    const site = resolveTrustedSiteOrigin({ runtimeSiteUrl: ctx.site?.url }), { [ORDERS_COLLECTION]: orders, [ORDER_LOOKUP_GUESSES_COLLECTION]: guesses } = ctx.storage as { [ORDERS_COLLECTION]?: OrdersCollection; [ORDER_LOOKUP_GUESSES_COLLECTION]?: Guesses };
    if (!site.ok || !orders || !guesses) refuse("UNAVAILABLE");
    admitSameOriginWrite({ requestUrl: route.request.url, headers: route.request.headers, siteOrigin: (site as { origin: string }).origin }, () => refuse("ORIGIN_DENIED"));
    const { number, emailKey } = admitInput(route.input), ids = [`email:${await sha256Hex(emailKey)}`, `number:${number}`], claimed: string[] = [];
    const undo = async () => { for (const id of claimed) await adjustTry(guesses!, id, -1).catch(() => {}); };
    let record;
    try {
      for (const id of ids) { await adjustTry(guesses!, id, 1, now); claimed.push(id); }
      record = await findOrderByNumberAndEmail(orders!, number, emailKey);
    } catch (error) { await undo(); throw error; }
    if (!record) refuse("ORDER_NOT_FOUND");
    await undo();
    return { ok: true, order: projectShopperOrder(record!) };
  } catch (error) {
    const code = error instanceof Refused ? error.code : "UNAVAILABLE";
    return { ok: false, error: { code, message: MESSAGES[code] } };
  }
}

/** Deletes up to 100 guess counts whose hour is over, each only at the revision it read and while still over. */
export async function clearOldLookupGuesses(ctx: PluginContext, now = wholeEpochSeconds()): Promise<void> {
  const guesses = ctx.storage[ORDER_LOOKUP_GUESSES_COLLECTION] as Guesses | undefined;
  if (!guesses) return;
  const old = await guesses.query({ where: { expiresAt: { lte: now } }, limit: 100 });
  for (const { id } of old.items) {
    const row = await guesses.getVersioned(id);
    if (row && row.value.expiresAt <= now) await guesses.compareAndDelete(id, row.revision);
  }
}
