import { base64UrlDecode, base64UrlEncode, type PushRequest } from "../../src/worker/web-push.ts";

const encoder = new TextEncoder();

function concat(...parts: Uint8Array[]) {
  const out = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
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

/** A browser's side of a push subscription: its key pair, secret and endpoint. */
export async function testPushDevice(host = "fcm.googleapis.com") {
  const keys = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, [
    "deriveBits",
  ]);
  const publicKey = new Uint8Array(await crypto.subtle.exportKey("raw", keys.publicKey));
  const auth = crypto.getRandomValues(new Uint8Array(16));
  const input = {
    endpoint: `https://${host}/push/${crypto.randomUUID()}`,
    p256dh: base64UrlEncode(publicKey),
    auth: base64UrlEncode(auth),
  };
  return {
    input,
    /** Decrypts an `aes128gcm` body as the browser would (RFC 8291, RFC 8188). */
    async decrypt(body: Uint8Array) {
      const salt = body.subarray(0, 16),
        keyLength = body[20]!,
        serverPublic = body.subarray(21, 21 + keyLength),
        serverKey = await crypto.subtle.importKey(
          "raw",
          serverPublic as BufferSource,
          { name: "ECDH", namedCurve: "P-256" },
          false,
          [],
        ),
        shared = new Uint8Array(
          await crypto.subtle.deriveBits({ name: "ECDH", public: serverKey }, keys.privateKey, 256),
        ),
        ikm = await hkdf(
          shared,
          auth,
          concat(encoder.encode("WebPush: info\0"), publicKey, serverPublic),
          32,
        ),
        cek = await hkdf(ikm, salt, encoder.encode("Content-Encoding: aes128gcm\0"), 16),
        nonce = await hkdf(ikm, salt, encoder.encode("Content-Encoding: nonce\0"), 12),
        key = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["decrypt"]),
        record = new Uint8Array(
          await crypto.subtle.decrypt(
            { name: "AES-GCM", iv: nonce },
            key,
            body.subarray(21 + keyLength) as BufferSource,
          ),
        );
      // The last record ends with the 0x02 delimiter, then optional zero padding.
      let end = record.length;
      while (end > 0 && record[end - 1] === 0) end--;
      if (record[end - 1] !== 2) throw new Error("missing record delimiter");
      return new TextDecoder().decode(record.subarray(0, end - 1));
    },
  };
}

/** Verifies a VAPID `Authorization` header against its own public key and returns the claims. */
export async function verifyVapid(header: string) {
  const match = /^vapid t=([\w-]+)\.([\w-]+)\.([\w-]+), k=([\w-]+)$/.exec(header);
  if (!match) throw new Error("not a vapid header");
  const [, head, claims, signature, publicKey] = match as unknown as [
    string,
    string,
    string,
    string,
    string,
  ];
  const key = await crypto.subtle.importKey(
    "raw",
    base64UrlDecode(publicKey)!,
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["verify"],
  );
  const valid = await crypto.subtle.verify(
    { name: "ECDSA", hash: "SHA-256" },
    key,
    base64UrlDecode(signature)!,
    encoder.encode(`${head}.${claims}`),
  );
  const json = (value: string) =>
    JSON.parse(new TextDecoder().decode(base64UrlDecode(value)!)) as Record<string, unknown>;
  return { valid, publicKey, header: json(head), claims: json(claims) };
}

/** A transport that records requests and answers with the given status. */
export function recordingTransport(status: number | (() => number | Promise<number>) = 201) {
  const requests: PushRequest[] = [];
  return {
    requests,
    transport: async (request: PushRequest) => {
      requests.push(request);
      return typeof status === "function" ? status() : status;
    },
  };
}
