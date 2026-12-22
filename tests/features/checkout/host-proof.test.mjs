import assert from "node:assert/strict";
import test from "node:test";
import { createHmac, hkdfSync } from "node:crypto";

import {
  FINANCIAL_EVENT_PURPOSE, FINANCIAL_OPERATION_TYPES, HOST_PROOF_KEY_SETTING,
  parseHostProofKeyRing, readHostProofKeyRing, verifyFinancialEvent,
} from "../../../dist/features/checkout/index.js";

// The shared D10 vector. Payments holds the same one, so a change on either side fails here or there. The key is made
// from a synthetic root at run time; nothing below is a credential.
const derive = (fill, kid) => Buffer.from(hkdfSync("sha256", new Uint8Array(32).fill(fill), "dinkuskit/host-proof", kid, 32)).toString("hex");
const VECTOR = {
  derivedKeyHex: "a32ec8a77da49a86ff859c87e03caeed85972b74ee04fdd2fd816a7388f63b3e",
  evidence: {
    amountMinor: 2500, currency: "USD", lockVersion: 1, merchantAccountId: "acct_demo_001", mode: "test",
    operationType: "capture", orderId: "ord_demo_1001", provider: "stripe", providerOpId: "pi_demo_001", storeId: "store_demo_001",
  },
  signatureHex: "4c7b9324ee6755d9a950a0e8160b4a521a85150f7ae4cbc66b8874b785135690",
};
const ring = { activeKid: "v1", keys: { v1: derive(0x42, "v1") } };
const proof = { kid: "v1", signature: VECTOR.signatureHex };
/** Signs as Payments does: sorted keys, the purpose on its own line first. */
const sign = (evidence, { key = ring.keys.v1, purpose = FINANCIAL_EVENT_PURPOSE } = {}) => createHmac("sha256", Buffer.from(key, "hex"))
  .update(purpose + "\n" + JSON.stringify(Object.fromEntries(Object.entries(evidence).sort(([a], [b]) => a < b ? -1 : 1)))).digest("hex");

test("the shared D10 vector verifies exactly, whatever order its fields arrive in", async () => {
  assert.equal(HOST_PROOF_KEY_SETTING, "host_proof_key");
  assert.equal(FINANCIAL_EVENT_PURPOSE, "dinkuskit.financial_event.v1");
  assert.equal(ring.keys.v1, VECTOR.derivedKeyHex);
  assert.equal(sign(VECTOR.evidence), VECTOR.signatureHex);
  assert.equal(await verifyFinancialEvent(VECTOR.evidence, proof, ring), true);
  assert.equal(await verifyFinancialEvent(Object.fromEntries(Object.entries(VECTOR.evidence).reverse()), proof, ring), true);
});

test("altering any one signed fact refuses the proof", async () => {
  const altered = { amountMinor: 2501, currency: "CAD", lockVersion: 2, merchantAccountId: "acct_demo_002", mode: "live",
    operationType: "full_refund", orderId: "ord_demo_1002", provider: "authorize_net", providerOpId: "pi_demo_002", storeId: "store_demo_002" };
  assert.deepEqual(Object.keys(altered).sort(), Object.keys(VECTOR.evidence).sort());
  for (const [field, value] of Object.entries(altered)) {
    const evidence = { ...VECTOR.evidence, [field]: value };
    assert.equal(await verifyFinancialEvent(evidence, proof, ring), false, field);
    // The altered event is well formed: signed for itself, it passes.
    assert.equal(await verifyFinancialEvent(evidence, { kid: "v1", signature: sign(evidence) }, ring), true, field);
  }
});

