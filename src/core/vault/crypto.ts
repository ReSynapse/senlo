/**
 * Vault crypto core (docs/password-manager.md#crypto-protocol, ADR 0183).
 * WebCrypto only: AES-256-GCM seals, ECDH and ECDSA P-256, HKDF-SHA-256 and
 * SHA-256. The passphrase unlock key needs Argon2id, which waits for its own
 * dependency approval, so this module has no passphrase path yet.
 *
 * Symmetric keys are raw 32-byte arrays so they can be wrapped; every
 * operation imports them non-extractable. Every ciphertext is bound to a
 * `Binding`, so it cannot be moved between items, users, collections, key
 * versions or purposes. Any failure to open throws `VaultCryptoError` without
 * saying which check failed.
 */

export const VAULT_FORMAT = 1;
const KEY_BYTES = 32,
  NONCE_BYTES = 12,
  TAG_BYTES = 16,
  POINT_BYTES = 65,
  SIGNATURE_BYTES = 64,
  ID_LIMIT = 128;
const encoder = new TextEncoder();
const MAGIC = encoder.encode("senlo-vault");
const SHARE_LABEL = encoder.encode("senlo-vault-share");
const FINGERPRINT_LABEL = encoder.encode("senlo-vault-fingerprint");
const RECOVERY_LABEL = encoder.encode("senlo-vault-recovery");
const RECOVERY_CHECK_LABEL = encoder.encode("senlo-vault-recovery-check");
const P256 = { name: "ECDH", namedCurve: "P-256" } as const;
const SIGNING = { name: "ECDSA", namedCurve: "P-256" } as const;

export const VAULT_PURPOSES = [
  "item",
  "item-key",
  "collection-key",
  "account-keys",
  "vault-key/unlock",
  "vault-key/recovery",
  "vault-key/passkey",
  "vault-key/admin",
] as const;
export type VaultPurpose = (typeof VAULT_PURPOSES)[number];

/** What a ciphertext belongs to. `itemId` is empty for keys not tied to one item. */
export interface Binding {
  scope: "user" | "collection";
  scopeId: string;
  itemId: string;
  keyVersion: number;
  purpose: VaultPurpose;
}

/** Raw uncompressed P-256 points (65 bytes each), stored and shown in plain. */
export interface PublicKeys {
  agreement: Uint8Array;
  signing: Uint8Array;
}

/** An unlocked account: private halves are non-extractable and live in memory only. */
export interface AccountKeys {
  agreement: CryptoKey;
  signing: CryptoKey;
  public: PublicKeys;
}

export class VaultCryptoError extends Error {
  override name = "VaultCryptoError";
  constructor() {
    super("This vault data could not be opened.");
  }
}

/** A fresh ArrayBuffer-backed copy of the parts, in order. */
function bytes(...parts: ArrayLike<number>[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function field(value: Uint8Array) {
  if (value.length > 0xffff) throw new VaultCryptoError();
  return bytes([value.length >> 8, value.length & 0xff], value);
}

function equal(a: Uint8Array, b: Uint8Array) {
  if (a.length !== b.length) return false;
  let difference = 0;
  for (let index = 0; index < a.length; index++) difference |= a[index]! ^ b[index]!;
  return difference === 0;
}

/**
 * The additional data for a binding: magic, format, then each field
 * length-prefixed (two bytes, big-endian) and the key version as four bytes.
 */
export function additionalData(binding: Binding): Uint8Array<ArrayBuffer> {
  const { scope, scopeId, itemId, keyVersion, purpose } = binding;
  if (
    (scope !== "user" && scope !== "collection") ||
    !scopeId ||
    scopeId.length > ID_LIMIT ||
    itemId.length > ID_LIMIT ||
    !Number.isSafeInteger(keyVersion) ||
    keyVersion < 0 ||
    keyVersion > 0xffffffff ||
    !VAULT_PURPOSES.includes(purpose)
  )
    throw new VaultCryptoError();
  const version = new Uint8Array(4);
  new DataView(version.buffer).setUint32(0, keyVersion);
  return bytes(
    MAGIC,
    [VAULT_FORMAT],
    field(encoder.encode(scope)),
    field(encoder.encode(scopeId)),
    field(encoder.encode(itemId)),
    version,
    field(encoder.encode(purpose)),
  );
}

function aesKey(raw: Uint8Array, usage: "encrypt" | "decrypt") {
  if (raw.length !== KEY_BYTES) throw new VaultCryptoError();
  return crypto.subtle.importKey("raw", bytes(raw), "AES-GCM", false, [usage]);
}

export function generateKey(): Uint8Array<ArrayBuffer> {
  return crypto.getRandomValues(new Uint8Array(KEY_BYTES));
}

/** Envelope: format byte, 12-byte random nonce, AES-256-GCM ciphertext and tag. */
export async function seal(key: Uint8Array, plaintext: Uint8Array, binding: Binding) {
  const additional = additionalData(binding);
  const nonce = crypto.getRandomValues(new Uint8Array(NONCE_BYTES));
  const sealed = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv: nonce, additionalData: additional },
    await aesKey(key, "encrypt"),
    bytes(plaintext),
  );
  return bytes([VAULT_FORMAT], nonce, new Uint8Array(sealed));
}

