/**
 * WebAuthn relying-party checks for passkeys and security keys (ADR 0234).
 *
 * Only what senlo uses: attestation conveyance "none" at registration (the
 * attestation statement is ignored, so no certificate chains are parsed), and
 * ES256 or RS256 assertions verified with WebCrypto. The relying-party ID and
 * the expected origin come from the environment, never from the request.
 * Nothing here reads or writes storage; callers own challenges, counters and
 * every authority decision.
 */

export class WebAuthnError extends Error {
  constructor(readonly reason: string) {
    super(`webauthn_${reason}`);
    this.name = "WebAuthnError";
  }
}
const fail = (reason: string): never => {
  throw new WebAuthnError(reason);
};

export interface RelyingParty {
  /** The site credentials are scoped to, e.g. `example.net` (ADR 0258). */
  id: string;
  /** The exact web origin ceremonies must report, e.g. `https://mail.example.org`. */
  origin: string;
}

const HOST_NAME =
  /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

/** Hosted environments pin their origin (`APP_URL`). Development has none, so it
 * accepts its own loopback origin only. `PASSKEY_RP_ID` keeps keys on a former
 * site: browsers accept it from `APP_URL` only while that site lists `APP_URL`
 * at `/.well-known/webauthn` (related origins, ADR 0258). */
export function relyingParty(
  env: { APP_URL?: string; APP_ENV?: string; PASSKEY_RP_ID?: string },
  requestUrl: string,
): RelyingParty {
  let origin: URL;
  if (env.APP_URL) origin = new URL(env.APP_URL);
  else {
    origin = new URL(requestUrl);
    if (env.APP_ENV !== "development" || !["localhost", "127.0.0.1"].includes(origin.hostname))
      fail("relying_party_unconfigured");
  }
  if (origin.protocol !== "https:" && origin.hostname !== "localhost")
    fail("relying_party_insecure");
  const configured = env.PASSKEY_RP_ID?.trim() ?? "";
  if (!configured) return { id: origin.hostname, origin: origin.origin };
  // Only a pinned hosted origin may name another site.
  if (!env.APP_URL || !HOST_NAME.test(configured)) fail("relying_party_unconfigured");
  return { id: configured, origin: origin.origin };
}

/** The `/.well-known/webauthn` document the passkey site serves when it is not
 * `APP_URL`'s own host, or null when no such document is needed. */
export function relatedOrigins(env: {
  APP_URL?: string;
  PASSKEY_RP_ID?: string;
}): { site: string; origins: string[] } | null {
  const site = env.PASSKEY_RP_ID?.trim() ?? "";
  if (!site || !env.APP_URL) return null;
  const app = new URL(env.APP_URL);
  if (app.hostname === site || app.hostname.endsWith(`.${site}`)) return null;
  return { site, origins: [app.origin] };
}

const BASE64URL = /^[A-Za-z0-9_-]*$/;
export function fromBase64Url(text: string): Uint8Array<ArrayBuffer> {
  if (!BASE64URL.test(text) || text.length % 4 === 1) fail("encoding");
  const binary = atob(text.replace(/-/g, "+").replace(/_/g, "/"));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}
export function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
export function randomChallenge() {
  return toBase64Url(crypto.getRandomValues(new Uint8Array(32)));
}

function equalBytes(a: Uint8Array, b: Uint8Array) {
  if (a.length !== b.length) return false;
  let difference = 0;
  for (let i = 0; i < a.length; i++) difference |= a[i]! ^ b[i]!;
  return difference === 0;
}
async function sha256(bytes: Uint8Array<ArrayBuffer>) {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
}

/** Definite-length CBOR, as CTAP2 canonical encoding requires. Returns the value
 * and the offset after it, so trailing bytes are the caller's to judge. */
