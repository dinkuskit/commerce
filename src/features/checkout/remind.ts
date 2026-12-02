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

const ATTR = /^[a-z][\w-]*$/i;

const decodeHtml = (s: string) => s.replace(/&(?:amp(?:;|(?![0-9a-z=]))|#(\d+);?|#x([0-9a-f]+);?)/gi, (m, d, x) => {
  const c = d ? +d : x ? parseInt(x, 16) : 38;
  return c > 0 && c <= 0x10ffff ? String.fromCodePoint(c) : m;
});

/** Collects all unique local cart-stop capability IDs in O(n) time without regex backtracking. */
function stopIds(message: EmailMessage, siteUrl: string | undefined): string[] {
  const origin = canonicalizeHttpOrigin(siteUrl), ids = new Set<string>();
  let unverified = false;
  const check = (token: string, attr: boolean, isHtml: boolean) => {
    let raw = isHtml ? decodeHtml(token) : token.replace(/&amp;/gi, "&");
    if (attr) raw = raw.replace(/[\t\r\n]/g, "").trim();
    else {
      let a = 0, b = raw.length;
      while (a < b && "([{\"'<".includes(raw[a]!)) a++;
      while (b > a && ")]}\"'.,;:!?>".includes(raw[b - 1]!)) b--;
      raw = raw.slice(a, b);
    }
    const rel = raw.startsWith("/cart/c/");
    if (!rel && (!raw.includes("/cart/c/") || !/^(?:https?:)?\/\//i.test(raw))) return;
    try {
      const u = new URL(raw, origin ?? "http://x");
      const id = u.pathname.startsWith("/cart/c/") ? u.pathname.slice(8).split("/")[0] : "";
      if (!id || u.username || u.password || !u.searchParams.getAll("stop").includes("1")) return;
      if (rel || (origin && u.origin === origin)) ids.add(id);
      else if (!origin) unverified = true;
    } catch {}
  };
  const emit = (s: string, isHtml: boolean) => { for (const t of s.split(/\s+/)) if (t) check(t, false, isHtml); };
  if (typeof message.text === "string" && message.text.includes("/cart/c/")) emit(message.text, false);
  const html = message.html;
  if (typeof html === "string" && (html.includes("/cart/c/") || html.includes("&#"))) {
    for (let i = 0, n = html.length; i < n;) {
      const lt = html.indexOf("<", i);
      emit(html.slice(i, lt < 0 ? n : lt), true);
      if (lt < 0) break;
      if (html.startsWith("<!--", lt)) { const e = html.indexOf("-->", lt + 4); i = e < 0 ? n : e + 3; continue; }
      if (!/[a-z/!]/i.test(html[lt + 1] ?? "")) { i = lt + 1; continue; }
      for (i = lt + 1; i < n && html[i] !== ">" && html[i] !== "<";) {
        const c = html[i]!;
        if (c === '"' || c === "'") {
          const e = html.indexOf(c, i + 1);
          check(html.slice(i + 1, e < 0 ? n : e), true, true);
          i = e < 0 ? n : e + 1;
        } else if (c <= " ") i++;
        else {
          const a = i;
          let eq = -1, attr = false;
          while (i < n && html[i]! > " " && html[i] !== ">" && html[i] !== "<") {
            if (html[i] === "=" && eq < 0 && (eq = i - a, attr = ATTR.test(html.slice(a, i))) && (html[i + 1] === '"' || html[i + 1] === "'")) { i++; eq = -2; break; }
            i++;
          }
          if (eq !== -2) check(html.slice(attr ? a + eq + 1 : a, i), attr, true);
        }
      }
      if (html[i] === ">") i++;
    }
  }
  if (unverified) throw Error("CART_EMAIL_UNREAD: This cart could not be read.");
  return [...ids];
}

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
  const ids = stopIds(message, ctx.site?.url);
  if (!ids.length) return message;
  let stopped = false;
  const carts: (CheckoutRecord | undefined)[] = [];
  const live = (c: CheckoutRecord | undefined) => cartLines(c, now ?? Math.floor(Date.now() / 1000)).length > 0;
  const allLive = () => carts.length === ids.length && carts.every(live);
  try {
    const key = await stopKey(message.to), stops = ctx.storage[CART_EMAIL_STOPS]!;
    stopped = !!(await stops.get(key));
    if (!stopped) {
      for (const id of ids) {
        const cap = await (ctx.storage.checkout_guest_capabilities as StorageCollection<GuestCapabilityRecord>).get(id);
        const cart = cap?.cartId ? (await (ctx.storage.checkout_carts as StorageCollection<CheckoutRecord>).get(cap.cartId)) ?? undefined : undefined;
        carts.push(cart);
        if (!live(cart)) break;
      }
      if (allLive()) stopped = !!(await stops.get(key));
    }
  } catch {
    throw Error("CART_EMAIL_UNREAD: This cart could not be read.");
  }
  if (stopped) throw Error("CART_EMAIL_STOPPED: This shopper stopped cart emails.");
  if (!allLive()) throw Error("CART_EMAIL_FINISHED: This cart is paid or empty.");
  return message;
}

function mailOf(input: unknown): { to: string; text: string; html?: string } | undefined {
  if (!input || typeof input !== "object" || Array.isArray(input)) return;
  const body = input as Record<string, unknown>;
  const keys = Object.keys(body).sort().join(",");
  if ((keys !== "text,to" && keys !== "html,text,to") || typeof body.to !== "string" || typeof body.text !== "string" || body.html !== undefined && typeof body.html !== "string") return;
  return { to: body.to, text: body.text, ...(typeof body.html === "string" ? { html: body.html } : {}) };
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
    const code = error instanceof Error ? error.message.split(":")[0] : "";
    if (code === "CART_EMAIL_UNREAD") door("CART_EMAIL_UNREAD", "This cart could not be read.", 503);
    if (code === "CART_EMAIL_FINISHED" || code === "CART_EMAIL_STOPPED") return { send: false, terminal: true, code };
    throw error;
  }
}