export async function open(key: Uint8Array, envelope: Uint8Array, binding: Binding) {
  const additional = additionalData(binding);
  if (envelope.length < 1 + NONCE_BYTES + TAG_BYTES || envelope[0] !== VAULT_FORMAT)
    throw new VaultCryptoError();
  const decryptKey = await aesKey(key, "decrypt");
  try {
    return new Uint8Array(
      await crypto.subtle.decrypt(
        {
          name: "AES-GCM",
          iv: bytes(envelope.subarray(1, 1 + NONCE_BYTES)),
          additionalData: additional,
        },
        decryptKey,
        bytes(envelope.subarray(1 + NONCE_BYTES)),
      ),
    );
  } catch {
    throw new VaultCryptoError();
  }
}

/** Wraps a 32-byte key (vault, collection or item key) under another. */
export async function wrapKey(wrapping: Uint8Array, key: Uint8Array, binding: Binding) {
  if (key.length !== KEY_BYTES) throw new VaultCryptoError();
  return seal(wrapping, key, binding);
}

export async function unwrapKey(wrapping: Uint8Array, wrapped: Uint8Array, binding: Binding) {
  const key = await open(wrapping, wrapped, binding);
  if (key.length !== KEY_BYTES) throw new VaultCryptoError();
  return key;
}

async function publicPoint(key: CryptoKey) {
  return new Uint8Array(await crypto.subtle.exportKey("raw", key));
}

/**
 * Generates the account's agreement (ECDH) and signing (ECDSA) key pairs and
 * seals both private halves under the vault key. The public halves are stored
 * in plain next to the sealed bundle.
 */
export async function createAccountKeys(vaultKey: Uint8Array, binding: Binding) {
  if (binding.purpose !== "account-keys") throw new VaultCryptoError();
  const agreement = await crypto.subtle.generateKey(P256, true, ["deriveBits"]);
  const signing = await crypto.subtle.generateKey(SIGNING, true, ["sign", "verify"]);
  const bundle = bytes(
    field(new Uint8Array(await crypto.subtle.exportKey("pkcs8", agreement.privateKey))),
    field(new Uint8Array(await crypto.subtle.exportKey("pkcs8", signing.privateKey))),
  );
  const publicKeys = {
    agreement: await publicPoint(agreement.publicKey),
    signing: await publicPoint(signing.publicKey),
  };
  const sealed = await seal(vaultKey, bundle, binding);
  return { sealed, keys: await openAccountKeys(vaultKey, sealed, publicKeys, binding) };
}

function readField(source: Uint8Array, offset: number) {
  if (offset + 2 > source.length) throw new VaultCryptoError();
  const length = (source[offset]! << 8) | source[offset + 1]!;
  const end = offset + 2 + length;
  if (end > source.length) throw new VaultCryptoError();
  return { value: source.subarray(offset + 2, end), end };
}

const fromBase64Url = (text: string) =>
  Uint8Array.from(atob(text.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));

