import { allOf } from "./sql-boolean.ts";
import { and, eq, sql, type SQL } from "drizzle-orm";
import { archiveSha256 } from "../core/archive-hash.ts";
import { detailsConditionOutcome } from "../core/mail-details.ts";
import { mailDetailsBindingSchema } from "../core/contracts/mail-details.ts";
import { createDb, type Database } from "./db/client.ts";
import {
  mail,
  mailExtraction,
  mailOriginal,
  forwardRule,
  forwardDelivery,
} from "./db/schema/index.ts";
import type { AppBindings } from "./env.ts";
type Delivery = typeof forwardDelivery.$inferSelect;
type Snapshot = Delivery["matchingRules"][number];
export function detailsSourceLoader(db: Database, source: typeof mail.$inferSelect) {
  const jobs = new Map<string, Promise<typeof mailExtraction.$inferSelect | undefined>>();
  let original: Promise<typeof mailOriginal.$inferSelect | undefined> | undefined;
  return async (selected: Snapshot) => {
    const id = selected.detailsExtractionId ?? "";
    let pending = jobs.get(id);
    if (!pending) {
      pending = db
        .select()
        .from(mailExtraction)
        .where(
          and(
            eq(mailExtraction.organizationId, source.organizationId),
            eq(mailExtraction.mailId, source.id),
            eq(mailExtraction.id, id),
          ),
        )
        .limit(1)
        .then((rows) => rows[0]);
      jobs.set(id, pending);
    }
    original ??= db
      .select()
      .from(mailOriginal)
      .where(
        and(
          eq(mailOriginal.mailId, source.id),
          eq(mailOriginal.organizationId, source.organizationId),
          eq(mailOriginal.mailboxId, source.mailboxId),
          eq(mailOriginal.state, "ready"),
          eq(mailOriginal.ingestion, "inbound"),
          eq(mailOriginal.mimeKind, "original"),
          eq(mailOriginal.sha256, source.receiptSha256 ?? ""),
        ),
      )
      .limit(1)
      .then((rows) => rows[0]);
    const [job, originalRow] = await Promise.all([pending, original]);
    return { job, original: originalRow };
  };
}
export async function forwardDetailsOutcome(
  db: Database,
  source: typeof mail.$inferSelect,
  rule: typeof forwardRule.$inferSelect,
  selected: Snapshot,
  load = detailsSourceLoader(db, source),
) {
  if (!rule.conditions.details) return { outcome: "match" as const };
  if (!selected.detailsExtractionId || !source.receiptSha256 || source.contentTruncated)
    return { outcome: "unknown" as const, reason: "extraction_unavailable" };
  const { job, original } = await load(selected);
  if (
    !job ||
    job.schemaRevision !== "mail-details-v1" ||
    job.sourceSubject !== source.subject ||
    job.sourceBody !== source.text ||
    job.sourceReceivedAt !== source.receivedAt ||
    !job.sourceComplete ||
    job.sourceSha256 !== source.receiptSha256 ||
    job.sourceIdentity !== source.receiptSha256 ||
    (selected.detailsExtractionRevision !== undefined &&
      selected.detailsExtractionRevision !== job.revision)
  )
    return { outcome: "unknown" as const, reason: "extraction_changed" };
  if (!original) return { outcome: "unknown" as const, reason: "extraction_changed" };
  if (job.state !== "ready")
    return {
      outcome: "unknown" as const,
      reason:
        job.state === "pending" || job.state === "processing"
          ? "extraction_pending"
          : (job.reason ?? "extraction_unavailable"),
    };
  const text = `Subject: ${source.subject}\n\n${source.text}`;
  const binding = mailDetailsBindingSchema.safeParse({
    mailId: source.id,
    contentSha256: archiveSha256(new TextEncoder().encode(text)),
    sourceSha256: source.receiptSha256,
    schemaRevision: job.schemaRevision,
    adapterRevision: job.adapterRevision,
    model: job.model,
    referenceDate: source.receivedAt.slice(0, 10),
  });
  if (
    !binding.success ||
    binding.data.contentSha256 !== job.contentSha256 ||
    binding.data.referenceDate !== job.referenceDate
  )
    return { outcome: "unknown" as const, reason: "stale_evidence" };
  const result = detailsConditionOutcome(rule.conditions.details, job.evidence, {
    binding: binding.data,
    text,
  });
  return result.outcome === "match"
    ? {
        outcome: "match" as const,
        detailsExtractionId: job.id,
        detailsExtractionRevision: job.revision,
        job,
        original,
      }
    : result;
}
/** Validate once, then pin exact source/evidence/rule/original bytes in the final same-rule SQL. */
export async function prepareDetailsAuthority(env: AppBindings, row: Delivery): Promise<SQL> {
  const db = createDb(env.DB),
    pins: Record<string, unknown>[] = [];
  const [source] = row.matchingRules.some((item) => !!item.detailsExtractionId)
    ? await db
        .select()
        .from(mail)
        .where(and(eq(mail.organizationId, row.organizationId), eq(mail.id, row.mailId ?? "")))
        .limit(1)
    : [];
  const load = source ? detailsSourceLoader(db, source) : null;
  const rules = source
    ? await db
        .select()
        .from(forwardRule)
        .where(
          and(
            eq(forwardRule.organizationId, row.organizationId),
            sql`${forwardRule.id} IN (SELECT json_extract(value,'$.id') FROM json_each(${JSON.stringify(row.matchingRules)}))`,
          ),
        )
    : [];
  const rawRules = source
    ? await env.DB.prepare(
        "SELECT id,revision,conditions FROM forward_rule WHERE organization_id=? AND id IN (SELECT json_extract(value,'$.id') FROM json_each(?))",
      )
        .bind(row.organizationId, JSON.stringify(row.matchingRules))
        .all<{ id: string; revision: number; conditions: string }>()
    : null;
  const rawEvidence = new Map<string, Promise<{ evidence: string } | null>>();
  if (source && load)
    for (const selected of row.matchingRules) {
      if (!selected.detailsExtractionId || selected.detailsExtractionRevision === undefined)
        continue;
      const rule = rules.find(
        (item) => item.id === selected.id && item.revision === selected.revision,
      );
      if (!rule?.conditions.details) continue;
      const result = await forwardDetailsOutcome(db, source, rule, selected, load);
      if (result.outcome !== "match" || !("job" in result)) continue;
      // Read raw JSON, rather than reserialization, for the final byte pins.
      const raw = rawRules?.results.find(
        (item) => item.id === rule.id && item.revision === rule.revision,
      );
      let evidenceRead = rawEvidence.get(result.job.id);
      if (!evidenceRead) {
        evidenceRead = env.DB.prepare(
          "SELECT evidence FROM mail_extraction WHERE id=? AND organization_id=? AND revision=?",
        )
          .bind(result.job.id, row.organizationId, result.job.revision)
          .first<{ evidence: string }>();
        rawEvidence.set(result.job.id, evidenceRead);
      }
      const evidence = await evidenceRead;
      if (
        !raw ||
        !evidence ||
        JSON.stringify(JSON.parse(raw.conditions)) !== JSON.stringify(rule.conditions) ||
        JSON.stringify(JSON.parse(evidence.evidence)) !== JSON.stringify(result.job.evidence)
      )
        continue;
      pins.push({
        ruleId: rule.id,
        ruleRevision: rule.revision,
        conditions: raw.conditions,
        extractionId: result.job.id,
        revision: result.job.revision,
        evidence: evidence.evidence,
        contentSha256: result.job.contentSha256,
        sourceSha256: result.job.sourceSha256,
        subject: source.subject,
        body: source.text,
        receivedAt: source.receivedAt,
        originalId: result.original.id,
        originalSize: result.original.size,
        originalKey: result.original.objectKey,
      });
    }
  const groups = new Map<
    string,
    { shared: Record<string, unknown>; rules: Record<string, unknown>[] }
  >();
  for (const pin of pins) {
    const { ruleId, ruleRevision, conditions, ...shared } = pin,
      key = JSON.stringify(shared);
    const group = groups.get(key) ?? { shared, rules: [] };
    group.rules.push({ ruleId, ruleRevision, conditions });
    groups.set(key, group);
  }
  const proofs = [...groups.values()].map(({ shared, rules }) => ({ ...shared, rules }));
  const fields = allOf([
    sql`r.id=json_extract(dr.value,'$.ruleId')`,
    sql`r.revision=json_extract(dr.value,'$.ruleRevision')`,
    sql`r.conditions=json_extract(dr.value,'$.conditions')`,
    sql`json_extract(CASE WHEN s.type='object' THEN s.value ELSE '{}' END,'$.detailsExtractionId')=de.id`,
    sql`json_extract(CASE WHEN s.type='object' THEN s.value ELSE '{}' END,'$.detailsExtractionRevision')=de.revision`,
    sql`de.organization_id=m.organization_id`,
    sql`de.mail_id=m.id`,
    sql`de.state='ready'`,
    sql`de.revision=json_extract(dp.value,'$.revision')`,
    sql`de.evidence=json_extract(dp.value,'$.evidence')`,
    sql`de.content_sha256=json_extract(dp.value,'$.contentSha256')`,
    sql`de.source_sha256=json_extract(dp.value,'$.sourceSha256')`,
    sql`de.source_identity=de.source_sha256`,
    sql`de.source_sha256=m.receipt_sha256`,
    sql`de.source_complete=1`,
    sql`m.content_truncated=0`,
    sql`de.source_subject=m.subject`,
    sql`de.source_body=m.body`,
    sql`de.source_received_at=m.received_at`,
    sql`m.subject=json_extract(dp.value,'$.subject')`,
    sql`m.body=json_extract(dp.value,'$.body')`,
    sql`m.received_at=json_extract(dp.value,'$.receivedAt')`,
    sql`de.schema_revision='mail-details-v1'`,
    sql`de.adapter_revision='clairic-details-v1'`,
    sql`de.model='@cf/cloudflare/clairic'`,
    sql`de.reference_date=substr(m.received_at,1,10)`,
    sql`od.organization_id=m.organization_id`,
    sql`od.mail_id=m.id`,
    sql`od.mailbox_id=m.mailbox_id`,
    sql`od.state='ready'`,
    sql`od.ingestion='inbound'`,
    sql`od.mime_kind='original'`,
    sql`od.sha256=de.source_sha256`,
    sql`od.size=json_extract(dp.value,'$.originalSize')`,
    sql`od.object_key=json_extract(dp.value,'$.originalKey')`,
  ]);
  return sql`CASE WHEN json_valid(r.conditions) THEN CASE WHEN json_type(r.conditions,'$.details') IS NULL OR json_type(r.conditions,'$.details')='null' THEN 1 ELSE EXISTS (
    SELECT 1 FROM json_each(${JSON.stringify(proofs)}) dp JOIN json_each(dp.value,'$.rules') dr
    JOIN mail_extraction de ON de.id=json_extract(dp.value,'$.extractionId')
    JOIN mail_original od ON od.id=json_extract(dp.value,'$.originalId') WHERE ${fields}
  ) END ELSE 0 END`;
}
