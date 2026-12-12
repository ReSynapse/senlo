/** Request-scoped owned ports. No client supplies a record, parser cursor or
 * membership candidate; the final store CAS rechecks the captured source proof. */
import { and, eq } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import { archivePathKey } from "../core/archive-selection.ts";
import {
  type ImportMappingProviderPorts,
  type ImportMappingProviderFile,
} from "../core/import-mapping-provider.ts";
import { createDb } from "./db/client.ts";
import { mailSourceItem } from "./db/schema/index.ts";
import { readRetainedSourceItem } from "./mail-source-items.ts";
import {
  readMappingLabelsFile,
  readMappingSourceFile,
  readMappingSourceRange,
  type MappingSourceFileEvidence,
} from "./import-mapping-source-proof.ts";
import {
  readMappingVerificationEntry,
  stageMappingVerificationSpool,
  type MappingVerificationContext,
} from "./import-mapping-verification-store.ts";
import type { AppBindings } from "./env.ts";
const conflict = () =>
  new HTTPException(409, {
    message: "Original mapping source or private parser evidence changed.",
  });
const tuple = (value: MappingSourceFileEvidence): ImportMappingProviderFile => ({
  id: value.file.id,
  pathSha256: archivePathKey(value.file.path),
  size: value.file.size,
  sha256: value.file.sha256,
});
export function createMappingProviderPorts(
  env: AppBindings,
  context: MappingVerificationContext,
  signal?: AbortSignal,
): ImportMappingProviderPorts {
  const { binding: b, root } = context,
    db = createDb(env.DB),
    files = new Map<string, MappingSourceFileEvidence>();
  function active() {
    if (signal?.aborted)
      throw Object.assign(new Error("Mapping verification stopped."), { name: "AbortError" });
  }
  async function file(value: ImportMappingProviderFile) {
    active();
    let evidence = files.get(value.id);
    if (!evidence) {
      evidence = await readMappingSourceFile(
        env,
        b.organizationId,
        b.sourceJournalId,
        root.source,
        value.id,
      );
      active();
      files.set(value.id, evidence);
    }
    const actual = tuple(evidence);
    if (
      actual.pathSha256 !== value.pathSha256 ||
      actual.size !== value.size ||
      actual.sha256 !== value.sha256
    )
      throw conflict();
    return evidence;
  }
  return {
    async readItem(ordinal) {
      active();
      const [row] = await db
        .select()
        .from(mailSourceItem)
        .where(
          and(
            eq(mailSourceItem.organizationId, b.organizationId),
            eq(mailSourceItem.jobId, b.sourceJournalId),
            eq(mailSourceItem.ordinal, ordinal),
          ),
        )
        .limit(1);
      active();
      if (!row || row.state !== "verified") throw conflict();
      const retained = await readRetainedSourceItem(
        env,
        b.organizationId,
        b.sourceJournalId,
        row.id,
      );
      active();
      if (retained.item.sha256 !== row.sha256 || retained.item.ordinal !== ordinal)
        throw conflict();
      let metadataFile: ImportMappingProviderFile | null = null;
      if (retained.record.metadata) {
        if (!row.metadataFileId) throw conflict();
        const evidence = await readMappingSourceFile(
          env,
          b.organizationId,
          b.sourceJournalId,
          root.source,
          row.metadataFileId,
        );
        active();
        const expected = retained.record.metadata;
        if (
          evidence.file.path !== expected.path ||
          evidence.file.size !== expected.size ||
          evidence.file.sha256 !== expected.sha256
        )
          throw conflict();
        metadataFile = tuple(evidence);
        files.set(metadataFile.id, evidence);
      } else if (row.metadataFileId !== null) throw conflict();
      return { id: row.id, sha256: row.sha256, record: retained.record, metadataFile };
    },
    async labelsFile() {
      active();
      if (context.source.root.source !== "proton") return null;
      const evidence = await readMappingLabelsFile(
        env,
        b.organizationId,
        b.sourceJournalId,
        root.source,
      );
      active();
      files.set(evidence.file.id, evidence);
      return tuple(evidence);
    },
    async readRange(value, start, end) {
      const evidence = await file(value);
      return readMappingSourceRange(env, b.organizationId, evidence, start, end, { signal });
    },
    spool: {
      async insert(key, bytes) {
        active();
        if (!(bytes instanceof Uint8Array) || bytes.length > 16384) throw conflict();
        let payload = "";
        for (const byte of bytes) payload += String.fromCharCode(byte);
        await stageMappingVerificationSpool(env, context, {
          kind: "parser-spool",
          value: { key, payload },
        });
        active();
        return true;
      },
      async get(key) {
        active();
        const row = await readMappingVerificationEntry(env, context, "parser-spool", key);
        active();
        if (!row) return null;
        if (row.entry.kind !== "parser-spool" || row.entry.value.key !== key) throw conflict();
        const value = row.entry.value.payload,
          bytes = new Uint8Array(value.length);
        for (let i = 0; i < value.length; i++) bytes[i] = value.charCodeAt(i);
        return bytes;
      },
    },
    async readMetadataIdPage(query) {
      active();
      const row = await readMappingVerificationEntry(
        env,
        context,
        "metadata-id-page",
        query.sourceItemId + "/" + String(query.pageIndex).padStart(16, "0"),
      );
      active();
      if (!row) return null;
      if (row.entry.kind !== "metadata-id-page") throw conflict();
      return row.entry;
    },
  };
}
