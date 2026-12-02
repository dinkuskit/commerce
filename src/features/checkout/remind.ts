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
const D1 = "http://a.invalid", D2 = "https://b.invalid";
const F = String.fromCodePoint, S = (s: string) => s.split(" "), N = <T>() => Object.create(null) as Record<string, T>;
const C1 = "\u20ac\x81\u201a\u0192\u201e\u2026\u2020\u2021\u02c6\u2030\u0160\u2039\u0152\x8d\u017d\x8f\x90\u2018\u2019\u201c\u201d\u2022\u2013\u2014\u02dc\u2122\u0161\u203a\u0153\x9d\u017e\u0178";
const LATIN1: Record<string, string> = N<string>(), NAMED: Record<string, string> = Object.assign(N<string>(), { fjlig: "fj", ThickSpace: "\u205f\u200a" }), AC = N<[string, string]>();
const W = "\\t\\n\\f\\r ", TW = `(?=[${W}/>]`, Q = "\"'‘’‚“”„«»‹›";
const R = (s: string, f?: string) => new RegExp(s, f), RX = (s: string) => R(`^(?:${s})$`);
const TAG_RE = R(`^(\\/?[a-z0-9-]+)${TW}|$)`, "i"), SCR_RE = R(`<!--+>|<!--|-->|<(\\/?)script${TW})`, "gi"), CMT_RE = /--!?>/g;
const ATTR_RE = R(`\\/$|([^${W}/][^${W}=/]*)(?:[${W}]*=[${W}]*(?:"([^"]*)"|'([^']*)'|([^${W}]*)))?`, "g");
const B64 = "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";
let INLINE_TAG: RegExp, FOREIGN_BREAK: RegExp, P_CLOSE: RegExp, RAW_TAG: RegExp, NO_PUSH: RegExp, P19: string, ready: Promise<void> | undefined;
const init = () => (ready ??= (async () => {
  const b = Uint8Array.from(atob(B64), (c) => c.charCodeAt(0));
  const [tg, l1, nr] = (await new Response(new Response(b).body!.pipeThrough(new DecompressionStream("deflate-raw"))).text()).split("\n!\n");
  const P = tg!.split("\n");
  INLINE_TAG = R(`^/?(?:${P[0]}|${P[2]})$`);
  FOREIGN_BREAK = RX(`${P[0]}|${P[1]}|${P[3]}`);
  P_CLOSE = RX(`${P[1]}|${P[4]}`);
  RAW_TAG = RX(P[6]!);
  NO_PUSH = RX(P[5]!);
  P19 = P[7]!;
  for (const e of P[8]!.split("~")) {
    const [k, s, t = k] = e.split(">");
    for (const x of S(k!)) AC[x] = [t!, s!];
  }
  const load = (m: Record<string, string>, txt: string) => {
    for (const line of txt.split("\n")) {
      const [hdr, body] = line.split(":");
      const [b36, off, st = "1", sfx = ""] = hdr!.split(",");
      const base = parseInt(b36!, 36), o = +off! || 0, step = +st;
      body!.split("~").forEach((ns, i) => {
        if (!ns) return;
        const cp = base + i * step;
        for (const n of S(ns)) { m[n + sfx] = F(cp); if (o) m[n.toLowerCase() + sfx] = F(cp + o); }
      });
    }
  };
  load(LATIN1, l1!);
  load(NAMED, nr!);
  for (const [t, base] of [["opf", 0x1d538], ["fr", 0x1d504], ["scr", 0x1d49c]] as const) {
    for (let i = 0; i < 52; i++) NAMED[F((i < 26 ? 65 : 71) + i) + t] ??= F(base + i);
  }
})());

const stripUrl = (s: string) => {
  let a = 0, b = s.length;
  while (a < b && s.charCodeAt(a) <= 32) a++;
  while (b > a && s.charCodeAt(b - 1) <= 32) b--;
  return s.slice(a, b).replace(/[\t\r\n]/g, "");
};

const hasStop = (u: URL) => u.searchParams.getAll("stop").includes("1");

