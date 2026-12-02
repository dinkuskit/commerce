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
const LATIN1: Record<string, string> = {};
const NAMED: Record<string, string> = {
  inodot: "\u0131", fnof: "\u0192", jmath: "\u0237",
  sigmaf: "\u03c2", varsigma: "\u03c2", sigmav: "\u03c2",
  thetasym: "\u03d1", vartheta: "\u03d1", thetav: "\u03d1",
  upsih: "\u03d2", Upsi: "\u03d2", varphi: "\u03d5", phiv: "\u03d5", straightphi: "\u03d5",
  piv: "\u03d6", varpi: "\u03d6", Gammad: "\u03dc", gammad: "\u03dd", digamma: "\u03dd",
  varkappa: "\u03f0", kappav: "\u03f0", varrho: "\u03f1", rhov: "\u03f1",
  varepsilon: "\u03f5", epsiv: "\u03f5", straightepsilon: "\u03f5", epsi: "\u03b5", upsi: "\u03c5",
  ohm: "\u2126", angst: "\u212b", mho: "\u2127", ell: "\u2113", planckh: "\u210e",
  planck: "\u210f", hbar: "\u210f", hslash: "\u210f",
  real: "\u211c", Re: "\u211c", Rfr: "\u211c", image: "\u2111", Im: "\u2111", Ifr: "\u2111",
  Imaginaries: "\u2110", weierp: "\u2118", wp: "\u2118",
  alefsym: "\u2135", aleph: "\u2135", beth: "\u2136", gimel: "\u2137", daleth: "\u2138",
  complexes: "\u2102", Copf: "\u2102", quaternions: "\u210d", Hopf: "\u210d",
  naturals: "\u2115", Nopf: "\u2115", primes: "\u2119", Popf: "\u2119",
  rationals: "\u211a", Qopf: "\u211a", reals: "\u211d", Ropf: "\u211d", integers: "\u2124", Zopf: "\u2124",
  Cfr: "\u212d", Hfr: "\u210c", Poincareplane: "\u210c", Zfr: "\u2128",
  bernou: "\u212c", Bernoullis: "\u212c", Bscr: "\u212c", Escr: "\u2130",
  Fscr: "\u2131", Fouriertrf: "\u2131", Hscr: "\u210b", HilbertSpace: "\u210b",
  Iscr: "\u2110", Lscr: "\u2112", Laplacetrf: "\u2112", Mscr: "\u2133", Mellintrf: "\u2133",
  Rscr: "\u211b", escr: "\u212f", gscr: "\u210a", oscr: "\u2134", order: "\u2134", orderof: "\u2134",
};
const addEnt = (map: Record<string, string>, base: number, names: string) => {
  names.split(" ").forEach((n, i) => { if (n !== "-") map[n] = String.fromCodePoint(base + i); });
};
addEnt(LATIN1, 0xa0, "nbsp iexcl cent pound curren yen brvbar sect uml copy ordf laquo not shy reg macr deg plusmn sup2 sup3 acute micro para middot cedil sup1 ordm raquo frac14 frac12 frac34 iquest Agrave Aacute Acirc Atilde Auml Aring AElig Ccedil Egrave Eacute Ecirc Euml Igrave Iacute Icirc Iuml ETH Ntilde Ograve Oacute Ocirc Otilde Ouml times Oslash Ugrave Uacute Ucirc Uuml Yacute THORN szlig agrave aacute acirc atilde auml aring aelig ccedil egrave eacute ecirc euml igrave iacute icirc iuml eth ntilde ograve oacute ocirc otilde ouml divide oslash ugrave uacute ucirc uuml yacute thorn yuml");
addEnt(NAMED, 0x100, "Amacr amacr Abreve abreve Aogon aogon Cacute cacute Ccirc ccirc Cdot cdot Ccaron ccaron Dcaron dcaron Dstrok dstrok Emacr emacr - - Edot edot Eogon eogon Ecaron ecaron Gcirc gcirc Gbreve gbreve Gdot gdot Gcedil - Hcirc hcirc Hstrok hstrok Itilde itilde Imacr imacr - - Iogon iogon Idot imath IJlig ijlig Jcirc jcirc Kcedil kcedil kgreen Lacute lacute Lcedil lcedil Lcaron lcaron Lmidot lmidot Lstrok lstrok Nacute nacute Ncedil ncedil Ncaron ncaron napos ENG eng Omacr omacr - - Odblac odblac OElig oelig Racute racute Rcedil rcedil Rcaron rcaron Sacute sacute Scirc scirc Scedil scedil Scaron scaron Tcedil tcedil Tcaron tcaron Tstrok tstrok Utilde utilde Umacr umacr Ubreve ubreve Uring uring Udblac udblac Uogon uogon Wcirc wcirc Ycirc ycirc Yuml Zacute zacute Zdot zdot Zcaron zcaron");
"Alpha Beta Gamma Delta Epsilon Zeta Eta Theta Iota Kappa Lambda Mu Nu Xi Omicron Pi Rho - Sigma Tau Upsilon Phi Chi Psi Omega".split(" ").forEach((n, i) => {
  if (n !== "-") { NAMED[n] = String.fromCodePoint(0x391 + i); NAMED[n.toLowerCase()] = String.fromCodePoint(0x3b1 + i); }
});
"A B V G D IE ZH Z I J K L M N O P R S T U F KH TS CH SH SHCH HARD Y SOFT E YU YA".split(" ").forEach((n, i) => {
  NAMED[n + "cy"] = String.fromCodePoint(0x410 + i); NAMED[n.toLowerCase() + "cy"] = String.fromCodePoint(0x430 + i);
});
"IO DJ GJ Juk DS Iuk YI Jser LJ NJ TSH KJ - Ubr DZ".split(" ").forEach((n, i) => {
  if (n !== "-") { NAMED[n + "cy"] = String.fromCodePoint(0x401 + i); NAMED[n.toLowerCase() + "cy"] = String.fromCodePoint(0x451 + i); }
});
for (let i = 0; i < 26; i++) {
  const U = String.fromCharCode(65 + i), l = String.fromCharCode(97 + i);
  for (const [k, cp] of [
    [U + "opf", 0x1d538 + i], [l + "opf", 0x1d552 + i],
    [U + "fr", 0x1d504 + i], [l + "fr", 0x1d51e + i],
    [U + "scr", 0x1d49c + i], [l + "scr", 0x1d4b6 + i],
  ] as const) {
    if (!Object.hasOwn(NAMED, k)) NAMED[k] = String.fromCodePoint(cp);
  }
}
const ENT: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", nonbreakingspace: "\u00a0",
  quot: '"', apos: "'", equals: "=", sol: "/", quest: "?", num: "#", colon: ":",
  tab: "\t", newline: "\n", period: ".", percnt: "%",
  ensp: "\u2002", emsp: "\u2003", emsp13: "\u2004", emsp14: "\u2005",
  numsp: "\u2007", puncsp: "\u2008", thinsp: "\u2009", thinspace: "\u2009",
  hairsp: "\u200a", verythinspace: "\u200a", mediumspace: "\u205f", thickspace: "\u205f\u200a",
  semi: ";", comma: ",", plus: "+", lowbar: "_", hyphen: "-", dash: "-", lpar: "(", rpar: ")",
};
const LEGACY_ASCII = /^(?:amp|lt|gt|quot)$/i;
const W = "\\t\\n\\f\\r ";
const BREAK_TAG = /^\/?(?:address|applet|area|article|aside|audio|base|basefont|bgsound|blockquote|body|br|button|canvas|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|embed|fieldset|figcaption|figure|footer|form|frame|frameset|h[1-6]|head|header|hgroup|hr|html|iframe|img|input|isindex|keygen|legend|li|link|listing|main|map|marquee|menu|menuitem|meta|multicol|nav|noembed|noframes|noscript|object|ol|optgroup|option|p|param|picture|plaintext|pre|script|search|section|select|source|style|summary|svg|table|tbody|td|template|textarea|tfoot|th|thead|title|tr|track|ul|video|xmp)$/;
const TRACKED_NS = /^(?:svg|math|foreignobject|desc|title|mtext|mi|mo|mn|ms|annotation-xml)$/;

