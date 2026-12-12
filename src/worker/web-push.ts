/**
 * The Web Push protocol with WebCrypto only (ADR 0223): RFC 8291 payload
 * encryption (`aes128gcm`, RFC 8188), RFC 8292 VAPID (ES256) and the RFC 8030
 * request. No push service, database or logging here.
 */

const encoder = new TextEncoder();

export function base64UrlEncode(bytes: Uint8Array) {
  let text = "";
  for (const byte of bytes) text += String.fromCharCode(byte);
  return btoa(text).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

/** Strict unpadded base64url; anything else is null. */
export function base64UrlDecode(value: string): Uint8Array<ArrayBuffer> | null {
  if (!/^[A-Za-z0-9_-]*$/.test(value) || value.length % 4 === 1) return null;
  try {
    const text = atob(value.replaceAll("-", "+").replaceAll("_", "/"));
    const bytes = new Uint8Array(text.length);
    for (let index = 0; index < text.length; index++) bytes[index] = text.charCodeAt(index);
    return bytes;
  } catch {
    return null;
  }
}

function concat(...parts: Uint8Array[]) {
  const out = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

/** An uncompressed P-256 point: 0x04, then 32-byte X and Y. */
export function isP256PublicKey(bytes: Uint8Array | null): bytes is Uint8Array<ArrayBuffer> {
  return bytes !== null && bytes.length === 65 && bytes[0] === 4;
}

function publicJwk(point: Uint8Array) {
  return {
    kty: "EC",
    crv: "P-256",
    x: base64UrlEncode(point.subarray(1, 33)),
    y: base64UrlEncode(point.subarray(33, 65)),
  };
}

/** Push services this server will call. A subscription's endpoint is supplied
 * by a client, so the host is checked when it is stored and again before every
 * request: Chrome and Chromium browsers (FCM), Firefox (Mozilla autopush),
 * Safari (Apple) and Edge (Windows notification service). */
export function allowedPushEndpoint(value: string): URL | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.port || url.username || url.password || url.hash)
    return null;
  const host = url.hostname;
  const allowed =
    host === "fcm.googleapis.com" ||
    host === "updates.push.services.mozilla.com" ||
    /^[a-z0-9-]+(\.[a-z0-9-]+)*\.push\.apple\.com$/.test(host) ||
    /^[a-z0-9-]+(\.[a-z0-9-]+)*\.notify\.windows\.com$/.test(host);
  return allowed ? url : null;
}

async function hkdf(secret: Uint8Array, salt: Uint8Array, info: Uint8Array, bytes: number) {
  const key = await crypto.subtle.importKey("raw", secret as BufferSource, "HKDF", false, [
    "deriveBits",
  ]);
  return new Uint8Array(
    await crypto.subtle.deriveBits(
      { name: "HKDF", hash: "SHA-256", salt: salt as BufferSource, info: info as BufferSource },
      key,
      bytes * 8,
    ),
  );
}

/** Imports a browser's public key; a point that is not on the curve is refused. */
async function importClientKey(point: Uint8Array) {
  try {
    return await crypto.subtle.importKey(
      "jwk",
      publicJwk(point),
      { name: "ECDH", namedCurve: "P-256" },
      false,
      [],
    );
  } catch {
    throw new Error("push_subscription_keys_invalid");
  }
}

/** Whether a subscription's two keys are usable: a P-256 public key and a 16-byte secret. */
export async function validPushKeys(keys: { p256dh: string; auth: string }) {
  const point = base64UrlDecode(keys.p256dh);
  if (!isP256PublicKey(point) || base64UrlDecode(keys.auth)?.length !== 16) return false;
  return importClientKey(point).then(
    () => true,
    () => false,
  );
}

/** One `aes128gcm` record carries at most this much plaintext: 4096 bytes less
 * the 86-byte header, the 16-byte tag and the padding delimiter. */
export const MAX_PUSH_PLAINTEXT = 3993;
const RECORD_SIZE = 4096;

/**
 * Encrypts one message for a browser (RFC 8291). `salt` and `serverKeys` are
 * fresh per message; tests pass the RFC's values to reproduce its vector.
 */
