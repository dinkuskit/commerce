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
const F = String.fromCodePoint, H = Object.hasOwn, S = (s: string) => s.split(" ");
const C1 = "\u20ac\x81\u201a\u0192\u201e\u2026\u2020\u2021\u02c6\u2030\u0160\u2039\u0152\x8d\u017d\x8f\x90\u2018\u2019\u201c\u201d\u2022\u2013\u2014\u02dc\u2122\u0161\u203a\u0153\x9d\u017e\u0178";
const LATIN1: Record<string, string> = {
  AMP: "&", amp: "&", LT: "<", lt: "<", GT: ">", gt: ">", QUOT: '"', quot: '"', COPY: "\u00a9", REG: "\u00ae",
};
const NAMED: Record<string, string> = {};
for (const e of (
  "'>apos~*>ast midast~\\>bsol~:>colon~,>comma~@>commat~$>dollar~=>equals~!>excl~fj>fjlig~`>grave DiacriticalGrave~^>Hat~{>lbrace lcub~[>lbrack lsqb~_>lowbar UnderBar~(>lpar~#>num~%>percnt~.>period~+>plus~?>quest~}>rbrace rcub~]>rbrack rsqb~)>rpar~;>semi~/>sol~|>verbar vert VerticalLine~\t>Tab~\n>NewLine~" +
  "\u00a0>NonBreakingSpace~\u00b7>centerdot CenterDot~\u2002>ensp~\u2003>emsp~\u2004>emsp13~\u2005>emsp14~\u2007>numsp~\u2008>puncsp~\u2009>thinsp ThinSpace~\u200a>hairsp VeryThinSpace~\u200b>ZeroWidthSpace NegativeMediumSpace NegativeThickSpace NegativeThinSpace NegativeVeryThinSpace~\u200c>zwnj~\u200d>zwj~\u205f>MediumSpace~\u205f\u200a>ThickSpace~\u2060>NoBreak~\u2061>ApplyFunction af~\u2062>InvisibleTimes it~\u2063>InvisibleComma ic~\u2010>hyphen dash~" +
  "\u0131>inodot~\u0192>fnof~\u01b5>imped~\u01f5>gacute~\u0237>jmath~\u02c6>circ~\u02c7>caron Hacek~\u03c2>sigmaf varsigma sigmav~\u03d1>thetasym vartheta thetav~\u03d2>upsih Upsi~\u03d5>varphi phiv straightphi~\u03d6>piv varpi~\u03dc>Gammad~\u03dd>gammad digamma~\u03f0>varkappa kappav~\u03f1>varrho rhov~\u03f5>varepsilon epsiv straightepsilon~\u03b5>epsi~\u03c5>upsi~" +
  "\u03a9>ohm~\u00c5>angst~\u2127>mho~\u2113>ell~\u210e>planckh~\u210f>planck hbar hslash plankv~\u211c>real Re Rfr realpart~\u211b>Rscr realine~\u2111>image Im Ifr imagpart~\u2110>Iscr imagline~\u2118>weierp wp~\u2135>alefsym aleph~\u2136>beth~\u2137>gimel~\u2138>daleth~\u2102>complexes Copf~\u210d>quaternions Hopf~\u2115>naturals Nopf~\u2119>primes Popf~\u211a>rationals Qopf~\u211d>reals Ropf~\u2124>integers Zopf~\u212d>Cfr Cayleys~\u210c>Hfr Poincareplane~\u2128>Zfr zeetrf~\u212c>bernou Bernoullis Bscr~\u2130>Escr expectation~\u2131>Fscr Fouriertrf~\u210b>Hscr HilbertSpace hamilt~\u2112>Lscr Laplacetrf lagran~\u2133>Mscr Mellintrf phmmat~\u212f>escr~\u210a>gscr~\u2134>oscr order orderof~\u2116>numero~\u2122>trade TRADE~\u24c8>circledS oS~\u2145>DD CapitalDifferentialD~\u2146>dd DifferentialD~\u2147>ee ExponentialE exponentiale~\u2148>ii ImaginaryI~\ufb00>fflig~\ufb01>filig~\ufb02>fllig~\ufb03>ffilig~\ufb04>ffllig"
).split("~")) {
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
S("Alpha Beta Gamma Delta Epsilon Zeta Eta Theta Iota Kappa Lambda Mu Nu Xi Omicron Pi Rho - Sigma Tau Upsilon Phi Chi Psi Omega").forEach((n, i) => {
  if (n !== "-") { NAMED[n] = F(0x391 + i); NAMED[n.toLowerCase()] = F(0x3b1 + i); }
});
S("A B V G D IE ZH Z I J K L M N O P R S T U F KH TS CH SH SHCH HARD Y SOFT E YU YA").forEach((n, i) => {
  NAMED[n + "cy"] = F(0x410 + i); NAMED[n.toLowerCase() + "cy"] = F(0x430 + i);
});
S("IO DJ GJ Juk DS Iuk YI Jser LJ NJ TSH KJ - Ubr DZ").forEach((n, i) => {
  if (n !== "-") { NAMED[n + "cy"] = F(0x401 + i); NAMED[n.toLowerCase() + "cy"] = F(0x451 + i); }
});
for (let i = 0; i < 26; i++) {
  const U = F(65 + i), l = F(97 + i);
  for (const [k, c] of [[U + "opf", 0x1d538 + i], [l + "opf", 0x1d552 + i], [U + "fr", 0x1d504 + i], [l + "fr", 0x1d51e + i], [U + "scr", 0x1d49c + i], [l + "scr", 0x1d4b6 + i]] as const) {
    if (!H(NAMED, k)) NAMED[k] = F(c);
  }
}
const W = "\\t\\n\\f\\r ", WS = /[\t\n\f\r ]/;
const FB = "blockquote|body|br|center|dd|div|dl|dt|embed|h[1-6]|head|hr|img|li|listing|menu|meta|ol|p|pre|table|ul";
const VT = "area|base|col|input|link|param|source|track";
const BREAK_TAG = new RegExp(`^/?(?:${FB}|${VT}|address|applet|article|aside|audio|basefont|bgsound|button|canvas|caption|colgroup|details|dialog|dir|fieldset|figcaption|figure|footer|form|frame|frameset|header|hgroup|html|iframe|isindex|keygen|legend|main|map|marquee|menuitem|multicol|nav|noembed|noframes|noscript|object|optgroup|option|picture|plaintext|script|search|section|select|style|summary|svg|tbody|td|template|text|textarea|tfoot|th|thead|title|tr|video|xmp)$`);
const FOREIGN_BREAK = new RegExp(`^(?:${FB}|b|big|code|em|i|nobr|ruby|s|small|span|strong|strike|sub|sup|tt|u|var)$`);
const VOID_TAG = new RegExp(`^(?:${VT}|br|embed|hr|img|meta|wbr)$`);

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
        if (H(LATIN1, a)) return LATIN1[a]!;
        if (H(NAMED, a)) return NAMED[a]!;
      } else if (inAttr && !eq && H(LATIN1, raw)) {
        return LATIN1[raw]!;
      }
      if (!inAttr) {
        for (let len = Math.min(raw.length, 6); len >= 2; len--) {
          const p = raw.slice(0, len);
          if (H(LATIN1, p)) return LATIN1[p]! + m.slice(1 + len);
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
      if (bu.protocol === "data:" || bu.protocol === "javascript:") return null;
      if (!/^https?:$/.test(bu.protocol)) return ["ftp://x.invalid", bu.protocol, "", 0, "", false, false, false, false];
      const local = bu.origin === fb, segs = bu.pathname.slice(1).split("/"), last = segs.pop()!, cred = Boolean(bu.username || bu.password);
      const auth = `${bu.protocol}//${cred ? "u@" : ""}${local ? bu.host : "x.invalid"}`;
      const dPrefix = segs.length ? "/" + (segs[0] === "cart" ? "cart" : "x") + (segs.length > 1 ? "/" + (segs[0] === "cart" && segs[1] === "c" ? "c" : "x") : "") : "";
      return [
        auth, bu.protocol, dPrefix, Math.max(0, segs.length - 2),
        segs.length === 2 && segs[0] === "cart" && segs[1] === "c" ? last : "",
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
      raw = raw.replace(/^[([{"']+/, "");
      let e = raw.length;
      while (e && ")]}\"'.,;:!?".includes(raw[e - 1]!)) e--;
      raw = raw.slice(0, e);
      if (!raw.includes("cart")) return;
      const okPrefix = (p: number) => p > 0 && "=([{\"'".includes(raw[p - 1]!) && !/^[a-z][a-z0-9+.-]*:[^([{"']/i.test(raw.slice(0, p));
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
    type NsEntry = [string, Ns];
    type TplFrame = [NsEntry[], Map<string, number>];
    const n = html.length, tplStack: TplFrame[] = [], htmlLinks: string[] = [], htmlTexts: string[] = [];
    let nsStack: NsEntry[] = [], nsCounts = new Map<string, number>(), templateDepth = 0, seenBase = false;
    const curNs = (): Ns => nsStack.at(-1)?.[1] ?? "h";
    const cnt = (t: string) => nsCounts.get(t) ?? 0;
    const pushNs = (tag: string, ns: Ns) => { nsStack.push([tag, ns]); nsCounts.set(tag, cnt(tag) + 1); };
    const popNs = () => { const p = nsStack.pop()!; nsCounts.set(p[0], cnt(p[0]) - 1); return p[0]; };
    const inCode = () => cnt("style") + cnt("script") + cnt("metadata") > 0;
    const addLink = (v: string | undefined) => { if (v !== undefined) htmlLinks.push(decodeHtml(v)); };
    const flushHtml = () => { if (buf) { htmlTexts.push(buf); buf = ""; } };
    for (let i = 0; i < n;) {
      const lt = html.indexOf("<", i);
      if (!templateDepth && !inCode() && !(cnt("desc") + cnt("title"))) buf += decodeHtml(html.slice(i, lt < 0 ? n : lt), false);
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
          if (!templateDepth && curNs() === "s" && cnt("text") > 0 && !inCode()) {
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
      let isForeign = ns === "s" || ns === "m";
      const exitForeign = () => {
        while (nsStack.length && (curNs() === "s" || curNs() === "m")) popNs();
        ns = curNs();
        isForeign = false;
      };
      if (!templateDepth && (!tag || BREAK_TAG.test(tag))) flushHtml();
      let selfClose = false;
      const attrs = new Map<string, string>();
      if (tag && tag[0] !== "/") {
        let p = tagMatch![0].length;
        const hLen = head.length;
        while (p < hLen) {
          while (p < hLen && WS.test(head[p]!)) p++;
          if (p >= hLen) break;
          if (head[p] === "/") {
            p++;
            if (p === hLen) selfClose = true;
            continue;
          }
          const nsStart = p;
          while (p < hLen && !/[\t\n\f\r =/]/.test(head[p]!)) p++;
          const name = head.slice(nsStart, p).toLowerCase();
          while (p < hLen && WS.test(head[p]!)) p++;
          if (head[p] !== "=") { if (name && !attrs.has(name)) attrs.set(name, ""); continue; }
          p++;
          while (p < hLen && WS.test(head[p]!)) p++;
          let val = "";
          if (head[p] === '"' || head[p] === "'") {
            const q = head[p++]!, ve = head.indexOf(q, p);
            val = head.slice(p, ve < 0 ? hLen : ve);
            p = ve < 0 ? hLen : ve + 1;
          } else {
            const vs = p;
            while (p < hLen && !WS.test(head[p]!)) p++;
            val = head.slice(vs, p);
          }
          if (name && !attrs.has(name)) attrs.set(name, val);
        }
        if (isForeign && (FOREIGN_BREAK.test(tag) || (tag === "font" && (attrs.has("color") || attrs.has("face") || attrs.has("size"))))) {
          exitForeign();
        }
        if (!templateDepth) {
          if (!isForeign && tag === "base" && attrs.has("href") && !seenBase) {
            seenBase = true;
            const clean = stripUrl(decodeHtml(attrs.get("href")!));
            docBase1 = makeBase(clean, origin || D1);
            if (!origin) docBase2 = makeBase(clean, D2);
          } else if (isForeign) {
            if (tag === "a" && !inCode()) addLink(attrs.get("href") ?? attrs.get("xlink:href"));
          } else {
            if (tag === "a" || tag === "area") addLink(attrs.get("href"));
            else if (tag === "form") addLink(attrs.get("action"));
            else if (tag === "button" || tag === "input") addLink(attrs.get("formaction"));
            if (/^(?:img|iframe|input|embed|frame)$/.test(tag)) addLink(attrs.get("src"));
          }
        }
      } else if (isForeign && (tag === "/p" || tag === "/br")) {
        exitForeign();
      }
      if (html[i] === ">") i++;
      if (!isForeign && tag === "template") {
        tplStack.push([nsStack, nsCounts]);
        nsStack = [];
        nsCounts = new Map<string, number>();
        templateDepth++;
      } else if (tag === "/template" && templateDepth && !cnt("template")) {
        templateDepth--;
        const frame = tplStack.pop();
        nsStack = frame?.[0] ?? [];
        nsCounts = frame?.[1] ?? new Map<string, number>();
      } else if (tag.startsWith("/")) {
        const closeTag = tag.slice(1);
        if (cnt(closeTag) > 0) while (nsStack.length && popNs() !== closeTag);
      } else if (tag) {
        if (!isForeign && tag === "svg" && !selfClose) pushNs(tag, "s");
        else if (!isForeign && tag === "math" && !selfClose) pushNs(tag, "m");
        else if (ns === "s" && /^(?:foreignobject|desc|title)$/.test(tag) && !selfClose) pushNs(tag, "hi");
        else if (ns === "m" && /^(?:mtext|mi|mo|mn|ms)$/.test(tag) && !selfClose) pushNs(tag, "mt");
        else if (ns === "m" && tag === "annotation-xml" && !selfClose) {
          const enc = decodeHtml(attrs.get("encoding") ?? "");
          pushNs(tag, /^(?:text\/html|application\/xhtml\+xml)$/i.test(enc) ? "hi" : "m");
        } else if (isForeign && !selfClose) {
          pushNs(tag, ns);
        } else if (!isForeign && nsStack.length > 0 && !/^(?:style|script|svg|math)$/.test(tag) && !VOID_TAG.test(tag)) {
          pushNs(tag, "h");
        }
      }
      if (!isForeign) {
        if (tag === "plaintext") {
          if (!templateDepth) { buf += html.slice(i); flushHtml(); }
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
          if (!templateDepth && (tag === "textarea" || tag === "xmp")) {
            buf += tag === "textarea" ? decodeHtml(html.slice(i, end), false) : html.slice(i, end);
            flushHtml();
          }
          i = end;
        }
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
