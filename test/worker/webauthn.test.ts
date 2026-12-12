import assert from "node:assert/strict";
import { test } from "node:test";
import {
  relyingParty,
  verifyAssertion,
  verifyRegistration,
  WebAuthnError,
} from "../../src/worker/webauthn.ts";
import { cbor, createAuthenticator } from "../support/webauthn.ts";

const party = { id: "app.test", origin: "https://app.test" };
const challenge = "c2VubG8tdGVzdC1jaGFsbGVuZ2U";
const refused = (reason: string) => (error: unknown) =>
  error instanceof WebAuthnError && error.reason === reason;

async function registered(options: Parameters<typeof createAuthenticator>[0] = {}) {
  const key = createAuthenticator(options);
  const credential = await verifyRegistration({
    response: key.create({ challenge }),
    challenge,
    party,
  });
  return { key, credential };
}

test("the relying party comes from the configured origin, never the request", () => {
  assert.deepEqual(
    relyingParty(
      { APP_URL: "https://mail.example.org", APP_ENV: "production" },
      "https://evil.test/x",
    ),
    { id: "mail.example.org", origin: "https://mail.example.org" },
  );
  // A configured site keeps keys made there (related origins, ADR 0258); the
  // expected origin stays APP_URL whatever host the request names.
  const moved = {
    APP_URL: "https://mail.example.org",
    APP_ENV: "production",
    PASSKEY_RP_ID: "example.net",
  };
  assert.deepEqual(relyingParty(moved, "https://evil.test/api"), {
    id: "example.net",
    origin: "https://mail.example.org",
  });
  // Only a pinned hosted origin may name another site, and only a host name.
  assert.throws(() =>
    relyingParty({ APP_ENV: "development", PASSKEY_RP_ID: "example.net" }, "http://localhost/api"),
  );
  for (const bad of ["https://example.net", "example.net/", "EXAMPLE.net", "localhost", "a..b"])
    assert.throws(() => relyingParty({ ...moved, PASSKEY_RP_ID: bad }, "https://x.test/"), bad);
  assert.deepEqual(relyingParty({ APP_ENV: "development" }, "http://localhost:5173/api"), {
    id: "localhost",
    origin: "http://localhost:5173",
  });
  // Without a configured origin only a development loopback is accepted.
  assert.throws(() => relyingParty({ APP_ENV: "production" }, "https://example.net/api"));
  assert.throws(() => relyingParty({ APP_ENV: "development" }, "https://evil.test/api"));
  assert.throws(() => relyingParty({ APP_URL: "http://example.net" }, "http://example.net/api"));
});

test("registration accepts ES256 and RS256 keys and reports their flags", async () => {
  const es = await registered({ userVerification: true, synced: true });
  assert.equal(es.credential.credentialId, es.key.id);
  assert.equal(es.credential.userVerified, true);
  assert.equal(es.credential.backupEligible, true);
  assert.equal(es.credential.backedUp, true);
  assert.equal(es.credential.counter, 0);
  const rs = await registered({ algorithm: "RS256", userVerification: false, counter: 7 });
  assert.equal(rs.credential.userVerified, false);
  assert.equal(rs.credential.backupEligible, false);
  assert.equal(rs.credential.counter, 7);
});

test("registration refuses a ceremony for another origin, site, challenge or type", async () => {
  const key = createAuthenticator();
  const attempt = (overrides: Parameters<typeof key.create>[1]) =>
    verifyRegistration({ response: key.create({ challenge }, overrides), challenge, party });
  await assert.rejects(attempt({ origin: "https://app.test.evil.example" }), refused("origin"));
  await assert.rejects(attempt({ origin: "http://app.test" }), refused("origin"));
  await assert.rejects(attempt({ crossOrigin: true }), refused("origin"));
  await assert.rejects(attempt({ rpId: "evil.example" }), refused("relying_party"));
  await assert.rejects(attempt({ challenge: challenge + "A" }), refused("challenge"));
  await assert.rejects(attempt({ type: "webauthn.get" }), refused("ceremony_type"));
  await assert.rejects(attempt({ userPresent: false }), refused("user_presence"));
});

