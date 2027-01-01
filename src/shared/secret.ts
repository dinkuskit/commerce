/** Lowercase hex of the bytes. */
export function bytesToHex(bytes: Uint8Array): string {
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Compares two strings without stopping at the first difference. */
export function timingSafeEqual(left: string, right: string): boolean {
  if (left.length !== right.length) return false;
  let mismatch = 0;
  for (let index = 0; index < left.length; index += 1) {
    mismatch |= left.charCodeAt(index) ^ right.charCodeAt(index);
  }
  return mismatch === 0;
}

/** SHA-256 of the UTF-8 text. */
export async function sha256(value: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
}

/** SHA-256 of the UTF-8 text, as lowercase hex. */
export async function sha256Hex(value: string): Promise<string> {
  return bytesToHex(await sha256(value));
}

/** 32 random bytes as lowercase hex. */
export function randomSecret(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return bytesToHex(bytes);
}

/** A SHA-256 signature or a 32-byte key in canonical lowercase hex. */
export const isHex32 = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
const bytes = (hex: string) => Uint8Array.from(hex.match(/../g)!, byte => parseInt(byte, 16));

/** Callers supply their own validated key, signature and domain-specific message. */
export async function verifyHmac(keyHex: string, signature: string, message: string): Promise<boolean> {
  const key = await crypto.subtle.importKey("raw", bytes(keyHex), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  return crypto.subtle.verify("HMAC", key, bytes(signature), new TextEncoder().encode(message));
}