export async function encryptPushPayload(input: {
  plaintext: Uint8Array;
  /** The subscription's `p256dh`: the browser's uncompressed P-256 public key. */
  clientPublicKey: Uint8Array;
  /** The subscription's 16-byte `auth` secret. */
  authSecret: Uint8Array;
  salt?: Uint8Array;
  serverKeys?: CryptoKeyPair;
}): Promise<Uint8Array<ArrayBuffer>> {
  if (!isP256PublicKey(input.clientPublicKey) || input.authSecret.length !== 16)
    throw new Error("push_subscription_keys_invalid");
  if (input.plaintext.length > MAX_PUSH_PLAINTEXT) throw new Error("push_payload_too_large");
  const salt = input.salt ?? crypto.getRandomValues(new Uint8Array(16));
  const serverKeys =
    input.serverKeys ??
    (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]));
  const serverPublic = new Uint8Array(await crypto.subtle.exportKey("raw", serverKeys.publicKey));
  const clientKey = await importClientKey(input.clientPublicKey);
  const shared = new Uint8Array(
    await crypto.subtle.deriveBits({ name: "ECDH", public: clientKey }, serverKeys.privateKey, 256),
  );
  // RFC 8291 section 3.4: the auth secret binds the key to this subscription.
  const keyInfo = concat(encoder.encode("WebPush: info\0"), input.clientPublicKey, serverPublic);
  const ikm = await hkdf(shared, input.authSecret, keyInfo, 32);
  const cek = await hkdf(ikm, salt, encoder.encode("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdf(ikm, salt, encoder.encode("Content-Encoding: nonce\0"), 12);
  const key = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["encrypt"]);
  // A single, last record: the plaintext then the 0x02 delimiter (RFC 8188).
  const record = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv: nonce, tagLength: 128 },
      key,
      concat(input.plaintext, Uint8Array.of(2)),
    ),
  );
  const header = new Uint8Array(21);
  header.set(salt, 0);
  new DataView(header.buffer).setUint32(16, RECORD_SIZE);
  header[20] = serverPublic.length;
  return concat(header, serverPublic, record);
}

/** The application server's signing key (RFC 8292). */
export interface VapidKeys {
  /** Uncompressed P-256 public key, base64url: what browsers subscribe with. */
  publicKey: string;
  /** The 32-byte private scalar, base64url. */
  privateKey: string;
}

export async function generateVapidKeys(): Promise<VapidKeys> {
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
    "sign",
  ]);
  const jwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
  return {
    publicKey: base64UrlEncode(
      new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey)),
    ),
    privateKey: jwk.d!,
  };
}

/** Longest a VAPID token may live is 24 hours; services reject longer ones. */
const VAPID_LIFETIME_SECONDS = 12 * 60 * 60;

/**
 * The `Authorization` header for one push service origin: a signed token
 * naming the service (`aud`), an expiry and a contact (`sub`), plus the public
 * key the subscription was created with.
 */
export async function vapidAuthorization(input: {
  keys: VapidKeys;
  /** The push service origin, `https://host`. */
  audience: string;
  /** `mailto:` or `https:` contact for the push service operator. */
  subject: string;
  now?: number;
}) {
  const point = base64UrlDecode(input.keys.publicKey),
    scalar = base64UrlDecode(input.keys.privateKey);
  if (!isP256PublicKey(point) || scalar?.length !== 32) throw new Error("push_vapid_keys_invalid");
  const key = await crypto.subtle.importKey(
    "jwk",
    { ...publicJwk(point), d: base64UrlEncode(scalar) },
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"],
  );
  const part = (value: object) => base64UrlEncode(encoder.encode(JSON.stringify(value)));
  const unsigned = `${part({ typ: "JWT", alg: "ES256" })}.${part({
    aud: input.audience,
    exp: Math.floor((input.now ?? Date.now()) / 1000) + VAPID_LIFETIME_SECONDS,
    sub: input.subject,
  })}`;
  // WebCrypto returns r||s, the form JWS ES256 uses.
  const signature = new Uint8Array(
    await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, encoder.encode(unsigned)),
  );
  return `vapid t=${unsigned}.${base64UrlEncode(signature)}, k=${input.keys.publicKey}`;
}

export interface PushRequest {
  endpoint: string;
  headers: Record<string, string>;
  body: Uint8Array<ArrayBuffer>;
}

/** Builds the RFC 8030 request for one subscription. Throws
 * `push_endpoint_refused` for an endpoint outside the allowlist,
 * `push_subscription_keys_invalid` for unusable browser keys and
 * `push_vapid_keys_invalid` for an unusable signing pair. */
export async function buildPushRequest(input: {
  subscription: { endpoint: string; p256dh: string; auth: string };
  payload: Uint8Array;
  vapid: VapidKeys;
  subject: string;
  /** Seconds the push service keeps the message for an offline device. */
  ttl: number;
  urgency: "very-low" | "low" | "normal" | "high";
  /** Up to 32 URL-safe characters; a pending message with the same topic is replaced. */
  topic?: string;
  now?: number;
}): Promise<PushRequest> {
  const url = allowedPushEndpoint(input.subscription.endpoint);
  if (!url) throw new Error("push_endpoint_refused");
  const clientPublicKey = base64UrlDecode(input.subscription.p256dh),
    authSecret = base64UrlDecode(input.subscription.auth);
  if (!clientPublicKey || !authSecret) throw new Error("push_subscription_keys_invalid");
  if (input.topic !== undefined && !/^[A-Za-z0-9_-]{1,32}$/.test(input.topic))
    throw new Error("push_topic_invalid");
  return {
    endpoint: url.href,
    headers: {
      Authorization: await vapidAuthorization({
        keys: input.vapid,
        audience: url.origin,
        subject: input.subject,
        now: input.now,
      }),
      "Content-Encoding": "aes128gcm",
      "Content-Type": "application/octet-stream",
      TTL: String(input.ttl),
      Urgency: input.urgency,
      ...(input.topic ? { Topic: input.topic } : {}),
    },
    body: await encryptPushPayload({ plaintext: input.payload, clientPublicKey, authSecret }),
  };
}