test("registration refuses malformed attestation objects and unsupported keys", async () => {
  const key = createAuthenticator();
  const good = key.create({ challenge });
  const bytes = Buffer.from(good.attestationObject, "base64url");
  const mutate = (object: Buffer) =>
    verifyRegistration({
      response: { ...good, attestationObject: object.toString("base64url") },
      challenge,
      party,
    });
  await assert.rejects(mutate(bytes.subarray(0, bytes.length - 5)), WebAuthnError);
  await assert.rejects(mutate(Buffer.concat([bytes, Buffer.from([0])])), WebAuthnError);
  await assert.rejects(mutate(Buffer.from([0xbf, 0xff])), refused("cbor"));
  await assert.rejects(mutate(cbor(new Map([["fmt", "none"]]))), refused("attestation"));
  // An Ed25519 (OKP) key is not one this service verifies.
  const authData = Buffer.concat([
    Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(party.id))),
    Buffer.from([0x41, 0, 0, 0, 0]),
    Buffer.alloc(16),
    Buffer.from([0, 4, 1, 2, 3, 4]),
    cbor(
      new Map<number, number | Uint8Array>([
        [1, 1],
        [3, -8],
        [-1, 6],
        [-2, Buffer.alloc(32)],
      ]),
    ),
  ]);
  await assert.rejects(
    mutate(
      cbor(
        new Map<string, string | Uint8Array | Map<string, string>>([
          ["fmt", "none"],
          ["attStmt", new Map()],
          ["authData", authData],
        ]),
      ),
    ),
    refused("algorithm"),
  );
  await assert.rejects(
    verifyRegistration({ response: { ...good, clientDataJSON: "!!!" }, challenge, party }),
    refused("encoding"),
  );
});

test("an assertion verifies only with its own key, challenge, origin and site", async () => {
  for (const algorithm of ["ES256", "RS256"] as const) {
    const { key, credential } = await registered({ algorithm });
    const check = (overrides: Parameters<typeof key.get>[1] = {}, uv = false) =>
      verifyAssertion({
        response: key.get({ challenge }, overrides),
        challenge,
        party,
        credential,
        requireUserVerification: uv,
      });
    assert.deepEqual(await check(), { counter: 0, userVerified: true, backedUp: false });
    await assert.rejects(check({ corruptSignature: true }), refused("signature"));
    await assert.rejects(check({ origin: "https://evil.example" }), refused("origin"));
    await assert.rejects(check({ rpId: "evil.example" }), refused("relying_party"));
    await assert.rejects(check({ challenge: "b3RoZXI" }), refused("challenge"));
    await assert.rejects(check({ type: "webauthn.create" }), refused("ceremony_type"));
    await assert.rejects(check({ userPresent: false }), refused("user_presence"));
    await assert.rejects(check({ userVerified: false }, true), refused("user_verification"));
    assert.equal((await check({ userVerified: false })).userVerified, false);
    // Backup eligibility is fixed at creation; a change means another credential.
    await assert.rejects(check({ backupEligible: true }), refused("backup_state"));
    const other = await registered({ algorithm });
    await assert.rejects(
      verifyAssertion({
        response: other.key.get({ challenge }),
        challenge,
        party,
        credential,
        requireUserVerification: false,
      }),
      refused("signature"),
    );
  }
});

test("a related origin uses the passkey site's keys and nothing else", async () => {
  // ADR 0258: keys stay on example.net; the app runs on mail.example.org.
  const related = { id: "example.net", origin: "https://mail.example.org" };
  const key = createAuthenticator({ rpId: "example.net", origin: "https://example.net" });
  // A key made on the former host, before the move.
  const credential = await verifyRegistration({
    response: key.create({ challenge }),
    challenge,
    party: { id: "example.net", origin: "https://example.net" },
  });
  const check = (overrides: Parameters<typeof key.get>[1]) =>
    verifyAssertion({
      response: key.get({ challenge }, overrides),
      challenge,
      party: related,
      credential,
      requireUserVerification: true,
    });
  assert.equal((await check({ origin: "https://mail.example.org" })).userVerified, true);
  await assert.rejects(check({ origin: "https://example.net" }), refused("origin"));
  await assert.rejects(check({ origin: "https://evil.test" }), refused("origin"));
  await assert.rejects(
    check({ origin: "https://mail.example.org", rpId: "mail.example.org" }),
    refused("relying_party"),
  );
  await assert.rejects(
    check({ origin: "https://mail.example.org", rpId: "example.org" }),
    refused("relying_party"),
  );
  // New keys made from the new origin are scoped to the same site.
  const added = createAuthenticator({ rpId: "example.net", origin: "https://mail.example.org" });
  await verifyRegistration({ response: added.create({ challenge }), challenge, party: related });
  await assert.rejects(
    verifyRegistration({
      response: createAuthenticator({
        rpId: "mail.example.org",
        origin: "https://mail.example.org",
      }).create({ challenge }),
      challenge,
      party: related,
    }),
    refused("relying_party"),
  );
});

