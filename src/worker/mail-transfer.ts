import { assertStorageAvailable } from "./storage-quota.ts";
import { workspaceObject } from "./object-encryption.ts";
import { assertLiveService } from "./recovery-mode.ts";
import { and, asc, count, eq, gt, lt, sql } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import PostalMime from "postal-mime";
import { MAIL_MIME_OPTIONS } from "./mail-mime.ts";
import { extractMailHeaders } from "./mail-headers.ts";
import { convert } from "html-to-text";
import { z } from "zod";
import { archiveSha256 } from "../core/archive-hash.ts";
import { importLanding } from "../core/import-landing.ts";
import { encodeArchiveJson } from "../core/archive-json.ts";
import { ARCHIVE_V2_INVENTORY_START, archiveV2InventoryNext } from "../core/portable-v2-state.ts";
import { PORTABLE_V2_LIMITS } from "../core/contracts/mail-archive-v2.ts";
import {
  portableV2JobMetadata,
  portableV2EntryMetadata,
} from "../core/contracts/mail-import-v2.ts";
import * as contracts from "../core/contracts/mail-transfer.ts";
import { exportMessageSchema, type ExportMessage } from "../core/contracts/mail-export.ts";
import type { AppBindings } from "./env.ts";
import { createDb, type Database } from "./db/client.ts";
import {
  category,
  mail,
  mailbox,
  mailOriginal,
  mailImportEntry,
  sourceMappingPublicationFence,
  mailImportJob,
} from "./db/schema/index.ts";
import {
  attachmentBytes,
  fileBucket,
  inboundFileName,
  inboundFileType,
  reserveFile,
} from "./attachments.ts";
import { ownedMail } from "./mail-service.ts";
import { stagedFiles } from "./mail-import-files.ts";

import { REGISTRATION_LABELS_SQL } from "./db/mail-import-registration-policy.ts";

/** Validate the actual bound text, not each pre-serialization label. JSON escapes
 * preserve lone-surrogate labels; literal unpaired UTF-16 in SQL TEXT is lossy. */
function losslessRegistrationText(value: string) {
  if (
    new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      new TextEncoder().encode(value),
    ) !== value
  )
    throw new HTTPException(422, {
      message: "Import text cannot be preserved exactly. Keep this item for source review.",
    });
}
function registrationConstraint(error: unknown) {
  if (!(error instanceof Error)) return false;
  const message = error.message.replace(/^D1_ERROR: /, "");
  if (
    message ===
      "mail_import_entry_immutable: SQLITE_CONSTRAINT (extended: SQLITE_CONSTRAINT_TRIGGER)" ||
    message ===
      "CHECK constraint failed: batch_guard_admitted: SQLITE_CONSTRAINT (extended: SQLITE_CONSTRAINT_CHECK)"
  )
    return true;
  return [
    "mail_import_entry.id: SQLITE_CONSTRAINT (extended: SQLITE_CONSTRAINT_PRIMARYKEY)",
    "mail_import_entry.job_id, mail_import_entry.source_key: SQLITE_CONSTRAINT (extended: SQLITE_CONSTRAINT_UNIQUE)",
    "mail_import_entry.job_id, mail_import_entry.source_ordinal: SQLITE_CONSTRAINT (extended: SQLITE_CONSTRAINT_UNIQUE)",
    "mail_import_entry.job_id, mail_import_entry.source_record_id: SQLITE_CONSTRAINT (extended: SQLITE_CONSTRAINT_UNIQUE)",
  ].some((identity) => message === "UNIQUE constraint failed: " + identity);
}

/** Compact syntax removes only insignificant outer JSON whitespace. The private
 * witness is bounded by equivalent string escaping, not historical raw padding. */
async function registrationLabelWitnesses(
  env: AppBindings,
  orgId: string,
  jobId: string,
  inputs: z.output<typeof contracts.importEntryInput>[],
) {
  const canonical = inputs.map((input) => JSON.stringify(input.labels));
  // Each UTF-16 unit needs at most six escaped ASCII bytes. Array syntax costs
  // at most 2+3N. This also bounds direct callers without a raw request body.
  const bounds = inputs.map(
    (input) =>
      2 + 3 * input.labels.length + 6 * input.labels.reduce((sum, label) => sum + label.length, 0),
  );
  const chunkBytes = 512 * 1024;
  const results = await env.DB.batch(
    inputs.map((input, index) =>
      env.DB.prepare(`
    WITH excluded(labels) AS (VALUES (?)), witness AS MATERIALIZED (
      SELECT CASE WHEN typeof(mail_import_entry.labels)='text'
        AND instr(CAST(mail_import_entry.labels AS BLOB),X'00')=0 THEN
        CASE WHEN CAST((${REGISTRATION_LABELS_SQL}) AS BLOB) IS CAST(mail_import_entry.labels AS BLOB) THEN
          CASE WHEN length(CAST(json(mail_import_entry.labels) AS BLOB))<=?
            THEN CAST(json(mail_import_entry.labels) AS BLOB) END
        END END AS bytes
      FROM mail_import_entry,excluded WHERE organization_id=? AND job_id=? AND source_key=? LIMIT 1
    ), offsets(offset) AS (VALUES ${Array.from({ length: Math.ceil(bounds[index]! / chunkBytes) }, (_, n) => `(${n * chunkBytes})`).join(",")})
    SELECT offset,length(bytes) AS size,hex(substr(bytes,offset+1,${chunkBytes})) AS compact
    FROM witness,offsets WHERE (bytes IS NULL AND offset=0) OR offset<length(bytes) ORDER BY offset
  `).bind(canonical[index]!, bounds[index]!, orgId, jobId, input.sourceKey),
    ),
  );
  return results.map((result, index) => {
    if (!result.results.length) return null;
    const records = result.results as { offset: number; size: number | null; compact: unknown }[];
    const size = records[0]!.size;
    if (size === null || !Number.isSafeInteger(size) || size < 2 || size > bounds[index]!)
      throw conflict();
    const bytes = new Uint8Array(size);
    let written = 0;
    for (const record of records) {
      const hex = record.compact,
        expected = Math.min(chunkBytes, size - written);
      if (
        record.offset !== written ||
        record.size !== size ||
        typeof hex !== "string" ||
        hex.length !== expected * 2 ||
        !/^[0-9A-F]*$/.test(hex)
      )
        throw conflict();
      for (let n = 0; n < expected; n++)
        bytes[written + n] = Number.parseInt(hex.slice(n * 2, n * 2 + 2), 16);
      written += expected;
      // Release each bounded RPC text carrier as it is decoded.
      record.compact = null;
    }
    result.results.length = 0;
    if (written !== size) throw conflict();
    try {
      const decoded = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
      if (JSON.stringify(JSON.parse(decoded)) !== canonical[index]) throw conflict();
    } catch {
      throw conflict();
    }
    return bytes;
  });
}
function registrationLabelUpdate(witness: Uint8Array | null) {
  const bindings: (number | Uint8Array)[] = [];
  let witnessed = "";
  if (witness) {
    bindings.push(witness.length);
    const checks = ["length(CAST(json(mail_import_entry.labels) AS BLOB))=?"];
    for (let offset = 0; offset < witness.length; offset += 1024 * 1024) {
      const chunk = witness.subarray(offset, Math.min(offset + 1024 * 1024, witness.length));
      checks.push(
        `substr(CAST(json(mail_import_entry.labels) AS BLOB),${offset + 1},${chunk.length}) IS ?`,
      );
      bindings.push(chunk);
    }
    witnessed = `WHEN json_valid(mail_import_entry.labels) THEN CASE WHEN ${checks.join(" AND ")}
      THEN ${REGISTRATION_LABELS_SQL} ELSE NULL END`;
  }
  return {
    bindings,
    sql: `CASE WHEN typeof(mail_import_entry.labels)='text'
    AND instr(CAST(mail_import_entry.labels AS BLOB),X'00')=0 THEN
    CASE WHEN CAST(mail_import_entry.labels AS BLOB) IS CAST(excluded.labels AS BLOB)
      THEN mail_import_entry.labels ${witnessed} ELSE NULL END ELSE NULL END`,
  };
}

