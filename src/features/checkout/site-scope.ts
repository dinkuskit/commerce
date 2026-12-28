export function presentSiteUrl(value: unknown): string | undefined {
  const t = typeof value === "string" ? value.trim() : "";
  return t || undefined;
}

export function canonicalizeHttpOrigin(value: string | undefined): string | null {
  const trimmed = presentSiteUrl(value);
  if (!trimmed || trimmed.includes("@")) return null;
  let p: URL;
  try { p = new URL(trimmed); } catch { return null; }
  const host = p.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (p.protocol !== "http:" && p.protocol !== "https:" || p.username || p.password || !host || host === "." || /[ \t]/.test(host) || p.origin === "null") return null;
  return p.origin;
}

export interface ResolveTrustedSiteOriginInput {
  constructorSiteUrl?: string;
  runtimeSiteUrl?: string;
  topLevelSiteUrl?: string;
  checkoutSiteUrl?: string;
}

export function resolveTrustedSiteOrigin(
  input: ResolveTrustedSiteOriginInput,
): { ok: true; origin: string } | { ok: false } {
  let origin: string | undefined;
  for (const c of [input.checkoutSiteUrl, input.topLevelSiteUrl, input.constructorSiteUrl, presentSiteUrl(input.runtimeSiteUrl)]) {
    if (c === undefined) continue;
    const o = canonicalizeHttpOrigin(c);
    if (!o || origin && origin !== o) return { ok: false };
    origin = o;
  }
  return origin ? { ok: true, origin } : { ok: false };
}
