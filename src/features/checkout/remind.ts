import type { EmailBeforeSendEvent, EmailMessage, PluginContext, StorageCollection } from "emdash";
import { isRecord, sortedKeys } from "../../shared/record.js";
import { mintGuestCapability } from "./capability.js";
import { cartLines, stopKey } from "./guest.js";
import { currentAttempt } from "./orchestrate.js";
import { canonicalizeHttpOrigin } from "./site-scope.js";
import type { CheckoutRecord, GuestCapabilityRecord } from "./types.js";

export const CART_EMAIL_STOPS = "cart_email_stops";

/**
 * A left cart (store-emails-plugin-20261122), from the background check 10 hours after the shopper gave an email
 * at checkout: once the checkout ended unpaid, the cart still holds something and the address has not stopped cart
 * emails, it becomes the courier's `cart.left` news, at most once per cart. Store emails decides whether to email it.
 * A checkout still open is looked at again an hour on.
 *
 * The emailed cart link's key is made here, once, and kept on the cart beside `leftKey`: the courier may read the
 * same news again, and a key made at each read would leave an email already sent with a link that no longer works.
 * `leftAttempt` names the checkout that key was made for: a later checkout under another email changes neither the
 * news's address nor the address its stop link stops.
 */
export async function remindCarts(ctx: PluginContext, now: number): Promise<void> {
  const carts = ctx.storage.checkout_carts as StorageCollection<CheckoutRecord>;
  const origin = canonicalizeHttpOrigin(ctx.site.url);
  for (const { id } of (await carts.query({ where: { remindAt: { lt: String(now) } }, limit: 5 })).items) {
    const found = await carts.getVersioned(id);
    const record = found?.value;
    if (!found || !record?.remindAt || +record.remindAt > now) continue;
    const { remindAt: _, ...rest } = record;
    const attempt = currentAttempt(record.attempts);
    if (attempt?.phase !== "released" && attempt?.phase !== "paid") {
      await carts.compareAndSet(id, found.revision, { ...record, remindAt: String(now + 3600) });
      continue;
    }
    const email = attempt.contactSnapshot?.contact.email, hash = email && await stopKey(email);
    const left = attempt.phase === "released" && origin && hash && cartLines(record, now).length && !await ctx.storage[CART_EMAIL_STOPS]!.get(hash);
    let link: string | undefined;
    if (left) {
      const [capabilityId, key] = (await mintGuestCapability({ runtimeSiteUrl: origin, host: { createCartId: () => id },
        capabilities: ctx.storage.checkout_guest_capabilities } as never, { emailHash: hash, emailAttempt: attempt.attemptId })).presentation.capability.split(".");
      link = `${origin}/cart/c/${capabilityId}?key=${key}`;
    }
    // A lost write leaves only an unused key behind, which the background check deletes once its cart is gone.
    await carts.compareAndSet(id, found.revision, { ...rest, ...link && { leftKey: `${new Date(now * 1000).toISOString()} ${id}`, leftLink: link, leftAttempt: attempt.attemptId } });
  }
}

const PREFIX = "CART_EMAIL_", STOPPED = PREFIX + "STOPPED", FINISHED = PREFIX + "FINISHED", UNREAD = PREFIX + "UNREAD";
const ENT: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", nbsp: "\u00a0", nonbreakingspace: "\u00a0",
  quot: '"', apos: "'", equals: "=", sol: "/", quest: "?", num: "#", colon: ":",
  tab: "\t", newline: "\n", period: ".", percnt: "%",
  ensp: "\u2002", emsp: "\u2003", thinsp: "\u2009", thinspace: "\u2009",
  semi: ";", comma: ",", plus: "+", lowbar: "_", hyphen: "-", dash: "-", lpar: "(", rpar: ")",
};
const W = "\\t\\n\\f\\r ";
const ATTR = new RegExp(`(?<=[${W}/"'])([^${W}=/"'<>]+)[${W}]*=[${W}]*(?:"([^"]*)"|'([^']*)'|([^${W}<>]+))`, "g");