type Job = typeof mailImportJob.$inferSelect;
type Entry = typeof mailImportEntry.$inferSelect;
type Original = typeof mailOriginal.$inferSelect;
function v2Job(job: { metadata: string; source: string; expectedCount: number }) {
  if (job.source !== "portable") return null; // Provider metadata is opaque, including unknown format fields.
  const value = JSON.parse(job.metadata) as { format?: unknown };
  if (value?.format !== "senlo-portable-import-v2") return null;
  const parsed = portableV2JobMetadata.safeParse(value);
  if (
    !parsed.success ||
    job.expectedCount !== parsed.data.root.totalCount ||
    new TextEncoder().encode(job.metadata).length > PORTABLE_V2_LIMITS.jobMetadataBytes
  )
    throw new HTTPException(422, { message: "Portable import root is invalid." });
  return parsed.data.root;
}
const LEASE_MS = 5 * 60 * 1000;
const protonSpamProof = z.object({
  Version: z.literal(1),
  Payload: z.object({
    ID: z.string().min(1),
    WriterType: z.literal(0),
    LabelIDs: z.array(z.string()),
  }),
});
function importedSpam(job: Job, entry: Entry, portable: ExportMessage | null) {
  // Saved archive provenance is historical data. Publication always uses
  // source='import'; none of these fields authorizes provider automation.
  if (portable)
    return {
      verdict: portable.message.spamVerdict,
      source: portable.message.spamSource,
      revision: portable.message.spamRevision,
      classifiedAt: portable.message.spamClassifiedAt,
    };
  if (entry.originFolder === "inbox" && ["spam", "trash"].includes(entry.folder)) {
    const proof = protonSpamProof.safeParse(JSON.parse(entry.metadata));
    if (
      job.source === "proton" &&
      proof.success &&
      proof.data.Payload.LabelIDs.includes("4") &&
      // The same explicit Draft/Sent system IDs win in Proton preflight.
      // A direct client cannot turn an outgoing role into incoming Spam.
      !proof.data.Payload.LabelIDs.some((id) => ["1", "2", "7", "8", "9", "12"].includes(id))
    )
      return { verdict: "spam", source: "proton_import", revision: 0, classifiedAt: null };
    if (entry.folder === "spam" && (job.source === "eml" || job.source === "mbox"))
      return { verdict: "spam", source: "archive_import", revision: 0, classifiedAt: null };
  }
  // Never infer verdicts from MIME headers or reinterpret historical plans
  // that mapped Spam into Archive before this feature existed.
  return { verdict: "unknown", source: "none", revision: 0, classifiedAt: null };
}
const conflict = () =>
  new HTTPException(409, {
    message: "Import changed or is still processing. Refresh its report before retrying.",
  });
export async function contentDigest(bytes: Uint8Array) {
  // Digest the view itself: copying first doubled a 25 MiB message.
  const digest = await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}
function validMetadata(value: string) {
  if (new TextEncoder().encode(value).byteLength > contracts.MAX_IMPORT_METADATA_BYTES)
    throw new HTTPException(422, {
      message: "Source metadata is too large. Keep this item in the migration report.",
    });
  try {
    JSON.parse(value);
  } catch {
    throw new HTTPException(422, { message: "Source metadata must be valid JSON." });
  }
}
export async function ownedImport(db: Database, orgId: string, id: string): Promise<Job> {
  const [job] = await db
    .select()
    .from(mailImportJob)
    .where(and(eq(mailImportJob.id, id), eq(mailImportJob.organizationId, orgId)))
    .limit(1);
  if (!job) throw new HTTPException(404, { message: "Import not found." });
  return job;
}
async function ownedEntry(
  db: Database,
  orgId: string,
  jobId: string,
  entryId: string,
): Promise<Entry> {
  const [entry] = await db
    .select()
    .from(mailImportEntry)
    .where(
      and(
        eq(mailImportEntry.id, entryId),
        eq(mailImportEntry.jobId, jobId),
        eq(mailImportEntry.organizationId, orgId),
      ),
    )
    .limit(1);
  if (!entry) throw new HTTPException(404, { message: "Import item not found." });
  return entry;
}
export async function beginImport(
  db: Database,
  orgId: string,
  input: z.output<typeof contracts.importJobInput>,
) {
  validMetadata(input.metadata);
  v2Job(input);
  const [box] = await db
    .select({ id: mailbox.id })
    .from(mailbox)
    .where(and(eq(mailbox.id, input.mailboxId), eq(mailbox.organizationId, orgId)))
    .limit(1);
  if (!box) throw new HTTPException(404, { message: "Mailbox not found." });
  const fenced = async () => {
    const [row] = await db
      .select({ owner: sourceMappingPublicationFence.organizationId })
      .from(sourceMappingPublicationFence)
      .where(eq(sourceMappingPublicationFence.id, input.id))
      .limit(1);
    return row?.owner;
  };
  const fencedError = (owner: string) =>
    owner === orgId ? conflict() : new HTTPException(404, { message: "Import not found." });
  const owner = await fenced();
  if (owner !== undefined) throw fencedError(owner);
  try {
    await db
      .insert(mailImportJob)
      .values({ ...input, organizationId: orgId, createdAt: new Date().toISOString() })
      .onConflictDoNothing();
  } catch (error) {
    // The database exclusion trigger also protects a writer held before INSERT.
    const owner = await fenced();
    if (owner !== undefined) throw fencedError(owner);
    throw error;
  }
  const existing = await ownedImport(db, orgId, input.id);
  if (JSON.stringify(contracts.importJobInput.parse(existing)) !== JSON.stringify(input))
    throw conflict();
  return existing;
}
export async function listImports(db: Database, orgId: string, cursor?: string) {
  if (cursor && (await ownedImport(db, orgId, cursor)).sourceJournalId !== null)
    throw new HTTPException(404, { message: "Import journal not found." });
  const jobs = await db
    .select()
    .from(mailImportJob)
    .where(
      and(
        eq(mailImportJob.organizationId, orgId),
        sql`${mailImportJob.sourceJournalId} IS NULL`,
        cursor ? gt(mailImportJob.id, cursor) : undefined,
      ),
    )
    .orderBy(asc(mailImportJob.id))
    .limit(51);
  return { jobs: jobs.slice(0, 50), nextCursor: jobs.length > 50 ? jobs[49]!.id : null };
}
/** Read-only v2 projections: no legacy root/item bodies enter the journal list.
 * Each discovery request examines at most fifty ordinary rows plus lookahead;
 * an empty matching page can still have a continuation. */
