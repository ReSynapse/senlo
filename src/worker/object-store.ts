import { sharesKeyMaterial } from "./key-ring.ts";
import { encryptedObjectStore, ObjectEncryptionError } from "./object-encryption.ts";
import { createObjectKeyPort } from "./object-keys.ts";
import type { AppBindings } from "./env.ts";

type Bindings = Pick<
  AppBindings,
  | "DB"
  | "MAIL_FILES"
  | "MAIL_OBJECT_KEY"
  | "MAIL_OBJECT_ENCRYPTION"
  | "BETTER_AUTH_SECRET"
  | "ACCOUNT_FACTOR_KEY"
  | "NOTION_TOKEN_KEY"
>;
const installed = new WeakSet<R2Bucket>();

/**
 * Installs stored-file encryption (ADR 0151) on `MAIL_FILES` once per handler
 * invocation. Without `MAIL_OBJECT_KEY` files stay as they are today; with it,
 * every write that names its workspace is encrypted and every encrypted file is
 * decrypted on read. `MAIL_OBJECT_ENCRYPTION=strict` also refuses unencrypted
 * files and anonymous writes, and needs the key.
 */
export function withObjectEncryption<E extends Bindings>(env: E): E {
  const mode = env.MAIL_OBJECT_ENCRYPTION ?? "lenient";
  if (mode !== "lenient" && mode !== "strict")
    throw new ObjectEncryptionError("Stored file encryption is misconfigured.");
  if (!env.MAIL_FILES || installed.has(env.MAIL_FILES)) return env;
  if (!env.MAIL_OBJECT_KEY) {
    if (mode === "strict")
      throw new ObjectEncryptionError("Stored file encryption is unavailable.");
    return env;
  }
  const ring = env.MAIL_OBJECT_KEY;
  if (
    [env.BETTER_AUTH_SECRET, env.ACCOUNT_FACTOR_KEY, env.NOTION_TOKEN_KEY].some((other) =>
      sharesKeyMaterial(ring, other),
    )
  )
    throw new ObjectEncryptionError("Independent stored file key required.");
  const store = encryptedObjectStore(env.MAIL_FILES, createObjectKeyPort(env.DB, ring), {
    strict: mode === "strict",
  });
  installed.add(store);
  return { ...env, MAIL_FILES: store };
}
