/** Denial-only publication history. Fencing never modifies an admitted job/head
 * or requires the old review, categories or predecessor to remain admissible. */
import { HTTPException } from "hono/http-exception";
import * as c from "../core/contracts/source-mapping-publication.ts";
import { sourceImportRoot } from "../core/contracts/mail-source-import.ts";
import { encodeArchiveMetadata } from "../core/archive-metadata.ts";
import { archiveSha256 } from "../core/archive-hash.ts";
import { ownedSourceJob } from "./mail-source-import.ts";
import { readSourceMappingPublication } from "./source-mapping-publication.ts";
import { assertLiveService } from "./recovery-mode.ts";
import type { AppBindings } from "./env.ts";
const FORMAT = "senlo-source-publication-abandonment-v1";
const conflict = () =>
  new HTTPException(409, {
    message: "Publication identity changed. Keep the original request and read its resolution.",
  });
const missing = () => new HTTPException(404, { message: "Publication resolution not found." });
function serialized(binding: c.SourceMappingPublicationBinding) {
  return JSON.stringify({ format: FORMAT, ...binding });
}
function exact(left: c.SourceMappingPublicationBinding, right: c.SourceMappingPublicationBinding) {
  for (const key of Object.keys(right) as (keyof c.SourceMappingPublicationBinding)[])
    if (left[key] !== right[key]) throw conflict();
}
async function resolution(
  env: AppBindings,
  org: string,
  id: string,
): Promise<c.SourceMappingPublicationAbandonmentResult | null> {
  assertLiveService(env);
  const row = await env.DB.prepare(`SELECT id,organization_id,source_journal_id,mailbox_id,
    CASE WHEN length(CAST(binding AS BLOB))<=8192 THEN binding ELSE NULL END binding
    FROM source_mapping_publication_fence WHERE id=? AND organization_id=?`)
    .bind(id, org)
    .first<{
      id: string;
      organization_id: string;
      source_journal_id: string;
      mailbox_id: string;
      binding: string | null;
    }>();
  assertLiveService(env);
  if (row) {
    let binding: c.SourceMappingPublicationBinding;
    try {
      if (!row.binding) throw conflict();
      const { format, ...value } = JSON.parse(row.binding);
      binding = c.sourceMappingPublicationBinding.parse(value);
      if (
        format !== FORMAT ||
        serialized(binding) !== row.binding ||
        binding.publicationId !== row.id ||
        binding.sourceJournalId !== row.source_journal_id ||
        binding.mailboxId !== row.mailbox_id
      )
        throw conflict();
    } catch {
      throw conflict();
    }
    const collision = await env.DB.prepare("SELECT 1 FROM mail_import_job WHERE id=? LIMIT 1")
      .bind(id)
      .first();
    assertLiveService(env);
    if (collision) throw conflict();
    return c.sourceMappingPublicationAbandonmentResult.parse({ outcome: "fenced", binding });
  }
  const job = await env.DB.prepare(
    "SELECT id FROM mail_import_job WHERE id=? AND organization_id=? LIMIT 1",
  )
    .bind(id, org)
    .first();
  assertLiveService(env);
  if (!job) return null;
  return c.sourceMappingPublicationAbandonmentResult.parse({
    outcome: "admitted",
    publication: await readSourceMappingPublication(env, org, id),
  });
}
async function occupied(env: AppBindings, id: string) {
  const found = await env.DB.prepare(`SELECT 1 FROM source_mapping_publication_fence WHERE id=?
    UNION ALL SELECT 1 FROM mail_import_job WHERE id=? LIMIT 1`)
    .bind(id, id)
    .first();
  assertLiveService(env);
  return !!found;
}
export async function readSourceMappingPublicationAbandonment(
  env: AppBindings,
  org: string,
  id: string,
) {
  const found = await resolution(env, org, id);
  if (!found) throw missing();
  return found;
}
export async function abandonSourceMappingPublication(
  env: AppBindings,
  org: string,
  id: string,
  input: c.SourceMappingPublicationBinding,
) {
  assertLiveService(env);
  const binding = Object.freeze(c.sourceMappingPublicationBinding.parse(input));
  if (id !== binding.publicationId)
    throw new HTTPException(422, { message: "Publication path and saved request do not match." });
  const previous = await resolution(env, org, id);
  if (previous) {
    exact(previous.outcome === "fenced" ? previous.binding : previous.publication, binding);
    return previous;
  }
  if (await occupied(env, id)) {
    // A winner may commit between the two read-only resolution probes. One
    // bounded reread recovers that same identity without retrying a mutation.
    const winner = await resolution(env, org, id);
    if (!winner) throw missing();
    exact(winner.outcome === "fenced" ? winner.binding : winner.publication, binding);
    return winner;
  }
  const source = await ownedSourceJob(env, org, binding.sourceJournalId);
  assertLiveService(env);
  const root = sourceImportRoot.parse(JSON.parse(source.root));
  if (
    source.mailboxId !== binding.mailboxId ||
    archiveSha256(encodeArchiveMetadata(root, 16384)) !== binding.sourceRootSha256
  )
    throw conflict();
  let failed = false;
  try {
    await env.DB.prepare(`INSERT INTO source_mapping_publication_fence(id,organization_id,source_journal_id,mailbox_id,binding,created_at)
      SELECT ?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM mail_source_job s JOIN mailbox b ON b.id=s.mailbox_id AND b.organization_id=s.organization_id
        WHERE s.id=? AND s.organization_id=? AND s.mailbox_id=? AND s.root=?)
      AND NOT EXISTS(SELECT 1 FROM mail_import_job WHERE id=?) ON CONFLICT DO NOTHING`)
      .bind(
        id,
        org,
        source.id,
        source.mailboxId,
        serialized(binding),
        new Date().toISOString(),
        source.id,
        org,
        source.mailboxId,
        source.root,
        id,
      )
      .run();
  } catch {
    failed = true;
  }
  assertLiveService(env);
  const saved = await resolution(env, org, id);
  if (saved) {
    exact(saved.outcome === "fenced" ? saved.binding : saved.publication, binding);
    return saved;
  }
  if (await occupied(env, id)) {
    // A winner may commit between the two read-only resolution probes. One
    // bounded reread recovers that same identity without retrying a mutation.
    const winner = await resolution(env, org, id);
    if (!winner) throw missing();
    exact(winner.outcome === "fenced" ? winner.binding : winner.publication, binding);
    return winner;
  }
  if (failed)
    throw new HTTPException(503, {
      message:
        "Abandonment is unconfirmed. Keep this same request and read its resolution before explicitly trying again.",
    });
  throw conflict();
}