export async function listPortableImports(env: AppBindings, orgId: string, cursor?: string) {
  assertLiveService(env);
  const db = createDb(env.DB);
  if (cursor) {
    const [owned] = await db
      .select({ id: mailImportJob.id })
      .from(mailImportJob)
      .innerJoin(
        mailbox,
        and(eq(mailbox.id, mailImportJob.mailboxId), eq(mailbox.organizationId, orgId)),
      )
      .where(
        and(
          eq(mailImportJob.id, cursor),
          eq(mailImportJob.organizationId, orgId),
          sql`${mailImportJob.sourceJournalId} IS NULL`,
        ),
      )
      .limit(1);
    if (!owned) throw new HTTPException(404, { message: "Import journal not found." });
  }
  const rows = await db
    .select({
      id: mailImportJob.id,
      mailboxId: mailImportJob.mailboxId,
      name: mailImportJob.name,
      expectedCount: mailImportJob.expectedCount,
      state: mailImportJob.state,
      createdAt: mailImportJob.createdAt,
      portable: sql<number>`CASE WHEN ${mailImportJob.source}='portable' AND json_valid(${mailImportJob.metadata}) THEN json_extract(${mailImportJob.metadata}, '$.format')='senlo-portable-import-v2' ELSE 0 END`,
    })
    .from(mailImportJob)
    .innerJoin(
      mailbox,
      and(eq(mailbox.id, mailImportJob.mailboxId), eq(mailbox.organizationId, orgId)),
    )
    .where(
      and(
        eq(mailImportJob.organizationId, orgId),
        sql`${mailImportJob.sourceJournalId} IS NULL`,
        cursor ? gt(mailImportJob.id, cursor) : undefined,
      ),
    )
    .orderBy(asc(mailImportJob.id))
    .limit(51);
  const jobs = [];
  let scanned = 0;
  for (const row of rows.slice(0, 50)) {
    scanned++;
    if (row.portable) {
      const { portable: _portable, ...preview } = row;
      jobs.push(preview);
      if (jobs.length === 5) break;
    }
  }
  return { jobs, nextCursor: scanned < rows.length ? rows[scanned - 1]!.id : null };
}
export async function readPortableImport(
  env: AppBindings,
  orgId: string,
  id: string,
  cursor?: string,
) {
  assertLiveService(env);
  const db = createDb(env.DB),
    job = await ownedImport(db, orgId, id);
  if (job.sourceJournalId !== null)
    throw new HTTPException(404, { message: "Portable import journal not found." });
  let root;
  try {
    root = v2Job(job);
  } catch (caught) {
    if (caught instanceof HTTPException) throw caught;
    throw new HTTPException(404, { message: "Portable import journal not found." });
  }
  if (!root) throw new HTTPException(404, { message: "Portable import journal not found." });
  if (cursor) await ownedEntry(db, orgId, id, cursor);
  const rows = await db
    .select({
      id: mailImportEntry.id,
      filename: mailImportEntry.filename,
      state: mailImportEntry.state,
      reason: mailImportEntry.reason,
      mailId: mailImportEntry.mailId,
    })
    .from(mailImportEntry)
    .where(
      and(
        eq(mailImportEntry.organizationId, orgId),
        eq(mailImportEntry.jobId, id),
        cursor ? gt(mailImportEntry.id, cursor) : undefined,
      ),
    )
    .orderBy(asc(mailImportEntry.id))
    .limit(6);
  return {
    job: { ...job, source: "portable" as const },
    entries: rows.slice(0, 5),
    nextCursor: rows.length > 5 ? rows[4]!.id : null,
    ...(await importCounts(db, orgId, job)),
    finalization: { processed: job.finishOrdinal, total: job.expectedCount },
  };
}
export async function registerEntries(
  env: AppBindings,
  orgId: string,
  jobId: string,
  inputs: z.output<typeof contracts.importEntryInput>[],
) {
  assertLiveService(env);
  const db = createDb(env.DB),
    job = await ownedImport(db, orgId, jobId);
  if (job.sourceJournalId !== null || job.state !== "active") throw conflict();
  if (inputs.length < 1 || inputs.length > 50)
    throw new HTTPException(422, { message: "Register between one and fifty import items." });
  const keys = new Set<string>();
  for (const entry of inputs) {
    validMetadata(entry.metadata);
    if (keys.has(entry.sourceKey))
      throw new HTTPException(422, { message: "An import page contains a repeated source item." });
    keys.add(entry.sourceKey);
    for (const value of [
      entry.sourceKey,
      entry.filename,
      entry.sha256,
      entry.metadata,
      entry.folder,
      entry.originFolder,
      entry.receivedAt,
      JSON.stringify(entry.labels),
    ])
      losslessRegistrationText(value);
  }
  for (const value of [orgId, jobId, job.mailboxId, job.source, job.metadata])
    losslessRegistrationText(value);
  const root = v2Job(job);
  const sourceRecords = inputs.map((input) => {
    if (!root && job.source !== "portable") return null;
    const value = JSON.parse(input.metadata) as { format?: unknown };
    if (!root) {
      if (job.source === "portable" && value?.format === "senlo-portable-message-v2")
        throw new HTTPException(422, { message: "Portable import root is required." });
      return null;
    }
    const metadata = portableV2EntryMetadata.safeParse(value);
    if (
      !metadata.success ||
      metadata.data.ordinal >= job.expectedCount ||
      input.labels.length ||
      new TextEncoder().encode(input.metadata).length > PORTABLE_V2_LIMITS.indexRecordBytes ||
      input.sourceKey !==
        archiveSha256(
          encodeArchiveJson(
            {
              exportId: root.exportId,
              id: metadata.data.id,
              fingerprint: metadata.data.fingerprint,
            },
            PORTABLE_V2_LIMITS.indexRecordBytes,
          ),
        )
    )
      throw new HTTPException(422, { message: "Portable import item identity is invalid." });
    return metadata.data;
  });
  const recordIds = new Set<string>(),
    ordinals = new Set<number>();
  for (const record of sourceRecords)
    if (record) {
      if (recordIds.has(record.id) || ordinals.has(record.ordinal))
        throw new HTTPException(422, {
          message: "A portable import page repeats a record or ordinal.",
        });
      recordIds.add(record.id);
      ordinals.add(record.ordinal);
      losslessRegistrationText(record.id);
      losslessRegistrationText(record.fingerprint);
    }
  const labelWitnesses = await registrationLabelWitnesses(env, orgId, jobId, inputs);
  const nonce = crypto.randomUUID();
  const admission =
    env.DB.prepare(`WITH requested(source_key) AS (VALUES ${inputs.map(() => "(?)").join(",")})
    INSERT INTO batch_guard(id,verdict)
    VALUES (?,CASE WHEN EXISTS (
      SELECT 1 FROM mail_import_job j WHERE j.id=? AND j.organization_id=? AND j.state='active'
      AND j.source_journal_id IS NULL AND CAST(j.mailbox_id AS BLOB) IS CAST(? AS BLOB)
      AND CAST(j.source AS BLOB) IS CAST(? AS BLOB) AND j.expected_count=?
      AND CAST(j.metadata AS BLOB) IS CAST(? AS BLOB)
      AND NOT EXISTS (SELECT 1 FROM mail_import_entry e WHERE e.job_id=j.id AND e.organization_id<>j.organization_id)
      AND (SELECT count(*) FROM mail_import_entry e WHERE e.job_id=j.id)
        + (SELECT count(*) FROM requested r WHERE NOT EXISTS
          (SELECT 1 FROM mail_import_entry e WHERE e.job_id=j.id AND e.source_key=r.source_key)) <= j.expected_count
    ) THEN 1 ELSE 0 END)`).bind(
      ...inputs.map((input) => input.sourceKey),
      nonce,
      jobId,
      orgId,
      job.mailboxId,
      job.source,
      job.expectedCount,
      job.metadata,
    );
  try {
    await env.DB.batch([
      admission,
      ...inputs.map((input, index) => {
        const labels = registrationLabelUpdate(labelWitnesses[index] ?? null);
        return env.DB.prepare(`INSERT INTO mail_import_entry
      (id,organization_id,job_id,source_key,filename,sha256,size,metadata,folder,origin_folder,received_at,unread,starred,labels,protocol_version,source_record_id,source_fingerprint,source_ordinal,state)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'pending')
      ON CONFLICT(job_id,source_key) DO UPDATE SET
        organization_id=excluded.organization_id,filename=excluded.filename,sha256=excluded.sha256,
        size=excluded.size,metadata=excluded.metadata,folder=excluded.folder,origin_folder=excluded.origin_folder,
        received_at=excluded.received_at,unread=excluded.unread,starred=excluded.starred,
        labels=${labels.sql},protocol_version=excluded.protocol_version,
        source_record_id=excluded.source_record_id,source_fingerprint=excluded.source_fingerprint,
        source_ordinal=excluded.source_ordinal`).bind(
          crypto.randomUUID(),
          orgId,
          jobId,
          input.sourceKey,
          input.filename,
          input.sha256,
          input.size,
          input.metadata,
          input.folder,
          input.originFolder,
          input.receivedAt,
          input.unread ? 1 : 0,
          input.starred ? 1 : 0,
          JSON.stringify(input.labels),
          root ? 2 : 0,
          sourceRecords[index]?.id ?? null,
          sourceRecords[index]?.fingerprint ?? null,
          sourceRecords[index]?.ordinal ?? null,
          ...labels.bindings,
        );
      }),
      env.DB.prepare("DELETE FROM batch_guard WHERE id=?").bind(nonce),
    ]);
  } catch (error) {
    if (registrationConstraint(error)) throw conflict();
    throw error;
  }
  const entries: Entry[] = [];
  for (const input of inputs) {
    const [entry] = await db
      .select()
      .from(mailImportEntry)
      .where(
        and(
          eq(mailImportEntry.jobId, jobId),
          eq(mailImportEntry.organizationId, orgId),
          eq(mailImportEntry.sourceKey, input.sourceKey),
        ),
      )
      .limit(1);
    if (!entry || JSON.stringify(contracts.importEntryInput.parse(entry)) !== JSON.stringify(input))
      throw conflict();
    entries.push(entry);
  }
  return entries;
}
export async function importCounts(db: Database, orgId: string, job: Job) {
  const rows = await db
    .select({ state: mailImportEntry.state, value: count() })
    .from(mailImportEntry)
    .where(and(eq(mailImportEntry.organizationId, orgId), eq(mailImportEntry.jobId, job.id)))
    .groupBy(mailImportEntry.state);
  const counts: Record<string, number> = {
    pending: 0,
    importing: 0,
    imported: 0,
    duplicate: 0,
    rejected: 0,
    failed: 0,
  };
  for (const row of rows) counts[row.state] = row.value;
  counts.registered = rows.reduce((sum, row) => sum + row.value, 0);
  const [unavailable] = await db
    .select({ value: count() })
    .from(mailImportEntry)
    .where(
      and(
        eq(mailImportEntry.organizationId, orgId),
        eq(mailImportEntry.jobId, job.id),
        sql`${mailImportEntry.state} IN ('imported', 'duplicate') AND NOT EXISTS (SELECT 1 FROM mail WHERE mail.id = ${mailImportEntry.mailId} AND mail.organization_id = ${orgId} AND mail.mailbox_id = ${job.mailboxId})`,
      ),
    );
  counts.unavailable = unavailable!.value;
  const root = v2Job(job);
  return {
    counts,
    reconciled:
      (job.sourceJournalId === null || job.state === "complete") &&
      (!root ||
        (job.state === "complete" &&
          job.finishOrdinal === root.totalCount &&
          job.finishHash === root.inventorySha256 &&
          job.finishBytes === root.logicalBytes)) &&
      counts.registered === job.expectedCount &&
      counts.unavailable === 0 &&
      counts.imported! + counts.duplicate! === job.expectedCount,
  };
}
export async function readImport(db: Database, orgId: string, jobId: string, cursor?: string) {
  const job = await ownedImport(db, orgId, jobId);
  if (cursor) await ownedEntry(db, orgId, jobId, cursor);
  const entries = await db
    .select()
    .from(mailImportEntry)
    .where(
      and(
        eq(mailImportEntry.organizationId, orgId),
        eq(mailImportEntry.jobId, jobId),
        cursor ? gt(mailImportEntry.id, cursor) : undefined,
      ),
    )
    .orderBy(asc(mailImportEntry.id))
    .limit(51);
  return {
    job,
    entries: entries.slice(0, 50),
    nextCursor: entries.length > 50 ? entries[49]!.id : null,
    ...(await importCounts(db, orgId, job)),
    ...(v2Job(job)
      ? { finalization: { processed: job.finishOrdinal, total: job.expectedCount } }
      : {}),
  };
}
async function finishSnapshotImport(
  db: Database,
  orgId: string,
  input: Job,
  root: NonNullable<ReturnType<typeof v2Job>>,
) {
  let job = input;
  const response = async () => {
    const current = await ownedImport(db, orgId, job.id);
    return {
      job: current,
      reconciled:
        current.state === "complete" ? (await importCounts(db, orgId, current)).reconciled : false,
      finalization: { processed: current.finishOrdinal, total: root.totalCount },
    };
  };
  if (job.state === "complete") return response();
  if (job.state === "active") {
    const report = await importCounts(db, orgId, job);
    if (
      report.counts.registered !== job.expectedCount ||
      report.counts.imported! + report.counts.duplicate! !== job.expectedCount ||
      report.counts.unavailable
    )
      throw conflict();
    await db.run(sql`UPDATE mail_import_job SET state='finishing',finish_ordinal=0,finish_hash=${ARCHIVE_V2_INVENTORY_START},finish_bytes=0
      WHERE id=${job.id} AND organization_id=${orgId} AND state='active'
      AND (SELECT count(*) FROM mail_import_entry WHERE job_id=${job.id} AND organization_id=${orgId})=expected_count
      AND NOT EXISTS (SELECT 1 FROM mail_import_entry WHERE job_id=${job.id} AND organization_id=${orgId} AND (state NOT IN ('imported','duplicate') OR mail_id IS NULL))`);
    job = await ownedImport(db, orgId, job.id);
  }
  if (
    job.state !== "finishing" ||
    !Number.isSafeInteger(job.finishOrdinal) ||
    !Number.isSafeInteger(job.finishBytes) ||
    job.finishBytes < 0 ||
    job.finishBytes > root.logicalBytes ||
    job.finishOrdinal < 0 ||
    job.finishOrdinal > root.totalCount ||
    !job.finishHash ||
    !/^[a-f0-9]{64}$/.test(job.finishHash) ||
    (job.finishOrdinal === 0 &&
      (job.finishHash !== ARCHIVE_V2_INVENTORY_START || job.finishBytes !== 0))
  )
    throw conflict();
  const page = await db
    .select()
    .from(mailImportEntry)
    .where(
      and(
        eq(mailImportEntry.jobId, job.id),
        eq(mailImportEntry.organizationId, orgId),
        sql`${mailImportEntry.protocolVersion}=2`,
        sql`${mailImportEntry.sourceOrdinal} >= ${job.finishOrdinal}`,
      ),
    )
    .orderBy(asc(mailImportEntry.sourceOrdinal))
    .limit(10);
  if (!page.length && job.finishOrdinal !== root.totalCount) throw conflict();
  let hash = job.finishHash,
    bytes = job.finishBytes;
  for (const [i, entry] of page.entries()) {
    const metadata = portableV2EntryMetadata.safeParse(JSON.parse(entry.metadata));
    if (
      !metadata.success ||
      entry.protocolVersion !== 2 ||
      entry.sourceOrdinal !== job.finishOrdinal + i ||
      entry.sourceRecordId !== metadata.data.id ||
      entry.sourceFingerprint !== metadata.data.fingerprint ||
      metadata.data.ordinal !== entry.sourceOrdinal ||
      !["imported", "duplicate"].includes(entry.state) ||
      !entry.mailId
    )
      throw conflict();
    const [owned] = await db
      .select({ id: mail.id })
      .from(mail)
      .where(
        and(
          eq(mail.id, entry.mailId),
          eq(mail.organizationId, orgId),
          eq(mail.mailboxId, job.mailboxId),
        ),
      )
      .limit(1);
    if (!owned) throw conflict();
    hash = archiveV2InventoryNext(hash, metadata.data.id, metadata.data.fingerprint);
    bytes += metadata.data.logicalBytes;
    if (!Number.isSafeInteger(bytes) || bytes > root.logicalBytes)
      throw new HTTPException(422, {
        message: "Portable root accounting disagrees with its committed snapshots.",
      });
  }
  const ordinal = job.finishOrdinal + page.length,
    complete = ordinal === root.totalCount;
  if (complete && (hash !== root.inventorySha256 || bytes !== root.logicalBytes))
    throw new HTTPException(422, {
      message: "Portable root inventory disagrees with its committed snapshots.",
    });
  const held = sql`EXISTS (SELECT 1 FROM mail_import_job WHERE id=${job.id} AND organization_id=${orgId} AND state='finishing' AND finish_ordinal=${job.finishOrdinal} AND finish_hash=${job.finishHash} AND finish_bytes=${job.finishBytes})`;
  const replies = page
    .filter((entry) => entry.state === "imported" && entry.replySourceId !== null)
    .map((entry) =>
      db
        .update(mail)
        .set({
          replyToId: sql`(
      SELECT p.mail_id FROM mail_import_entry p JOIN mail target ON target.id=p.mail_id AND target.organization_id=p.organization_id AND target.mailbox_id=${job.mailboxId}
      WHERE p.job_id=${job.id} AND p.organization_id=${orgId} AND p.protocol_version=2 AND p.source_record_id=${entry.replySourceId} AND p.state IN ('imported','duplicate') LIMIT 1)`,
        })
        .where(
          and(
            eq(mail.id, entry.mailId!),
            eq(mail.organizationId, orgId),
            eq(mail.mailboxId, job.mailboxId),
            sql`${mail.replyToId} IS NULL`,
            held,
          ),
        ),
    );
  const checkpoint = db
    .update(mailImportJob)
    .set({
      finishOrdinal: ordinal,
      finishHash: hash,
      finishBytes: bytes,
      state: complete ? "complete" : "finishing",
    })
    .where(
      and(
        eq(mailImportJob.id, job.id),
        eq(mailImportJob.organizationId, orgId),
        eq(mailImportJob.state, "finishing"),
        eq(mailImportJob.finishOrdinal, job.finishOrdinal),
        eq(mailImportJob.finishHash, job.finishHash),
        eq(mailImportJob.finishBytes, job.finishBytes),
        complete
          ? sql`NOT EXISTS (SELECT 1 FROM mail_import_entry e WHERE e.job_id=${job.id} AND e.organization_id=${orgId} AND (e.state NOT IN ('imported','duplicate') OR NOT EXISTS (SELECT 1 FROM mail m WHERE m.id=e.mail_id AND m.organization_id=e.organization_id AND m.mailbox_id=${job.mailboxId})))`
          : undefined,
      ),
    );
  const [first, ...remaining] = replies;
  await db.batch(first ? [first, ...remaining, checkpoint] : [checkpoint]).catch(async () => {
    const current = await ownedImport(db, orgId, job.id);
    if (
      current.finishOrdinal < ordinal ||
      (current.finishOrdinal === ordinal &&
        (current.finishHash !== hash || current.finishBytes !== bytes)) ||
      (complete && current.state !== "complete")
    )
      throw new HTTPException(503, {
        message:
          "Portable finalization could not be confirmed. Its checkpoint is retained; refresh and retry.",
      });
  });
  const advanced = await ownedImport(db, orgId, job.id);
  if (advanced.finishOrdinal < ordinal || (complete && advanced.state !== "complete"))
    throw conflict();
  return response();
}
export async function finishImport(db: Database, orgId: string, jobId: string) {
  const job = await ownedImport(db, orgId, jobId);
  if (job.sourceJournalId !== null) throw conflict();
  const root = v2Job(job);
  if (root) return finishSnapshotImport(db, orgId, job, root);
  const report = await importCounts(db, orgId, job);
  if (job.state === "complete") return { job, reconciled: report.reconciled };
  if (
    report.counts.registered !== job.expectedCount ||
    report.counts.pending ||
    report.counts.importing ||
    report.counts.failed
  )
    throw conflict();
  if (job.source === "portable") {
    // Source IDs are evidence, never foreign-workspace links. Resolve reply
    // relationships only through receipts in this owned restore journal.
    await db.run(sql`UPDATE mail SET reply_to_id = (
      SELECT parent.mail_id FROM mail_import_entry child
      JOIN mail_import_entry parent ON parent.job_id = child.job_id
        AND parent.organization_id = child.organization_id
        AND json_extract(parent.metadata, '$.descriptor.message.id') = json_extract(child.metadata, '$.descriptor.message.replyToId')
      WHERE child.job_id = ${jobId} AND child.organization_id = ${orgId}
        AND child.mail_id = mail.id AND parent.state IN ('imported', 'duplicate')
      LIMIT 1
    ) WHERE organization_id = ${orgId} AND id IN (
      SELECT mail_id FROM mail_import_entry WHERE job_id = ${jobId}
        AND organization_id = ${orgId} AND state = 'imported'
    )`);
  }
  const [saved] = await db
    .update(mailImportJob)
    .set({ state: "complete" })
    .where(
      and(
        eq(mailImportJob.id, jobId),
        eq(mailImportJob.organizationId, orgId),
        sql`NOT EXISTS (SELECT 1 FROM ${mailImportEntry} WHERE ${mailImportEntry.jobId} = ${jobId} AND ${mailImportEntry.organizationId} = ${orgId} AND ${mailImportEntry.state} IN ('pending', 'importing', 'failed'))`,
      ),
    )
    .returning();
  if (!saved) throw conflict();
  return { job: saved, reconciled: report.reconciled };
}
export async function rejectEntry(
  db: Database,
  orgId: string,
  jobId: string,
  entryId: string,
  reason: string,
) {
  const job = await ownedImport(db, orgId, jobId);
  if (job.sourceJournalId !== null || job.state !== "active") throw conflict();
  await ownedEntry(db, orgId, jobId, entryId);
  const [entry] = await db
    .update(mailImportEntry)
    .set({ state: "rejected", reason })
    .where(
      and(
        eq(mailImportEntry.id, entryId),
        eq(mailImportEntry.organizationId, orgId),
        eq(mailImportEntry.jobId, jobId),
        sql`${mailImportEntry.state} IN ('pending', 'failed', 'rejected')`,
      ),
    )
    .returning();
  if (!entry) throw conflict();
  return entry;
}
export async function originalBytes(env: AppBindings, original: Original) {
  assertLiveService(env);
  const object = await fileBucket(env).get(original.objectKey);
  if (!object || object.size !== original.size)
    throw new HTTPException(503, {
      message: "Original message storage is unavailable. Restore it before continuing.",
    });
  const bytes = new Uint8Array(await object.arrayBuffer());
  if ((await contentDigest(bytes)) !== original.sha256)
    throw new HTTPException(503, { message: "Original message integrity could not be verified." });
  return bytes;
}
export async function ownedOriginal(env: AppBindings, orgId: string, mailId: string) {
  assertLiveService(env);
  const db = createDb(env.DB);
  await ownedMail(db, orgId, mailId);
  const [original] = await db
    .select()
    .from(mailOriginal)
    .where(
      and(
        eq(mailOriginal.organizationId, orgId),
        eq(mailOriginal.mailId, mailId),
        eq(mailOriginal.state, "ready"),
      ),
    )
    .limit(1);
  if (!original)
    throw new HTTPException(404, {
      message: "This message has no preserved original. Use the portable mailbox export.",
    });
  return original;
}
async function recordResult(
  db: Database,
  orgId: string,
  entry: Entry,
  state: "imported" | "duplicate",
  mailId: string,
) {
  const [saved] = await db
    .update(mailImportEntry)
    .set({ state, reason: null, mailId })
    .where(
      and(
        eq(mailImportEntry.id, entry.id),
        eq(mailImportEntry.organizationId, orgId),
        eq(mailImportEntry.jobId, entry.jobId),
      ),
    )
    .returning();
  return saved!;
}

