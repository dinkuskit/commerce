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

/** Linear-time token scan: quoted attribute values (`href="..."`) stay intact even with apostrophes/spaces. */
const TOKEN = /(?:^|[\s<>])[a-z][a-z0-9_-]*\s*=\s*(?:"([^"\r\n<>]*)"|'([^'\r\n<>]*)')|"([^"\r\n\s<>]*)"|([^\s<>]+)/gi;

function stopId(message: EmailMessage, siteUrl: string | undefined): string | undefined {
  const origin = canonicalizeHttpOrigin(siteUrl);
  let unverified = false;
  for (const part of [message.text, message.html]) {
    if (typeof part !== "string" || !part.includes("/cart/c/")) continue;
    for (const m of part.matchAll(TOKEN)) {
      let raw = (m[1] ?? m[2] ?? m[3] ?? m[4] ?? "").trim();
      if (!raw.includes("/cart/c/")) continue;
      if (m[4]) raw = raw.replace(/^href=/i, "").replace(/^[[(<"']+/, "").replace(/[\])>"'.,;!]+$/, "");
      raw = raw.replaceAll("&amp;", "&");
      const rel = raw.startsWith("/cart/c/");
      if (!rel && !/^(?:https?:)?\/\//i.test(raw)) continue;
      try {
        const parsed = new URL(raw, origin ?? "https://local.invalid");
        if (parsed.username || parsed.password || !parsed.pathname.startsWith("/cart/c/") || parsed.searchParams.get("stop") !== "1") continue;
        const id = parsed.pathname.slice(8).split("/")[0];
        if (!id) continue;
        if (rel) return id;
        if (origin && parsed.origin === origin) return id;
        if (!origin) unverified = true;
      } catch {}
    }
  }
  if (unverified) throw Error("CART_EMAIL_UNREAD: This cart could not be read.");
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
  const id = stopId(message, ctx.site?.url);
  if (id === undefined) return message;
  let stopped = false, lines = 0;
  try {
    const key = await stopKey(message.to), stops = ctx.storage[CART_EMAIL_STOPS]!;
    stopped = !!(await stops.get(key));
    if (!stopped) {
      const cap = await (ctx.storage.checkout_guest_capabilities as StorageCollection<GuestCapabilityRecord>).get(id);
      const cart = cap?.cartId ? await (ctx.storage.checkout_carts as StorageCollection<CheckoutRecord>).get(cap.cartId) : undefined;
      lines = cartLines(cart ?? undefined, now ?? Math.floor(Date.now() / 1000)).length;
      if (lines) stopped = !!(await stops.get(key));
    }
  } catch {
    throw Error("CART_EMAIL_UNREAD: This cart could not be read.");
  }
  if (stopped) throw Error("CART_EMAIL_STOPPED: This shopper stopped cart emails.");
  if (!lines) throw Error("CART_EMAIL_FINISHED: This cart is paid or empty.");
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
