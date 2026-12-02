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
const D1 = "http://a.invalid", D2 = "http://b.invalid";
const LATIN1: Record<string, string> = Object.fromEntries(
  "nbsp iexcl cent pound curren yen brvbar sect uml copy ordf laquo not shy reg macr deg plusmn sup2 sup3 acute micro para middot cedil sup1 ordm raquo frac14 frac12 frac34 iquest Agrave Aacute Acirc Atilde Auml Aring AElig Ccedil Egrave Eacute Ecirc Euml Igrave Iacute Icirc Iuml ETH Ntilde Ograve Oacute Ocirc Otilde Ouml times Oslash Ugrave Uacute Ucirc Uuml Yacute THORN szlig agrave aacute acirc atilde auml aring aelig ccedil egrave eacute ecirc euml igrave iacute icirc iuml eth ntilde ograve oacute ocirc otilde ouml divide oslash ugrave uacute ucirc uuml yacute thorn yuml"
    .split(" ").map((name, i) => [name, String.fromCodePoint(0xa0 + i)]),
);
const ENT: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", nonbreakingspace: "\u00a0",
  quot: '"', apos: "'", equals: "=", sol: "/", quest: "?", num: "#", colon: ":",
  tab: "\t", newline: "\n", period: ".", percnt: "%",
  ensp: "\u2002", emsp: "\u2003", emsp13: "\u2004", emsp14: "\u2005",
  numsp: "\u2007", puncsp: "\u2008", thinsp: "\u2009", thinspace: "\u2009",
  hairsp: "\u200a", verythinspace: "\u200a", mediumspace: "\u205f", thickspace: "\u205f\u200a",
  semi: ";", comma: ",", plus: "+", lowbar: "_", hyphen: "-", dash: "-", lpar: "(", rpar: ")",
  oelig: "\u0153", scaron: "\u0161", yuml: "\u00ff",
};
const LEGACY_ASCII = /^(?:amp|lt|gt|quot)$/i;
const W = "\\t\\n\\f\\r ";
const BREAK_TAG = /^\/?(?:address|area|article|aside|audio|base|blockquote|body|br|button|canvas|caption|col|colgroup|dd|details|dialog|dir|div|dl|dt|embed|fieldset|figcaption|figure|footer|form|frame|frameset|h[1-6]|head|header|hgroup|hr|html|iframe|img|input|li|link|listing|main|map|marquee|menu|meta|nav|noframes|noscript|object|ol|optgroup|option|p|param|picture|plaintext|pre|script|search|section|select|source|style|summary|svg|table|tbody|td|template|textarea|tfoot|th|thead|title|tr|track|ul|video|xmp)$/;
const isLinkAttr = (tag: string, name: string) =>
  (name === "href" && (tag === "a" || tag === "area")) ||
  (name === "xlink:href" && tag === "a") ||
  (name === "action" && tag === "form") ||
  (name === "formaction" && (tag === "button" || tag === "input")) ||
  (name === "src" && /^(?:img|iframe|input|embed|frame)$/.test(tag));