/** This path never calls delivery, classification, forwarding or Notion. */
export async function importMessage(
  env: AppBindings,
  orgId: string,
  jobId: string,
  entryId: string,
  bytes: Uint8Array,
) {
  assertLiveService(env);
  const db = createDb(env.DB),
    job = await ownedImport(db, orgId, jobId),
    entry = await ownedEntry(db, orgId, jobId, entryId);
  if (job.sourceJournalId !== null || v2Job(job) || entry.protocolVersion >= 2) throw conflict(); // Never reparse a v2 snapshot through the legacy publication path.
  if (entry.state === "imported" || entry.state === "duplicate") {
    if (bytes.length !== entry.size || (await contentDigest(bytes)) !== entry.sha256)
      throw new HTTPException(422, {
        message: "Message bytes do not match the reviewed manifest.",
      });
    if (!entry.mailId)
      throw new HTTPException(409, {
        message:
          "This imported copy is no longer available. Review the journal before restoring it.",
      });
    const source = await ownedOriginal(env, orgId, entry.mailId);
    await originalBytes(env, source);
    return entry;
  }
  if (job.sourceJournalId !== null || job.state !== "active") throw conflict();
  if (bytes.byteLength !== entry.size || (await contentDigest(bytes)) !== entry.sha256) {
    await db
      .update(mailImportEntry)
      .set({ state: "rejected", reason: "content_mismatch" })
      .where(
        and(
          eq(mailImportEntry.id, entryId),
          eq(mailImportEntry.organizationId, orgId),
          sql`${mailImportEntry.state} != 'importing'`,
        ),
      );
    throw new HTTPException(422, { message: "Message bytes do not match the reviewed manifest." });
  }
  if (!bytes.length) {
    await rejectEntry(db, orgId, jobId, entryId, "missing_content");
    throw new HTTPException(422, { message: "The original message is empty." });
  }
  await assertStorageAvailable(env, orgId, bytes.length);
  let portable: ExportMessage | null = null;
  if (job.source === "portable") {
    const value: unknown = JSON.parse(entry.metadata);
    const metadata = (value && typeof value === "object" ? value : {}) as {
      format?: unknown;
      descriptor?: unknown;
    };
    const descriptor = exportMessageSchema.safeParse(metadata.descriptor);
    if (
      metadata.format !== "senlo-portable-message-v1" ||
      !descriptor.success ||
      descriptor.data.eml.sha256 !== entry.sha256 ||
      descriptor.data.eml.size !== entry.size ||
      descriptor.data.attachments.length > 1000
    ) {
      await rejectEntry(db, orgId, jobId, entryId, "invalid_metadata");
      throw new HTTPException(422, {
        message: "Portable message metadata does not match its reviewed content.",
      });
    }
    portable = descriptor.data;
  }
  const spam = importedSpam(job, entry, portable);
  if (
    !portable &&
    entry.folder === "spam" &&
    (entry.originFolder !== "inbox" || spam.verdict !== "spam")
  ) {
    await rejectEntry(db, orgId, jobId, entryId, "invalid_metadata");
    throw new HTTPException(422, {
      message: "Spam imports require explicit incoming source-folder or Proton label evidence.",
    });
  }
  // Portable copies retain their source record identity, even when two distinct
  // messages have identical MIME. Plain archive imports deduplicate by content.
  const copyKey = portable?.message.id ?? "";
  // The entry owns restore provenance. The retained MIME record owns only its
  // source evidence; copying the entry wrapper here nests the entire previous
  // archive on every export/restore generation. Existing provider metadata is
  // opaque, including anything that happens to resemble an older wrapper.
  const evidence = portable
    ? (portable.preservedOriginal ?? {
        source: "portable",
        sourceKey: entry.sha256,
        metadata: "{}",
        labels: [],
      })
    : {
        source: job.source,
        sourceKey: entry.sourceKey,
        metadata: entry.metadata,
        labels: entry.labels,
      };
  const originalId = crypto.randomUUID();
  await db
    .insert(mailOriginal)
    .values({
      id: originalId,
      organizationId: orgId,
      mailboxId: job.mailboxId,
      candidateMailId: crypto.randomUUID(),
      source: evidence.source,
      ingestion: "import",
      mimeKind: portable?.eml.kind ?? "original",
      sourceKey: evidence.sourceKey,
      copyKey,
      sha256: entry.sha256,
      size: entry.size,
      objectKey: `originals/${originalId}`,
      metadata: evidence.metadata,
      labels: evidence.labels,
      createdAt: Date.now(),
    })
    .onConflictDoNothing();
  const [original] = await db
    .select()
    .from(mailOriginal)
    .where(
      and(
        eq(mailOriginal.organizationId, orgId),
        eq(mailOriginal.mailboxId, job.mailboxId),
        eq(mailOriginal.sha256, entry.sha256),
        eq(mailOriginal.copyKey, copyKey),
      ),
    )
    .limit(1);
  if (!original || original.sha256 !== entry.sha256 || original.size !== entry.size)
    throw new HTTPException(409, {
      message:
        "This source item already has different content. Review both copies before importing.",
    });
  if (original.state === "ready") {
    if (!original.mailId)
      throw new HTTPException(409, {
        message: "This source message was deleted. Review it before restoring another copy.",
      });
    await originalBytes(env, original);
    return recordResult(db, orgId, entry, "duplicate", original.mailId);
  }
  const attempt = crypto.randomUUID(),
    now = Date.now();
  const [claimed] = await db
    .update(mailOriginal)
    .set({
      attempt,
      leaseUntil: now + LEASE_MS,
      source: evidence.source,
      ingestion: "import",
      mimeKind: portable?.eml.kind ?? "original",
      sourceKey: evidence.sourceKey,
      metadata: evidence.metadata,
      labels: evidence.labels,
    })
    .where(
      and(
        eq(mailOriginal.id, original.id),
        eq(mailOriginal.organizationId, orgId),
        eq(mailOriginal.state, "pending"),
        lt(mailOriginal.leaseUntil, now),
      ),
    )
    .returning();
  if (!claimed) throw conflict();
  await db
    .update(mailImportEntry)
    .set({ state: "importing", reason: null })
    .where(and(eq(mailImportEntry.id, entryId), eq(mailImportEntry.organizationId, orgId)));
  try {
    // Unsupported/decryption-failed Proton entries must not become blank mail.
    // Preserve source bytes before interpretation, including rejected sources.
    await fileBucket(env).put(original.objectKey, bytes, {
      httpMetadata: { contentType: "application/octet-stream" },
      customMetadata: workspaceObject(original.organizationId),
    });
    await originalBytes(env, original);
    if (job.source === "proton") {
      const value: unknown = JSON.parse(entry.metadata);
      const metadata = (value && typeof value === "object" ? value : {}) as {
        Version?: number;
        Payload?: { WriterType?: number };
      };
      if (metadata.Version !== 1 || !metadata.Payload || metadata.Payload.WriterType !== 0)
        throw new HTTPException(422, {
          message:
            "This Proton item is incomplete, encrypted or uses an unsupported export version.",
        });
    }
    const parsed = await new PostalMime(MAIL_MIME_OPTIONS).parse(bytes).catch(() => {
      throw new HTTPException(422, { message: "This item is not a readable MIME message." });
    });
    const headerBlock = new TextDecoder()
      .decode(bytes.subarray(0, 2 * 1024 * 1024))
      .split(/\r?\n\r?\n/, 1)[0]!;
    if (
      !/^(?:from|to|cc|bcc|subject|date|message-id|mime-version|content-type|received|return-path):/im.test(
        headerBlock,
      ) ||
      !parsed.headers.some((header) =>
        /^(from|to|cc|bcc|subject|date|message-id|mime-version|content-type|received|return-path)$/i.test(
          header.key,
        ),
      )
    )
      throw new HTTPException(422, { message: "This item is not a readable MIME message." });
    if (parsed.attachments.length > 1000)
      throw new HTTPException(422, {
        message:
          "This message exceeds 1000 attachments. Its original remains in the source archive for review.",
      });
    const files = [];
    const decodedFiles = parsed.attachments.map((file) => ({
      ...file,
      bytes:
        typeof file.content === "string"
          ? new TextEncoder().encode(file.content)
          : new Uint8Array(file.content),
    }));
    const selectedFiles = [];
    if (portable) {
      const staged = await stagedFiles(db, orgId, entryId);
      const available = await Promise.all(
        decodedFiles.map(async (file) => ({ file, sha256: await contentDigest(file.bytes) })),
      );
      for (const expected of portable.attachments) {
        const ready = staged.get(expected.id);
        if (ready) {
          if (ready.sha256 !== expected.sha256 || ready.size !== expected.size) throw conflict();
          await attachmentBytes(env, ready);
          files.push(ready);
          continue;
        }
        const index = available.findIndex(
          (item) => item.sha256 === expected.sha256 && item.file.bytes.length === expected.size,
        );
        if (index < 0)
          throw new HTTPException(422, {
            message:
              "A current snapshot attachment is not staged. Resume with every export volume selected before restoring this item.",
          });
        const { file } = available.splice(index, 1)[0]!;
        selectedFiles.push({
          ...file,
          filename: expected.filename,
          mimeType: expected.type,
          disposition: expected.disposition,
          contentId: expected.contentId ?? undefined,
        });
      }
    } else selectedFiles.push(...decodedFiles);
    for (const [index, file] of selectedFiles.entries()) {
      const stored = await reserveFile(env, orgId, {
        filename: inboundFileName(file.filename, index),
        type: inboundFileType(file.mimeType),
        bytes: file.bytes,
        disposition: file.disposition === "inline" ? "inline" : "attachment",
        contentId: file.contentId?.slice(0, 998) ?? null,
      });
      await attachmentBytes(env, stored);
      files.push(stored);
      if (index % 20 === 0) {
        const [renewed] = await db
          .update(mailOriginal)
          .set({ leaseUntil: Date.now() + LEASE_MS })
          .where(
            and(
              eq(mailOriginal.id, original.id),
              eq(mailOriginal.organizationId, orgId),
              eq(mailOriginal.attempt, attempt),
              eq(mailOriginal.state, "pending"),
            ),
          )
          .returning({ id: mailOriginal.id });
        if (!renewed) throw conflict();
      }
    }
    const mailId = original.candidateMailId;
    const preview =
      portable?.message.text ??
      (parsed.text ||
        (parsed.html
          ? convert(parsed.html, {
              wordwrap: false,
              selectors: [{ selector: "img", format: "skip" }],
            })
          : ""));
    let categoryId: string | null = null;
    if (portable?.category) {
      const definition = portable.category;
      const definitions = await db
        .select()
        .from(category)
        .where(eq(category.organizationId, orgId));
      const existing = definitions.find(
        (item) =>
          item.name === definition.name &&
          item.description === definition.description &&
          item.color === definition.color,
      );
      if (existing) categoryId = existing.id;
      else {
        const suffix = (
          await contentDigest(new TextEncoder().encode(JSON.stringify(definition)))
        ).slice(0, 8);
        const name = definitions.some((item) => item.name === definition.name)
          ? `${definition.name.slice(0, 30)} ${suffix}`
          : definition.name;
        await db
          .insert(category)
          .values({
            id: crypto.randomUUID(),
            organizationId: orgId,
            name,
            description: definition.description,
            color: definition.color,
          })
          .onConflictDoNothing();
        const [saved] = await db
          .select()
          .from(category)
          .where(and(eq(category.organizationId, orgId), eq(category.name, name)))
          .limit(1);
        if (
          !saved ||
          saved.description !== definition.description ||
          saved.color !== definition.color
        )
          throw conflict();
        categoryId = saved.id;
      }
    }
    // Raw MIME is the lossless source; the inbox body is a bounded reading view.
    const sourceHeaders = extractMailHeaders(parsed);
    // Current portable metadata is independent from a preserved original that
    // may predate edits to the draft. Legacy v1 descriptors supply unknown
    // defaults and remain eligible for verified hydration when read later.
    const headers = portable ? portable.message : sourceHeaders;
    const originFolder = portable?.message.originFolder ?? entry.originFolder;
    const landing = importLanding(
      portable?.message.folder ?? entry.folder,
      originFolder,
      portable?.message.unread ?? entry.unread,
    );
    const deliveryState =
      portable?.message.deliveryState === "sent" ||
      (originFolder === "sent" && (!portable || portable.message.deliveryState === "idle"))
        ? "sent"
        : !portable || portable.message.deliveryState === "idle"
          ? "idle"
          : "uncertain";
    const publish = env.DB.prepare(`INSERT INTO mail
      (id, organization_id, mailbox_id, sender, recipient, sender_name, subject, body, folder, origin_folder, unread, starred, received_at, message_id, source, delivery_state, has_original, content_truncated, category_id, confidence, classification_model, cc, bcc, header_to, reply_to, rfc_message_id, in_reply_to, "references", provider_message_id, headers_known, envelope_to, spam_verdict, spam_source, spam_revision, spam_classified_at)
      SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'import', ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
      WHERE EXISTS (SELECT 1 FROM mail_original WHERE id = ? AND organization_id = ? AND attempt = ? AND state = 'pending')
      ON CONFLICT(id) DO NOTHING`).bind(
      mailId,
      orgId,
      job.mailboxId,
      portable?.message.from ?? parsed.from?.address ?? "",
      portable?.message.to ??
        (parsed.to ?? [])
          .map((to) =>
            "address" in to ? to.address : to.group.map((item) => item.address).join(", "),
          )
          .join(", "),
      portable?.message.senderName ?? parsed.from?.name ?? "",
      portable?.message.subject ?? parsed.subject ?? "(No subject)",
      preview.slice(0, 100000),
      landing.folder,
      originFolder,
      landing.unread ? 1 : 0,
      (portable?.message.starred ?? entry.starred) ? 1 : 0,
      portable?.message.receivedAt ?? entry.receivedAt,
      portable?.message.messageId ?? parsed.messageId ?? null,
      deliveryState,
      preview.length > 100000 || portable?.message.contentTruncated ? 1 : 0,
      categoryId,
      portable?.message.confidence ?? null,
      portable?.message.classificationModel ?? null,
      headers.cc,
      headers.bcc,
      JSON.stringify(headers.headerTo),
      JSON.stringify(headers.replyTo),
      headers.rfcMessageId,
      JSON.stringify(headers.inReplyTo),
      JSON.stringify(headers.references),
      portable?.message.providerMessageId ?? null,
      headers.headersKnown ? 1 : 0,
      portable?.message.envelopeTo ?? null,
      spam.verdict,
      spam.source,
      spam.revision,
      spam.classifiedAt,
      original.id,
      orgId,
      attempt,
    );
    const attachStatements = [];
    for (let offset = 0; offset < files.length; offset += 80) {
      const ids = files.slice(offset, offset + 80).map((file) => file.id);
      attachStatements.push(
        env.DB.prepare(`UPDATE mail_attachment SET mail_id = ?, state = 'ready' WHERE organization_id = ? AND state = 'pending' AND id IN (${ids.map(() => "?").join(",")})
        AND EXISTS (SELECT 1 FROM mail_original WHERE id = ? AND organization_id = ? AND attempt = ? AND state = 'pending')
        AND EXISTS (SELECT 1 FROM mail WHERE id = ? AND organization_id = ?)`).bind(
          mailId,
          orgId,
          ...ids,
          original.id,
          orgId,
          attempt,
          mailId,
          orgId,
        ),
      );
    }
    await env.DB.batch([
      publish,
      ...attachStatements,
      env.DB.prepare(
        `UPDATE mail_original SET mail_id = ?, state = 'ready', lease_until = 0 WHERE id = ? AND organization_id = ? AND attempt = ? AND state = 'pending' AND EXISTS (SELECT 1 FROM mail WHERE id = ? AND organization_id = ?)`,
      ).bind(mailId, original.id, orgId, attempt, mailId, orgId),
      env.DB.prepare(
        `UPDATE mail_import_entry SET mail_id = ?, state = 'imported', reason = NULL WHERE id = ? AND organization_id = ? AND job_id = ? AND EXISTS (SELECT 1 FROM mail_original WHERE id = ? AND organization_id = ? AND attempt = ? AND state = 'ready' AND mail_id = ?)`,
      ).bind(mailId, entryId, orgId, jobId, original.id, orgId, attempt, mailId),
    ]);
    const saved = await ownedEntry(db, orgId, jobId, entryId);
    if (saved.state !== "imported") throw conflict();
    return saved;
  } catch (error) {
    // A lost commit receipt is reconciled by reading the published original;
    // never delete objects or repeat publication after an ambiguous transaction.
    const [current] = await db
      .select()
      .from(mailOriginal)
      .where(and(eq(mailOriginal.id, original.id), eq(mailOriginal.organizationId, orgId)))
      .limit(1);
    if (current?.state === "ready" && current.mailId)
      return recordResult(db, orgId, entry, "imported", current.mailId);
    if (current?.attempt === attempt) {
      await db.batch([
        db
          .update(mailOriginal)
          .set({ leaseUntil: 0 })
          .where(
            and(
              eq(mailOriginal.id, original.id),
              eq(mailOriginal.organizationId, orgId),
              eq(mailOriginal.attempt, attempt),
              eq(mailOriginal.state, "pending"),
            ),
          ),
        db
          .update(mailImportEntry)
          .set({
            state: error instanceof HTTPException && error.status === 422 ? "rejected" : "failed",
            reason:
              error instanceof HTTPException && error.status === 422
                ? "invalid_source"
                : "storage_or_processing_failed",
          })
          .where(and(eq(mailImportEntry.id, entryId), eq(mailImportEntry.organizationId, orgId))),
      ]);
    }
    if (error instanceof HTTPException) throw error;
    throw new HTTPException(503, {
      message: "This import item could not be committed. Its journal is saved; refresh and retry.",
    });
  }
}