const decodeHtml = (s: string, inAttr = true) => s.replace(
  /&(?:([a-z][a-z0-9]*)(;|=?)|#(\d+);?|#x([0-9a-f]+);?)/gi,
  (m: string, raw?: string, t?: string, d?: string, x?: string): string => {
    if (raw) {
      const hit = t === ";" ? (LATIN1[raw] || NAMED[raw]) : inAttr && !t ? LATIN1[raw] : "";
      if (hit) return hit;
      if (!inAttr) {
        for (let l = Math.min(raw.length, 6); l > 1; l--) {
          const v = LATIN1[raw.slice(0, l)];
          if (v) return v + m.slice(1 + l);
        }
      }
      return m;
    }
    const c = +(d || "0x" + x);
    return c > 127 && c < 160 ? C1[c - 128]! : c > 0 && c <= 0x10ffff && (c < 0xd800 || c > 0xdfff) ? F(c) : "\ufffd";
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
  // BaseInfo: [auth, proto, dPrefix, extra, selfId, selfStop, local]
  type BaseInfo = [string, string, string, number, string, boolean, boolean];
  // Resolved: [id, isStop, rel]
  type Resolved = [string, boolean, boolean];
  const origin = canonicalizeHttpOrigin(ctx.site?.url), ids = new Set<string>();
  let flags = 0, docBase1: BaseInfo | null = null, docBase2: BaseInfo | null = null, buf = "";
  const makeBase = (clean: string, fb: string): BaseInfo | null => {
    try {
      const bu = new URL(clean, fb), p = bu.protocol;
      if (/^(?:data|javascript):/.test(p)) return null;
      if (!/^https?:$/.test(p)) return ["ftp://x.invalid", p, "", 0, "", false, false];
      const local = bu.origin === fb, segs = bu.pathname.slice(1).split("/"), last = segs.pop()!, sl = segs.length, cred = bu.username + bu.password;
      const auth = `${p}//${cred ? "u@" : ""}${local ? bu.host : "x.invalid"}`, c0 = segs[0] === "cart", c1 = c0 && segs[1] === "c";
      const dPrefix = sl ? `/${c0 ? "cart" : "x"}${sl > 1 ? `/${c1 ? "c" : "x"}` : ""}` : "";
      return [auth, p, dPrefix, Math.max(0, sl - 2), !cred && sl === 2 && c1 ? last : "", hasStop(bu), local];
    } catch { return null; }
  };
  const resolveUrl = (raw: string, b: BaseInfo | null, fb: string): Resolved | null => {
    try {
      let base = fb;
      if (b) {
        const tail = raw.slice(b[1].length), r0 = raw.toLowerCase().startsWith(b[1]) && !/^[/\\]/.test(tail) ? tail : raw;
        if (!r0 || /^[#?]/.test(r0)) return b[4] ? [b[4], r0[0] === "?" ? hasStop(new URL(r0, D1)) : b[5], b[6]] : null;
        if (/^(?:[/\\]|[a-z][a-z0-9+.-]*:)/i.test(r0)) base = b[0] + "/";
        else {
          if (b[3] > r0.length) return null;
          base = `${b[0]}${b[2]}${"/x".repeat(b[3])}/`;
        }
      }
      const u = new URL(raw, base), id = /^\/cart\/c\/([^/]+)$/.exec(u.pathname)?.[1];
      return !id || u.username + u.password || !/^https?:/.test(u.href) ? null : [id, hasStop(u), u.origin === fb];
    } catch { return null; }
  };
  const recordId = (r: Resolved) => { ids.add(r[0]); if (r[1]) flags |= 2; };
  const check = (raw: string, attr: boolean, fromHtml: boolean) => {
    if (attr) raw = stripUrl(raw);
    else {
      const O = "([{" + Q;
      let a = 0, e = raw.length;
      while (a < e && O.includes(raw[a]!)) a++;
      while (e > a && (")]}" + Q + ".,;:!?").includes(raw[e - 1]!)) e--;
      raw = raw.slice(a, e);
      if (!raw.includes("cart")) return;
      const okPrefix = (p: number) => p > 0 && ("=" + O).includes(raw[p - 1]!) && !/^[a-z][a-z0-9+.-]*:./i.test(raw.slice(0, p - 1));
      const k = raw.indexOf("/"), m = raw.search(/https?:/i);
      if (m > 0 && m < k && okPrefix(m)) raw = raw.slice(m);
      else if (m && okPrefix(k)) raw = raw.slice(k);
      if (!/^(?:\/(?![/\\])|https?:|\/\/)/i.test(raw)) return;
    }
    const b1 = fromHtml ? docBase1 : null, r1 = resolveUrl(raw, b1, origin || D1);
    if (origin) { if (r1?.[2]) recordId(r1); }
    else {
      const r2 = resolveUrl(raw, fromHtml ? docBase2 : null, D2);
      if (r1?.[2] && r2?.[2] && r1[0] === r2[0] && r1[1] === r2[1]) recordId(r1);
      else if (r1 || r2) flags |= (r1?.[1] || r2?.[1]) ? 4 : 1;
    }
  };
  const scanText = (s: string, h: boolean) => { for (const t of s.split(/[\s<>]+/)) check(t, false, h); };
  if (typeof message.text === "string") scanText(message.text, false);
  const html = message.html;
  if (typeof html === "string") {
    await init();
    type Ns = "h" | "hi" | "mt" | "s" | "m";
    type NsEntry = [string, Ns, string, boolean];
    type TplFrame = [NsEntry[], Record<string, number[]>, number];
    const n = html.length, tplStack: TplFrame[] = [], htmlLinks: string[] = [], htmlTexts: string[] = [];
    const defKids = N<string[]>(), defBuf = N<string[]>(), defLinks = N<string[]>(), defIds: string[] = [], uses = new Set<string>();
    let nsStack: NsEntry[] = [], pos = N<number[]>(), templateDepth = 0, hiddenDepth = 0, defDepth = 0, seenBase = false;
    const curNs = (): Ns => nsStack.at(-1)?.[1] ?? "h", isF = (x: Ns) => x === "s" || x === "m", top = (t: string) => pos[t]?.at(-1) ?? -1;
    const vis = (e = false) => !templateDepth && !hiddenDepth && !e;
    const inSvgText = () => top("svg") >= 0 && top("text") > top("svg");
    const addDef = (m: Record<string, string[]>, v: string, id?: string) => {
      if (id) addDef(defKids, id);
      const k = id || defIds.at(-1);
      if (k) (m[k] ??= []).push(v);
    };
    const isDefTag = (t: string, ns: Ns) => !templateDepth && ns === "s" && (t === "defs" || t === "symbol");
    const pushNs = (tag: string, ns: Ns, id: string, hid = false) => {
      const idx = nsStack.length, isDef = isDefTag(tag, ns);
      hid ||= ns !== "h" && /^(?:style|script|metadata|desc|title)$/.test(tag);
      nsStack.push([tag, ns, id, hid]);
      (pos[tag] ??= []).push(idx);
      if (ns !== "h") (pos[""] ??= []).push(idx);
      if (id || isDef) { if (id && !isDef) addDef(defKids, id); defIds.push(id); }
      if (hid) hiddenDepth++;
      if (isDef) defDepth++;
    };
    const popNs = () => {
      const [t, ns, id, hid] = nsStack.pop()!, isDef = isDefTag(t, ns);
      if (id || isDef) { if (vis() && defDepth) flushHtml(); defIds.pop(); }
      pos[t]!.pop();
      if (ns !== "h") pos[""]!.pop();
      if (hid) hiddenDepth--;
      if (isDef) defDepth--;
    };
    const popTo = (k: number) => { while (nsStack.length > k) popNs(); };
    const addLink = (v: string | undefined, id?: string) => {
      if (v === undefined) return;
      const u = decodeHtml(v);
      if (defDepth) addDef(defLinks, u, id);
      else htmlLinks.push(u);
    };
    const flushHtml = () => {
      if (!buf) return;
      if (defDepth) addDef(defBuf, buf);
      else htmlTexts.push(buf);
      buf = "";
    };
    const closePair = (ts: string, ss: string) => {
      let k = -1;
      for (const t of S(ts)) k = Math.max(k, top(t));
      if (k <= top("") || S(ss).some((s) => top(s) > k)) return 0;
      popTo(k);
      return 1;
    };
    const autoClose = (tag: string) => {
      const r = AC[tag];
      return (P_CLOSE.test(tag) ? closePair("p", P19) : 0) | (r ? closePair(r[0], r[1]) : 0);
    };
    const isDispNone = (v: string) => {
      let d = false, imp = false;
      if (v) for (const p of decodeHtml(v).replace(/\/\*[\s\S]*?(?:\*\/|$)|(["'])(?:\\.|[^\\])*?(?:\1|$)/g, " ").split(";")) {
        const m = /^\s*display\s*:\s*([a-z-]+(?:\s+[a-z-]+)?)\s*(!\s*important)?\s*$/i.exec(p);
        if (m && (m[2] || !imp)) { imp = !!m[2]; d = /^none$/i.test(m[1]!); }
      }
      return d;
    };
    const cleanAttr = (v: string) => stripUrl(decodeHtml(v));
    for (let i = 0; i < n;) {
      const lt = html.indexOf("<", i), cn = curNs();
      if (vis() && (!isF(cn) || (cn === "s" && inSvgText()))) buf += decodeHtml(html.slice(i, lt < 0 ? n : lt), false);
      if (lt < 0) break;
      if (html[lt + 1] === "!") {
        if (html.startsWith("--", lt + 2)) {
          CMT_RE.lastIndex = lt + 4;
          i = html[lt + 4] === ">" ? lt + 5 : html.startsWith("->", lt + 4) ? lt + 6 : CMT_RE.exec(html) ? CMT_RE.lastIndex : n;
        } else {
          const cd = cn !== "h" && html.startsWith("<![CDATA[", lt), end = html.indexOf(cd ? "]]>" : ">", lt + (cd ? 9 : 2));
          if (cd && vis() && ((cn === "s" && inSvgText()) || cn === "mt")) buf += html.slice(lt + 9, end < 0 ? n : end);
          i = end < 0 ? n : end + (cd ? 3 : 1);
        }
        continue;
      }
      i = lt + 1;
      if (!/[a-z/]/i.test(html[i] ?? "")) { if (vis()) flushHtml(); continue; }
      for (let eq = 0; i < n && html[i] !== ">"; i++) {
        const c = html[i]!;
        if (eq && (c === '"' || c === "'")) { i = html.indexOf(c, i + 1); if (i < 0) i = n; eq = 0; }
        else eq = c === "=" ? 1 : c > " " ? 0 : eq;
      }
      if (i >= n) break;
      const head = html.slice(lt + 1, i), tagMatch = TAG_RE.exec(head), tag = tagMatch?.[1]?.toLowerCase() ?? "";
      let ns = cn;
      if (ns === "mt" && (tag === "mglyph" || tag === "malignmark")) ns = "m";
      let isForeign = isF(ns);
      const exitForeign = () => {
        if (vis()) flushHtml();
        while (isF(curNs())) popNs();
        ns = curNs();
        isForeign = false;
      };
      let selfClose = false, elHidden = false, elId = "";
      const attrs = N<string>(), wasVis = vis(), blk = !tag || !INLINE_TAG.test(tag);
      if (tag && tag[0] !== "/") {
        for (const a of head.slice(tagMatch![0].length).matchAll(ATTR_RE)) {
          if (a[0] === "/") { selfClose = true; continue; }
          attrs[a[1]!.toLowerCase()] ??= a[2] ?? a[3] ?? a[4] ?? "";
        }
        if (isForeign && (FOREIGN_BREAK.test(tag) || (tag === "font" && ("color" in attrs || "face" in attrs || "size" in attrs)))) {
          exitForeign();
        }
        if (!isForeign && autoClose(tag) && wasVis && blk) flushHtml();
        const isSvg = isForeign || tag === "svg";
        elHidden = (!isSvg && "hidden" in attrs) || isDispNone((isSvg && attrs.display ? `display:${attrs.display};` : "") + (attrs.style ?? ""));
        elId = !templateDepth && (defDepth > 0 || isDefTag(tag, ns)) && "id" in attrs ? decodeHtml(attrs.id!) : "";
        if (!templateDepth && !isForeign && tag === "base" && "href" in attrs && !seenBase) {
          seenBase = true;
          const clean = cleanAttr(attrs.href!);
          docBase1 = makeBase(clean, origin || D1);
          if (!origin) docBase2 = makeBase(clean, D2);
        } else if (vis(elHidden)) {
          if (isForeign) {
            const u = attrs.href ?? attrs["xlink:href"];
            if (tag === "a") addLink(u, elId);
            else if (tag === "use" && u) {
              const ref = cleanAttr(u);
              let raw = ref.slice(1);
              if (ref[0] === "#" && raw) {
                raw = raw.replace(/(?:%[0-9a-f]{2})+/gi, (m) => { try { return decodeURIComponent(m); } catch { return m; } });
                if (defDepth) addDef(defKids, raw, elId);
                else uses.add(raw);
              }
            }
          } else {
            addLink(tag === "a" || tag === "area" ? attrs.href : tag === "form" ? attrs.action : tag === "button" || tag === "input" ? attrs.formaction : undefined, elId);
            if (/^(?:img|iframe|input|embed|frame)$/.test(tag)) addLink(attrs.src, elId);
          }
        }
      } else if (isForeign && (tag === "/p" || tag === "/br")) {
        exitForeign();
      }
      if (vis(elHidden) && blk) flushHtml();
      i++;
      if (!isForeign && tag === "template") {
        tplStack.push([nsStack, pos, hiddenDepth]);
        nsStack = [];
        pos = N<number[]>();
        hiddenDepth = 0;
        templateDepth++;
      } else if (tag === "/template" && templateDepth && top("template") < 0) {
        templateDepth--;
        [nsStack, pos, hiddenDepth] = tplStack.pop()!;
      } else if (tag[0] === "/") {
        const k = top(tag.slice(1));
        if (k >= 0 && (isForeign || k >= top(""))) popTo(k);
      } else if (tag) {
        const pushId = elId && (blk || (ns === "s" && tag === "a")) && !(ns === "s" && inSvgText()) ? elId : "";
        if (pushId && defDepth) flushHtml();
        const next: Ns | "" = !isForeign
          ? (!selfClose && tag === "svg" ? "s" : !selfClose && tag === "math" ? "m" : NO_PUSH.test(tag) ? "" : "h")
          : selfClose ? ""
          : ns === "s" ? (/^(?:foreignobject|desc|title)$/.test(tag) ? "hi" : ns)
          : tag === "svg" && nsStack.at(-1)?.[0] === "annotation-xml" ? "s"
          : /^(?:mtext|mi|mo|mn|ms)$/.test(tag) ? "mt"
          : tag === "annotation-xml" && /^(?:text\/html|application\/xhtml\+xml)$/i.test(decodeHtml(attrs.encoding ?? "")) ? "hi"
          : ns;
        if (next) pushNs(tag, next, pushId, elHidden);
      }
      if (!isForeign) {
        if (tag === "plaintext") {
          if (vis(elHidden)) { buf += html.slice(i); flushHtml(); }
          break;
        }
        if (tag === "script") {
          SCR_RE.lastIndex = i;
          let esc = 0, m: RegExpExecArray | null;
          while ((m = SCR_RE.exec(html))) {
            const tok = m[0];
            if (tok === "<!--") { if (!esc) esc = 1; }
            else if (tok.endsWith(">")) esc = 0;
            else if (m[1]) { if (esc < 2) { i = m.index; break; } esc = 1; }
            else if (esc === 1) esc = 2;
          }
          if (!m) i = n;
        } else if (RAW_TAG.test(tag)) {
          const r = R(`</${tag}${TW})`, "gi");
          r.lastIndex = i;
          const end = r.exec(html)?.index ?? n;
          if (vis(elHidden) && (tag === "textarea" || tag === "xmp")) {
            buf += tag === "textarea" ? decodeHtml(html.slice(i, end), false) : html.slice(i, end);
            flushHtml();
          }
          i = end;
        }
      }
    }
    while (hiddenDepth) popNs();
    flushHtml();
    const seenUse = new Set<string>(), q = [...uses];
    const pushAll = (src: string[] | undefined, dst: string[]) => { if (src) for (const x of src) dst.push(x); };
    for (const id of q) {
      if (seenUse.has(id)) continue;
      seenUse.add(id);
      pushAll(defBuf[id], htmlTexts);
      pushAll(defLinks[id], htmlLinks);
      pushAll(defKids[id], q);
    }
    for (const s of htmlTexts) scanText(s, true);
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