const decodeHtml = (s: string) => s.replace(
  /&(?:(amp|lt|gt|nbsp|quot)(?:;|(?![0-9a-z=]))|([a-z]+);|#(\d+);?|#x([0-9a-f]+);?)/gi,
  (m: string, a?: string, b?: string, d?: string, x?: string): string => {
    const k = (a || b)?.toLowerCase();
    if (k) return Object.hasOwn(ENT, k) ? ENT[k]! : m;
    const c = +(d || "0x" + x);
    return c > 0 && c <= 0x10ffff ? String.fromCodePoint(c) : m;
  },
);

function door(code: string, words: string, status: number): never {
  throw Object.assign(new Error(`${code}: ${words}`), { name: "PluginRouteError", code, status });
}

/**
 * The last check before a cart reminder is sent (commerce-abandoned-cart-email-20261122,
 * cart-email-stop-at-send-20261123). Only an email carrying the store's cart stop link is looked at, so an order
 * confirmation is left alone. It throws rather than returning false, which EmDash would report as sent.
 * `CART_EMAIL_STOPPED` (the shopper stopped) and `CART_EMAIL_FINISHED` (paid, empty, expired, or gone) are terminal:
 * do not send and do not retry. `CART_EMAIL_UNREAD` means the stop list, cart, or site origin could not be read:
 * do not send, and retry the check later. `now` is Unix seconds, overridable in tests whose clock is not the wall clock.
 */
export async function refuseStoppedCartEmail({ message }: EmailBeforeSendEvent, ctx: PluginContext, now?: number): Promise<EmailMessage> {
  const origin = canonicalizeHttpOrigin(ctx.site?.url), base = origin ?? "http://x", ids = new Set<string>();
  let flags = 0, docBase = "", docBaseRel = false, buf = "";
  const check = (raw: string, attr: boolean) => {
    const b = attr ? docBase : "";
    if (attr) raw = raw.replace(/[\t\r\n]/g, "").replace(/^[\x00- ]+/, "");
    else {
      raw = raw.replace(/^[([{"']+/, "");
      let e = raw.length;
      while (e && ")]}\"'.,;:!?".includes(raw[e - 1]!)) e--;
      raw = raw.slice(0, e);
      if (!raw.includes("cart")) return;
      const k = raw.indexOf("/"), m = raw.search(/https?:\/\//i);
      if (m > 0 && m < k && !/[a-z0-9+.-]/i.test(raw[m - 1]!)) raw = raw.slice(m);
      else if (m && k > 0 && "=([{\"'".includes(raw[k - 1]!)) raw = raw.slice(k);
    }
    const rel = /^\/(?![/\\])/.test(raw);
    if (!b && !rel && !/^(?:https?:)?\/\//i.test(raw)) return;
    try {
      const u = new URL(raw, b || base), id = /^\/cart\/c\/([^/]+)$/.exec(u.pathname)?.[1];
      if (!id || u.username + u.password || !/^https?:/.test(u.href)) return;
      const isStop = u.searchParams.getAll("stop").includes("1");
      if (u.origin === base && (origin || (b ? docBaseRel : rel))) { ids.add(id); if (isStop) flags |= 2; }
      else if (!origin) flags |= isStop ? 4 : 1;
    } catch {}
  };
  const flush = (s = buf) => { for (const t of s.split(/[\s<>]+/)) check(t, false); buf = ""; };
  if (typeof message.text === "string") flush(message.text.replace(/&amp;/gi, "&"));
  const html = message.html;
  if (typeof html === "string") {
    const n = html.length;
    let foreign = 0;
    for (let i = 0; i < n;) {
      const lt = html.indexOf("<", i);
      buf += decodeHtml(html.slice(i, lt < 0 ? n : lt));
      if (lt < 0) break;
      if (html.startsWith("<!--", lt)) {
        const r = /--!?>/g;
        r.lastIndex = lt + (html[lt + 4] === "!" ? 4 : 2);
        i = r.exec(html) ? r.lastIndex : n;
        continue;
      }
      i = lt + 1;
      if (!/[a-z/!]/i.test(html[i] ?? "")) { flush(); continue; }
      for (let eq = 0; i < n && html[i] !== ">" && html[i] !== "<"; i++) {
        const c = html[i]!;
        if (eq && (c === '"' || c === "'")) { i = html.indexOf(c, i + 1); if (i < 0) i = n; eq = 0; }
        else eq = c === "=" ? 1 : c > " " ? 0 : eq;
      }
      const head = html.slice(lt + 1, i), tag = /^(\/?[a-z0-9]+)(?=[ \t\n\f\r/>]|$)/i.exec(head)?.[1]?.toLowerCase() ?? "";
      if (!/^\/?(?:wbr|span|b|i|em|strong|u|s|small|sub|sup|mark|font|code)$/.test(tag)) flush();
      if (tag && tag[0] !== "/") {
        for (const m of head.matchAll(ATTR)) {
          if (/^(?:href|action|formaction|src)$/i.test(m[1]!)) {
            const v = decodeHtml(m[2] ?? m[3] ?? m[4]!);
            if (tag !== "base") check(v, true);
            else if (!docBase && m[1]!.length === 4) {
              const clean = v.replace(/[\t\r\n]/g, "").replace(/^[\x00- ]+/, "");
              try {
                docBase = new URL(clean, base).href;
                docBaseRel = !/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(clean);
              } catch {}
            }
          }
        }
      }
      if (html[i] === ">") i++;
      const selfClose = head.at(-1) === "/";
      if ((tag === "svg" || tag === "math") && !selfClose) foreign++;
      else if ((tag === "/svg" || tag === "/math") && foreign) foreign--;
      if ((tag === "style" || tag === "script") && !(foreign && selfClose)) {
        const r = new RegExp(`</${tag}(?=[${W}/>])`, "gi");
        r.lastIndex = i;
        i = r.exec(html)?.index ?? n;
      }
    }
    flush();
  }
  if (flags < 2) return message;
  let state = 0;
  const sec = () => now ?? Math.floor(Date.now() / 1000);
  const live = (c: { value: CheckoutRecord } | null | undefined, t = sec()) => cartLines(c?.value, t).length;
  try {
    if (flags & 5) throw 0;
    const key = await stopKey(message.to), s = ctx.storage, stop = async () => (await s[CART_EMAIL_STOPS]!.get(key)) && (state = 2);
    if (!(await stop())) {
      let cartId: string | undefined;
      if (ids.size <= 16) {
        for (const id of ids) {
          const cid = (await (s.checkout_guest_capabilities as StorageCollection<GuestCapabilityRecord>).get(id))?.cartId;
          if (!cid || (cartId && cid !== cartId)) { cartId = ""; break; }
          cartId = cid;
        }
      }
      const read = () => (s.checkout_carts as StorageCollection<CheckoutRecord>).getVersioned(cartId!);
      const t1 = sec(), c1 = cartId ? await read() : null;
      if (!(await stop()) && live(c1, t1)) {
        const c2 = await read();
        if (live(c2)) { if (c1!.revision !== c2!.revision) throw 0; state = 1; }
        else await stop();
      }
    }
  } catch {
    throw Error(`${UNREAD}: This cart could not be read.`);
  }
  if (state > 1) throw Error(`${STOPPED}: This shopper stopped cart emails.`);
  if (!state) throw Error(`${FINISHED}: This cart is paid or empty.`);
  return message;
}

/**
 * `POST checkout/cart-email`. The store's own code asks the same question the send-time hook answers, with nobody
 * signed in. `{ send: true }` may go. `{ send: false, terminal: true, code }` must not be retried.
 * A cart that cannot be read fails with `CART_EMAIL_UNREAD` (503): do not send, and ask again later.
 */
export async function checkCartEmail(route: { input: unknown; user?: unknown }, ctx: PluginContext) {
  if (route.user) door("STORE_ONLY", "Only the store's own code may use this door.", 403);
  const input = route.input;
  if (!isRecord(input) || !/^(?:html,)?text,to$/.test(sortedKeys(input)) || [input.to, input.text, input.html ?? ""].some((v) => typeof v !== "string")) {
    door("BAD_CART_EMAIL", "Name the recipient and the email.", 400);
  }
  try {
    await refuseStoppedCartEmail({ message: { ...(input as unknown as EmailMessage), subject: "" }, source: "store" }, ctx);
    return { send: true };
  } catch (error) {
    const [code, words] = error instanceof Error ? error.message.split(": ") : [];
    if (code === UNREAD) door(code, words!, 503);
    if (code === FINISHED || code === STOPPED) return { send: false, terminal: true, code };
    throw error;
  }
}