type Cbor = number | Uint8Array | string | Cbor[] | Map<number | string, Cbor> | boolean | null;
function decodeCbor(bytes: Uint8Array, start: number, depth = 0): [Cbor, number] {
  if (depth > 4) fail("cbor");
  let at = start;
  const need = (count: number) => {
    if (at + count > bytes.length) fail("cbor");
  };
  need(1);
  const head = bytes[at++]!,
    major = head >> 5,
    info = head & 31;
  let length = info;
  // CTAP2 canonical CBOR uses the shortest form for every length and integer.
  if (info === 24) {
    need(1);
    length = bytes[at++]!;
    if (length < 24) fail("cbor");
  } else if (info === 25) {
    need(2);
    length = (bytes[at]! << 8) | bytes[at + 1]!;
    at += 2;
    if (length < 256) fail("cbor");
  } else if (info === 26) {
    need(4);
    length =
      bytes[at]! * 2 ** 24 + ((bytes[at + 1]! << 16) | (bytes[at + 2]! << 8) | bytes[at + 3]!);
    at += 4;
    if (length < 65536) fail("cbor");
  } else if (info > 26) fail("cbor");
  switch (major) {
    case 0:
      return [length, at];
    case 1:
      return [-1 - length, at];
    case 2:
      need(length);
      return [bytes.slice(at, at + length), at + length];
    case 3:
      need(length);
      return [
        new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(at, at + length)),
        at + length,
      ];
    case 4: {
      if (length > 16) fail("cbor");
      const items: Cbor[] = [];
      for (let i = 0; i < length; i++) {
        const [item, next] = decodeCbor(bytes, at, depth + 1);
        items.push(item);
        at = next;
      }
      return [items, at];
    }
    case 5: {
      if (length > 16) fail("cbor");
      const map = new Map<number | string, Cbor>();
      for (let i = 0; i < length; i++) {
        const [key, afterKey] = decodeCbor(bytes, at, depth + 1);
        if ((typeof key !== "number" && typeof key !== "string") || map.has(key)) fail("cbor");
        const [value, next] = decodeCbor(bytes, afterKey, depth + 1);
        map.set(key as number | string, value);
        at = next;
      }
      return [map, at];
    }
    case 7:
      if (head === 0xf4) return [false, at];
      if (head === 0xf5) return [true, at];
      if (head === 0xf6) return [null, at];
      return fail("cbor");
    default:
      return fail("cbor");
  }
}

const FLAG = {
  userPresent: 0x01,
  userVerified: 0x04,
  backupEligible: 0x08,
  backedUp: 0x10,
  attested: 0x40,
  extensions: 0x80,
};

interface AuthenticatorData {
  flags: number;
  counter: number;
  credentialId?: Uint8Array;
  /** The COSE_Key bytes exactly as the authenticator sent them. */
  publicKey?: Uint8Array;
}
async function readAuthenticatorData(
  bytes: Uint8Array<ArrayBuffer>,
  party: RelyingParty,
  attested: boolean,
): Promise<AuthenticatorData> {
  if (bytes.length < 37) fail("authenticator_data");
  const expected = await sha256(new TextEncoder().encode(party.id));
  if (!equalBytes(bytes.subarray(0, 32), expected)) fail("relying_party");
  const flags = bytes[32]!;
  if (!(flags & FLAG.userPresent)) fail("user_presence");
  // A credential that is not backup-eligible cannot report being backed up.
  if (flags & FLAG.backedUp && !(flags & FLAG.backupEligible)) fail("backup_state");
  const counter = new DataView(bytes.buffer, bytes.byteOffset + 33, 4).getUint32(0);
  // Extension output, when flagged, is exactly one CBOR map and ends the data.
  // None is requested; it is parsed only to prove nothing else trails it.
  const ends = (from: number) => {
    if (!(flags & FLAG.extensions)) return from === bytes.length;
    const [extensions, end] = decodeCbor(bytes, from);
    return extensions instanceof Map && end === bytes.length;
  };
  if (!attested) {
    if (flags & FLAG.attested || !ends(37)) fail("authenticator_data");
    return { flags, counter };
  }
  if (!(flags & FLAG.attested) || bytes.length < 55) fail("authenticator_data");
  const idLength = (bytes[53]! << 8) | bytes[54]!;
  if (idLength < 1 || idLength > 1023 || bytes.length < 55 + idLength) fail("credential_id");
  const credentialId = bytes.slice(55, 55 + idLength);
  const [, end] = decodeCbor(bytes, 55 + idLength);
  if (!ends(end)) fail("authenticator_data");
  return { flags, counter, credentialId, publicKey: bytes.slice(55 + idLength, end) };
}

