import type { EmailBeforeSendEvent, EmailMessage, PluginContext, StorageCollection } from "emdash";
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

const LINK_ATTR = /^(?:href|action|formaction|src)$/i;
const HTML_ATTR = /(?<=[\s/"'])([^\s=/"'<>]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s<>]+))/g;
const HTTP_OR_PROTO = /^(?:https?:)?\/\//i;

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
  const origin = canonicalizeHttpOrigin(ctx.site?.url), ids = new Set<string>();
  let unverified = false;
  const check = (token: string, attr: boolean) => {
    let strict = false, raw = token.replace(
      /&(?:(amp(?:;|(?![0-9a-z=]))|(?:equals|sol|quest|num|colon|tab|newline);)|#(\d+);?|#x([0-9a-f]+);?)/gi,
      (m: string, n?: string, d?: string, x?: string): string => {
        if (n) return n[1]!.toLowerCase() === "e" ? "\n" : "&=/?#:\t"["aesqnct".indexOf(n[0]!.toLowerCase())]!;
        const c = d ? +d : parseInt(x!, 16);
        return c > 0 && c <= 0x10ffff ? String.fromCodePoint(c) : m;
      },
    );
    if (attr) raw = raw.replace(/[\t\r\n]/g, "").trim();
    else {
      let a = 0, b = raw.length;
      while (a < b && "([{\"'<".includes(raw[a]!)) a++;
      while (b > a && ")]}\"'.,;:!?>".includes(raw[b - 1]!)) b--;
      raw = raw.slice(a, b);
    }
    if (!raw.includes("cart")) return;
    if (!attr && raw[0] !== "/" && !HTTP_OR_PROTO.test(raw)) {
      const k = raw.indexOf("/"), m = raw.search(/https?:\/\//i);
      if (m > 0 && m < k) raw = raw.slice(m);
      else if (k > 0 && ":=([{\"'<".includes(raw[k - 1]!)) {
        strict = raw[k - 1] === ":" && raw[k + 1] === "/";
        raw = raw.slice(k);
      }
    }
    const rel = /^\/(?![/\\])/.test(raw);
    if (!rel && !HTTP_OR_PROTO.test(raw)) return;
    try {
      const base = origin ?? "http://x", u = new URL(raw, base);
      const id = /^\/cart\/c\/([^/]+)$/.exec(u.pathname)?.[1];
      if (!id || u.username + u.password || !u.searchParams.getAll("stop").includes("1")) return;
      if ((rel || origin) && u.origin === base) ids.add(id);
      else if (!origin && !strict) unverified = true;
    } catch {}
  };
  const emit = (s: string) => { for (const t of s.split(/[\s<>]+|,(?=https?:|\/\/)/i)) check(t, false); };
  if (typeof message.text === "string") emit(message.text);
  const html = message.html;
  if (typeof html === "string") {
    const low = html.toLowerCase(), n = html.length, to = (k: number, d = 0) => k < 0 ? n : k + d;
    for (let i = 0; i < n;) {
      const lt = html.indexOf("<", i);
      emit(html.slice(i, to(lt)));
      if (lt < 0) break;
      if (html.startsWith("<!--", lt)) { i = to(html.indexOf("-->", lt + 4), 3); continue; }
      if (!/[a-z/!]/.test(low[lt + 1] ?? "")) { i = lt + 1; continue; }
      i = lt + 1;
      for (let eq = 0; i < n && html[i] !== ">" && html[i] !== "<"; i++) {
        const c = html[i]!;
        if (eq && (c === '"' || c === "'")) { i = to(html.indexOf(c, i + 1)); eq = 0; }
        else eq = c === "=" ? 1 : c > " " ? 0 : eq;
      }
      const head = html.slice(lt + 1, i);
      for (const m of head.matchAll(HTML_ATTR)) {
        if (LINK_ATTR.test(m[1]!)) check(m[2] ?? m[3] ?? m[4]!, true);
      }
      if (html[i] === ">") i++;
      const tag = /^(style|script)(?=[\s/>]|$)/i.exec(head)?.[1];
      if (tag) i = to(low.indexOf(`</${tag.toLowerCase()}`, i));
    }
  }
  if (!unverified && !ids.size) return message;
  let stopped = false, ok = false;
  const live = (c: CheckoutRecord | null | undefined) => !!cartLines(c ?? undefined, now ?? Math.floor(Date.now() / 1000)).length;
  try {
    if (unverified) throw 0;
    const key = await stopKey(message.to), { [CART_EMAIL_STOPS]: stops, checkout_guest_capabilities: capStore, checkout_carts: carts } = ctx.storage;
    stopped = !!(await stops!.get(key));
    if (!stopped && ids.size <= 4) {
      const caps = await Promise.all([...ids].map((id) => (capStore as StorageCollection<GuestCapabilityRecord>).get(id)));
      const cartId = caps[0]?.cartId;
      if (cartId && caps.every((c) => c?.cartId === cartId) && live(await (carts as StorageCollection<CheckoutRecord>).get(cartId))) {
        const [c2, s2] = await Promise.all([(carts as StorageCollection<CheckoutRecord>).get(cartId), stops!.get(key)]);
        stopped = !!s2;
        ok = !stopped && live(c2);
      }
    }
  } catch {
    throw Error("CART_EMAIL_UNREAD: This cart could not be read.");
  }
  if (stopped) throw Error("CART_EMAIL_STOPPED: This shopper stopped cart emails.");
  if (!ok) throw Error("CART_EMAIL_FINISHED: This cart is paid or empty.");
  return message;
}

function mailOf(input: unknown): { to: string; text: string; html?: string } | undefined {
  if (!input || typeof input !== "object" || Array.isArray(input)) return;
  const { to, text, html } = input as Record<string, unknown>;
  if (!/^(?:html,)?text,to$/.test(Object.keys(input).sort().join(",")) || typeof to !== "string" || typeof text !== "string" || (html !== undefined && typeof html !== "string")) return;
  return html === undefined ? { to, text } : { to, text, html };
}

/**
 * `POST checkout/cart-email`. The store's own code asks the same question the send-time hook answers, with nobody
 * signed in. `{ send: true }` may go. `{ send: false, terminal: true, code }` must not be retried.
 * A cart that cannot be read fails with `CART_EMAIL_UNREAD` (503): do not send, and ask again later.
 */
export async function checkCartEmail(route: { input: unknown; user?: unknown }, ctx: PluginContext) {
  if (route.user) door("STORE_ONLY", "Only the store's own code may use this door.", 403);
  const mail = mailOf(route.input);
  if (!mail) door("BAD_CART_EMAIL", "Name the recipient and the email.", 400);
  try {
    await refuseStoppedCartEmail({ message: { ...mail, subject: "" }, source: "store" }, ctx);
    return { send: true };
  } catch (error) {
    const [code, words] = error instanceof Error ? error.message.split(": ") : [];
    if (code === "CART_EMAIL_UNREAD") door(code, words!, 503);
    if (code === "CART_EMAIL_FINISHED" || code === "CART_EMAIL_STOPPED") return { send: false, terminal: true, code };
    throw error;
  }
}
