import { and, desc, eq } from "drizzle-orm";
import { createDb } from "./db/client.ts";
import { workspaceObjectKey } from "./db/schema/object-keys.ts";
import {
  ObjectEncryptionError,
  workspaceKeyWrapping,
  type ObjectKeyPort,
} from "./object-encryption.ts";

/**
 * Workspace data keys for stored files, wrapped by the `MAIL_OBJECT_KEY` ring.
 * The first write for a workspace creates version 1; concurrent first writes
 * converge on whichever row commits, so every writer encrypts under one key.
 */
// The ring's imported key-encryption keys, per ring value: importing them is
// the costly part of building a port, and a Worker builds one per invocation.
// Only these are kept across invocations; unwrapped workspace keys stay per port.
const wrappings = new Map<string, ReturnType<typeof workspaceKeyWrapping>>();
function ringWrapping(ring: string) {
  let wrapping = wrappings.get(ring);
  if (!wrapping) {
    wrapping = workspaceKeyWrapping(ring);
    if (wrappings.size >= 4) wrappings.clear(); // Rings rotate rarely; tests use many.
    wrappings.set(ring, wrapping);
  }
  return wrapping;
}

export function createObjectKeyPort(db: D1Database, ring: string): ObjectKeyPort {
  const wrapping = ringWrapping(ring);
  // Most invocations never touch a stored file; build the ORM on first use.
  let built: ReturnType<typeof createDb> | undefined;
  const orm = () => (built ??= createDb(db));
  const unwrapped = new Map<string, Promise<CryptoKey>>();
  const unwrap = (organizationId: string, version: number, wrapped: string) => {
    const id = `${organizationId}\0${version}`;
    let key = unwrapped.get(id);
    if (!key) {
      key = wrapping.open(wrapped, organizationId, version).catch((error: unknown) => {
        unwrapped.delete(id);
        throw error;
      });
      unwrapped.set(id, key);
    }
    return key;
  };
  const latest = (organizationId: string) =>
    orm()
      .select()
      .from(workspaceObjectKey)
      .where(eq(workspaceObjectKey.organizationId, organizationId))
      .orderBy(desc(workspaceObjectKey.version))
      .get();
  return {
    async current(organizationId) {
      let row = await latest(organizationId);
      if (!row) {
        const raw = crypto.getRandomValues(new Uint8Array(32));
        const wrappedKey = await wrapping.seal(raw, organizationId, 1);
        raw.fill(0);
        await orm()
          .insert(workspaceObjectKey)
          .values({
            id: crypto.randomUUID(),
            organizationId,
            version: 1,
            wrappedKey,
            createdAt: Date.now(),
          })
          .onConflictDoNothing();
        row = await latest(organizationId);
        if (!row) throw new ObjectEncryptionError("Stored file encryption is unavailable.");
      }
      return {
        version: row.version,
        key: await unwrap(organizationId, row.version, row.wrappedKey),
      };
    },
    async get(organizationId, version) {
      const row = await orm()
        .select()
        .from(workspaceObjectKey)
        .where(
          and(
            eq(workspaceObjectKey.organizationId, organizationId),
            eq(workspaceObjectKey.version, version),
          ),
        )
        .get();
      if (!row) throw new ObjectEncryptionError();
      return unwrap(organizationId, version, row.wrappedKey);
    },
  };
}
