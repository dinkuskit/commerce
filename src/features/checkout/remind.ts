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
const LATIN1: Record<string, string> = Object.assign(N<string>(), {
  AMP: "&", amp: "&", LT: "<", lt: "<", GT: ">", gt: ">", QUOT: '"', quot: '"', COPY: "\u00a9", REG: "\u00ae",
});
const NAMED: Record<string, string> = N<string>();
const EXP = S("Space Negative DifferentialD Invisible straight var lig Curly Quote quo");
for (const e of (
  "'>apos~*>ast midast~\\>bsol~:>colon~,>comma~@>commat~$>dollar~=>equals~!>excl~fj>fj9~`>grave DiacriticalGrave~^>Hat~{>lbrace lcub~[>lbrack lsqb~_>lowbar UnderBar~(>lpar~#>num~%>percnt~.>period~+>plus~?>quest~}>rbrace rcub~]>rbrack rsqb~)>rpar~;>semi~/>sol~|>verbar vert VerticalLine~\t>Tab~\n>NewLine~" +
  "\u00a0>NonBreaking0~\u00b7>centerdot CenterDot~\u2002>ensp~\u2003>emsp~\u2004>emsp13~\u2005>emsp14~\u2007>numsp~\u2008>puncsp~\u2009>thinsp Thin0~\u200a>hairsp VeryThin0~\u200b>ZeroWidth0 2Medium0 2Thick0 2Thin0 2VeryThin0~\u200c>zwnj~\u200d>zwj~\u205f>Medium0~\u205f\u200a>Thick0~\u2060>NoBreak~\u2061>ApplyFunction af~\u2062>6Times it~\u2063>6Comma ic~\u2010>hyphen dash~" +
  "\u2018>ls& Open-<~\u2019>rs& rs&r Close-<~\u201a>sb& ls&r~\u201c>ld& Open-Double<~\u201d>rd& rd&r Close-Double<~\u201e>bd& ld&r~\u2039>lsa&~\u203a>rsa&~" +
  "\u0131>inodot~\u0192>fnof~\u01b5>imped~\u01f5>gacute~\u0237>jmath~\u02c6>circ~\u02c7>caron Hacek~\u03c2>sigmaf 8sigma sigmav~\u03d1>thetasym 8theta thetav~\u03d2>upsih Upsi~\u03d5>8phi phiv 7phi~\u03d6>piv 8pi~\u03dc>Gammad~\u03dd>gammad digamma~\u03f0>8kappa kappav~\u03f1>8rho rhov~\u03f5>8epsilon epsiv 7epsilon~\u03b5>epsi~\u03c5>upsi~" +
  "\u03a9>ohm~\u00c5>angst~\u2127>mho~\u2113>ell~\u210e>planckh~\u210f>planck hbar hslash plankv~\u211c>real Re Rfr realpart~\u211b>Rscr realine~\u2111>image Im Ifr imagpart~\u2110>Iscr imagline~\u2118>weierp wp~\u2135>alefsym aleph~\u2136>beth~\u2137>gimel~\u2138>daleth~\u2102>complexes Copf~\u210d>quaternions Hopf~\u2115>naturals Nopf~\u2119>primes Popf~\u211a>rationals Qopf~\u211d>reals Ropf~\u2124>integers Zopf~" +
  "\u212d>Cfr Cayleys~\u210c>Hfr Poincareplane~\u2128>Zfr zeetrf~\u212c>bernou Bernoullis Bscr~\u2130>Escr expectation~\u2131>Fscr Fouriertrf~\u210b>Hscr Hilbert0 hamilt~\u2112>Lscr Laplacetrf lagran~\u2133>Mscr Mellintrf phmmat~\u212f>escr~\u210a>gscr~\u2134>oscr order orderof~\u2116>numero~\u2122>trade TRADE~\u24c8>circledS oS~\u2145>DD Capital5~\u2146>dd 5~\u2147>ee ExponentialE exponentiale~\u2148>ii ImaginaryI~\ufb00>ff9~\ufb01>fi9~\ufb02>fl9~\ufb03>ffi9~\ufb04>ffl9"
).replace(/[0256789\-<&]/g, (d) => EXP["0256789-<&".indexOf(d)]!).split("~")) {
  const [v, ns] = e.split(">");
  for (const n of S(ns!)) NAMED[n] = v!;
}
S("nbsp iexcl cent pound curren yen brvbar sect uml copy ordf laquo not shy reg macr deg plusmn sup2 sup3 acute micro para middot cedil sup1 ordm raquo frac14 frac12 frac34 iquest").forEach((n, i) => { LATIN1[n] = F(0xa0 + i); });
const SFX = S("macr breve ogon acute circ dot caron strok cedil tilde dblac grave uml ring");
S("Ab A3 A4 A9 Ac Ad AElig C8 Eb E3 E4 Ec Ib I3 I4 Ic ETH N9 Ob O3 O4 O9 Oc times Oslash Ub U3 U4 Uc Y3 THORN szlig").forEach((tok, i) => {
  const n = tok.length === 2 ? tok[0]! + SFX[parseInt(tok[1]!, 16)]! : tok;
  LATIN1[n] = F(0xc0 + i);
  LATIN1[n === "times" ? "divide" : n === "szlig" ? "yuml" : n.toLowerCase()] = F(0xe0 + i);
});
let cp = 0x100;
for (const tok of S("A0 A1 A2 C3 C4 C5 C6 D6 D7 E0 - E5 E2 E6 G4 G1 G5 G8 H4 H7 I9 I0 - I2 Idot IJlig J4 K8 kgreen L3 L8 L6 Lmidot L7 N3 N8 N6 napos ENG O0 - Oa OElig R3 R8 R6 S3 S4 S8 S6 T8 T6 T7 U9 U0 U1 Ud Ua U2 W4 Y4 Yuml Z3 Z5 Z6")) {
  if (tok === "-") { cp += 2; continue; }
  const n = tok.length === 2 ? tok[0]! + SFX[parseInt(tok[1]!, 16)]! : tok;
  NAMED[n] = F(cp);
  if (n === "kgreen" || n === "napos" || n === "Yuml") { cp += 1; continue; }
  if (n !== "Gcedil") NAMED[n === "Idot" ? "imath" : n.toLowerCase()] = F(cp + 1);
  cp += 2;
}
const addPair = (b1: number, b2: number, sfx: string, list: string) => {
  S(list).forEach((n, i) => { if (n !== "-") { NAMED[n + sfx] = F(b1 + i); NAMED[n.toLowerCase() + sfx] = F(b2 + i); } });
};
addPair(0x391, 0x3b1, "", "Alpha Beta Gamma Delta Epsilon Zeta Eta Theta Iota Kappa Lambda Mu Nu Xi Omicron Pi Rho - Sigma Tau Upsilon Phi Chi Psi Omega");
addPair(0x410, 0x430, "cy", "A B V G D IE ZH Z I J K L M N O P R S T U F KH TS CH SH SHCH HARD Y SOFT E YU YA");
addPair(0x401, 0x451, "cy", "IO DJ GJ Juk DS Iuk YI Jser LJ NJ TSH KJ - Ubr DZ");
for (const [t, b] of [["opf", 0x1d538], ["fr", 0x1d504], ["scr", 0x1d49c]] as const) {
  for (let i = 0; i < 52; i++) { const k = F((i < 26 ? 65 : 71) + i) + t; if (!(k in NAMED)) NAMED[k] = F(b + i); }
}
const W = "\\t\\n\\f\\r ", Q = "\"'‘’‚“”„«»‹›";
const FI = "b|big|code|em|i|nobr|ruby|s|small|span|strong|strike|su[bp]|tt|u|var";
const INLINE_TAG = new RegExp(`^/?(?:${FI}|a|abbr|bdi|bdo|cite|data|del|dfn|font|ins|kbd|mark|q|r[bpt]|rtc|samp|template|time|tspan|wbr)$`);
const FOREIGN_BREAK = new RegExp(`^(?:${FI}|blockquote|body|br|center|dd|div|dl|dt|embed|h[1-6]|head|hr|img|li|listing|menu|meta|ol|p|pre|table|ul)$`);
const VOID_TAG = /^(?:area|base|br|col|embed|hr|img|input|link|meta|param|source|track|wbr)$/;
const ATTR_RE = /\/$|([^\t\n\f\r /][^\t\n\f\r =/]*)(?:[\t\n\f\r ]*=[\t\n\f\r ]*(?:"([^"]*)"|'([^']*)'|([^\t\n\f\r ]*)))?/g;

