import {
  createHash,
  createSign,
  generateKeyPairSync,
  randomBytes,
  type KeyObject,
} from "node:crypto";

/**
 * A software authenticator for tests, written against the WebAuthn and CTAP2
 * byte formats with Node's own crypto. It shares no code with the Worker's
 * verifier (`src/worker/webauthn.ts`), so it is an independent oracle.
 */
const b64u = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64url");

function cborHead(major: number, length: number) {
  if (length < 24) return Buffer.from([(major << 5) | length]);
  if (length < 256) return Buffer.from([(major << 5) | 24, length]);
  return Buffer.from([(major << 5) | 25, length >> 8, length & 255]);
}
type CborValue = number | string | Uint8Array | Map<number | string, CborValue>;
export function cbor(value: CborValue): Buffer {
  if (typeof value === "number") return value >= 0 ? cborHead(0, value) : cborHead(1, -1 - value);
  if (typeof value === "string") {
    const text = Buffer.from(value, "utf8");
    return Buffer.concat([cborHead(3, text.length), text]);
  }
  if (value instanceof Uint8Array) return Buffer.concat([cborHead(2, value.length), value]);
  return Buffer.concat([
    cborHead(5, value.size),
    ...[...value].flatMap(([key, item]) => [cbor(key), cbor(item)]),
  ]);
}

export interface AuthenticatorOptions {
  rpId?: string;
  origin?: string;
  algorithm?: "ES256" | "RS256";
  /** The authenticator verifies its user (PIN or biometric). */
  userVerification?: boolean;
  /** A synced passkey: backup eligible and backed up. */
  synced?: boolean;
  /** Counting authenticators start above zero and increase with every use. */
  counter?: number;
  /** RSA only: key size and public exponent, to test refused keys. */
  rsa?: { modulusLength: number; publicExponent?: number };
}
export interface CeremonyOverrides {
  origin?: string;
  rpId?: string;
  type?: string;
  challenge?: string;
  userPresent?: boolean;
  userVerified?: boolean;
  counter?: number;
  crossOrigin?: boolean;
  /** Flip one signature byte. */
  corruptSignature?: boolean;
  backupEligible?: boolean;
  /** Extension output: sets the extension flag and appends these bytes, signed. */
  extensions?: Uint8Array;
  /** Bytes appended to the authenticator data without the extension flag. */
  trailing?: Uint8Array;
  /** Rewrites the DER signature after signing, to test encodings. */
  reencode?: (der: Buffer) => Buffer;
}

export function createAuthenticator(options: AuthenticatorOptions = {}) {
  const rpId = options.rpId ?? "app.test",
    origin = options.origin ?? "https://app.test",
    algorithm = options.algorithm ?? "ES256";
  const credentialId = randomBytes(32);
  let counter = options.counter ?? 0;
  let privateKey: KeyObject, publicKey: Buffer;
  if (algorithm === "ES256") {
    const pair = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const jwk = pair.publicKey.export({ format: "jwk" });
    privateKey = pair.privateKey;
    publicKey = cbor(
      new Map<number, CborValue>([
        [1, 2],
        [3, -7],
        [-1, 1],
        [-2, Buffer.from(jwk.x!, "base64url")],
        [-3, Buffer.from(jwk.y!, "base64url")],
      ]),
    );
  } else {
    const pair = generateKeyPairSync("rsa", { modulusLength: 2048, ...options.rsa });
    const jwk = pair.publicKey.export({ format: "jwk" });
    privateKey = pair.privateKey;
    publicKey = cbor(
      new Map<number, CborValue>([
        [1, 3],
        [3, -257],
        [-1, Buffer.from(jwk.n!, "base64url")],
        [-2, Buffer.from(jwk.e!, "base64url")],
      ]),
    );
  }
  function authenticatorData(attested: boolean, overrides: CeremonyOverrides) {
    const eligible = overrides.backupEligible ?? options.synced ?? false;
    const flags =
      ((overrides.userPresent ?? true) ? 0x01 : 0) |
      ((overrides.userVerified ?? options.userVerification ?? true) ? 0x04 : 0) |
      (eligible ? 0x08 : 0) |
      (eligible && options.synced !== false ? 0x10 : 0) |
      (attested ? 0x40 : 0) |
      (overrides.extensions ? 0x80 : 0);
    const count = Buffer.alloc(4);
    count.writeUInt32BE(overrides.counter ?? counter);
    const length = Buffer.alloc(2);
    length.writeUInt16BE(credentialId.length);
    return Buffer.concat([
      createHash("sha256")
        .update(overrides.rpId ?? rpId)
        .digest(),
      Buffer.from([flags]),
      count,
      ...(attested ? [Buffer.alloc(16), length, credentialId, publicKey] : []),
      ...(overrides.extensions ? [overrides.extensions] : []),
      ...(overrides.trailing ? [overrides.trailing] : []),
    ]);
  }
  function clientData(type: string, challenge: string, overrides: CeremonyOverrides) {
    return Buffer.from(
      JSON.stringify({
        type: overrides.type ?? type,
        challenge: overrides.challenge ?? challenge,
        origin: overrides.origin ?? origin,
        crossOrigin: overrides.crossOrigin ?? false,
      }),
    );
  }
  // A discoverable credential remembers the account it was created for.
  let handle: string | undefined;
  return {
    id: b64u(credentialId),
    /** `navigator.credentials.create()`: the attestation the browser would return. */
    create(
      creation: { challenge: string; user?: { id: string } },
      overrides: CeremonyOverrides = {},
    ) {
      handle = creation.user?.id;
      const authData = authenticatorData(true, overrides);
      return {
        clientDataJSON: b64u(clientData("webauthn.create", creation.challenge, overrides)),
        attestationObject: b64u(
          cbor(
            new Map<string, CborValue>([
              ["fmt", "none"],
              ["attStmt", new Map()],
              ["authData", authData],
            ]),
          ),
        ),
        transports: ["usb"],
      };
    },
    /** `navigator.credentials.get()`: a signed assertion. */
    get(request: { challenge: string }, overrides: CeremonyOverrides = {}, userHandle?: string) {
      if (overrides.counter === undefined && counter > 0) counter++;
      const authData = authenticatorData(false, overrides),
        client = clientData("webauthn.get", request.challenge, overrides);
      const signer = createSign("SHA256");
      signer.update(Buffer.concat([authData, createHash("sha256").update(client).digest()]));
      let signature: Buffer = signer.sign(privateKey);
      if (overrides.corruptSignature) signature[signature.length - 1]! ^= 1;
      if (overrides.reencode) signature = overrides.reencode(signature);
      return {
        id: b64u(credentialId),
        clientDataJSON: b64u(client),
        authenticatorData: b64u(authData),
        signature: b64u(signature),
        // `""` plays an authenticator that returns no handle.
        ...(userHandle === undefined
          ? handle
            ? { userHandle: handle }
            : {}
          : userHandle
            ? { userHandle: b64u(Buffer.from(userHandle)) }
            : {}),
      };
    },
  };
}
export type TestAuthenticator = ReturnType<typeof createAuthenticator>;