async function importPrivate(
  pkcs8: Uint8Array,
  algorithm: typeof P256 | typeof SIGNING,
  usages: KeyUsage[],
  expected: Uint8Array,
) {
  try {
    const extractable = await crypto.subtle.importKey(
      "pkcs8",
      bytes(pkcs8),
      algorithm,
      true,
      usages,
    );
    const jwk = await crypto.subtle.exportKey("jwk", extractable);
    const point = bytes([4], fromBase64Url(jwk.x!), fromBase64Url(jwk.y!));
    if (!equal(point, expected)) throw new VaultCryptoError();
    return await crypto.subtle.importKey("jwk", jwk, algorithm, false, usages);
  } catch {
    throw new VaultCryptoError();
  }
}

/** Opens the sealed private bundle and checks it matches the stored public keys. */
export async function openAccountKeys(
  vaultKey: Uint8Array,
  sealed: Uint8Array,
  publicKeys: PublicKeys,
  binding: Binding,
): Promise<AccountKeys> {
  if (binding.purpose !== "account-keys") throw new VaultCryptoError();
  const bundle = await open(vaultKey, sealed, binding);
  const agreement = readField(bundle, 0);
  const signing = readField(bundle, agreement.end);
  if (signing.end !== bundle.length) throw new VaultCryptoError();
  return {
    agreement: await importPrivate(agreement.value, P256, ["deriveBits"], publicKeys.agreement),
    signing: await importPrivate(signing.value, SIGNING, ["sign"], publicKeys.signing),
    public: { agreement: bytes(publicKeys.agreement), signing: bytes(publicKeys.signing) },
  };
}

async function shareWrapKey(
  privateKey: CryptoKey,
  publicPointBytes: Uint8Array,
  ephemeral: Uint8Array,
  recipient: Uint8Array,
  additional: Uint8Array,
) {
  const peer = await crypto.subtle.importKey("raw", bytes(publicPointBytes), P256, false, []);
  const shared = await crypto.subtle.deriveBits({ name: "ECDH", public: peer }, privateKey, 256);
  const hkdf = await crypto.subtle.importKey("raw", shared, "HKDF", false, ["deriveBits"]);
  return new Uint8Array(
    await crypto.subtle.deriveBits(
      {
        name: "HKDF",
        hash: "SHA-256",
        salt: bytes(ephemeral, recipient),
        info: bytes(SHARE_LABEL, additional),
      },
      hkdf,
      256,
    ),
  );
}

function signedShare(
  additional: Uint8Array,
  ephemeral: Uint8Array,
  recipient: Uint8Array,
  envelope: Uint8Array,
) {
  return bytes(SHARE_LABEL, field(additional), ephemeral, recipient, envelope);
}

/**
 * Wraps a key for a member: ECDH between a fresh ephemeral key and the
 * member's agreement key, HKDF-SHA-256 to a wrap key, AES-GCM, then an ECDSA
 * signature by the sharer. Layout: format, ephemeral point (65), signature
 * (64, IEEE P1363), envelope.
 */
export async function shareKey(
  key: Uint8Array,
  recipient: PublicKeys,
  sender: AccountKeys,
  binding: Binding,
) {
  if (key.length !== KEY_BYTES || recipient.agreement.length !== POINT_BYTES)
    throw new VaultCryptoError();
  const additional = additionalData(binding);
  const ephemeral = await crypto.subtle.generateKey(P256, false, ["deriveBits"]);
  const ephemeralPoint = await publicPoint(ephemeral.publicKey);
  const wrapping = await shareWrapKey(
    ephemeral.privateKey,
    recipient.agreement,
    ephemeralPoint,
    recipient.agreement,
    additional,
  );
  const envelope = await seal(wrapping, key, binding);
  const signature = await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    sender.signing,
    signedShare(additional, ephemeralPoint, recipient.agreement, envelope),
  );
  return bytes([VAULT_FORMAT], ephemeralPoint, new Uint8Array(signature), envelope);
}

