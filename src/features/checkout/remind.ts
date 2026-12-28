import type { EmailBeforeSendEvent, EmailMessage, PluginContext, StorageCollection } from "emdash";
import { isRecord, sortedKeys } from "../../shared/record.js";
import { refuseRoute as door } from "../../shared/refuse.js";
import { mintGuestCapability } from "./capability.js";
import { cartLines, stopKey } from "./guest.js";
import { currentAttempt, paidOf } from "./orchestrate.js";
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
    const attempt = currentAttempt(record.attempts, record.paymentWinner);
    if (paidOf(record)) {
      await carts.compareAndSet(id, found.revision, rest);
      continue;
    }
    const hasEnd = typeof attempt?.endedAt === "number";
    if (!attempt || attempt.phase !== "released" || hasEnd && now < attempt.endedAt! + 36_000) {
      await carts.compareAndSet(id, found.revision, { ...record, remindAt: String(!attempt || attempt.phase !== "released" ? now + 3600 : attempt.endedAt! + 36_000) });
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
const D1 = "http://a.invalid", D2 = "https://b.invalid";
const ENT: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: "\u00a0",
  equals: "=", sol: "/", quest: "?", num: "#", colon: ":", tab: "\t", newline: "\n", period: ".", percnt: "%",
};
const ATTR_RE = /([^\s=/"'<>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s<>]+)))?/g;

const decodeHtml = (s: string) => s.replace(
  /&(?:([a-z]+);|#(\d+);?|#x([0-9a-f]+);?)/gi,
  (m, n?: string, d?: string, x?: string) => {
    if (n) return ENT[n.toLowerCase()] ?? m;
    const c = +(d || "0x" + x);
    return c > 0 && c <= 0x10ffff && (c < 0xd800 || c > 0xdfff) ? String.fromCodePoint(c) : "\ufffd";
  },
);

const stripUrl = (s: string) => {
  let a = 0, b = s.length;
  while (a < b && s.charCodeAt(a) <= 32) a++;
  while (b > a && s.charCodeAt(b - 1) <= 32) b--;
  return s.slice(a, b).replace(/[\t\r\n]/g, "");
};

/**
 * The last check before a cart reminder is sent (commerce-abandoned-cart-email-20261122,
 * cart-email-stop-at-send-20261123). Only an email carrying the store's cart stop link is looked at, so an order
 * confirmation is left alone. It throws rather than returning false, which EmDash would report as sent.
 * `CART_EMAIL_STOPPED` (the shopper stopped) and `CART_EMAIL_FINISHED` (paid, empty, expired, gone, mismatched carts,
 * or more than 16 distinct store cart capability IDs) are terminal: do not send and do not retry. `CART_EMAIL_UNREAD`
 * means the stop list, cart, or site origin could not be read: do not send, and retry the check later. `now` is Unix
 * seconds, overridable in tests whose clock is not the wall clock.
 */
export async function refuseStoppedCartEmail({ message }: EmailBeforeSendEvent, ctx: PluginContext, now?: number): Promise<EmailMessage> {
  if (!message || typeof message !== "object") return message;
  const origin = canonicalizeHttpOrigin(ctx.site?.url), ids = new Set<string>();
  let flags = 0;
  const parse = (raw: string, base: string): [string, boolean, boolean] | null => {
    try {
      const u = new URL(raw, base), id = /^\/cart\/c\/([^/]+)$/.exec(u.pathname)?.[1];
      return !id || u.username || u.password || !/^https?:$/.test(u.protocol)
        ? null
        : [id, u.searchParams.getAll("stop").includes("1"), u.origin === base];
    } catch { return null; }
  };
  const check = (raw: string, attr: boolean) => {
    if (attr) raw = stripUrl(raw);
    else {
      const Q = "\"'‘’‚“”„«»‹›", O = "([{" + Q, C = ")]}" + Q + ".,;:!?";
      let a = 0, e = raw.length;
      while (a < e && O.includes(raw[a]!)) a++;
      while (e > a && C.includes(raw[e - 1]!)) e--;
      raw = raw.slice(a, e);
      if (!raw.includes("cart")) return;
      const okPrefix = (p: number) => p > 0 && ("=" + O).includes(raw[p - 1]!) && !/^[a-z][a-z0-9+.-]*:./i.test(raw.slice(0, p - 1));
      const k = raw.indexOf("/"), m = raw.search(/https?:/i);
      if (m > 0 && m < k && okPrefix(m)) raw = raw.slice(m);
      else if (m && okPrefix(k)) raw = raw.slice(k);
      if (!/^(?:\/(?![/\\])|https?:|\/\/)/i.test(raw)) return;
    }
    const r1 = parse(raw, origin || D1);
    if (origin) {
      if (r1?.[2]) { ids.add(r1[0]); if (r1[1]) flags |= 2; }
    } else {
      const r2 = parse(raw, D2);
      if (r1?.[2] && r2?.[2] && r1[0] === r2[0] && r1[1] === r2[1]) { ids.add(r1[0]); if (r1[1]) flags |= 2; }
      else if (r1 || r2) flags |= (r1?.[1] || r2?.[1]) ? 4 : 1;
    }
  };
  const scanText = (s: string) => { for (const t of s.split(/[\s<>]+/)) if (t) check(t, false); };
  if (typeof message.text === "string") scanText(message.text);
  const html = message.html;
  if (typeof html === "string") {
    for (let i = 0, n = html.length; i < n;) {
      const lt = html.indexOf("<", i);
      if (lt !== i) scanText(decodeHtml(html.slice(i, lt < 0 ? n : lt)));
      if (lt < 0) break;
      if (html.startsWith("<!--", lt)) {
        const end = html.indexOf("-->", lt + 4);
        i = end < 0 ? n : end + 3;
        continue;
      }
      if (!/[a-z/!]/i.test(html[lt + 1] ?? "")) { i = lt + 1; continue; }
      let j = lt + 1;
      for (let eq = 0; j < n && html[j] !== ">"; j++) {
        const c = html[j]!;
        if (eq && (c === '"' || c === "'")) { j = html.indexOf(c, j + 1); if (j < 0) j = n; eq = 0; }
        else eq = c === "=" ? 1 : c > " " ? 0 : eq;
      }
      if (j >= n) break;
      const head = html.slice(lt + 1, j), tm = /^([a-z0-9-]+)/i.exec(head), tag = tm?.[1]?.toLowerCase() ?? "";
      i = j + 1;
      if (!tag) continue;
      if (tag === "script" || tag === "style" || tag === "template") {
        const closeRe = new RegExp(`</${tag}[\\s/>]`, "gi");
        closeRe.lastIndex = i;
        const m = closeRe.exec(html);
        i = m ? (html.indexOf(">", m.index) + 1 || n) : n;
        continue;
      }
      const seen = new Set<string>();
      for (const a of head.slice(tm![0].length).matchAll(ATTR_RE)) {
        const name = a[1]!.toLowerCase(), val = a[2] ?? a[3] ?? a[4];
        if (seen.has(name)) continue;
        seen.add(name);
        if (val === undefined) continue;
        if (name === "href" && (tag === "a" || tag === "area") || name === "action" && tag === "form" ||
            name === "formaction" && (tag === "button" || tag === "input") ||
            name === "src" && "img,iframe,input,embed,frame".split(",").includes(tag)) check(decodeHtml(val), true);
      }
    }
  }
  if (flags < 2) return message;
  let state = 0;
  const sec = () => now ?? Math.floor(Date.now() / 1000);
  const live = (c: { value: CheckoutRecord } | null | undefined, t: number) => cartLines(c?.value, t).length;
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
        const t2 = sec(), c2 = await read();
        if (live(c2, t2)) { if (c1!.revision !== c2!.revision) throw 0; state = 1; }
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
