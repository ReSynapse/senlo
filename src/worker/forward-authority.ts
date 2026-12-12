import { publicMailDomain, routingPublicDomain } from "./public-mail.ts";
import { prepareDetailsAuthority } from "./forward-details.ts";
import { exactMailboxHolds, grantedAddress } from "./address-grant-authority.ts";
import { and, eq, sql, type SQL } from "drizzle-orm";
import { SQLiteSyncDialect } from "drizzle-orm/sqlite-core";
import { archiveSha256 } from "../core/archive-hash.ts";
import { FORWARD_CATEGORY_MIN_CONFIDENCE } from "../core/contracts/mail-forwarding.ts";
import { invoiceConditionOutcome, sameExtractionBinding } from "../core/mail-extraction.ts";
import { MAIL_EXTRACTION_INPUT_BYTES } from "./mail-extraction-provider.ts";
import {
  forwardDelivery,
  forwardRule,
  mail,
  mailExtraction,
  mailOriginal,
} from "./db/schema/index.ts";
import type { Database } from "./db/client.ts";
import type { AppBindings } from "./env.ts";
import { assertLiveService } from "./recovery-mode.ts";
import { allOf } from "./sql-boolean.ts";

type Delivery = typeof forwardDelivery.$inferSelect;
type Snapshot = Delivery["matchingRules"][number];
type AuthorityRow = {
  organizationId: string | SQL;
  mailId: string | null | SQL;
  mailboxId: string | null | SQL;
  destinationId: string | null | SQL;
  destinationRevision: number | SQL;
  addressSnapshot: string | SQL;
  envelopeFrom: string | SQL;
  matchingRules: string | SQL;
  spamBlocked: SQL;
};
const dialect = new SQLiteSyncDialect();
function jsonArray(value: string | SQL) {
  return sql`CASE WHEN json_valid(${value}) THEN
    CASE WHEN json_type(${value}) = 'array' THEN ${value} ELSE '[]' END ELSE '[]' END`;
}
const snapshot = sql`CASE WHEN s.type = 'object' THEN s.value ELSE '{}' END`;
const categoryMatch = sql`(r.category_id IS NULL OR ${allOf([
  sql`r.category_id = m.category_id`,
  sql`m.classification_model IS NOT NULL`,
  sql`typeof(m.confidence) IN ('integer','real')`,
  sql`m.confidence >= ${FORWARD_CATEGORY_MIN_CONFIDENCE}`,
])})`;