type Verifier = { key: CryptoKey; algorithm: "ES256" | "RS256" };
async function importCoseKey(cose: Uint8Array): Promise<Verifier> {
  const [value, end] = decodeCbor(cose, 0);
  if (!(value instanceof Map) || end !== cose.length) fail("public_key");
  const map = value as Map<number | string, Cbor>,
    bytes = (key: number) => {
      const field = map.get(key);
      return field instanceof Uint8Array ? field : fail("public_key");
    };
  const kty = map.get(1),
    alg = map.get(3);
  try {
    if (kty === 2 && alg === -7 && map.get(-1) === 1) {
      const x = bytes(-2),
        y = bytes(-3);
      if (x.length !== 32 || y.length !== 32) fail("public_key");
      const key = await crypto.subtle.importKey(
        "jwk",
        { kty: "EC", crv: "P-256", x: toBase64Url(x), y: toBase64Url(y) },
        { name: "ECDSA", namedCurve: "P-256" },
        false,
        ["verify"],
      );
      return { key, algorithm: "ES256" };
    }
    if (kty === 3 && alg === -257) {
      const n = bytes(-1),
        e = bytes(-2);
      // At least 2048 bits with no leading zero byte, and the standard exponent 65537.
      if (
        n.length < 256 ||
        n.length > 1024 ||
        n[0] === 0 ||
        (n.length === 256 && !(n[0]! & 0x80)) ||
        e.length !== 3 ||
        e[0] !== 1 ||
        e[1] !== 0 ||
        e[2] !== 1
      )
        fail("public_key");
      const key = await crypto.subtle.importKey(
        "jwk",
        { kty: "RSA", n: toBase64Url(n), e: toBase64Url(e) },
        { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
        false,
        ["verify"],
      );
      return { key, algorithm: "RS256" };
    }
  } catch (error) {
    if (error instanceof WebAuthnError) throw error;
    fail("public_key");
  }
  return fail("algorithm");
}

/** Strict DER `SEQUENCE { INTEGER r, INTEGER s }` to the fixed r‖s WebCrypto
 * expects. A P-256 signature is at most 72 bytes, so only the short length form
 * is valid; integers are positive, non-zero and minimally encoded. */
function ecdsaRaw(der: Uint8Array): Uint8Array<ArrayBuffer> {
  if (der.length < 8 || der.length > 72 || der[0] !== 0x30 || der[1] !== der.length - 2)
    fail("signature");
  let at = 2;
  const out = new Uint8Array(64);
  for (const offset of [0, 32]) {
    if (der[at++] !== 0x02) fail("signature");
    const size = der[at++]!;
    if (size < 1 || size > 33 || at + size > der.length) fail("signature");
    let part = der.subarray(at, at + size);
    at += size;
    // Negative, zero, or padded with a zero byte the sign bit does not need.
    if (part[0]! & 0x80 || (part[0] === 0 && (size === 1 || !(part[1]! & 0x80)))) fail("signature");
    if (part[0] === 0) part = part.subarray(1);
    if (part.length > 32) fail("signature");
    out.set(part, offset + 32 - part.length);
  }
  if (at !== der.length) fail("signature");
  return out;
}

async function readClientData(
  encoded: string,
  type: "webauthn.create" | "webauthn.get",
  challenge: string,
  party: RelyingParty,
) {
  const bytes = fromBase64Url(encoded);
  let data: unknown;
  try {
    data = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    fail("client_data");
  }
  if (!data || typeof data !== "object") fail("client_data");
  const fields = data as Record<string, unknown>;
  if (fields.type !== type) fail("ceremony_type");
  const sent = typeof fields.challenge === "string" ? fields.challenge : "";
  if (!equalBytes(new TextEncoder().encode(sent), new TextEncoder().encode(challenge)))
    fail("challenge");
  if (fields.origin !== party.origin) fail("origin");
  if (fields.crossOrigin === true || fields.topOrigin !== undefined) fail("origin");
  return bytes;
}

export interface RegistrationResponse {
  clientDataJSON: string;
  attestationObject: string;
}
export interface RegisteredCredential {
  credentialId: string;
  /** Base64url COSE_Key. */
  publicKey: string;
  counter: number;
  userVerified: boolean;
  backupEligible: boolean;
  backedUp: boolean;
}
/** Anything a decoder throws on hostile bytes (bad UTF-8, bad base64, a key
 * WebCrypto rejects) is the same refusal as a failed check, never a crash. */
async function refusing<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof WebAuthnError) throw error;
    throw new WebAuthnError("malformed");
  }
}
export function verifyRegistration(input: {
  response: RegistrationResponse;
  challenge: string;
  party: RelyingParty;
}): Promise<RegisteredCredential> {
  return refusing(() => checkRegistration(input));
}
async function checkRegistration(input: {
  response: RegistrationResponse;
  challenge: string;
  party: RelyingParty;
}): Promise<RegisteredCredential> {
  await readClientData(
    input.response.clientDataJSON,
    "webauthn.create",
    input.challenge,
    input.party,
  );
  const attestation = fromBase64Url(input.response.attestationObject);
  const [object, end] = decodeCbor(attestation, 0);
  if (!(object instanceof Map) || end !== attestation.length) fail("attestation");
  const authData = (object as Map<number | string, Cbor>).get("authData");
  if (!(authData instanceof Uint8Array)) fail("attestation");
  const data = await readAuthenticatorData(
    new Uint8Array(authData as Uint8Array),
    input.party,
    true,
  );
  // Importing proves the key is one this service can verify later.
  await importCoseKey(data.publicKey!);
  return {
    credentialId: toBase64Url(data.credentialId!),
    publicKey: toBase64Url(data.publicKey!),
    counter: data.counter,
    userVerified: Boolean(data.flags & FLAG.userVerified),
    backupEligible: Boolean(data.flags & FLAG.backupEligible),
    backedUp: Boolean(data.flags & FLAG.backedUp),
  };
}

