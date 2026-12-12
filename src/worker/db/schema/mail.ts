import { index, integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import { sql } from "drizzle-orm";
import { organization, user } from "./auth.ts";
import type { MailUnsubscribe } from "../../../core/mail-unsubscribe.ts";

const org = () =>
  text("organization_id")
    .notNull()
    .references(() => organization.id, { onDelete: "cascade" });
export const mailbox = sqliteTable(
  "mailbox",
  {
    id: text("id").primaryKey(),
    organizationId: org(),
    userId: text("user_id").references(() => user.id, { onDelete: "set null" }),
    address: text("address").notNull().unique(),
    name: text("name").notNull(),
    /** Plain text the web composer puts under new messages and replies (ADR 0231). */
    signature: text("signature").notNull().default(""),
    // Automatic reply (ADR 0232). `startsAt` is inclusive, `endsAt` exclusive,
    // both epoch ms; the time zone only says how the dates were picked.
    autoReplyEnabled: integer("auto_reply_enabled", { mode: "boolean" }).notNull().default(false),
    autoReplySubject: text("auto_reply_subject").notNull().default(""),
    autoReplyBody: text("auto_reply_body").notNull().default(""),
    autoReplyStartsAt: integer("auto_reply_starts_at"),
    autoReplyEndsAt: integer("auto_reply_ends_at"),
    autoReplyTimezone: text("auto_reply_timezone").notNull().default(""),
    /** Bumped by every save; a sender who already got a reply gets the new one. */
    autoReplyRevision: integer("auto_reply_revision").notNull().default(0),
    /** The member who saved it sends the replies under their own sending limits.
     * No foreign key (SQLite ADD COLUMN); a missing or former member sends nothing. */
    autoReplyBy: text("auto_reply_by"),
    signatureLogoUrl: text("signature_logo_url"),
  },
  (t) => [
    uniqueIndex("mailbox_default_org")
      .on(t.organizationId)
      .where(sql`${t.userId} IS NOT NULL`),
    // Workspace mailbox lists and ensureMailbox; the unique index above is partial.
    index("mailbox_org").on(t.organizationId),
  ],
);
/** The settings columns at their defaults, in table order, for an
 * INSERT ... SELECT into `mailbox`: Drizzle names every column there. */
export const mailboxSettingDefaults = {
  signature: sql<string>`''`.as("signature"),
  autoReplyEnabled: sql<boolean>`0`.as("auto_reply_enabled"),
  autoReplySubject: sql<string>`''`.as("auto_reply_subject"),
  autoReplyBody: sql<string>`''`.as("auto_reply_body"),
  autoReplyStartsAt: sql<number | null>`NULL`.as("auto_reply_starts_at"),
  autoReplyEndsAt: sql<number | null>`NULL`.as("auto_reply_ends_at"),
  autoReplyTimezone: sql<string>`''`.as("auto_reply_timezone"),
  autoReplyRevision: sql<number>`0`.as("auto_reply_revision"),
  autoReplyBy: sql<string | null>`NULL`.as("auto_reply_by"),
  signatureLogoUrl: sql<string | null>`NULL`.as("signature_logo_url"),
};
export const category = sqliteTable(
  "mail_category",
  {
    id: text("id").primaryKey(),
    organizationId: org(),
    name: text("name").notNull(),
    description: text("description").notNull().default(""),
    color: text("color", { enum: ["sage", "blue", "amber", "rose", "violet"] })
      .notNull()
      .default("sage"),
    /** How the reader shows this category's mail: chat bubbles or the sender's page. */
    view: text("view", { enum: ["chat", "page"] })
      .notNull()
      .default("chat"),
    /** Retired archive-on-arrival switch (ADR 0250): always off since migration
     * 0096; nothing reads it. A later contract step drops the column. */
    autoArchive: integer("auto_archive", { mode: "boolean" }).notNull().default(false),
  },
  (t) => [
    uniqueIndex("category_org_name").on(t.organizationId, t.name),
    index("category_org_id").on(t.organizationId, t.id),
  ],
);
export const mail = sqliteTable(
  "mail",
  {
    id: text("id").primaryKey(),
    organizationId: org(),
    mailboxId: text("mailbox_id")
      .notNull()
      .references(() => mailbox.id, { onDelete: "cascade" }),
    from: text("sender").notNull(),
    to: text("recipient").notNull(),
    envelopeTo: text("envelope_to"),
    // Incoming receipt identity: the transport sender plus the SHA-256 of the
    // exact retained original. Message-ID is sender-controlled threading data.
    envelopeFrom: text("envelope_from"),
    receiptSha256: text("receipt_sha256"),
    cc: text("cc").notNull().default(""),
    bcc: text("bcc").notNull().default(""),
    headerTo: text("header_to", { mode: "json" }).$type<string[]>().notNull().default([]),
    replyTo: text("reply_to", { mode: "json" }).$type<string[]>().notNull().default([]),
    rfcMessageId: text("rfc_message_id"),
    inReplyTo: text("in_reply_to", { mode: "json" }).$type<string[]>().notNull().default([]),
    references: text("references", { mode: "json" }).$type<string[]>().notNull().default([]),
    providerMessageId: text("provider_message_id"),
    headersKnown: integer("headers_known", { mode: "boolean" }).notNull().default(false),
    senderName: text("sender_name").notNull().default(""),
    subject: text("subject").notNull(),
    text: text("body").notNull(),
    // `archive` is retired (ADR 0250): migration 0096 emptied it and nothing
    // files mail there. The value stays so older backups and imports still read.
    folder: text("folder", {
      enum: ["inbox", "sent", "drafts", "archive", "trash", "spam"],
    })
      .notNull()
      .default("inbox"),
    originFolder: text("origin_folder", { enum: ["inbox", "sent", "drafts"] })
      .notNull()
      .default("inbox"),
    spamVerdict: text("spam_verdict", { enum: ["unknown", "spam", "not_spam"] })
      .notNull()
      .default("unknown"),
    spamSource: text("spam_source", {
      enum: ["none", "manual", "proton_import", "archive_import", "trusted_provider", "automatic"],
    })
      .notNull()
      .default("none"),
    spamRevision: integer("spam_revision").notNull().default(0),
    spamClassifiedAt: text("spam_classified_at"),
    // DMARC from the first Authentication-Results header Cloudflare Email Routing
    // prepends (authserv-id mx.cloudflare.net) and aligned with the From domain.
    // Sender-supplied copies never count; unknown for imports and older mail (ADR 0165).
    senderDmarc: text("sender_dmarc", {
      enum: ["unknown", "pass", "fail", "none"],
    })
      .notNull()
      .default("unknown"),
    unread: integer("unread", { mode: "boolean" }).notNull().default(true),
    starred: integer("starred", { mode: "boolean" }).notNull().default(false),
    categoryId: text("category_id").references(() => category.id, {
      onDelete: "set null",
    }),
    confidence: integer("confidence"),
    classificationModel: text("classification_model"),
    // The model's best existing category when it was too unsure to apply it
    // (below the 65% bar, at least 40%). The reader offers it as one click (ADR 0219).
    // No foreign key: SQLite's ADD COLUMN cannot carry ON DELETE SET NULL, so
    // removeCategory clears it and readers ignore an id that no longer exists.
    suggestedCategoryId: text("suggested_category_id"),
    // A catalog key (src/core/category-catalog.ts) for a category the workspace
    // lacks that fits this uncategorised message. Never model-written text.
    suggestedNewCategory: text("suggested_new_category"),
    // The first filter that acted on this message at arrival (ADR 0233). Set
    // once; it also marks arrival filtering as done for a retried job. No
    // foreign key: readers ignore the id of a filter that no longer exists.
    filterId: text("filter_id"),
    receivedAt: text("received_at").notNull(),
    messageId: text("message_id"),
    source: text("source").notNull().default("native"),
    hasOriginal: integer("has_original", { mode: "boolean" }).notNull().default(false),
    contentTruncated: integer("content_truncated", { mode: "boolean" }).notNull().default(false),
    replyToId: text("reply_to_id"),
    isDemo: integer("is_demo", { mode: "boolean" }).notNull().default(false),
    deliveryState: text("delivery_state").notNull().default("idle"),
    activeSendAttemptId: text("active_send_attempt_id"),
    sendRevision: integer("send_revision").notNull().default(0),
    attachmentRevision: integer("attachment_revision").notNull().default(0),
    // Epoch ms when the message last entered Trash or Spam (or any folder).
    // Maintained by a SQLite trigger so every move path keeps it (ADR 0142).
    folderChangedAt: integer("folder_changed_at"),
    // Retired snooze (ADR 0250): always null since migration 0096; a later
    // contract step drops it. `listedAt` keeps the wake time of past snoozes.
    snoozedUntil: integer("snoozed_until"),
    listedAt: text("listed_at"),
    // A held send: delivery_state 'scheduled' locks the draft until this epoch ms,
    // when the queue or minute cron claims it with this intent as the send attempt id.
    scheduledSendAt: integer("scheduled_send_at"),
    scheduledSendIntent: text("scheduled_send_intent"),
    scheduledBy: text("scheduled_by"),
    /** Why a held send returned to Drafts instead of sending. */
    scheduledSendError: text("scheduled_send_error"),
    /** The logo the sender chose with this draft, retained through a held send. */
    signatureLogoUrl: text("signature_logo_url"),
    /** What List-Unsubscribe offered on arrival, already checked: an HTTPS
     * address, a mailto address and whether one-click applies (RFC 8058).
     * Null for mail without it, older mail and imports. */
    unsubscribe: text("list_unsubscribe", {
      mode: "json",
    }).$type<MailUnsubscribe>(),
  },
  (t) => [
    index("mail_rfc_parent").on(t.organizationId, t.mailboxId, t.rfcMessageId),
    index("mail_local_parent").on(t.organizationId, t.mailboxId, t.replyToId),
    // A reply's parent Message-ID, as the conversation reader picks it: the
    // last In-Reply-To, else the last References entry. Must match
    // `rfcParent` in mail-conversations.ts exactly. No commas: drizzle-kit
    // splits index expressions on them.
    index("mail_rfc_child").on(
      t.organizationId,
      t.mailboxId,
      sql`(CASE WHEN ${t.inReplyTo} ->> '$[#-1]' IS NULL THEN ${t.references} ->> '$[#-1]' ELSE ${t.inReplyTo} ->> '$[#-1]' END)`,
    ),
    index("mail_org_date").on(t.organizationId, t.receivedAt),
    // Storage usage sums body bytes from this index, never reading bodies;
    // the expression must match `usedStorage` in storage-quota.ts exactly.
    index("mail_org_body_bytes").on(t.organizationId, sql`length(CAST(${t.text} AS BLOB))`),
    // Folder lists page newest first by (received_at, id) without sorting.
    index("mail_org_folder_date").on(t.organizationId, t.folder, t.receivedAt, t.id),
    // Unread badge; queries must spell the literal `unread = 1` to use it.
    index("mail_org_unread")
      .on(t.organizationId, t.folder)
      .where(sql`${t.unread} = 1`),
    // Starred list across folders; queries must spell the literal `starred = 1`.
    index("mail_org_starred")
      .on(t.organizationId, t.receivedAt, t.id)
      .where(sql`${t.starred} = 1`),
    // Replies to a message from any mailbox: deletion and retention eligibility.
    index("mail_org_reply")
      .on(t.organizationId, t.replyToId)
      .where(sql`${t.replyToId} IS NOT NULL`),
    // Lists order by `coalesce(listed_at, received_at)` so a past snooze sorts
    // at its wake time (ADR 0218). These match that expression exactly.
    index("mail_org_folder_listed").on(
      t.organizationId,
      t.folder,
      sql`coalesce(${t.listedAt}, ${t.receivedAt})`,
      t.id,
    ),
    index("mail_org_starred_listed")
      .on(t.organizationId, sql`coalesce(${t.listedAt}, ${t.receivedAt})`, t.id)
      .where(sql`${t.starred} = 1`),
    // Inbox badge, counted from the index alone. `snoozed_until` is always null
    // since snooze was retired (ADR 0250).
    index("mail_org_unread_awake")
      .on(t.organizationId, t.folder, t.snoozedUntil)
      .where(sql`${t.unread} = 1`),
    index("mail_scheduled_send")
      .on(t.scheduledSendAt)
      .where(sql`${t.deliveryState} = 'scheduled'`),
    // Bounds the per-sender arrival count used by the spam flood rule (ADR 0165).
    index("mail_org_sender_date").on(t.organizationId, t.from, t.receivedAt),
    index("mail_retention")
      .on(t.folderChangedAt)
      .where(sql`${t.folder} IN ('trash','spam')`),
    index("mail_inbound_message")
      .on(t.mailboxId, t.messageId, t.to)
      .where(sql`${t.source} != 'import' AND ${t.originFolder} = 'inbox' AND ${t.isDemo} = 0`),
    uniqueIndex("mail_inbound_receipt")
      .on(t.mailboxId, t.envelopeTo, t.envelopeFrom, t.receiptSha256)
      .where(sql`${t.receiptSha256} IS NOT NULL`),
  ],
);
export const calendarEvent = sqliteTable(
  "calendar_event",
  {
    id: text("id").primaryKey(),
    organizationId: org(),
    title: text("title").notNull(),
    revision: integer("revision").notNull().default(0),
    start: text("starts_at").notNull(),
    end: text("ends_at").notNull(),
    timezone: text("timezone").notNull(),
    location: text("location").notNull().default(""),
    attendees: text("attendees").notNull().default(""),
    sourceMailId: text("source_mail_id").references(() => mail.id, {
      onDelete: "set null",
    }),
    isDemo: integer("is_demo", { mode: "boolean" }).notNull().default(false),
    /** RFC 5545 RRULE of a repeating event; `start`/`end` are its first occurrence (ADR 0236). */
    recurrenceRule: text("recurrence_rule"),
    /** Comma-separated occurrence keys removed from, or replaced in, the series. */
    recurrenceExdates: text("recurrence_exdates").notNull().default(""),
    /** When the last occurrence ends; null for an endless series or a single event. */
    seriesUntil: text("series_until"),
    /** Set on an edited occurrence: the series it came from and the occurrence it replaces.
     * No foreign key: the service removes a series' edited occurrences with it. */
    seriesId: text("series_id"),
    recurrenceId: text("recurrence_id"),
    /** The calendar it belongs to; null is the workspace's default calendar (ADR 0237).
     * No foreign key: removing a calendar clears it in the same batch. */
    calendarId: text("calendar_id"),
    /** The iCalendar UID of an imported event, so importing the file again skips it (ADR 0238). */
    icalUid: text("ical_uid"),
  },
  (t) => [
    index("event_org_series")
      .on(t.organizationId)
      .where(sql`${t.recurrenceRule} IS NOT NULL`),
    index("event_series")
      .on(t.seriesId)
      .where(sql`${t.seriesId} IS NOT NULL`),
    // Removing a calendar returns its events to the default calendar.
    index("event_calendar")
      .on(t.calendarId)
      .where(sql`${t.calendarId} IS NOT NULL`),
    index("event_org_uid")
      .on(t.organizationId, t.icalUid)
      .where(sql`${t.icalUid} IS NOT NULL`),
    index("event_org_start").on(t.organizationId, t.start),
    // Event pages order by instant (legacy rows may omit fractional seconds).
    index("event_org_instant").on(t.organizationId, sql`julianday(${t.start})`, t.id),
  ],
);

/** Private R2 objects are reserved before upload and published atomically. */
export const mailAttachment = sqliteTable(
  "mail_attachment",
  {
    id: text("id").primaryKey(),
    archiveId: text("archive_id"),
    organizationId: org(),
    mailId: text("mail_id").references(() => mail.id, { onDelete: "set null" }),
    objectKey: text("object_key").notNull().unique(),
    filename: text("filename").notNull(),
    type: text("content_type").notNull(),
    disposition: text("disposition", {
      enum: ["attachment", "inline"],
    }).notNull(),
    contentId: text("content_id"),
    size: integer("size").notNull(),
    sha256: text("sha256").notNull(),
    state: text("state", { enum: ["pending", "ready", "deleted"] }).notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [
    index("attachment_mail_state").on(t.mailId, t.state),
    index("attachment_cleanup").on(t.state, t.createdAt),
    // Covers the storage-quota sum per workspace.
    index("attachment_org_state_size").on(t.organizationId, t.state, t.size),
  ],
);

export const attachmentSweep = sqliteTable("attachment_sweep", {
  id: text("id").primaryKey(),
  cursor: text("cursor"),
});

/** A workspace's remembered spam correction for one authenticated sender
 * address. Only a manual verdict on DMARC-pass mail writes it, and it applies
 * only to later DMARC-pass mail from the same From address (ADR 0165). */
export const mailSenderRule = sqliteTable(
  "mail_sender_rule",
  {
    id: text("id").primaryKey(),
    organizationId: org(),
    sender: text("sender").notNull(),
    verdict: text("verdict", { enum: ["allow", "block"] }).notNull(),
    updatedBy: text("updated_by").references(() => user.id, {
      onDelete: "set null",
    }),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => [uniqueIndex("mail_sender_rule_org_sender").on(t.organizationId, t.sender)],
);

/** Automatic categorisation calls admitted today (UTC) for one workspace. */
export const mailClassificationBudget = sqliteTable("mail_classification_budget", {
  organizationId: text("organization_id")
    .primaryKey()
    .references(() => organization.id, { onDelete: "cascade" }),
  day: text("day").notNull(),
  used: integer("used").notNull().default(0),
});

/** One row per mailbox and sender for an automatic reply (ADR 0232): the
 * candidate recorded on arrival, then the outcome. The sender is a keyed
 * digest, never an address. A sender gets at most one reply per window; the
 * nightly job deletes rows once the window has passed. */
export const mailAutoReply = sqliteTable(
  "mail_auto_reply",
  {
    id: text("id").primaryKey(),
    organizationId: org(),
    mailboxId: text("mailbox_id")
      .notNull()
      .references(() => mailbox.id, { onDelete: "cascade" }),
    senderKey: text("sender_key").notNull(),
    /** The arrival that asked for the reply. */
    mailId: text("mail_id").references(() => mail.id, { onDelete: "set null" }),
    /** The reply, once this row is claimed. */
    replyMailId: text("reply_mail_id").references(() => mail.id, {
      onDelete: "set null",
    }),
    settingRevision: integer("setting_revision").notNull(),
    state: text("state", {
      enum: ["pending", "replying", "sent", "skipped"],
    }).notNull(),
    reason: text("reason"),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [
    uniqueIndex("mail_auto_reply_sender").on(t.mailboxId, t.senderKey),
    // Deleting a message clears both references; each needs its own index.
    index("mail_auto_reply_mail").on(t.mailId),
    index("mail_auto_reply_reply").on(t.replyMailId),
    // The workspace's replies in the last day, counted inside the claim.
    index("mail_auto_reply_org_created").on(t.organizationId, t.createdAt),
  ],
);