/** Static aliases m/b/d/r/s belong to this complete same-rule authority query. */
function authority(env: AppBindings, row: AuthorityRow, rule: SQL, evidenceJoins: SQL = sql``) {
  const legacy = routingPublicDomain(env) ?? "",
    platform = publicMailDomain(env) ?? "",
    managed = (env.MAIL_DOMAIN ?? "").toLowerCase(),
    preview =
      env.APP_ENV === "development" &&
      (!env.EMAIL_PROVIDER || env.EMAIL_PROVIDER === "dev-mailbox");
  const directRoute = allOf([
    sql`m.recipient = b.address`,
    sql`(substr(m.recipient,instr(m.recipient,'@')+1) = ${legacy} OR EXISTS (
      SELECT 1 FROM mail_domain sd JOIN domain_claim sc ON ${allOf([
        sql`sc.domain_id = sd.id`,
        sql`sc.name = sd.name`,
      ])} WHERE ${allOf([
        sql`sd.name = substr(m.recipient,instr(m.recipient,'@')+1)`,
        sql`sd.organization_id = m.organization_id`,
        sql`sd.state = 'active'`,
      ])}) OR ${grantedAddress(sql`b.id`, sql`b.address`, sql`substr(m.recipient,instr(m.recipient,'@')+1)`)})`,
  ]);
  const catchAllRoute = allOf([
    sql`NOT ${exactMailboxHolds(sql`m.recipient`)}`,
    sql`EXISTS (SELECT 1 FROM mail_domain cd JOIN domain_claim cc ON ${allOf([
      sql`cc.domain_id = cd.id`,
      sql`cc.name = cd.name`,
    ])} JOIN mail_domain_routing cr ON ${allOf([
      sql`cr.domain_id = cd.id`,
      sql`cr.organization_id = cd.organization_id`,
    ])} WHERE ${allOf([
      sql`cd.name = substr(m.recipient,instr(m.recipient,'@')+1)`,
      sql`cd.organization_id = m.organization_id`,
      sql`cd.state = 'active'`,
      sql`cr.catch_all_mailbox_id = b.id`,
    ])})`,
  ]);
  const senderAllowed = sql`(${preview ? 1 : 0} = 1 OR
    (substr(b.address,instr(b.address,'@')+1) = ${legacy} OR EXISTS (
      SELECT 1 FROM mail_domain fd JOIN domain_claim fc ON ${allOf([
        sql`fc.domain_id = fd.id`,
        sql`fc.name = fd.name`,
      ])} WHERE ${allOf([
        sql`fd.name = substr(b.address,instr(b.address,'@')+1)`,
        sql`fd.organization_id = m.organization_id`,
        sql`fd.state = 'active'`,
      ])}) OR ${grantedAddress(sql`b.id`, sql`b.address`, sql`substr(b.address,instr(b.address,'@')+1)`)}))`;
  return allOf([
    sql`${row.spamBlocked} = 0`,
    // This CTE separates routing's tree from evidence's tree in one atomic
    // statement snapshot. It persists no cached permission or matched flag.
    sql`EXISTS (WITH authorized_source AS MATERIALIZED (
      SELECT m.* FROM mail m JOIN mailbox b ON ${allOf([
        sql`b.id = m.mailbox_id`,
        sql`b.organization_id = m.organization_id`,
      ])} JOIN forward_destination d ON ${allOf([
        sql`d.id = ${row.destinationId}`,
        sql`d.organization_id = m.organization_id`,
      ])} WHERE ${allOf([
        sql`m.id = ${row.mailId}`,
        sql`m.organization_id = ${row.organizationId}`,
        sql`b.id = ${row.mailboxId}`,
        sql`m.source = 'inbound'`,
        sql`m.is_demo = 0`,
        sql`m.has_original = 1`,
        sql`m.spam_verdict != 'spam'`,
        sql`m.folder != 'spam'`,
        sql`b.address = ${row.envelopeFrom}`,
        sql`d.address = ${row.addressSnapshot}`,
        sql`d.state = 'verified'`,
        sql`d.revision = ${row.destinationRevision}`,
        sql`NOT EXISTS (SELECT 1 FROM mailbox internal WHERE internal.address = d.address)`,
        sql`NOT EXISTS (SELECT 1 FROM domain_claim dc WHERE dc.name = substr(d.address,instr(d.address,'@')+1))`,
        sql`(${managed} = '' OR substr(d.address,instr(d.address,'@')+1) != ${managed})`,
        sql`(${platform} = '' OR substr(d.address,instr(d.address,'@')+1) != ${platform})`,
        sql`(${directRoute} OR ${catchAllRoute})`,
        senderAllowed,
      ])})
    SELECT 1 FROM authorized_source m JOIN mailbox b ON ${allOf([
      sql`b.id = m.mailbox_id`,
      sql`b.organization_id = m.organization_id`,
    ])} JOIN forward_destination d ON ${allOf([
      sql`d.id = ${row.destinationId}`,
      sql`d.organization_id = m.organization_id`,
    ])} JOIN forward_rule r ON ${allOf([
      sql`r.organization_id = m.organization_id`,
      sql`r.mailbox_id = b.id`,
      sql`r.destination_id = d.id`,
      sql`r.enabled = 1`,
    ])} JOIN json_each(${jsonArray(row.matchingRules)}) s ON ${allOf([
      sql`r.id = json_extract(${snapshot},'$.id')`,
      sql`r.revision = json_extract(${snapshot},'$.revision')`,
    ])} ${evidenceJoins} WHERE ${rule})`,
  ]);
}