/** Verifies the sharer's signature first, then opens the wrap with the member's key. */
export async function openSharedKey(
  wrap: Uint8Array,
  recipient: AccountKeys,
  senderSigning: Uint8Array,
  binding: Binding,
) {
  const additional = additionalData(binding);
  const head = 1 + POINT_BYTES + SIGNATURE_BYTES;
  if (wrap.length < head + 1 + NONCE_BYTES + TAG_BYTES || wrap[0] !== VAULT_FORMAT)
    throw new VaultCryptoError();
  const ephemeral = wrap.subarray(1, 1 + POINT_BYTES),
    signature = wrap.subarray(1 + POINT_BYTES, head),
    envelope = wrap.subarray(head);
  let wrapping: Uint8Array;
  try {
    const verifier = await crypto.subtle.importKey("raw", bytes(senderSigning), SIGNING, false, [
      "verify",
    ]);
    const valid = await crypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" },
      verifier,
      bytes(signature),
      signedShare(additional, ephemeral, recipient.public.agreement, envelope),
    );
    if (!valid) throw new VaultCryptoError();
    wrapping = await shareWrapKey(
      recipient.agreement,
      ephemeral,
      ephemeral,
      recipient.public.agreement,
      additional,
    );
  } catch {
    throw new VaultCryptoError();
  }
  return unwrapKey(wrapping, envelope, binding);
}

const BASE32 = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

function base32(source: Uint8Array) {
  let out = "",
    buffer = 0,
    bits = 0;
  for (const byte of source) {
    buffer = (buffer << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32[(buffer >> (bits - 5)) & 31];
      bits -= 5;
    }
    buffer &= (1 << bits) - 1;
  }
  return bits ? out + BASE32[(buffer << (5 - bits)) & 31] : out;
}

const groups = (text: string, separator: string) => text.match(/.{1,4}/g)!.join(separator);

/** A short, comparable fingerprint of a member's public keys: 160 bits in 8 groups. */
export async function fingerprint(keys: PublicKeys) {
  if (keys.agreement.length !== POINT_BYTES || keys.signing.length !== POINT_BYTES)
    throw new VaultCryptoError();
  const digest = new Uint8Array(
    await crypto.subtle.digest(
      "SHA-256",
      bytes(FINGERPRINT_LABEL, [VAULT_FORMAT], keys.agreement, keys.signing),
    ),
  );
  return groups(base32(digest.subarray(0, 20)), " ");
}

async function recoveryCheck(key: Uint8Array) {
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", bytes(RECOVERY_CHECK_LABEL, key)),
  );
  return base32(digest.subarray(0, 3)).slice(0, 4);
}

/**
 * The recovery kit's key for typing: 32 random bytes as Crockford base32 (52
 * characters) plus a 4-character check, in 14 groups of 4.
 */
export async function formatRecoveryKey(key: Uint8Array) {
  if (key.length !== KEY_BYTES) throw new VaultCryptoError();
  return groups(base32(key) + (await recoveryCheck(key)), "-");
}

/** Accepts any case, spaces or dashes, and O/I/L for 0/1/1. Null when mistyped. */
export async function parseRecoveryKey(text: string): Promise<Uint8Array | null> {
  const clean = text.toUpperCase().replace(/[\s-]/g, "").replace(/O/g, "0").replace(/[IL]/g, "1");
  if (clean.length !== 56 || [...clean].some((character) => !BASE32.includes(character)))
    return null;
  const key = new Uint8Array(KEY_BYTES);
  let buffer = 0,
    bits = 0,
    index = 0;
  for (const character of clean.slice(0, 52)) {
    buffer = (buffer << 5) | BASE32.indexOf(character);
    bits += 5;
    if (bits >= 8) {
      key[index++] = (buffer >> (bits - 8)) & 0xff;
      bits -= 8;
    }
    buffer &= (1 << bits) - 1;
  }
  if (buffer !== 0) return null;
  return (await recoveryCheck(key)) === clean.slice(52) ? key : null;
}

/** The key that wraps the vault key for the recovery kit (HKDF, labelled). */
export async function recoveryWrapKey(recoveryKey: Uint8Array) {
  if (recoveryKey.length !== KEY_BYTES) throw new VaultCryptoError();
  const hkdf = await crypto.subtle.importKey("raw", bytes(recoveryKey), "HKDF", false, [
    "deriveBits",
  ]);
  return new Uint8Array(
    await crypto.subtle.deriveBits(
      { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(), info: bytes(RECOVERY_LABEL) },
      hkdf,
      256,
    ),
  );
}

/** Refuses an item revision older than the newest seen for it in this session. */
export function revisionGuard() {
  const seen = new Map<string, number>();
  return {
    accept(itemId: string, revision: number) {
      const last = seen.get(itemId);
      if (last !== undefined && revision < last) return false;
      seen.set(itemId, revision);
      return true;
    },
  };
}