const stripUrl = (s: string) => {
  let a = 0, b = s.length;
  while (a < b && s.charCodeAt(a) <= 32) a++;
  while (b > a && s.charCodeAt(b - 1) <= 32) b--;
  return s.slice(a, b).replace(/[\t\r\n]/g, "");
};

const hasStop = (u: URL) => u.searchParams.getAll("stop").includes("1");

const decodeHtml = (s: string, inAttr = true) => s.replace(
  /&(?:([a-z][a-z0-9]*);|([a-z][a-z0-9]*)(=?)|#(\d+);?|#x([0-9a-f]+);?)/gi,
  (m: string, a?: string, b?: string, eq?: string, d?: string, x?: string): string => {
    const raw = a || b;
    if (raw) {
      if (a) {
        if (a in LATIN1) return LATIN1[a]!;
        if (a in NAMED) return NAMED[a]!;
      } else if (inAttr && !eq && raw in LATIN1) {
        return LATIN1[raw]!;
      }
      if (!inAttr) {
        for (let len = Math.min(raw.length, 6); len >= 2; len--) {
          const p = raw.slice(0, len);
          if (p in LATIN1) return LATIN1[p]! + m.slice(1 + len);
        }
      }
      return m;
    }
    const c = +(d || "0x" + x);
    return c >= 0x80 && c <= 0x9f ? C1[c - 0x80]! : c > 0 && c <= 0x10ffff && (c < 0xd800 || c > 0xdfff) ? F(c) : "\ufffd";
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
  // BaseInfo: [auth, proto, dPrefix, extra, selfId, selfStop, cred, local, added]
  type BaseInfo = [string, string, string, number, string, boolean, boolean, boolean, boolean];
  // Resolved: [id, isStop, rel, base?]
  type Resolved = [string, boolean, boolean, BaseInfo?];
  const origin = canonicalizeHttpOrigin(ctx.site?.url), ids = new Set<string>();
  let flags = 0, docBase1: BaseInfo | null = null, docBase2: BaseInfo | null = null, buf = "";
  const makeBase = (clean: string, fb: string): BaseInfo | null => {
    try {
      const bu = new URL(clean, fb);
      if (/^(?:data|javascript):/.test(bu.protocol)) return null;
      if (!/^https?:$/.test(bu.protocol)) return ["ftp://x.invalid", bu.protocol, "", 0, "", false, false, false, false];
      const local = bu.origin === fb, segs = bu.pathname.slice(1).split("/"), last = segs.pop()!, cred = Boolean(bu.username || bu.password);
      const auth = `${bu.protocol}//${cred ? "u@" : ""}${local ? bu.host : "x.invalid"}`, c0 = segs[0] === "cart";
      const dPrefix = segs.length ? `/${c0 ? "cart" : "x"}${segs.length > 1 ? `/${c0 && segs[1] === "c" ? "c" : "x"}` : ""}` : "";
      return [
        auth, bu.protocol, dPrefix, Math.max(0, segs.length - 2),
        segs.length === 2 && c0 && segs[1] === "c" ? last : "",
        hasStop(bu), cred, local, false,
      ];
    } catch { return null; }
  };
  const resolveUrl = (raw: string, b: BaseInfo | null, fb: string): Resolved | null => {
    let base = fb;
    if (b) {
      const r0 = raw.toLowerCase().startsWith(b[1]) && !/^[/\\]/.test(raw.slice(b[1].length)) ? raw.slice(b[1].length) : raw;
      if (!r0 || r0[0] === "#" || r0[0] === "?") {
        if (!b[4] || b[6]) return null;
        let isStop = b[5];
        if (r0[0] === "?") {
          try { isStop = hasStop(new URL(r0, D1)); } catch { return null; }
        }
        return [b[4], isStop, b[7], b];
      }
      if (/^[/\\]|^[a-z][a-z0-9+.-]*:/i.test(r0)) base = b[0] + "/";
      else {
        if (b[3] > r0.length) return null;
        base = `${b[0]}${b[2]}${"/x".repeat(b[3])}/`;
      }
    }
    try {
      const u = new URL(raw, base), id = /^\/cart\/c\/([^/]+)$/.exec(u.pathname)?.[1];
      if (!id || u.username + u.password || !/^https?:/.test(u.href)) return null;
      return [id, hasStop(u), u.origin === fb];
    } catch { return null; }
  };
  const recordId = (r: Resolved) => {
    if (r[3]) { if (!r[3][8]) { ids.add(r[0]); r[3][8] = true; } }
    else ids.add(r[0]);
    if (r[1]) flags |= 2;
  };
  const check = (raw: string, attr: boolean, fromHtml: boolean) => {
    if (attr) raw = stripUrl(raw);
    else {
      let a = 0, e = raw.length;
      while (a < e && ("([{" + Q).includes(raw[a]!)) a++;
      while (e > a && (")]}" + Q + ".,;:!?").includes(raw[e - 1]!)) e--;
      raw = raw.slice(a, e);
      if (!raw.includes("cart")) return;
      const okPrefix = (p: number) => p > 0 && ("=([{" + Q).includes(raw[p - 1]!) && !/^[a-z][a-z0-9+.-]*:./i.test(raw.slice(0, p - 1));
      const k = raw.indexOf("/"), m = raw.search(/https?:/i);
      if (m > 0 && m < k && okPrefix(m)) raw = raw.slice(m);
      else if (m && okPrefix(k)) raw = raw.slice(k);
    }
    if (!attr && !/^\/(?![/\\])/.test(raw) && !/^(?:https?:|\/\/)/i.test(raw)) return;
    if (origin) {
      const r = resolveUrl(raw, fromHtml ? docBase1 : null, origin);
      if (r?.[2]) recordId(r);
    } else {
      const r1 = resolveUrl(raw, fromHtml ? docBase1 : null, D1);
      const r2 = resolveUrl(raw, fromHtml ? docBase2 : null, D2);
      if (r1 && r2 && r1[2] && r2[2] && r1[0] === r2[0] && r1[1] === r2[1]) recordId(r1);
      else if (r1 || r2) flags |= (r1?.[1] || r2?.[1]) ? 4 : 1;
    }
  };
  if (typeof message.text === "string") {
    for (const t of message.text.split(/[\s<>]+/)) check(t, false, false);
  }
  const html = message.html;
  if (typeof html === "string") {
    type Ns = "h" | "hi" | "mt" | "s" | "m";
    type NsEntry = [string, Ns, string?, boolean?];
    type TplFrame = [NsEntry[], Record<string, number>, string[], number];
    const n = html.length, tplStack: TplFrame[] = [], htmlLinks: string[] = [], htmlTexts: string[] = [];
    const defKids = N<string[]>(), defBuf = N<string[]>(), defLinks = N<string[]>(), uses = new Set<string>();
    let nsStack: NsEntry[] = [], nsCounts = N<number>(), defIds: string[] = [], templateDepth = 0, hiddenDepth = 0, seenBase = false;
    const curNs = (): Ns => nsStack.at(-1)?.[1] ?? "h";
    const isF = (x: Ns) => x === "s" || x === "m";
    const cnt = (t: string) => nsCounts[t] || 0;
    const addDef = (m: Record<string, string[]>, v: string, id = defIds.at(-1)) => { if (id) (m[id] ??= []).push(v); };
    const pushNs = (tag: string, ns: Ns, id?: string, hid?: boolean) => {
      nsStack.push([tag, ns, id, hid]);
      nsCounts[tag] = cnt(tag) + 1;
      if (id) { addDef(defKids, id); defIds.push(id); }
      if (hid) hiddenDepth++;
    };
    const popNs = () => {
      const p = nsStack.pop()!;
      nsCounts[p[0]]!--;
      if (p[2]) { if (!templateDepth && cnt("defs")) flushHtml(); defIds.pop(); }
      if (p[3]) hiddenDepth--;
      return p[0];
    };
    const inHidden = () => hiddenDepth + cnt("style") + cnt("script") + cnt("metadata") + cnt("desc") + cnt("title") > 0;
    const addLink = (v: string | undefined, id?: string) => {
      if (v === undefined) return;
      const d = decodeHtml(v);
      if (cnt("defs")) {
        if (id) { addDef(defKids, id); addDef(defLinks, d, id); }
        else addDef(defLinks, d);
      } else htmlLinks.push(d);
    };
    const flushHtml = () => {
      if (!buf) return;
      if (cnt("defs")) addDef(defBuf, buf);
      else htmlTexts.push(buf);
      buf = "";
    };
    for (let i = 0; i < n;) {
      const lt = html.indexOf("<", i);
      if (!templateDepth && !inHidden()) buf += decodeHtml(html.slice(i, lt < 0 ? n : lt), false);
      if (lt < 0) break;
      if (html.startsWith("<!--", lt)) {
        if (html[lt + 4] === ">") i = lt + 5;
        else if (html.startsWith("->", lt + 4)) i = lt + 6;
        else {
          const r = /--!?>/g;
          r.lastIndex = lt + 4;
          i = r.exec(html) ? r.lastIndex : n;
        }
        continue;
      }
      if (html[lt + 1] === "!") {
        if (curNs() !== "h" && html.startsWith("<![CDATA[", lt)) {
          const end = html.indexOf("]]>", lt + 9);
          if (!templateDepth && !inHidden() && ((curNs() === "s" && cnt("text") > 0) || curNs() === "mt")) {
            buf += html.slice(lt + 9, end < 0 ? n : end);
          }
          i = end < 0 ? n : end + 3;
        } else {
          const end = html.indexOf(">", lt + 2);
          i = end < 0 ? n : end + 1;
        }
        continue;
      }
      i = lt + 1;
      if (!/[a-z/]/i.test(html[i] ?? "")) { if (!templateDepth) flushHtml(); continue; }
      for (let eq = 0; i < n && html[i] !== ">"; i++) {
        const c = html[i]!;
        if (eq && (c === '"' || c === "'")) { i = html.indexOf(c, i + 1); if (i < 0) i = n; eq = 0; }
        else eq = c === "=" ? 1 : c > " " ? 0 : eq;
      }
      if (i >= n) break;
      const head = html.slice(lt + 1, i), tagMatch = /^(\/?[a-z0-9-]+)(?=[ \t\n\f\r/>]|$)/i.exec(head);
      const tag = tagMatch?.[1]?.toLowerCase() ?? "";
      let ns = curNs();
      if (ns === "mt" && (tag === "mglyph" || tag === "malignmark")) ns = "m";
      let isForeign = isF(ns);
      const exitForeign = () => {
        while (nsStack.length && isF(curNs())) popNs();
        ns = curNs();
        isForeign = false;
      };
      if (!templateDepth && (!tag || !INLINE_TAG.test(tag))) flushHtml();
      let selfClose = false, elHidden = false, elId = "";
      const attrs = N<string>();
      if (tag && tag[0] !== "/") {
        for (const a of head.slice(tagMatch![0].length).matchAll(ATTR_RE)) {
          if (a[0] === "/") { selfClose = true; continue; }
          const name = a[1]!.toLowerCase();
          if (!(name in attrs)) attrs[name] = a[2] ?? a[3] ?? a[4] ?? "";
        }
        if (isForeign && (FOREIGN_BREAK.test(tag) || (tag === "font" && ("color" in attrs || "face" in attrs || "size" in attrs)))) {
          exitForeign();
        }
        elHidden = !isForeign && "hidden" in attrs;
        elId = (cnt("defs") || tag === "defs") && "id" in attrs ? decodeHtml(attrs.id!) : "";
        if (!templateDepth) {
          if (!isForeign && tag === "base" && "href" in attrs && !seenBase) {
            seenBase = true;
            const clean = stripUrl(decodeHtml(attrs.href!));
            docBase1 = makeBase(clean, origin || D1);
            if (!origin) docBase2 = makeBase(clean, D2);
          } else if (!inHidden() && !elHidden) {
            if (isForeign) {
              const u = attrs.href ?? attrs["xlink:href"];
              if (tag === "a") addLink(u, elId);
              else if (tag === "use" && u) {
                const ref = stripUrl(decodeHtml(u));
                if (ref[0] === "#") {
                  const target = ref.slice(1);
                  if (cnt("defs")) {
                    if (elId) { addDef(defKids, elId); addDef(defKids, target, elId); }
                    else addDef(defKids, target);
                  } else uses.add(target);
                }
              }
            } else {
              addLink(tag === "a" || tag === "area" ? attrs.href : tag === "form" ? attrs.action : tag === "button" || tag === "input" ? attrs.formaction : undefined, elId);
              if (/^(?:img|iframe|input|embed|frame)$/.test(tag)) addLink(attrs.src, elId);
            }
          }
        }
      } else if (isForeign && (tag === "/p" || tag === "/br")) {
        exitForeign();
      }
      if (html[i] === ">") i++;
      if (!isForeign && tag === "template") {
        tplStack.push([nsStack, nsCounts, defIds, hiddenDepth]);
        nsStack = [];
        nsCounts = N<number>();
        defIds = [];
        hiddenDepth = 0;
        templateDepth++;
      } else if (tag === "/template" && templateDepth && !cnt("template")) {
        templateDepth--;
        const frame = tplStack.pop();
        nsStack = frame?.[0] ?? [];
        nsCounts = frame?.[1] ?? N<number>();
        defIds = frame?.[2] ?? [];
        hiddenDepth = frame?.[3] ?? 0;
      } else if (tag.startsWith("/")) {
        const closeTag = tag.slice(1);
        if (cnt(closeTag) > 0) while (nsStack.length && popNs() !== closeTag);
      } else if (tag) {
        if (!templateDepth && elId && cnt("defs")) flushHtml();
        if (!selfClose && (!isForeign || (ns === "m" && nsStack.at(-1)?.[0] === "annotation-xml")) && tag === "svg") pushNs(tag, "s", elId);
        else if (!selfClose && !isForeign && tag === "math") pushNs(tag, "m", elId);
        else if (!selfClose && ns === "s" && /^(?:foreignobject|desc|title)$/.test(tag)) pushNs(tag, "hi", elId);
        else if (!selfClose && ns === "m" && /^(?:mtext|mi|mo|mn|ms)$/.test(tag)) pushNs(tag, "mt", elId);
        else if (!selfClose && ns === "m" && tag === "annotation-xml") {
          pushNs(tag, /^(?:text\/html|application\/xhtml\+xml)$/i.test(decodeHtml(attrs.encoding ?? "")) ? "hi" : "m", elId);
        } else if (!selfClose && isForeign) pushNs(tag, ns, elId);
        else if (!isForeign && (nsStack.length > 0 || elHidden) && !/^(?:style|script|svg|math)$/.test(tag) && !VOID_TAG.test(tag)) pushNs(tag, "h", elId, elHidden);
      }
      if (!isForeign) {
        if (tag === "plaintext") {
          if (!templateDepth && !inHidden() && !elHidden) { buf += html.slice(i); flushHtml(); }
          break;
        }
        if (tag === "script") {
          const r = /<!--+>|<!--|-->|<(\/?)script(?=[ \t\n\f\r/>])/gi;
          r.lastIndex = i;
          let esc = 0, m: RegExpExecArray | null;
          while ((m = r.exec(html))) {
            const tok = m[0];
            if (tok === "<!--") { if (!esc) esc = 1; }
            else if (tok.endsWith(">")) esc = 0;
            else if (m[1]) { if (esc < 2) { i = m.index; break; } esc = 1; }
            else if (esc === 1) esc = 2;
          }
          if (!m) i = n;
        } else if (/^(?:style|textarea|title|xmp|iframe|noembed|noframes)$/.test(tag)) {
          const r = new RegExp(`</${tag}(?=[${W}/>])`, "gi");
          r.lastIndex = i;
          const end = r.exec(html)?.index ?? n;
          if (!templateDepth && !inHidden() && !elHidden && (tag === "textarea" || tag === "xmp")) {
            buf += tag === "textarea" ? decodeHtml(html.slice(i, end), false) : html.slice(i, end);
            flushHtml();
          }
          i = end;
        }
      }
    }
    flushHtml();
    const seenUse = new Set<string>(), q: string[] = [];
    const pushAll = (src: Iterable<string> | undefined, dst: string[]) => { if (src) for (const x of src) dst.push(x); };
    pushAll(uses, q);
    while (q.length) {
      const id = q.pop()!;
      if (seenUse.has(id)) continue;
      seenUse.add(id);
      pushAll(defBuf[id], htmlTexts);
      pushAll(defLinks[id], htmlLinks);
      pushAll(defKids[id], q);
    }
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