/** Source/profile equality is re-evaluated in the final guarded mutation. */
function extractionFields(profile: "invoice" | "details" = "invoice") {
  return [
    sql`e.organization_id = m.organization_id`,
    sql`e.mail_id = m.id`,
    sql`e.source_subject = m.subject`,
    sql`e.source_body = m.body`,
    sql`e.source_received_at = m.received_at`,
    sql`e.source_complete = 1`,
    sql`m.content_truncated = 0`,
    sql`e.schema_revision = ${profile === "invoice" ? "invoice-total-v1" : "mail-details-v1"}`,
    sql`e.adapter_revision = ${profile === "invoice" ? "clairic-invoice-v1" : "clairic-details-v1"}`,
    sql`e.model = '@cf/cloudflare/clairic'`,
    sql`e.reference_date = substr(m.received_at,1,10)`,
    sql`e.source_sha256 IS NOT NULL`,
    sql`e.source_sha256 = m.receipt_sha256`,
    sql`e.source_identity = e.source_sha256`,
    sql`length(CAST('Subject: ' || m.subject || char(10) || char(10) || m.body AS BLOB)) <= ${MAIL_EXTRACTION_INPUT_BYTES}`,
  ] as const;
}
const extractionSourceFields = extractionFields();
const originalSourceFields = [
  sql`o.organization_id = m.organization_id`,
  sql`o.mail_id = m.id`,
  sql`o.mailbox_id = m.mailbox_id`,
  sql`o.state = 'ready'`,
  sql`o.ingestion = 'inbound'`,
  sql`o.mime_kind = 'original'`,
  sql`o.sha256 = e.source_sha256`,
] as const;
const extractionSourceAuthority = allOf([
  ...extractionSourceFields,
  sql`EXISTS (SELECT 1 FROM mail_original o WHERE ${allOf(originalSourceFields)})`,
]);

export type ForwardInvoiceOutcome =
  | { outcome: "match"; extractionId?: string; extractionRevision?: number }
  | { outcome: "no_match" }
  | { outcome: "unknown"; reason: string };

/** Evaluate one complete rule. Final mutations additionally use raw-byte SQL pins. */
export async function forwardInvoiceOutcome(
  db: Database,
  source: typeof mail.$inferSelect,
  rule: typeof forwardRule.$inferSelect,
  selected: Snapshot,
): Promise<ForwardInvoiceOutcome> {
  if (rule.invoiceCondition === null) return { outcome: "match" };
  if (!selected.extractionId || !source.receiptSha256 || source.contentTruncated)
    return { outcome: "unknown", reason: "extraction_unavailable" };
  try {
    const [job] = await db
      .select()
      .from(mailExtraction)
      .where(
        and(
          eq(mailExtraction.id, selected.extractionId),
          eq(mailExtraction.organizationId, source.organizationId),
          eq(mailExtraction.mailId, source.id),
        ),
      )
      .limit(1);
    if (
      !job ||
      job.sourceSubject !== source.subject ||
      job.sourceBody !== source.text ||
      job.sourceReceivedAt !== source.receivedAt ||
      !job.sourceComplete ||
      job.sourceSha256 !== source.receiptSha256 ||
      job.sourceIdentity !== source.receiptSha256 ||
      (selected.extractionRevision !== undefined && job.revision !== selected.extractionRevision)
    )
      return { outcome: "unknown", reason: "extraction_changed" };
    const [original] = await db
      .select({ digest: mailOriginal.sha256 })
      .from(mailOriginal)
      .where(
        and(
          eq(mailOriginal.mailId, source.id),
          eq(mailOriginal.organizationId, source.organizationId),
          eq(mailOriginal.mailboxId, source.mailboxId),
          eq(mailOriginal.state, "ready"),
          eq(mailOriginal.ingestion, "inbound"),
          eq(mailOriginal.mimeKind, "original"),
          eq(mailOriginal.sha256, source.receiptSha256),
        ),
      )
      .limit(1);
    if (!original) return { outcome: "unknown", reason: "extraction_changed" };
    const text = `Subject: ${source.subject}\n\n${source.text}`;
    if (new TextEncoder().encode(text).byteLength > MAIL_EXTRACTION_INPUT_BYTES)
      return { outcome: "unknown", reason: "extraction_unavailable" };
    const binding = {
      mailId: source.id,
      contentSha256: archiveSha256(new TextEncoder().encode(text)),
      sourceSha256: source.receiptSha256,
      schemaRevision: "invoice-total-v1",
      adapterRevision: "clairic-invoice-v1",
      model: "@cf/cloudflare/clairic",
      referenceDate: source.receivedAt.slice(0, 10),
    };
    if (
      !sameExtractionBinding(binding, {
        mailId: source.id,
        contentSha256: job.contentSha256,
        sourceSha256: job.sourceSha256,
        schemaRevision: job.schemaRevision,
        adapterRevision: job.adapterRevision,
        model: job.model,
        referenceDate: job.referenceDate,
      })
    )
      return { outcome: "unknown", reason: "extraction_changed" };
    if (job.state === "pending" || job.state === "processing")
      return { outcome: "unknown", reason: "extraction_pending" };
    if (job.state !== "ready") return { outcome: "unknown", reason: "extraction_unavailable" };
    const result = invoiceConditionOutcome(rule.invoiceCondition, job.evidence, {
      binding,
      text,
      complete: true,
      truncated: false,
    });
    return result.outcome === "match"
      ? { outcome: "match", extractionId: job.id, extractionRevision: job.revision }
      : result.outcome === "no_match"
        ? result
        : { outcome: "unknown", reason: `extraction_${result.reason}` };
  } catch {
    return { outcome: "unknown", reason: "extraction_invalid_evidence" };
  }
}