const decodeHtml = (s: string) => s.replace(
  /&(?:([a-z][a-z0-9]*);|([a-z][a-z0-9]*)(?![0-9a-z=])|#(\d+);?|#x([0-9a-f]+);?)/gi,
  (m: string, a?: string, b?: string, d?: string, x?: string): string => {
    const raw = a || b;
    if (raw) {
      if (Object.hasOwn(LATIN1, raw)) return LATIN1[raw]!;
      if (a && Object.hasOwn(NAMED, raw)) return NAMED[raw]!;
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
  const check = (raw: string, attr: boolean, fromHtml: boolean) => {
    const b1 = fromHtml ? docBase1 : "", b2 = fromHtml ? docBase2 : "";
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
    if (attr) {
      if (!b1 && !/^[/\\]|^https?:/i.test(raw)) return;
    } else if (!/^\/(?![/\\])/.test(raw) && !/^(?:https?:)?\/\//i.test(raw)) return;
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
  if (typeof message.text === "string") {
    for (const t of message.text.split(/[\s<>]+/)) check(t, false, false);
  }
  const html = message.html;
  if (typeof html === "string") {
    type NsEntry = { tag: string; ns: "h" | "s" | "m" };
    type TplFrame = { nsStack: NsEntry[]; nsCounts: Map<string, number> };
    const n = html.length, tplStack: TplFrame[] = [], htmlLinks: string[] = [], htmlTexts: string[] = [];
    let nsStack: NsEntry[] = [], nsCounts = new Map<string, number>(), templateDepth = 0, seenBase = false;
    const curNs = () => nsStack.at(-1)?.ns ?? "h";
    const pushNs = (tag: string, ns: "h" | "s" | "m") => { nsStack.push({ tag, ns }); nsCounts.set(tag, (nsCounts.get(tag) ?? 0) + 1); };
    const flushHtml = () => { if (buf) { htmlTexts.push(buf); buf = ""; } };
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
      if (!/[a-z/!]/i.test(html[i] ?? "")) { if (!templateDepth) flushHtml(); continue; }
      for (let eq = 0; i < n && html[i] !== ">" && html[i] !== "<"; i++) {
        const c = html[i]!;
        if (eq && (c === '"' || c === "'")) { i = html.indexOf(c, i + 1); if (i < 0) i = n; eq = 0; }
        else eq = c === "=" ? 1 : c > " " ? 0 : eq;
      }
      const head = html.slice(lt + 1, i), tagMatch = /^(\/?[a-z0-9-]+)(?=[ \t\n\f\r/>]|$)/i.exec(head);
      const tag = tagMatch?.[1]?.toLowerCase() ?? "", ns = curNs(), isForeign = ns !== "h";
      if (!templateDepth && (!tag || BREAK_TAG.test(tag))) flushHtml();
      let selfClose = false;
      const attrs = new Map<string, string>();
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
          const nsStart = p;
          while (p < hLen && !/[\t\n\f\r =/]/.test(head[p]!)) p++;
          const name = head.slice(nsStart, p).toLowerCase();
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
          if (!attrs.has(name)) attrs.set(name, val);
        }
        if (!templateDepth) {
          if (!isForeign && tag === "base" && attrs.has("href") && !seenBase) {
            seenBase = true;
            const clean = decodeHtml(attrs.get("href")!).replace(/[\t\r\n]/g, "").replace(/^[\x00- ]+/, "");
            try {
              const b1 = new URL(clean, origin || D1).href;
              new URL("/", b1);
              docBase1 = b1;
              if (!origin) docBase2 = new URL(clean, D2).href;
            } catch {}
          } else if (isForeign) {
            if (tag === "a") {
              const v = attrs.get("href") ?? attrs.get("xlink:href");
              if (v !== undefined) htmlLinks.push(decodeHtml(v));
            }
          } else {
            if ((tag === "a" || tag === "area") && attrs.has("href")) htmlLinks.push(decodeHtml(attrs.get("href")!));
            else if (tag === "form" && attrs.has("action")) htmlLinks.push(decodeHtml(attrs.get("action")!));
            else if ((tag === "button" || tag === "input") && attrs.has("formaction")) htmlLinks.push(decodeHtml(attrs.get("formaction")!));
            if (/^(?:img|iframe|input|embed|frame)$/.test(tag) && attrs.has("src")) htmlLinks.push(decodeHtml(attrs.get("src")!));
          }
        }
      }
      if (html[i] === ">") i++;
      if (tag === "template" && !(isForeign && selfClose)) {
        tplStack.push({ nsStack, nsCounts });
        nsStack = [];
        nsCounts = new Map<string, number>();
        templateDepth++;
      } else if (tag === "/template" && templateDepth) {
        templateDepth--;
        const frame = tplStack.pop();
        nsStack = frame?.nsStack ?? [];
        nsCounts = frame?.nsCounts ?? new Map<string, number>();
      } else if (tag.startsWith("/")) {
        const closeTag = tag.slice(1);
        if ((nsCounts.get(closeTag) ?? 0) > 0) {
          while (nsStack.length) {
            const popped = nsStack.pop()!;
            nsCounts.set(popped.tag, nsCounts.get(popped.tag)! - 1);
            if (popped.tag === closeTag) break;
          }
        }
      } else if (TRACKED_NS.test(tag)) {
        if (tag === "svg" && !selfClose) pushNs(tag, "s");
        else if (tag === "math" && !selfClose) pushNs(tag, "m");
        else if (ns === "s" && /^(?:foreignobject|desc|title)$/.test(tag) && !selfClose) pushNs(tag, "h");
        else if (ns === "m" && /^(?:mtext|mi|mo|mn|ms)$/.test(tag) && !selfClose) pushNs(tag, "h");
        else if (ns === "m" && tag === "annotation-xml" && !selfClose) {
          const enc = decodeHtml(attrs.get("encoding") ?? "").trim().toLowerCase();
          pushNs(tag, enc === "text/html" || enc === "application/xhtml+xml" ? "h" : "m");
        } else if (tag !== "title" && !(isForeign && selfClose)) {
          pushNs(tag, ns);
        }
      }
      if ((tag === "style" || tag === "script" || (!isForeign && /^(?:textarea|title|xmp|iframe|noembed|noframes)$/.test(tag))) && !(isForeign && selfClose)) {
        const r = new RegExp(`</${tag}(?=[${W}/>])`, "gi");
        r.lastIndex = i;
        i = r.exec(html)?.index ?? n;
      }
    }
    flushHtml();
    for (const s of htmlTexts) for (const t of s.split(/[\s<>]+/)) check(t, false, true);
    for (const link of htmlLinks) check(link, true, true);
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
