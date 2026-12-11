import { wholeEpochSeconds } from "../../shared/clock.js";
import { isRecord as object, parseUtf8Json } from "../../shared/record.js";
import { authenticatedJsonHeaders, DIRECT } from "../../shared/json-request.js";
import { registryUnavailable as unavailable, registryText as text } from "./registry-guards.js";
import { readBoundedPaymentsJson } from "./test-payments.js";
import type { RegistryCheckoutConfig } from "./registry-provider-admission.js";


function jwtPart(encoded: string): unknown {
  const binary = atob(encoded.replaceAll("-", "+").replaceAll("_", "/"));
  return parseUtf8Json(Uint8Array.from(binary, c => c.charCodeAt(0)));
}

/** Admits a pass for Payments, or with a scope and audience, for another hosted service (Ship). */
export function admitCredential(
  token: unknown,
  config: RegistryCheckoutConfig,
  scope = "payments:checkout",
  audience = config.audience,
): string {
  if (!text(token, 16384)) unavailable();
  try {
    const parts = token.split(".");
    if (parts.length !== 3 || parts.some(part => !/^[A-Za-z0-9_-]+$/.test(part))) unavailable();
    const header = jwtPart(parts[0]), payload = jwtPart(parts[1]);
    if (!object(header) || !["RS256", "ES256"].includes(header.alg as string) || !object(payload) ||
        payload.iss !== config.issuer ||
        !(payload.aud === audience || Array.isArray(payload.aud) && payload.aud.includes(audience)) ||
        !text(payload.sub) || payload.site_id !== config.siteId || typeof payload.scope !== "string" ||
        !payload.scope.split(" ").includes(scope) ||
        !Number.isSafeInteger(payload.iat) || !Number.isSafeInteger(payload.exp)) unavailable();
    const now = wholeEpochSeconds(), issued = payload.iat as number, expires = payload.exp as number;
    if (issued < 0 || issued > now || expires <= now || expires <= issued || now - issued > 3600 ||
        payload.nbf !== undefined && (!Number.isSafeInteger(payload.nbf) || (payload.nbf as number) > now)) unavailable();
    return token;
  } catch { return unavailable(); }
}


/**
 * Trades the store key at DinkusKit.com for a fresh pass for one service, admitted like any pass.
 * The key goes only to this fixed address, never to one named in the settings (GrillTrack
 * commerce-store-key-001). Any refusal leaves the call it was for unmade.
 */
export async function tradeStoreKey(
  key: string,
  config: RegistryCheckoutConfig,
  fetch: (url: string, init: RequestInit) => Promise<Response>,
  scope: string,
  audience: string,
  signal?: AbortSignal,
): Promise<string> {
  const response = await fetch("https://dinkuskit.com/api/store-passes", {
    method: "POST", ...DIRECT,
    headers: authenticatedJsonHeaders("Bearer " + key),
    body: JSON.stringify({ site_id: config.siteId, scope, audience }),
    ...(signal ? { signal } : {}),
  });
  const body = response.ok ? await readBoundedPaymentsJson(response) : unavailable();
  return admitCredential(object(body) ? body.access_token : null, config, scope, audience);
}
