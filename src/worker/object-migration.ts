import { ARCHIVE_CHUNK_BYTES, ArchiveSha256 } from "../core/archive-hash.ts";
import { assertLiveService } from "./recovery-mode.ts";
import { MULTIPART_PART_BYTES, workspaceObject } from "./object-encryption.ts";
import { withObjectEncryption } from "./object-store.ts";
import type { AppBindings } from "./env.ts";

/** Files written before the key was set are rewritten after they settle. */
const SETTLED_MS = 60 * 60 * 1000;
const PAGE = 50;
const SEALED = "mail-import-v2/sealed/";

/** Each hosted prefix and the row that names its workspace. Import and source
 * keys start with their owner row's ID; originals and attachments are found by
 * their stored key. Development preview prefixes are skipped. */
const PREFIXES = [
  {
    prefix: "originals/",
    owner: "SELECT organization_id AS org FROM mail_original WHERE object_key=?",
    by: "key",
  },
  {
    prefix: "attachments/",
    owner: "SELECT organization_id AS org FROM mail_attachment WHERE object_key=?",
    by: "key",
  },
  {
    prefix: "drive/",
    owner: "SELECT organization_id AS org FROM drive_version WHERE object_key=?",
    by: "key",
  },
  {
    prefix: "mail-import-v2/chunks/",
    owner: "SELECT organization_id AS org FROM mail_import_object WHERE id=?",
    by: "id",
  },
  {
    prefix: SEALED,
    owner: "SELECT organization_id AS org FROM mail_import_object WHERE id=?",
    by: "id",
  },
  {
    prefix: "mail-source/",
    owner: "SELECT organization_id AS org FROM mail_source_part WHERE id=?",
    by: "id",
  },
  {
    prefix: "mail-source-item/",
    owner: "SELECT organization_id AS org FROM mail_source_item WHERE id=?",
    by: "id",
  },
  {
    prefix: "source-mapping-execution/",
    owner: "SELECT organization_id AS org FROM source_mapping_execution WHERE id=?",
    by: "id",
  },
] as const;

export interface FileEncryptionPass {
  /** Legacy files rewritten as ciphertext. */
  encrypted: number;
  /** Sealed import receipts moved to the rewritten file. */
  rebound: number;
  /** Legacy files left for a later pass: unsettled, unowned, changed or mid-seal. */
  deferred: number;
}

type Receipt = { id: string; state: string; etag: string | null; version: string | null };

/**
 * Bounded migration of plaintext stored files to their workspace key (ADR 0151).
 * Runs only while encryption is lenient, so legacy files stay readable until a
 * full pass leaves none. A rewrite keeps the key, size, HTTP and custom metadata
 * and only replaces the file it read; a sealed import's receipt follows it. A
 * receipt left behind by an interrupted pass is rebound once its file's
 * plaintext matches the sealed declaration, so every step is safe to repeat.
 */
export async function encryptLegacyFiles(
  env: AppBindings,
  now = Date.now(),
): Promise<FileEncryptionPass | null> {
  assertLiveService(env);
  if (!env.MAIL_FILES || !env.MAIL_OBJECT_KEY || env.MAIL_OBJECT_ENCRYPTION === "strict")
    return null;
  const store = withObjectEncryption(env).MAIL_FILES!;
  const pass: FileEncryptionPass = { encrypted: 0, rebound: 0, deferred: 0 };
  for (const spec of PREFIXES) await encryptPrefix(env.DB, store, spec, now, pass);
  return pass;
}

async function encryptPrefix(
  db: D1Database,
  store: R2Bucket,
  spec: (typeof PREFIXES)[number],
  now: number,
  pass: FileEncryptionPass,
) {
  const id = `encrypt:${spec.prefix}`;
  const position = await db
    .prepare("SELECT cursor FROM attachment_sweep WHERE id=?")
    .bind(id)
    .first<{ cursor: string | null }>();
  const page = await store.list({
    prefix: spec.prefix,
    limit: PAGE,
    include: ["customMetadata", "httpMetadata"],
    ...(position?.cursor ? { cursor: position.cursor } : {}),
  });
  for (const object of page.objects) {
    const encrypted = Boolean(object.customMetadata?.["senlo-enc"]);
    const receipts = spec.prefix === SEALED ? await sealedReceipts(db, object.key) : [];
    if (encrypted) {
      for (const receipt of receipts)
        if (receipt.etag !== object.etag && (await rebindVerified(db, store, object, receipt)))
          pass.rebound++;
      continue;
    }
    const ownerId = object.key.slice(spec.prefix.length).split("/")[0] ?? "";
    const owner = await db
      .prepare(spec.owner)
      .bind(spec.by === "key" ? object.key : ownerId)
      .first<{ org: string }>();
    // A seal still in flight records its receipt later; leave it to that seal.
    const settled =
      object.uploaded.getTime() < now - SETTLED_MS &&
      receipts.every((receipt) => receipt.state !== "sealing");
    const written = owner && settled ? await rewrite(store, object, owner.org) : null;
    if (!written) {
      pass.deferred++;
      continue;
    }
    pass.encrypted++;
    for (const receipt of receipts)
      if (receipt.etag === object.etag && receipt.version === object.version) {
        await db
          .prepare(
            "UPDATE mail_import_object_attempt SET etag=?,version=? WHERE id=? AND etag=? AND version=?",
          )
          .bind(written.etag, written.version, receipt.id, object.etag, object.version)
          .run();
        pass.rebound++;
      }
  }
  await db
    .prepare(
      "INSERT INTO attachment_sweep(id,cursor) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET cursor=excluded.cursor",
    )
    .bind(id, page.truncated ? page.cursor : null)
    .run();
}

