import type { PluginContext } from "emdash";
import { canonical, hasText, isRecord, sortedKeys } from "../../shared/record.js";

/**
 * The proof contract between Payments and Commerce (D10). The store's own code derives one key per key id from its
 * EmDash encryption key and writes the same ring into both plugins' encrypted `host_proof_key` setting. Payments signs
 * an event's evidence and Commerce checks it here before believing anything about money. Both repositories hold the
 * same test vector, so neither side can drift.
 */
export const HOST_PROOF_KEY_SETTING = "host_proof_key";
/** Part of what is signed, so a proof made for one purpose never passes for another. */
export const FINANCIAL_EVENT_PURPOSE = "dinkuskit.financial_event.v1";
export const FINANCIAL_OPERATION_TYPES = [
  "authorization", "capture", "partial_refund", "full_refund", "void", "dispute_opened", "dispute_won", "dispute_lost",
] as const;

/** Every key the store has not retired. New proofs use `activeKid`; older ones still verify by their own `kid`. */
export interface HostProofKeyRing { activeKid: string; keys: Readonly<Record<string, string>> }
export interface HostProof { kid: string; signature: string }
/** One provider operation, exactly as Payments signs it: these ten fields and no others. */
export interface FinancialEventEvidence {
  amountMinor: number;
  currency: string;
  lockVersion: number;
  merchantAccountId: string;
  mode: "test" | "live";
  operationType: typeof FINANCIAL_OPERATION_TYPES[number];
  orderId: string;
  provider: "stripe" | "authorize_net";
  providerOpId: string;
  storeId: string;
}

const HEX_32 = /^[0-9a-f]{64}$/;
const bytes = (hex: string) => Uint8Array.from(hex.match(/../g)!, byte => parseInt(byte, 16));

/** The stored ring, or null when it is missing or malformed: checkout then stays unavailable. */
export function parseHostProofKeyRing(value: unknown): HostProofKeyRing | null {
  let ring: unknown = null;
  try { ring = typeof value === "string" ? JSON.parse(value) : null; } catch { /* malformed: null */ }
  return isRecord(ring) && isRecord(ring.keys) && typeof ring.activeKid === "string" && Object.hasOwn(ring.keys, ring.activeKid) &&
    Object.entries(ring.keys).every(([kid, key]) => hasText(kid) && typeof key === "string" && HEX_32.test(key))
    ? ring as unknown as HostProofKeyRing : null;
}

export async function readHostProofKeyRing(settings: Pick<PluginContext["settings"], "get">): Promise<HostProofKeyRing | null> {
  return parseHostProofKeyRing(await settings.get(HOST_PROOF_KEY_SETTING));
}

export function isFinancialEventEvidence(value: unknown): value is FinancialEventEvidence {
  return isRecord(value) &&
    sortedKeys(value) === "amountMinor,currency,lockVersion,merchantAccountId,mode,operationType,orderId,provider,providerOpId,storeId" &&
    Number.isSafeInteger(value.amountMinor) && (value.amountMinor as number) >= 0 &&
    Number.isSafeInteger(value.lockVersion) && (value.lockVersion as number) > 0 &&
    typeof value.currency === "string" && /^[A-Z]{3}$/.test(value.currency) &&
    (value.mode === "test" || value.mode === "live") && (value.provider === "stripe" || value.provider === "authorize_net") &&
    (FINANCIAL_OPERATION_TYPES as readonly unknown[]).includes(value.operationType) &&
    [value.merchantAccountId, value.orderId, value.providerOpId, value.storeId].every(hasText);
}

/**
 * Whether the proof holds: HMAC-SHA256, by the ring's key of that id, over `<purpose>\n<canonical JSON>`. Anything
 * malformed, altered, signed for another purpose or by a key the ring does not hold is false. `verify` compares in
 * constant time.
 */
export async function verifyFinancialEvent(
  evidence: unknown, proof: unknown, ring: HostProofKeyRing, purpose: string = FINANCIAL_EVENT_PURPOSE,
): Promise<boolean> {
  if (!isFinancialEventEvidence(evidence) || !isRecord(proof) || sortedKeys(proof) !== "kid,signature") return false;
  const { kid, signature } = proof;
  if (typeof kid !== "string" || !Object.hasOwn(ring.keys, kid) || typeof signature !== "string" || !HEX_32.test(signature)) return false;
  const key = await crypto.subtle.importKey("raw", bytes(ring.keys[kid]!), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  return crypto.subtle.verify("HMAC", key, bytes(signature), new TextEncoder().encode(purpose + "\n" + canonical(evidence)));
}