test("a counting authenticator must report a higher counter each time", async () => {
  const { key, credential } = await registered({ counter: 5 });
  const check = (stored: number, counter?: number) =>
    verifyAssertion({
      response: key.get({ challenge }, counter === undefined ? {} : { counter }),
      challenge,
      party,
      credential: { ...credential, counter: stored },
      requireUserVerification: false,
    });
  assert.equal((await check(5)).counter, 6);
  await assert.rejects(check(6, 6), refused("counter"));
  await assert.rejects(check(6, 2), refused("counter"));
  // A stored count with a zero report is a clone signal too.
  await assert.rejects(check(6, 0), refused("counter"));
  assert.equal((await check(6, 9)).counter, 9);
});

/** Re-encodes a DER ECDSA signature; `edit` receives r and s as minimal integers. */
function derWith(edit: (r: Buffer, s: Buffer) => { r: Buffer; s: Buffer; long?: boolean }) {
  return (der: Buffer) => {
    let at = 2;
    const read = () => {
      const size = der[at + 1]!,
        value = der.subarray(at + 2, at + 2 + size);
      at += 2 + size;
      return Buffer.from(value);
    };
    const { r, s, long } = edit(read(), read());
    const body = Buffer.concat([
      Buffer.from([0x02, r.length]),
      r,
      Buffer.from([0x02, s.length]),
      s,
    ]);
    return Buffer.concat([
      Buffer.from(long ? [0x30, 0x81, body.length] : [0x30, body.length]),
      body,
    ]);
  };
}

test("an ES256 signature must be strict DER", async () => {
  const { key, credential } = await registered();
  const check = (reencode: (der: Buffer) => Buffer) =>
    verifyAssertion({
      response: key.get({ challenge }, { reencode }),
      challenge,
      party,
      credential,
      requireUserVerification: false,
    });
  // The same signature, re-encoded canonically, verifies.
  assert.equal((await check(derWith((r, s) => ({ r, s })))).userVerified, true);
  // A zero byte the sign bit does not need.
  const padded = (value: Buffer) =>
    value[0] === 0
      ? Buffer.concat([Buffer.from([0]), value])
      : Buffer.concat([Buffer.from([0]), value]);
  for (let attempt = 0; attempt < 4; attempt++) {
    // Only an integer whose first byte is below 0x80 can be over-padded.
    let refusedOnce = false;
    await check(
      derWith((r, s) => {
        if (r[0]! < 0x80 && r[0] !== 0) {
          refusedOnce = true;
          return { r: padded(r), s };
        }
        if (s[0]! < 0x80 && s[0] !== 0) {
          refusedOnce = true;
          return { r, s: padded(s) };
        }
        return { r, s };
      }),
    ).then(
      () => assert.equal(refusedOnce, false),
      (error) => assert.ok(refusedOnce && refused("signature")(error)),
    );
  }
  // The long length form where the short form fits.
  await assert.rejects(check(derWith((r, s) => ({ r, s, long: true }))), refused("signature"));
  // A negative integer: the required leading zero is stripped.
  for (let attempt = 0; attempt < 8; attempt++) {
    let stripped = false;
    await check(
      derWith((r, s) => {
        if (r[0] === 0) {
          stripped = true;
          return { r: r.subarray(1), s };
        }
        if (s[0] === 0) {
          stripped = true;
          return { r, s: s.subarray(1) };
        }
        return { r, s };
      }),
    ).then(
      () => assert.equal(stripped, false),
      (error) => assert.ok(stripped && refused("signature")(error)),
    );
  }
  // Zero and trailing bytes.
  await assert.rejects(
    check(derWith((_, s) => ({ r: Buffer.from([0]), s }))),
    refused("signature"),
  );
  await assert.rejects(
    check((der) => Buffer.concat([der, Buffer.from([0])])),
    refused("signature"),
  );
});