function sealedReceipts(db: D1Database, key: string) {
  return db
    .prepare("SELECT id,state,etag,version FROM mail_import_object_attempt WHERE object_key=?")
    .bind(key)
    .all<Receipt>()
    .then((result) => result.results);
}

/** Replaces one legacy file with its ciphertext, only while it is unchanged. */
async function rewrite(store: R2Bucket, object: R2Object, org: string) {
  const options = {
    httpMetadata: object.httpMetadata,
    customMetadata: { ...object.customMetadata, ...workspaceObject(org) },
  };
  const read = async (offset: number, length: number) => {
    const part = await store.get(object.key, {
      onlyIf: { etagMatches: object.etag },
      ...(length ? { range: { offset, length } } : {}),
    });
    // Check the read method rather than `.body`, which a local RPC proxy consumes.
    return part && typeof (part as R2ObjectBody).arrayBuffer === "function"
      ? new Uint8Array(await (part as R2ObjectBody).arrayBuffer())
      : null;
  };
  if (object.size <= MULTIPART_PART_BYTES) {
    const bytes = await read(0, object.size);
    if (!bytes || bytes.length !== object.size) return null;
    return store.put(object.key, bytes, { ...options, onlyIf: { etagMatches: object.etag } });
  }
  // Larger files stream through 5 MiB parts. Multipart completion cannot be
  // conditional, so the file is checked unchanged immediately before it.
  const upload = await store.createMultipartUpload(object.key, options);
  try {
    const parts: R2UploadedPart[] = [];
    for (let offset = 0; offset < object.size; offset += MULTIPART_PART_BYTES) {
      const length = Math.min(MULTIPART_PART_BYTES, object.size - offset),
        bytes = await read(offset, length);
      if (!bytes || bytes.length !== length) {
        await upload.abort();
        return null;
      }
      parts.push(await upload.uploadPart(parts.length + 1, bytes));
    }
    if ((await store.head(object.key))?.etag !== object.etag) {
      await upload.abort();
      return null;
    }
    return await upload.complete(parts);
  } catch (error) {
    await upload.abort().catch(() => {});
    throw error;
  }
}

/** Rebinds a receipt an interrupted pass left behind, after proving the bytes. */
async function rebindVerified(db: D1Database, store: R2Bucket, object: R2Object, receipt: Receipt) {
  if (receipt.state !== "ready") return false;
  const declared = await db
    .prepare(
      "SELECT o.size,o.sha256 FROM mail_import_object_attempt a JOIN mail_import_object o ON o.id=a.object_id WHERE a.id=?",
    )
    .bind(receipt.id)
    .first<{ size: number; sha256: string }>();
  const head = await store.head(object.key);
  if (!declared || head?.etag !== object.etag || head.size !== declared.size) return false;
  const hash = new ArchiveSha256();
  try {
    for (let offset = 0; offset < head.size; offset += ARCHIVE_CHUNK_BYTES) {
      const length = Math.min(ARCHIVE_CHUNK_BYTES, head.size - offset);
      const part = await store.get(object.key, {
        range: { offset, length },
        onlyIf: { etagMatches: object.etag },
      });
      if (!part || typeof (part as R2ObjectBody).arrayBuffer !== "function") return false;
      const bytes = new Uint8Array(await (part as R2ObjectBody).arrayBuffer());
      if (bytes.length !== length) return false;
      hash.update(bytes);
    }
    if (hash.digest() !== declared.sha256) return false;
  } finally {
    hash.destroy();
  }
  const result = await db
    .prepare(
      "UPDATE mail_import_object_attempt SET etag=?,version=? WHERE id=? AND etag IS ? AND version IS ?",
    )
    .bind(object.etag, object.version, receipt.id, receipt.etag, receipt.version)
    .run();
  return result.meta.changes === 1;
}