export interface AssertionResponse {
  clientDataJSON: string;
  authenticatorData: string;
  signature: string;
}
interface AssertionInput {
  response: AssertionResponse;
  challenge: string;
  party: RelyingParty;
  credential: { publicKey: string; counter: number; backupEligible: boolean };
  requireUserVerification: boolean;
}
export function verifyAssertion(
  input: AssertionInput,
): Promise<{ counter: number; userVerified: boolean; backedUp: boolean }> {
  return refusing(() => checkAssertion(input));
}
async function checkAssertion(input: AssertionInput) {
  const clientData = await readClientData(
    input.response.clientDataJSON,
    "webauthn.get",
    input.challenge,
    input.party,
  );
  const authData = fromBase64Url(input.response.authenticatorData);
  const data = await readAuthenticatorData(authData, input.party, false);
  const userVerified = Boolean(data.flags & FLAG.userVerified);
  const verifier = await importCoseKey(fromBase64Url(input.credential.publicKey));
  const hash = await sha256(clientData);
  const signed = new Uint8Array(authData.length + hash.length);
  signed.set(authData);
  signed.set(hash, authData.length);
  const signature = fromBase64Url(input.response.signature);
  const valid =
    verifier.algorithm === "ES256"
      ? await crypto.subtle.verify(
          { name: "ECDSA", hash: "SHA-256" },
          verifier.key,
          ecdsaRaw(signature),
          signed,
        )
      : await crypto.subtle.verify("RSASSA-PKCS1-v1_5", verifier.key, signature, signed);
  // The signature is checked first, so a known and an unknown credential do the
  // same work before any policy refusal.
  if (!valid) fail("signature");
  if (input.requireUserVerification && !userVerified) fail("user_verification");
  // Backup eligibility is fixed when a credential is created.
  if (Boolean(data.flags & FLAG.backupEligible) !== input.credential.backupEligible)
    fail("backup_state");
  // Authenticators that count report a higher value each time; a repeat or a
  // lower value is a cloned or replayed credential. Zero on both sides means
  // the authenticator does not count (most synced passkeys).
  if (
    (data.counter !== 0 || input.credential.counter !== 0) &&
    data.counter <= input.credential.counter
  )
    fail("counter");
  return { counter: data.counter, userVerified, backedUp: Boolean(data.flags & FLAG.backedUp) };
}

/** A credential nobody holds, so sign-in does the same decoding and signature
 * work for an unknown credential ID as for a known one. One per isolate. */
let dummy: Promise<AssertionInput["credential"]> | undefined;
export function dummyCredential() {
  return (dummy ??= (async () => {
    const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
      "sign",
      "verify",
    ]);
    const point = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
    // COSE_Key: {1: EC2, 3: ES256, -1: P-256, -2: x, -3: y}.
    const cose = new Uint8Array(77);
    cose.set([0xa5, 0x01, 0x02, 0x03, 0x26, 0x20, 0x01, 0x21, 0x58, 0x20]);
    cose.set(point.subarray(1, 33), 10);
    cose.set([0x22, 0x58, 0x20], 42);
    cose.set(point.subarray(33, 65), 45);
    return { publicKey: toBase64Url(cose), counter: 0, backupEligible: false };
  })());
}