test("authenticator data ends exactly, with or without one extension map", async () => {
  const { key, credential } = await registered();
  const check = (overrides: Parameters<typeof key.get>[1]) =>
    verifyAssertion({
      response: key.get({ challenge }, overrides),
      challenge,
      party,
      credential,
      requireUserVerification: false,
    });
  const emptyMap = Buffer.from([0xa0]);
  assert.equal((await check({ extensions: emptyMap })).userVerified, true);
  await assert.rejects(
    check({ extensions: Buffer.concat([emptyMap, Buffer.from([0])]) }),
    refused("authenticator_data"),
  );
  // The flag promises a map: an integer is not one.
  await assert.rejects(check({ extensions: Buffer.from([0x01]) }), refused("authenticator_data"));
  await assert.rejects(check({ trailing: Buffer.from([0xa0]) }), refused("authenticator_data"));
  // Registration too: bytes after the key need the flag and must be one map.
  const fresh = createAuthenticator();
  const attempt = (overrides: Parameters<typeof fresh.create>[1]) =>
    verifyRegistration({ response: fresh.create({ challenge }, overrides), challenge, party });
  assert.equal((await attempt({ extensions: emptyMap })).credentialId, fresh.id);
  await assert.rejects(attempt({ trailing: emptyMap }), refused("authenticator_data"));
  await assert.rejects(
    attempt({ extensions: Buffer.concat([emptyMap, emptyMap]) }),
    refused("authenticator_data"),
  );
});

test("hostile encodings are refusals, never crashes", async () => {
  const key = createAuthenticator();
  const good = key.create({ challenge });
  const withObject = (object: Buffer) =>
    verifyRegistration({
      response: { ...good, attestationObject: object.toString("base64url") },
      challenge,
      party,
    });
  // Invalid UTF-8 in a CBOR text string.
  await assert.rejects(
    withObject(Buffer.from([0xa1, 0x63, 0xff, 0xfe, 0xfd, 0x00])),
    (error) => error instanceof WebAuthnError,
  );
  // A length that is not in its shortest form: "fmt" as a one-byte-length string.
  const canonical = Buffer.from(good.attestationObject, "base64url");
  const at = canonical.indexOf(Buffer.from([0x63, 0x66, 0x6d, 0x74]));
  assert.ok(at > 0);
  await assert.rejects(
    withObject(
      Buffer.concat([
        canonical.subarray(0, at),
        Buffer.from([0x78, 0x03]),
        canonical.subarray(at + 1),
      ]),
    ),
    refused("cbor"),
  );
  // Client data that is not UTF-8 JSON.
  await assert.rejects(
    verifyRegistration({
      response: { ...good, clientDataJSON: Buffer.from([0xff, 0xfe]).toString("base64url") },
      challenge,
      party,
    }),
    (error) => error instanceof WebAuthnError,
  );
  const { credential } = await registered();
  await assert.rejects(
    verifyAssertion({
      response: { clientDataJSON: "e30", authenticatorData: "AA", signature: "AA" },
      challenge,
      party,
      credential,
      requireUserVerification: false,
    }),
    (error) => error instanceof WebAuthnError,
  );
  // A stored key WebCrypto cannot import is a refusal as well.
  await assert.rejects(
    verifyAssertion({
      response: key.get({ challenge }),
      challenge,
      party,
      credential: { ...credential, publicKey: "oA" },
      requireUserVerification: false,
    }),
    (error) => error instanceof WebAuthnError,
  );
});

test("RSA keys need 2048 bits and the exponent 65537", async () => {
  const small = createAuthenticator({ algorithm: "RS256", rsa: { modulusLength: 1024 } });
  await assert.rejects(
    verifyRegistration({ response: small.create({ challenge }), challenge, party }),
    refused("public_key"),
  );
  const oddExponent = createAuthenticator({
    algorithm: "RS256",
    rsa: { modulusLength: 2048, publicExponent: 3 },
  });
  await assert.rejects(
    verifyRegistration({ response: oddExponent.create({ challenge }), challenge, party }),
    refused("public_key"),
  );
  const large = createAuthenticator({ algorithm: "RS256", rsa: { modulusLength: 3072 } });
  const stored = await verifyRegistration({
    response: large.create({ challenge }),
    challenge,
    party,
  });
  assert.equal(
    (
      await verifyAssertion({
        response: large.get({ challenge }),
        challenge,
        party,
        credential: stored,
        requireUserVerification: true,
      })
    ).userVerified,
    true,
  );
});