/** Durable inference needs a current arrival-selected consumer, never merely a
 * saved invoice rule or historical/manual analysis. Pending category is allowed
 * while the two inference jobs finish, but manual/low/different answers are not. */
export function forwardExtractionConsumerSql(
  env: AppBindings,
  input: { jobId: string; organizationId: string; mailId: string; profile?: "invoice" | "details" },
): SQL {
  const categoryInterested = sql`(${categoryMatch} OR ${allOf([
    sql`r.category_id IS NOT NULL`,
    sql`m.category_id IS NULL`,
    sql`m.classification_model IS NULL`,
  ])})`;
  return sql`EXISTS (SELECT 1 FROM forward_delivery f WHERE ${allOf([
    sql`f.organization_id = ${input.organizationId}`,
    sql`f.mail_id = ${input.mailId}`,
    sql`f.state = 'classifying'`,
    authority(
      env,
      {
        organizationId: sql`f.organization_id`,
        mailId: sql`f.mail_id`,
        mailboxId: sql`f.mailbox_id`,
        destinationId: sql`f.destination_id`,
        destinationRevision: sql`f.destination_revision`,
        addressSnapshot: sql`f.address_snapshot`,
        envelopeFrom: sql`f.envelope_from`,
        matchingRules: sql`f.matching_rules`,
        spamBlocked: sql`f.spam_blocked`,
      },
      allOf([
        input.profile === "details"
          ? sql`json_type(r.conditions,'$.details')='object'`
          : sql`r.invoice_condition IS NOT NULL`,
        categoryInterested,
        input.profile === "details"
          ? sql`json_extract(${snapshot},'$.detailsExtractionId') = ${input.jobId}`
          : sql`json_extract(${snapshot},'$.extractionId') = ${input.jobId}`,
        ...extractionFields(input.profile),
        ...originalSourceFields,
      ]),
      sql`JOIN mail_extraction e ON e.id = ${input.jobId}
        JOIN mail_original o ON ${allOf([
          sql`o.mail_id = m.id`,
          sql`o.organization_id = m.organization_id`,
          sql`o.mailbox_id = m.mailbox_id`,
        ])}`,
    ),
  ])})`;
}