test("a proof for another purpose, by another key or by a key the ring does not hold is refused", async () => {
  const e = VECTOR.evidence;
  assert.equal(await verifyFinancialEvent(e, { kid: "v1", signature: sign(e, { purpose: "dinkuskit.session.v1" }) }, ring), false);
  assert.equal(await verifyFinancialEvent(e, proof, ring, "dinkuskit.session.v1"), false);
  assert.equal(await verifyFinancialEvent(e, { kid: "v1", signature: sign(e, { key: derive(0x43, "v1") }) }, ring), false);
  for (const kid of ["v2", "", "__proto__", "toString", 1, null]) assert.equal(await verifyFinancialEvent(e, { ...proof, kid }, ring), false, String(kid));
});

test("after a rotation, proofs by the older key still verify until it leaves the ring", async () => {
  const rotated = { activeKid: "v2", keys: { ...ring.keys, v2: derive(0x42, "v2") } };
  assert.notEqual(rotated.keys.v2, rotated.keys.v1);
  assert.equal(await verifyFinancialEvent(VECTOR.evidence, proof, rotated), true);
  const signature = sign(VECTOR.evidence, { key: rotated.keys.v2 });
  assert.equal(await verifyFinancialEvent(VECTOR.evidence, { kid: "v2", signature }, rotated), true);
  assert.equal(await verifyFinancialEvent(VECTOR.evidence, { kid: "v1", signature }, rotated), false);
  assert.equal(await verifyFinancialEvent(VECTOR.evidence, proof, { activeKid: "v2", keys: { v2: rotated.keys.v2 } }), false);
});

test("malformed evidence and proofs are refused even when signed", async () => {
  const { storeId: _, ...missing } = VECTOR.evidence;
  for (const evidence of [null, [], "x", missing, { ...VECTOR.evidence, extra: 1 },
    ...[["amountMinor", "2500"], ["amountMinor", 2500.5], ["amountMinor", -1], ["amountMinor", Number.MAX_SAFE_INTEGER + 1], ["lockVersion", 0],
      ["lockVersion", "1"], ["currency", "usd"], ["mode", "sandbox"], ["operationType", "paid"], ["orderId", " "], ["storeId", ""], ["provider", "paypal"]]
      .map(([field, value]) => ({ ...VECTOR.evidence, [field]: value }))]) {
    const signature = evidence && typeof evidence === "object" ? sign(evidence) : VECTOR.signatureHex;
    assert.equal(await verifyFinancialEvent(evidence, { kid: "v1", signature }, ring), false, JSON.stringify(evidence));
  }
  for (const bad of [null, "x", {}, { signature: proof.signature }, { kid: "v1" }, { ...proof, extra: 1 }, { ...proof, signature: proof.signature.toUpperCase() },
    { ...proof, signature: proof.signature.slice(2) }, { ...proof, signature: proof.signature + "00" }, { ...proof, signature: 7 }]) {
    assert.equal(await verifyFinancialEvent(VECTOR.evidence, bad, ring), false, JSON.stringify(bad));
  }
  assert.equal(FINANCIAL_OPERATION_TYPES.length, 8);
});

test("only a well-formed key ring is read from the secret setting", async () => {
  const read = value => readHostProofKeyRing({ get: async key => (assert.equal(key, "host_proof_key"), value) });
  assert.deepEqual(await read(JSON.stringify(ring)), ring);
  const key = ring.keys.v1;
  for (const bad of [null, "", "not json", "null", "[]", key, { ...ring }, JSON.stringify({ activeKid: "v2", keys: ring.keys }), JSON.stringify({ activeKid: "v1", keys: {} }),
    JSON.stringify({ activeKid: "toString", keys: { v1: key } }), JSON.stringify({ activeKid: "v1", keys: { v1: key.slice(1) } }),
    JSON.stringify({ activeKid: "v1", keys: { v1: key.toUpperCase() } }), JSON.stringify({ activeKid: "v1", keys: { v1: key, v2: "short" } }), JSON.stringify({ keys: { v1: key } })]) {
    assert.equal(await read(bad), null, JSON.stringify(bad));
  }
  assert.equal(parseHostProofKeyRing(undefined), null);
});
