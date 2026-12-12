import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createEnvelope,
  envelopeKeyId,
  KeyRingError,
  sharesKeyMaterial,
} from "../../src/worker/key-ring.ts";
import {
  createNotionCredentialVault,
  NotionCredentialError,
} from "../../src/worker/notion-credentials.ts";

const live = { SERVICE_MODE: "live" } as const;
const oldKey = Buffer.alloc(32, 7).toString("base64"),
  newKey = Buffer.alloc(32, 9).toString("base64");
const context = {
  organizationId: "org-1",
  connectionId: "conn-1",
  generation: 3,
  kind: "access",
} as const;
const token = "secret_canary_token_4417";

/** The pre-ring vault format, sealed independently of the module under test. */
async function legacySeal(keyBase64: string, label: string, value: string) {
  const key = await crypto.subtle.importKey(
    "raw",
    Buffer.from(keyBase64, "base64"),
    "AES-GCM",
    false,
    ["encrypt"],
  );
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const additionalData = new TextEncoder().encode(
    JSON.stringify([label, context.organizationId, context.connectionId, 3, "access"]),
  );
  const sealed = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData },
    key,
    new TextEncoder().encode(value),
  );
  return `v1.${Buffer.from(iv).toString("base64")}.${Buffer.from(sealed).toString("base64")}`;
}

test("a bare key keeps the original v1 format both ways", async () => {
  const vault = createNotionCredentialVault(live, oldKey);
  const legacy = await legacySeal(oldKey, "senlo-notion-credential-v1", token);
  assert.equal(await vault.open(legacy, context), token);
  const sealed = await vault.seal(token, context);
  assert.match(sealed, /^v1\.[^.]+\.[^.]+$/);
  assert.equal(envelopeKeyId(sealed), "1");
  assert.ok(!sealed.includes(token));
});

test("rotation seals with the new key and still opens the old one", async () => {
  const legacy = await createNotionCredentialVault(live, oldKey).seal(token, context);
  const rotated = createNotionCredentialVault(live, `2:${newKey},1:${oldKey}`);
  assert.equal(await rotated.open(legacy, context), token);
  const sealed = await rotated.seal(token, context);
  assert.equal(envelopeKeyId(sealed), "2");
  assert.equal(await rotated.open(sealed, context), token);
  // Retiring key 1 refuses anything not yet resealed.
  const retired = createNotionCredentialVault(live, `2:${newKey}`);
  assert.equal(await retired.open(sealed, context), token);
  await assert.rejects(retired.open(legacy, context), NotionCredentialError);
});

test("key IDs, contexts and purposes are bound to the ciphertext", async () => {
  const ring = `2:${newKey},3:${oldKey}`;
  const vault = createNotionCredentialVault(live, ring);
  const sealed = await vault.seal(token, context);
  // Relabelling the key ID points at a real key but fails authentication.
  await assert.rejects(
    vault.open(sealed.replace(/^v2\.2\./, "v2.3."), context),
    NotionCredentialError,
  );
  await assert.rejects(
    vault.open(sealed.replace(/^v2\.2\./, "v1."), context),
    NotionCredentialError,
  );
  await assert.rejects(vault.open(sealed, { ...context, generation: 4 }), NotionCredentialError);
  await assert.rejects(
    vault.open(sealed, { ...context, organizationId: "org-2" }),
    NotionCredentialError,
  );
  // A v2 envelope never names key 1, which always uses the v1 form.
  assert.equal(envelopeKeyId("v2.1.a.b"), null);
});

test("malformed rings fail closed", () => {
  for (const ring of [
    "",
    "short",
    `0:${newKey}`,
    `2:${newKey},2:${oldKey}`,
    `2:${newKey},3:${newKey}`,
    `2:${newKey},`,
    `a:${newKey}`,
    Array.from(
      { length: 9 },
      (_, index) => `${index + 1}:${Buffer.alloc(32, index + 20).toString("base64")}`,
    ).join(","),
  ])
    assert.throws(() => createEnvelope(ring, "label", { plaintextBytes: 64 }), KeyRingError, ring);
  assert.throws(() => createNotionCredentialVault(live, "short"), NotionCredentialError);
});

test("independence checks compare every key in a ring", () => {
  assert.ok(sharesKeyMaterial(`2:${newKey},1:${oldKey}`, oldKey));
  assert.ok(sharesKeyMaterial(oldKey, `3:${oldKey}`));
  assert.ok(sharesKeyMaterial("same-auth-secret", "same-auth-secret"));
  assert.ok(!sharesKeyMaterial(`2:${newKey}`, oldKey));
  assert.ok(!sharesKeyMaterial(undefined, oldKey));
});

test("a service outside live mode cannot seal or open", async () => {
  const sealed = await createNotionCredentialVault(live, oldKey).seal(token, context);
  const env: { SERVICE_MODE: string } = { SERVICE_MODE: "live" };
  const vault = createNotionCredentialVault(env as typeof live, oldKey);
  env.SERVICE_MODE = "recovery";
  await assert.rejects(
    vault.open(sealed, context),
    (error) => !(error instanceof NotionCredentialError),
  );
  await assert.rejects(
    vault.seal(token, context),
    (error) => !(error instanceof NotionCredentialError),
  );
});