interface RawPin {
  ruleId: string;
  ruleRevision: number;
  conditionRaw: string;
  extractionId: string;
  extractionRevision: number;
  evidenceRaw: string;
  contentSha256: string;
  sourceSha256: string;
  schemaRevision: string;
  adapterRevision: string;
  model: string;
  referenceDate: string;
  subject: string;
  body: string;
  receivedAt: string;
  originalId: string;
  originalSize: number;
  originalObjectKey: string;
}
type SharedPin = Omit<RawPin, "ruleId" | "ruleRevision" | "conditionRaw">;
interface ValidatedPinGroup extends SharedPin {
  rules: { ruleId: string; ruleRevision: number; conditionRaw: string }[];
}

/** Core validates literals/scores/integer comparisons once. The final SQL pins
 * the exact raw JSON bytes and every input used by that validation. It cannot
 * accept a cached match flag, an ID/revision alone, or a newly substituted fact.
 * Capture before transport preparation and retain this SQL through final claim. */
export async function prepareForwardDeliveryAuthority(
  env: AppBindings,
  row: Delivery,
  expectedMatchingRules = row.matchingRules,
): Promise<SQL> {
  assertLiveService(env);
  const matchingRules = JSON.stringify(row.matchingRules);
  const detailsAuthority = await prepareDetailsAuthority(env, row);
  const query = dialect.sqlToQuery(sql`SELECT r.id AS ruleId, r.revision AS ruleRevision,
    r.invoice_condition AS conditionRaw, e.id AS extractionId, e.revision AS extractionRevision,
    e.evidence AS evidenceRaw, e.content_sha256 AS contentSha256, e.source_sha256 AS sourceSha256,
    e.schema_revision AS schemaRevision, e.adapter_revision AS adapterRevision, e.model,
    e.reference_date AS referenceDate, m.subject, m.body, m.received_at AS receivedAt,
    po.id AS originalId, po.size AS originalSize, po.object_key AS originalObjectKey
    FROM mail m JOIN forward_rule r ON r.organization_id = m.organization_id
    JOIN json_each(${jsonArray(matchingRules)}) s ON ${allOf([
      sql`r.id = json_extract(${snapshot},'$.id')`,
      sql`r.revision = json_extract(${snapshot},'$.revision')`,
    ])}
    JOIN mail_extraction e ON ${allOf([
      sql`e.id = json_extract(${snapshot},'$.extractionId')`,
      sql`e.revision = json_extract(${snapshot},'$.extractionRevision')`,
    ])}
    JOIN mail_original po ON ${allOf([
      sql`po.mail_id = m.id`,
      sql`po.organization_id = m.organization_id`,
      sql`po.mailbox_id = m.mailbox_id`,
      sql`po.sha256 = e.source_sha256`,
    ])}
    WHERE ${allOf([
      sql`m.id = ${row.mailId}`,
      sql`m.organization_id = ${row.organizationId}`,
      sql`r.mailbox_id = ${row.mailboxId}`,
      sql`r.destination_id = ${row.destinationId}`,
      sql`r.enabled = 1`,
      sql`r.invoice_condition IS NOT NULL`,
      sql`e.state = 'ready'`,
      extractionSourceAuthority,
    ])}`);
  const result = await env.DB.prepare(query.sql)
    .bind(...query.params)
    .all<RawPin>();
  // A whole arrival can match 100 rules. One JSON bind preserves their exact
  // validated conditions without exhausting D1's per-statement parameter cap.
  // Shared source/evidence bytes occur once per distinct proof, not per rule.
  const groups = new Map<string, ValidatedPinGroup>();
  for (const pin of result.results) {
    try {
      const text = `Subject: ${pin.subject}\n\n${pin.body}`;
      const binding = {
        mailId: row.mailId,
        contentSha256: archiveSha256(new TextEncoder().encode(text)),
        sourceSha256: pin.sourceSha256,
        schemaRevision: "invoice-total-v1",
        adapterRevision: "clairic-invoice-v1",
        model: "@cf/cloudflare/clairic",
        referenceDate: pin.receivedAt.slice(0, 10),
      };
      if (
        !sameExtractionBinding(binding, {
          mailId: row.mailId,
          contentSha256: pin.contentSha256,
          sourceSha256: pin.sourceSha256,
          schemaRevision: pin.schemaRevision,
          adapterRevision: pin.adapterRevision,
          model: pin.model,
          referenceDate: pin.referenceDate,
        })
      )
        continue;
      if (
        invoiceConditionOutcome(JSON.parse(pin.conditionRaw), JSON.parse(pin.evidenceRaw), {
          binding,
          text,
          complete: true,
          truncated: false,
        }).outcome !== "match"
      )
        continue;
      const { ruleId, ruleRevision, conditionRaw, ...shared } = pin;
      const key = JSON.stringify(shared),
        group = groups.get(key) ?? { ...shared, rules: [] };
      group.rules.push({ ruleId, ruleRevision, conditionRaw });
      groups.set(key, group);
    } catch {
      // Invalid private JSON is unresolved evidence, never an alternate parser.
    }
  }
  const pinnedOriginal = allOf([
    sql`po.id = json_extract(proof.value,'$.originalId')`,
    sql`po.organization_id = m.organization_id`,
    sql`po.mail_id = m.id`,
    sql`po.mailbox_id = m.mailbox_id`,
    sql`po.state = 'ready'`,
    sql`po.ingestion = 'inbound'`,
    sql`po.mime_kind = 'original'`,
    sql`po.sha256 = json_extract(proof.value,'$.sourceSha256')`,
    sql`po.size = json_extract(proof.value,'$.originalSize')`,
    sql`po.object_key = json_extract(proof.value,'$.originalObjectKey')`,
  ]);
  const pinnedExtraction = allOf([
    sql`e.id = json_extract(proof.value,'$.extractionId')`,
    sql`e.revision = json_extract(proof.value,'$.extractionRevision')`,
    sql`e.state = 'ready'`,
    sql`e.evidence = json_extract(proof.value,'$.evidenceRaw')`,
    sql`e.content_sha256 = json_extract(proof.value,'$.contentSha256')`,
    sql`e.source_sha256 = json_extract(proof.value,'$.sourceSha256')`,
    sql`e.source_subject = json_extract(proof.value,'$.subject')`,
    sql`e.source_body = json_extract(proof.value,'$.body')`,
    sql`e.source_received_at = json_extract(proof.value,'$.receivedAt')`,
    ...extractionSourceFields,
    pinnedOriginal,
  ]);
  const invoiceMatch = allOf([
    sql`r.id = json_extract(matched_rule.value,'$.ruleId')`,
    sql`r.revision = json_extract(matched_rule.value,'$.ruleRevision')`,
    sql`r.invoice_condition = json_extract(matched_rule.value,'$.conditionRaw')`,
    sql`json_extract(${snapshot},'$.extractionId') = json_extract(proof.value,'$.extractionId')`,
    sql`json_extract(${snapshot},'$.extractionRevision') = json_extract(proof.value,'$.extractionRevision')`,
    pinnedExtraction,
  ]);
  const evidenceJoins = sql`LEFT JOIN json_each(${JSON.stringify([...groups.values()])}) proof
    ON r.invoice_condition IS NOT NULL
    LEFT JOIN json_each(proof.value,'$.rules') matched_rule ON ${allOf([
      sql`r.id = json_extract(matched_rule.value,'$.ruleId')`,
      sql`r.revision = json_extract(matched_rule.value,'$.ruleRevision')`,
    ])}
    LEFT JOIN mail_extraction e ON e.id = json_extract(proof.value,'$.extractionId')
    LEFT JOIN mail_original po ON po.id = json_extract(proof.value,'$.originalId')`;
  return allOf([
    sql`${forwardDelivery.matchingRules} = ${JSON.stringify(expectedMatchingRules)}`,
    authority(
      env,
      {
        ...row,
        matchingRules,
        spamBlocked: sql`${forwardDelivery.spamBlocked}`,
      },
      allOf([
        categoryMatch,
        sql`(r.invoice_condition IS NULL OR ${invoiceMatch})`,
        detailsAuthority,
      ]),
      evidenceJoins,
    ),
  ]);
}
