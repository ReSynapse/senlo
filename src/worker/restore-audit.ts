import {
  encryptedObjectStore,
  ObjectEncryptionError,
  workspaceKeyWrapping,
  type ObjectKeyPort,
} from "./object-encryption.ts";

/** Read-only restore audit (ADR 0157, runbook step 7). After a D1 restore,
 * every stored file a ready attachment, original or Drive version references must exist, have
 * its recorded size and hash, and open with the key ring. The audit never
 * writes: it creates no workspace key and changes no row or object. Findings
 * name the table, row ID and file role only, never a key, name or content. */
export type AuditProblem = "missing" | "size" | "hash" | "unreadable" | "plaintext";
export interface AuditFinding {
  table: "mail_attachment" | "mail_original" | "drive_version";
  id: string;
  file: "object" | "evidence" | "source_metadata" | "snapshot";
  problem: AuditProblem;
}
export interface RestoreAudit {
  /** Files checked. */
  files: number;
  /** Files stored without application encryption (legacy, ADR 0151). */
  plaintext: number;
  /** Files that failed; `findings` lists at most `maxFindings` of them. */
  failed: number;
  findings: AuditFinding[];
}
export interface RestoreAuditOptions {
  /** `MAIL_OBJECT_KEY`. Without it, encrypted files are unreadable. */
  ring?: string;
  /** Count unencrypted files as failures (`MAIL_OBJECT_ENCRYPTION=strict`). */
  strict?: boolean;
  maxFindings?: number;
}

const PAGE = 100;
const FORMAT_FIELD = "senlo-enc";

/** Workspace keys for reading only: an audit never creates a key. */
function readOnlyKeys(db: D1Database, ring: string | undefined): ObjectKeyPort {
  let wrapping: ReturnType<typeof workspaceKeyWrapping> | undefined;
  try {
    wrapping = ring ? workspaceKeyWrapping(ring) : undefined;
  } catch {
    wrapping = undefined;
  }
  const opened = new Map<string, Promise<CryptoKey>>();
  return {
    current: () => Promise.reject(new ObjectEncryptionError("The audit never writes.")),
    get(organizationId, version) {
      const id = `${organizationId}\0${version}`;
      let key = opened.get(id);
      if (!key) {
        key = (async () => {
          const row = await db
            .prepare(
              "SELECT wrapped_key FROM workspace_object_key WHERE organization_id=? AND version=?",
            )
            .bind(organizationId, version)
            .first<{ wrapped_key: string }>();
          if (!wrapping || !row) throw new ObjectEncryptionError();
          return wrapping.open(row.wrapped_key, organizationId, version);
        })();
        opened.set(id, key);
      }
      return key;
    },
  };
}

const hex = (bytes: ArrayBuffer) =>
  Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");

interface Reference {
  table: AuditFinding["table"];
  id: string;
  file: AuditFinding["file"];
  key: string;
  size: number;
  sha256: string;
}

type OriginalRow = {
  id: string;
  object_key: string;
  size: number;
  sha256: string;
  evidence_object_key: string | null;
  evidence_size: number | null;
  evidence_sha256: string | null;
  source_metadata_object_key: string | null;
  source_metadata_size: number | null;
  source_metadata_sha256: string | null;
  snapshot_object_key: string | null;
  snapshot_size: number | null;
  snapshot_sha256: string | null;
};

/** Ready rows of a table that stores one file each, in ID order. */
async function* singleFiles(
  db: D1Database,
  table: "mail_attachment" | "drive_version",
): AsyncGenerator<Reference> {
  let after = "";
  while (true) {
    const { results } = await db
      .prepare(
        `SELECT id,object_key,size,sha256 FROM ${table} WHERE state='ready' AND id>? ORDER BY id LIMIT ?`,
      )
      .bind(after, PAGE)
      .all<{ id: string; object_key: string; size: number; sha256: string }>();
    for (const row of results)
      yield {
        table,
        id: row.id,
        file: "object",
        key: row.object_key,
        size: row.size,
        sha256: row.sha256,
      };
    if (results.length < PAGE) break;
    after = results.at(-1)!.id;
  }
}

/** Every file a ready row references, one page at a time in ID order. */
async function* references(db: D1Database): AsyncGenerator<Reference> {
  yield* singleFiles(db, "mail_attachment");
  yield* singleFiles(db, "drive_version");
  let after = "";
  while (true) {
    const { results } = await db
      .prepare(
        `SELECT id,object_key,size,sha256,evidence_object_key,evidence_size,evidence_sha256,
        source_metadata_object_key,source_metadata_size,source_metadata_sha256,
        snapshot_object_key,snapshot_size,snapshot_sha256
        FROM mail_original WHERE state='ready' AND id>? ORDER BY id LIMIT ?`,
      )
      .bind(after, PAGE)
      .all<OriginalRow>();
    for (const row of results) {
      const files = [
        ["object", row.object_key, row.size, row.sha256],
        ["evidence", row.evidence_object_key, row.evidence_size, row.evidence_sha256],
        [
          "source_metadata",
          row.source_metadata_object_key,
          row.source_metadata_size,
          row.source_metadata_sha256,
        ],
        ["snapshot", row.snapshot_object_key, row.snapshot_size, row.snapshot_sha256],
      ] as const;
      for (const [file, key, size, sha256] of files)
        if (key !== null)
          yield {
            table: "mail_original",
            id: row.id,
            file,
            key,
            size: size ?? -1,
            sha256: sha256 ?? "",
          };
    }
    if (results.length < PAGE) break;
    after = results.at(-1)!.id;
  }
}

/** Audits every referenced file. `bucket` is the raw `MAIL_FILES` binding. */
export async function auditRestoredFiles(
  db: D1Database,
  bucket: R2Bucket,
  options: RestoreAuditOptions = {},
): Promise<RestoreAudit> {
  const store = encryptedObjectStore(bucket, readOnlyKeys(db, options.ring), {
    strict: false,
  });
  const maxFindings = options.maxFindings ?? 100;
  const audit: RestoreAudit = {
    files: 0,
    plaintext: 0,
    failed: 0,
    findings: [],
  };
  const fail = (reference: Reference, problem: AuditProblem) => {
    audit.failed++;
    if (audit.findings.length < maxFindings)
      audit.findings.push({
        table: reference.table,
        id: reference.id,
        file: reference.file,
        problem,
      });
  };
  for await (const reference of references(db)) {
    audit.files++;
    const stored = await bucket.head(reference.key);
    if (!stored) {
      fail(reference, "missing");
      continue;
    }
    if (stored.customMetadata?.[FORMAT_FIELD] === undefined) {
      audit.plaintext++;
      if (options.strict) {
        fail(reference, "plaintext");
        continue;
      }
    }
    let bytes: ArrayBuffer;
    try {
      const object = await store.get(reference.key);
      if (!object) {
        fail(reference, "missing");
        continue;
      }
      bytes = await object.arrayBuffer();
    } catch (error) {
      if (!(error instanceof ObjectEncryptionError)) throw error;
      fail(reference, "unreadable");
      continue;
    }
    if (bytes.byteLength !== reference.size) fail(reference, "size");
    else if (hex(await crypto.subtle.digest("SHA-256", bytes)) !== reference.sha256)
      fail(reference, "hash");
  }
  return audit;
}
