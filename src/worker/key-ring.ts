// Versioned key-encryption keys held in one Worker secret, and the AES-GCM
// envelope that seals server-held secrets with them (docs/suite-security.md).
//
// A ring is `<id>:<base64 32-byte key>` entries separated by commas; the first
// entry seals, every entry opens. A bare base64 value is the single key `1`,
// so existing secrets keep working unchanged. While key `1` is current the
// envelope stays in the original `v1.<iv>.<ciphertext>` format, so a rollback
// to older code can still open everything written since. A new current key
// writes `v2.<id>.<iv>.<ciphertext>` with the key ID bound as additional data.

export class KeyRingError extends Error {
  constructor() {
    super("Key ring is unavailable.");
  }
}

const MAX_KEYS = 8;
const KEY_ID = /^[1-9][0-9]{0,8}$/;
const LEGACY_ID = "1";
const encode = (value: string) => new TextEncoder().encode(value);

function base64(bytes: Uint8Array) {
  return btoa(String.fromCharCode(...bytes));
}
function unbase64(value: string, maxLength: number) {
  if (value.length > maxLength || !/^[A-Za-z0-9+/]*={0,2}$/.test(value)) throw new KeyRingError();
  let bytes: Uint8Array<ArrayBuffer>;
  try {
    bytes = Uint8Array.from(atob(value), (character) => character.charCodeAt(0));
  } catch {
    throw new KeyRingError();
  }
  if (base64(bytes) !== value) throw new KeyRingError();
  return bytes;
}

interface ParsedRing {
  currentId: string;
  keys: Map<string, string>;
}
function parseRing(value: string): ParsedRing {
  const entries = value.includes(":")
    ? value.split(",").map((entry) => {
        const [id, key, extra] = entry.split(":");
        if (!id || !key || extra !== undefined || !KEY_ID.test(id)) throw new KeyRingError();
        return [id, key] as const;
      })
    : [[LEGACY_ID, value] as const];
  const keys = new Map<string, string>();
  for (const [id, key] of entries) {
    if (unbase64(key, 64).length !== 32 || keys.has(id) || [...keys.values()].includes(key))
      throw new KeyRingError();
    keys.set(id, key);
  }
  if (keys.size === 0 || keys.size > MAX_KEYS) throw new KeyRingError();
  return { currentId: entries[0]![0], keys };
}

/** Every base64 key in a ring value, for independence checks between secrets. */
export function keyRingMaterial(value: string | undefined): string[] {
  if (!value) return [];
  try {
    return [...parseRing(value).keys.values()];
  } catch {
    return [value];
  }
}
/** True when two secret values share any key, including a whole-value match. */
export function sharesKeyMaterial(a: string | undefined, b: string | undefined) {
  if (!a || !b) return false;
  const other = new Set([b, ...keyRingMaterial(b)]);
  return [a, ...keyRingMaterial(a)].some((key) => other.has(key));
}

/** The key ID an envelope was sealed with, or null for anything else. */
export function envelopeKeyId(ciphertext: string): string | null {
  const parts = ciphertext.split(".");
  if (parts[0] === "v1" && parts.length === 3) return LEGACY_ID;
  if (parts[0] === "v2" && parts.length === 4 && KEY_ID.test(parts[1]!) && parts[1] !== LEGACY_ID)
    return parts[1]!;
  return null;
}

export interface EnvelopeLimits {
  /** Largest accepted plaintext in bytes. */
  plaintextBytes: number;
}
export interface Envelope {
  readonly currentKeyId: string;
  seal(plaintext: Uint8Array, context: readonly (string | number)[]): Promise<string>;
  open(ciphertext: string, context: readonly (string | number)[]): Promise<Uint8Array>;
}

/**
 * `label` names the purpose and is bound as additional data with `context`, so
 * a ciphertext cannot be replayed into another purpose, tenant or record.
 * `guard` runs before and after every await, for callers that must stop when
 * the service leaves live mode mid-operation.
 */
export function createEnvelope(
  ring: string,
  label: string,
  limits: EnvelopeLimits,
  guard: () => void = () => {},
): Envelope {
  const { currentId, keys } = parseRing(ring);
  const imported = new Map<string, Promise<CryptoKey>>();
  for (const [id, key] of keys) {
    const raw = unbase64(key, 64);
    imported.set(
      id,
      crypto.subtle.importKey("raw", new Uint8Array(raw), "AES-GCM", false, ["encrypt", "decrypt"]),
    );
    raw.fill(0);
  }
  const maxSealed = limits.plaintextBytes + 16;
  const maxText = Math.ceil(maxSealed / 3) * 4;
  const additionalData = (id: string, context: readonly (string | number)[]) =>
    encode(
      JSON.stringify(
        id === LEGACY_ID ? [label, ...context] : ["senlo-envelope-v2", id, label, ...context],
      ),
    );
  return {
    currentKeyId: currentId,
    async seal(plaintext, context) {
      guard();
      if (plaintext.length > limits.plaintextBytes) throw new KeyRingError();
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const key = await imported.get(currentId)!;
      guard();
      const sealed = new Uint8Array(
        await crypto.subtle.encrypt(
          { name: "AES-GCM", iv, additionalData: additionalData(currentId, context) },
          key,
          new Uint8Array(plaintext),
        ),
      );
      guard();
      const body = `${base64(iv)}.${base64(sealed)}`;
      return currentId === LEGACY_ID ? `v1.${body}` : `v2.${currentId}.${body}`;
    },
    async open(ciphertext, context) {
      guard();
      if (ciphertext.length > maxText + 32) throw new KeyRingError();
      const id = envelopeKeyId(ciphertext),
        parts = ciphertext.split(".");
      const key = id ? imported.get(id) : undefined;
      if (!id || !key) throw new KeyRingError();
      const [nonce, body] = id === LEGACY_ID ? parts.slice(1) : parts.slice(2);
      const iv = unbase64(nonce!, 16),
        bytes = unbase64(body!, maxText);
      if (iv.length !== 12 || bytes.length <= 16 || bytes.length > maxSealed)
        throw new KeyRingError();
      const opened = await key;
      guard();
      try {
        const plaintext = new Uint8Array(
          await crypto.subtle.decrypt(
            { name: "AES-GCM", iv, additionalData: additionalData(id, context) },
            opened,
            bytes,
          ),
        );
        guard();
        return plaintext;
      } catch (error) {
        guard();
        if (error instanceof KeyRingError) throw error;
        throw new KeyRingError();
      }
    },
  };
}