const decodeHtml = (s: string) => s.replace(
  /&(?:([a-z][a-z0-9]*);|([a-z][a-z0-9]*)(?![0-9a-z=])|#(\d+);?|#x([0-9a-f]+);?)/gi,
  (m: string, a?: string, b?: string, d?: string, x?: string): string => {
    const raw = a || b;
    if (raw) {
      if (Object.hasOwn(LATIN1, raw)) return LATIN1[raw]!;
      const k = raw.toLowerCase();
      if (a ? Object.hasOwn(ENT, k) : LEGACY_ASCII.test(k)) return ENT[k]!;
      return m;
    }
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
 * `CART_EMAIL_STOPPED` (the shopper stopped) and `CART_EMAIL_FINISHED` (paid, empty, expired, gone, mismatched carts,
 * or more than 16 distinct store cart capability IDs) are terminal: do not send and do not retry. `CART_EMAIL_UNREAD`
 * means the stop list, cart, or site origin could not be read: do not send, and retry the check later. `now` is Unix
 * seconds, overridable in tests whose clock is not the wall clock.
 */
export async function refuseStoppedCartEmail({ message }: EmailBeforeSendEvent, ctx: PluginContext, now?: number): Promise<EmailMessage> {
  const origin = canonicalizeHttpOrigin(ctx.site?.url), ids = new Set<string>();
  let flags = 0, docBase1 = "", docBase2 = "", buf = "";
  const check = (raw: string, attr: boolean) => {
    const b1 = attr ? docBase1 : "", b2 = attr ? docBase2 : "";
    if (attr) raw = raw.replace(/[\t\r\n]/g, "").replace(/^[\x00- ]+/, "");
    else {
      raw = raw.replace(/^[([{"']+/, "");
      let e = raw.length;
      while (e && ")]}\"'.,;:!?".includes(raw[e - 1]!)) e--;
      raw = raw.slice(0, e);
      if (!raw.includes("cart")) return;
      const okPrefix = (p: number) => p > 0 && "=([{\"'".includes(raw[p - 1]!) && !/^[a-z][a-z0-9+.-]*:[^([{"']/i.test(raw.slice(0, p));
      const k = raw.indexOf("/"), m = raw.search(/https?:\/\//i);
      if (m > 0 && m < k && okPrefix(m)) raw = raw.slice(m);
      else if (m && okPrefix(k)) raw = raw.slice(k);
    }
    const rel = /^\/(?![/\\])/.test(raw);
    if (!b1 && !rel && !/^(?:https?:)?\/\//i.test(raw)) return;
    try {
      const u = new URL(raw, b1 || origin || D1), id = /^\/cart\/c\/([^/]+)$/.exec(u.pathname)?.[1];
      if (!id || u.username + u.password || !/^https?:/.test(u.href)) return;
      const isStop = u.searchParams.getAll("stop").includes("1");
      if (origin) {
        if (u.origin === origin) { ids.add(id); if (isStop) flags |= 2; }
      } else {
        const u2 = new URL(raw, b2 || D2);
        if (u.origin === D1 && u2.origin === D2) { ids.add(id); if (isStop) flags |= 2; }
        else flags |= isStop ? 4 : 1;
      }
    } catch {}
  };
  const flush = (s = buf) => { for (const t of s.split(/[\s<>]+/)) check(t, false); buf = ""; };
  if (typeof message.text === "string") flush(message.text.replace(/&amp;/gi, "&"));
  const html = message.html;
  if (typeof html === "string") {
    const n = html.length, foreignStack: number[] = [];
    let foreign = 0, templateDepth = 0;
    for (let i = 0; i < n;) {
      const lt = html.indexOf("<", i);
      if (!templateDepth) buf += decodeHtml(html.slice(i, lt < 0 ? n : lt));
      if (lt < 0) break;
      if (html.startsWith("<!--", lt)) {
        const r = /--!?>/g;
        r.lastIndex = lt + (html[lt + 4] === "!" ? 4 : 2);
        i = r.exec(html) ? r.lastIndex : n;
        continue;
      }
      i = lt + 1;
      if (!/[a-z/!]/i.test(html[i] ?? "")) { if (!templateDepth) flush(); continue; }
      for (let eq = 0; i < n && html[i] !== ">" && html[i] !== "<"; i++) {
        const c = html[i]!;
        if (eq && (c === '"' || c === "'")) { i = html.indexOf(c, i + 1); if (i < 0) i = n; eq = 0; }
        else eq = c === "=" ? 1 : c > " " ? 0 : eq;
      }
      const head = html.slice(lt + 1, i), tagMatch = /^(\/?[a-z0-9]+)(?=[ \t\n\f\r/>]|$)/i.exec(head);
      const tag = tagMatch?.[1]?.toLowerCase() ?? "";
      if (!templateDepth && (!tag || BREAK_TAG.test(tag))) flush();
      let selfClose = false;
      if (tag && tag[0] !== "/") {
        let p = tagMatch![0].length;
        const hLen = head.length;
        while (p < hLen) {
          while (p < hLen && /[\t\n\f\r ]/.test(head[p]!)) p++;
          if (p >= hLen) break;
          if (head[p] === "/") {
            p++;
            if (p === hLen) selfClose = true;
            continue;
          }
          const ns = p;
          while (p < hLen && !/[\t\n\f\r =/]/.test(head[p]!)) p++;
          const name = head.slice(ns, p).toLowerCase();
          while (p < hLen && /[\t\n\f\r ]/.test(head[p]!)) p++;
          if (head[p] !== "=") continue;
          p++;
          while (p < hLen && /[\t\n\f\r ]/.test(head[p]!)) p++;
          let val = "";
          if (head[p] === '"' || head[p] === "'") {
            const q = head[p++]!, ve = head.indexOf(q, p);
            val = head.slice(p, ve < 0 ? hLen : ve);
            p = ve < 0 ? hLen : ve + 1;
          } else {
            const vs = p;
            while (p < hLen && !/[\t\n\f\r ]/.test(head[p]!)) p++;
            val = head.slice(vs, p);
          }
          if (!templateDepth) {
            if (tag === "base" && name === "href" && !docBase1) {
              const clean = decodeHtml(val).replace(/[\t\r\n]/g, "").replace(/^[\x00- ]+/, "");
              try {
                docBase1 = new URL(clean, origin || D1).href;
                if (!origin) docBase2 = new URL(clean, D2).href;
              } catch {}
            } else if (isLinkAttr(tag, name)) {
              check(decodeHtml(val), true);
            }
          }
        }
      }
      if (html[i] === ">") i++;
      if (tag === "template" && !(foreign && selfClose)) { foreignStack.push(foreign); foreign = 0; templateDepth++; }
      else if (tag === "/template" && templateDepth) { templateDepth--; foreign = foreignStack.pop() ?? 0; }
      else if ((tag === "svg" || tag === "math") && !selfClose) foreign++;
      else if ((tag === "/svg" || tag === "/math") && foreign) foreign--;
      if ((tag === "style" || tag === "script" || (!foreign && /^(?:textarea|title|xmp|iframe|noembed|noframes)$/.test(tag))) && !(foreign && selfClose)) {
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
