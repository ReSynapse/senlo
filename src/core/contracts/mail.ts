import { IcsError, parseRecurrenceRule, serializeRecurrenceRule } from "../icalendar/index.ts";
import { z } from "zod";
import { MAIL_HTML_DOCUMENT_CODE_UNITS } from "../mail-html-policy.ts";
import { COMPOSED_FORMAT_FIELD } from "../mail-compose.ts";
import { defineEndpoint } from "../api/endpoint.ts";
import { sendAttemptSchema } from "./mail-send-types.ts";
import { signatureLogoUrl } from "./mailbox-settings.ts";
import { MAX_RECIPIENT_LIST_LENGTH, parseMailRecipients } from "../mail-recipients.ts";
import { CATALOG_KEYS } from "../category-catalog.ts";
import { mailUnsubscribeSchema } from "../mail-unsubscribe.ts";
import { eventGuest, eventMeeting } from "./calendar-guests.ts";
import {
  MAX_EVENT_REMINDERS,
  isReminderOffset,
  normalizeReminders,
} from "../calendar-reminders.ts";

/** The folders mail lives in: it stays in Inbox or goes to Trash (ADR 0250). */
export const folderSchema = z.enum(["inbox", "sent", "drafts", "trash", "spam"]);
/**
 * Folders import sources and saved import evidence may name. `archive` is the
 * retired folder (ADR 0250): plans keep it as source evidence, and import
 * publication lands such mail in its original folder, marked read.
 */
export const sourceFolderSchema = z.enum([...folderSchema.options, "archive"]);
export type SourceFolder = z.infer<typeof sourceFolderSchema>;
/**
 * A stored row's folder. Migration 0096 emptied Archive; a straggler reads as
 * Inbox. A preprocess, unlike a transform, still has a JSON Schema for tools.
 */
const storedFolderSchema = z.preprocess(
  (folder) => (folder === "archive" ? "inbox" : folder),
  folderSchema,
);
export const spamVerdictSchema = z.enum(["unknown", "spam", "not_spam"]);
export const spamSourceSchema = z.enum([
  "none",
  "manual",
  "proton_import",
  "archive_import",
  "trusted_provider",
  "automatic",
]);
export const categoryInput = z.object({
  name: z.string().trim().min(1).max(40),
  description: z
    .string()
    .trim()
    .max(500)
    .default("")
    .describe("What belongs in this category; classification uses it."),
  color: z.enum(["sage", "blue", "amber", "rose", "violet"]).default("sage"),
});
export const categorySchema = categoryInput.extend({ id: z.string() });
/** How the reader shows a category's mail (docs/senlo.md, "Reading HTML mail"). */
export const categoryView = z
  .enum(["chat", "page"])
  .describe("chat: conversation bubbles. page: the sender's own design at full width.");
/** The app's category settings; agents and exports keep the plain category shape. */
export const categorySettingsInput = categoryInput.extend({
  view: categoryView.optional(),
});
// Defaults so a client survives a Worker that predates each setting.
export const categorySettingsSchema = categorySchema.extend({
  view: categoryView.default("chat"),
});
export const mailboxSchema = z.object({ id: z.string(), address: z.email(), name: z.string() });
/** The mailbox list also carries each signature for the composer (ADR 0231).
 * Exports, routing and agent tools keep the plain mailbox. */
export const listedMailboxSchema = mailboxSchema.extend({
  signature: z.string().default(""),
  signatureLogoUrl: signatureLogoUrl.nullable().optional(),
});
export const mailSchema = z.object({
  id: z.string(),
  mailboxId: z.string(),
  from: z.string(),
  to: z.string(),
  envelopeTo: z.string().nullable().optional(),
  cc: z.string().optional(),
  bcc: z.string().optional(),
  headerTo: z.array(z.string()).optional(),
  replyTo: z.array(z.string()).optional(),
  rfcMessageId: z.string().nullable().optional(),
  inReplyTo: z.array(z.string()).optional(),
  references: z.array(z.string()).optional(),
  providerMessageId: z.string().nullable().optional(),
  headersKnown: z.boolean().optional(),
  senderName: z.string(),
  subject: z.string(),
  text: z.string(),
  signatureLogoUrl: signatureLogoUrl.nullable().optional(),
  folder: storedFolderSchema,
  originFolder: z.enum(["inbox", "sent", "drafts"]).default("inbox"),
  spamVerdict: spamVerdictSchema.default("unknown"),
  spamSource: spamSourceSchema.default("none"),
  spamRevision: z.number().int().min(0).default(0),
  spamClassifiedAt: z.iso.datetime().nullable().default(null),
  unread: z.boolean(),
  starred: z.boolean(),
  categoryId: z.string().nullable(),
  confidence: z.number().nullable(),
  classificationModel: z.string().nullable(),
  /** The model's unsure pick, offered in the reader; null once a category is set (ADR 0219). */
  suggestedCategoryId: z.string().nullable().optional(),
  /** The filter that acted on this message when it arrived (ADR 0233). */
  filterId: z.string().nullable().optional(),
  receivedAt: z.iso.datetime(),
  replyToId: z.string().nullable(),
  isDemo: z.boolean(),
  /** List rows read with `body=preview`: `text` is only the body's start; read the message for all of it. */
  preview: z.boolean().optional(),
  hasOriginal: z.boolean().optional(),
  contentTruncated: z.boolean().optional(),
  deliveryState: z.string(),
  sendRevision: z.number().int().min(0).default(0),
  activeSendAttemptId: z.string().nullable().optional(),
  /** When lists order the message: arrival, or the wake time of a snooze
   * that ended before snooze was retired (ADR 0250). */
  listedAt: z.iso.datetime().nullable().optional(),
  /** Epoch ms a held send goes out; set while `deliveryState` is `scheduled`. */
  scheduledSendAt: z.number().int().nullable().optional(),
  /** Why a held send came back to Drafts instead of sending. */
  scheduledSendError: z.string().nullable().optional(),
  /** What the sender's List-Unsubscribe offers; null when nothing usable (a
   * stored value that no longer checks out reads as null). */
  unsubscribe: mailUnsubscribeSchema.nullable().optional().catch(null),
});
/** An RFC 3339 instant with `Z` or a UTC offset, normalized to UTC `Z` so stored
 * timestamps compare as strings. Agents send local offsets such as `+01:00`. */
export const isoInstant = z.iso
  .datetime({ offset: true })
  .transform((value) => new Date(value).toISOString());
const eventInstant = isoInstant;
/** Reminder offsets in minutes before the start (ADR 0239). */
export const eventReminders = z
  .array(z.number().int().refine(isReminderOffset, "Choose one of the offered reminder times."))
  .max(MAX_EVENT_REMINDERS)
  .transform((values) => normalizeReminders(values));
/** An RFC 5545 RRULE, normalised to the form senlo writes (ADR 0236). */
export const eventRecurrence = z
  .string()
  .trim()
  .min(1)
  .max(500)
  .transform((value, context) => {
    try {
      return serializeRecurrenceRule(parseRecurrenceRule(value));
    } catch (error) {
      context.addIssue({
        code: "custom",
        message:
          error instanceof IcsError && error.code === "unsupported_rule"
            ? "This repeat rule is not supported. Repeat daily, weekly, monthly or yearly."
            : "Choose a valid repeat rule.",
      });
      return z.NEVER;
    }
  });
/** Which occurrences of a repeating event a change applies to. */
export const eventScope = z.enum(["this", "following", "all"]);
export const eventInput = z
  .object({
    title: z.string().trim().min(1).max(200),
    start: eventInstant.describe(
      "ISO 8601 instant with Z or an offset, for example 2026-11-03T09:00:00Z or 2026-11-03T10:00:00+01:00.",
    ),
    end: eventInstant.describe("ISO 8601 instant after start."),
    timezone: z
      .string()
      .trim()
      .min(1)
      .max(100)
      .refine((value) => {
        try {
          new Intl.DateTimeFormat("en", { timeZone: value });
          return true;
        } catch {
          return false;
        }
      }, "Choose a valid timezone.")
      .describe("IANA timezone for display, for example Europe/Brussels."),
    location: z.string().trim().max(500).default(""),
    attendees: z.string().trim().max(2000).default("").describe("Free text; nobody is invited."),
    sourceMailId: z
      .string()
      .nullable()
      .default(null)
      .describe("Message id this event comes from, or null."),
    reminders: eventReminders
      .optional()
      .describe(
        "Minutes before the start to remind the workspace's people (0, 5, 10, 30, 60 or 1440). Omit for none when creating, or to keep the current reminders when editing.",
      ),
    // Optional without a default: a request without it keeps its exact saved form.
    calendarId: z
      .string()
      .min(1)
      .max(64)
      .nullable()
      .optional()
      .describe(
        'Calendar id from list_calendars. Omit, null or "default" for the workspace\'s default calendar when creating; omit to keep the current calendar when editing.',
      ),
    recurrence: eventRecurrence
      .nullable()
      .optional()
      .describe(
        "RFC 5545 RRULE that repeats the event, for example FREQ=WEEKLY;BYDAY=MO,WE or FREQ=MONTHLY;COUNT=6. Omit or null for a single event.",
      ),
  })
  .refine((v) => v.end > v.start, { message: "End must be after start.", path: ["end"] });
export const eventEditInput = eventInput.safeExtend({
  revision: z.number().int().min(0).describe("The event's current revision from reading it."),
  sourceMailId: z
    .string()
    .min(1)
    .max(64)
    .nullable()
    .describe("Keep the current value to retain the email link; null removes it."),
  scope: eventScope
    .optional()
    .describe(
      "For one occurrence of a repeating event: this (default) changes only it, following changes it and later ones, all changes the whole series.",
    ),
});
export const eventSchema = z.object({
  revision: z.number().int().min(0).default(0),
  id: z.string(),
  title: z.string(),
  start: z.iso.datetime(),
  end: z.iso.datetime(),
  timezone: z.string(),
  location: z.string(),
  attendees: z.string(),
  sourceMailId: z.string().nullable(),
  isDemo: z.boolean(),
  /** Reminder offsets in minutes before the start; the server always sends it. */
  reminders: z.array(z.number().int().min(0)).optional(),
  // The three series fields are optional so events saved by older clients still read.
  /** The RRULE of the series this event belongs to, or null for a single event. */
  recurrence: z.string().nullable().optional(),
  /** The repeating event this is an occurrence of, or was edited out of. */
  seriesId: z.string().nullable().optional(),
  /** Which occurrence of the series this is: its scheduled start in basic format. */
  occurrence: z.string().nullable().optional(),
  /** The calendar it belongs to; `default` (or nothing) is the workspace's built-in calendar. */
  calendarId: z.string().nullable().optional(),
  /** Invited people with their answers, and the meeting state when there is one. */
  guests: z.array(eventGuest).optional(),
  meeting: eventMeeting.nullable().optional(),
});
const draftRecipientList = z
  .string()
  .max(MAX_RECIPIENT_LIST_LENGTH)
  .refine((value) => !/[\r\n]/.test(value), "Recipient lists cannot contain line breaks.")
  .default("");
export const draftInput = z.object({
  mailboxId: z.string().min(1).max(64).describe("Sending mailbox id from the mailbox list."),
  to: draftRecipientList.describe("Comma-separated addresses, optionally as Name <address>."),
  cc: draftRecipientList.describe("Comma-separated addresses, optionally as Name <address>."),
  bcc: draftRecipientList.describe("Comma-separated addresses, optionally as Name <address>."),
  subject: z
    .string()
    .trim()
    .max(998)
    .refine((v) => !/[\r\n]/.test(v))
    .default(""),
  text: z.string().max(100000).default("").describe(COMPOSED_FORMAT_FIELD),
  signatureLogoUrl: signatureLogoUrl.nullable().optional(),
  replyToId: z
    .string()
    .min(1)
    .max(64)
    .nullable()
    .default(null)
    .describe("Message id this draft replies to, or null for a new conversation."),
});
/** The exact editable content a person last read; file-only revisions are separate. */
export const draftSnapshotSchema = z.object({
  mailboxId: z.string().max(64),
  to: z.string().max(MAX_RECIPIENT_LIST_LENGTH),
  cc: z.string().max(MAX_RECIPIENT_LIST_LENGTH),
  bcc: z.string().max(MAX_RECIPIENT_LIST_LENGTH),
  subject: z.string().max(998),
  text: z.string().max(100000),
  signatureLogoUrl: signatureLogoUrl.optional(),
  replyToId: z.string().max(64).nullable(),
});
export type DraftSnapshot = z.infer<typeof draftSnapshotSchema>;
export function draftSnapshot(message: Pick<Mail, keyof DraftSnapshot>): DraftSnapshot {
  return {
    mailboxId: message.mailboxId,
    to: message.to,
    cc: message.cc ?? "",
    bcc: message.bcc ?? "",
    subject: message.subject,
    text: message.text,
    ...(message.signatureLogoUrl ? { signatureLogoUrl: message.signatureLogoUrl } : {}),
    replyToId: message.replyToId,
  };
}
export const draftEditInput = draftInput.extend({ expected: draftSnapshotSchema });
export const draftCreationRequestId = z.uuid().transform((value) => value.toLowerCase());
export const draftCreateInput = draftInput.extend({ requestId: draftCreationRequestId });
export const draftCreationSchema = z.discriminatedUnion("state", [
  z.object({
    requestId: draftCreationRequestId,
    state: z.literal("created"),
    mailId: z.uuid(),
    createdAt: z.number().int().nonnegative(),
  }),
  z.object({
    requestId: draftCreationRequestId,
    state: z.literal("cancelled"),
    mailId: z.null(),
    createdAt: z.number().int().nonnegative(),
  }),
]);
export const draftCreationResult = z.object({
  creation: draftCreationSchema,
  message: mailSchema.nullable(),
});
export const sendableDraftInput = draftInput
  .extend({
    subject: z
      .string()
      .trim()
      .min(1)
      .max(998)
      .refine((v) => !/[\r\n]/.test(v)),
    text: z.string().trim().min(1).max(100000),
  })
  .superRefine((input, ctx) => {
    try {
      parseMailRecipients(input, { requireTo: false });
    } catch (error) {
      ctx.addIssue({
        code: "custom",
        path: ["to"],
        message: error instanceof Error ? error.message : "Review the recipients before sending.",
      });
    }
  });
export const mailPatch = z.object({
  folder: folderSchema.optional(),
  unread: z.boolean().optional(),
  starred: z.boolean().optional(),
  categoryId: z.string().min(1).max(64).nullable().optional(),
});
const params = z.object({ id: z.string().min(1).max(64) });
export const mailQuery = z.object({
  folder: folderSchema.optional(),
  q: z.string().max(200).optional(),
  /** Search operators (src/core/mail-search.ts): literal, case-insensitive substrings. */
  from: z.string().min(1).max(200).optional(),
  to: z.string().min(1).max(200).optional(),
  subject: z.string().min(1).max(200).optional(),
  hasAttachment: z.enum(["true"]).optional(),
  categoryId: z.string().min(1).max(64).optional(),
  mailboxId: z.string().min(1).max(64).optional(),
  starred: z.enum(["true", "false"]).optional(),
  unread: z.enum(["true", "false"]).optional(),
  /** Drafts held for a later send; Drafts itself hides them. */
  scheduled: z.enum(["true"]).optional(),
  after: isoInstant.optional(),
  before: isoInstant.optional(),
  cursor: z.string().min(1).max(64).optional(),
});
export const mailPage = z.object({
  messages: z.array(mailSchema),
  nextCursor: z.string().nullable(),
});
/** Characters of body a `body=preview` list row carries. */
export const MAIL_LIST_PREVIEW_CHARS = 400;
export const listMail = defineEndpoint({
  method: "GET",
  path: "/api/mail",
  // `preview` returns the start of each body (and `preview: true` when it is
  // longer); clients that omit it, such as older tabs, get whole bodies.
  query: mailQuery.extend({ body: z.enum(["preview"]).optional() }),
  response: mailPage,
});
export const getMail = defineEndpoint({
  method: "GET",
  path: "/api/mail/:id",
  params,
  response: z.object({ message: mailSchema }),
});
/** The message's own HTML as an inert, sandboxed page for the reader frame. */
export const mailHtmlDocument = defineEndpoint({
  method: "GET",
  path: "/api/mail/:id/html",
  params,
  /** Images show by default on safe mail (authenticated sender, not spam);
   * `show` loads any message's HTTPS images after the reader asked for them. */
  query: z.object({ images: z.enum(["show"]).optional() }),
  response: z.string().max(MAIL_HTML_DOCUMENT_CODE_UNITS),
  responseEncoding: "document",
});
export const updateMail = defineEndpoint({
  method: "PATCH",
  path: "/api/mail/:id",
  params,
  body: mailPatch,
  response: z.object({ message: mailSchema }),
});
/** Messages per bulk call: one list page. Larger selections go in several calls. */
export const BULK_MAIL_LIMIT = 50;
/** What a bulk change can alter; the client merges it into the rows it holds. */
export const bulkMailState = mailSchema.pick({
  id: true,
  folder: true,
  unread: true,
  starred: true,
  categoryId: true,
  confidence: true,
  classificationModel: true,
  suggestedCategoryId: true,
  sendRevision: true,
  listedAt: true,
});
export type BulkMailState = z.infer<typeof bulkMailState>;
/**
 * One change applied to many messages. Each message is checked as if patched
 * alone; ones that cannot change (spam, sending, gone) are skipped, not fatal.
 */
export const bulkUpdateMail = defineEndpoint({
  method: "POST",
  path: "/api/mail/bulk",
  body: z.object({
    ids: z.array(z.string().min(1).max(64)).min(1).max(BULK_MAIL_LIMIT),
    patch: mailPatch.refine((p) => Object.keys(p).length > 0, "Choose a change."),
  }),
  response: z.object({
    messages: z.array(bulkMailState),
    skipped: z.array(z.object({ id: z.string(), reason: z.string() })),
  }),
});
export const restoreMail = defineEndpoint({
  method: "POST",
  path: "/api/mail/:id/restore",
  params,
  body: z.object({}),
  response: z.object({ message: mailSchema }),
});
/** Permanent deletion is limited to Trash and is never offered to agents. */
export const deleteMailForever = defineEndpoint({
  method: "DELETE",
  path: "/api/mail/:id",
  params,
  response: z
    .object({
      deleted: z.boolean(),
      // A definite cleanup page, never an unknown deletion result.
      more: z.boolean().default(false),
    })
    .refine(
      (result) => result.deleted !== result.more,
      "Deletion must finish or report cleanup progress.",
    ),
});
const emptyFolderBody = z.object({
  workspaceId: z.string().min(1).max(64),
});
const emptyFolderResult = z.object({
  deleted: z.number().int().min(0),
  // Messages kept because delivery, forwarding or a reply draft still needs them.
  kept: z.number().int().min(0),
  more: z.boolean(),
});
export const emptyTrash = defineEndpoint({
  method: "POST",
  path: "/api/mail/trash/empty",
  body: emptyFolderBody,
  response: emptyFolderResult,
});
/** Empty spam: the same bounded, guarded pages as Empty trash, for Spam. */
export const emptySpam = defineEndpoint({
  method: "POST",
  path: "/api/mail/spam/empty",
  body: emptyFolderBody,
  response: emptyFolderResult,
});
/** RFC 8058 one-click unsubscribe, sent by the server for the reader. */
export const unsubscribeMail = defineEndpoint({
  method: "POST",
  path: "/api/mail/:id/unsubscribe",
  params,
  body: z.object({}),
  response: z.object({ unsubscribed: z.literal(true) }),
});
/** Stored mail content for the active workspace against its quota (ADR 0142). */
export const workspaceStorage = defineEndpoint({
  method: "GET",
  path: "/api/storage",
  response: z.object({
    usedBytes: z.number().int().min(0),
    quotaBytes: z.number().int().positive(),
  }),
});
export const createDraft = defineEndpoint({
  method: "POST",
  path: "/api/mail/drafts",
  body: draftCreateInput,
  response: z.object({ message: mailSchema, replayed: z.boolean() }),
  status: 201,
});
export const getDraftCreation = defineEndpoint({
  method: "GET",
  path: "/api/mail/draft-creations/:requestId",
  params: z.object({ requestId: draftCreationRequestId }),
  response: draftCreationResult,
});
export const putDraftCreation = defineEndpoint({
  method: "PUT",
  path: "/api/mail/draft-creations/:requestId",
  params: z.object({ requestId: draftCreationRequestId }),
  body: draftInput,
  response: createDraft.response,
  status: 201,
});
export const cancelDraftCreation = defineEndpoint({
  method: "POST",
  path: "/api/mail/draft-creations/:requestId/cancel",
  params: z.object({ requestId: draftCreationRequestId }),
  body: z.object({}),
  response: draftCreationResult,
});
export const editDraft = defineEndpoint({
  method: "PUT",
  path: "/api/mail/drafts/:id",
  params,
  body: draftEditInput,
  response: z.object({ message: mailSchema }),
});
export const sendDraft = defineEndpoint({
  method: "POST",
  path: "/api/mail/:id/send",
  params,
  body: z.object({ intentId: z.uuid(), revision: z.number().int().min(0) }),
  response: z.object({ message: mailSchema, attempt: sendAttemptSchema }),
});
/** The furthest ahead a send can be scheduled. */
export const LATER_MAX_MS = 366 * 24 * 60 * 60 * 1000;
const later = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
/** Holds a saved draft and sends it at `sendAt` (epoch ms). Undo send uses a
 * few seconds; the same intent id becomes the send attempt (ADR 0218). */
export const scheduleDraft = defineEndpoint({
  method: "POST",
  path: "/api/mail/:id/schedule",
  params,
  body: z.object({ intentId: z.uuid(), revision: z.number().int().min(0), sendAt: later }),
  response: z.object({ message: mailSchema }),
});
/** Returns a held send to Drafts; refused once the send has started. */
export const cancelScheduledSend = defineEndpoint({
  method: "POST",
  path: "/api/mail/:id/schedule/cancel",
  params,
  body: z.object({}),
  response: z.object({ message: mailSchema }),
});
/** Sends a held draft now instead of at its scheduled time. */
export const sendScheduledNow = defineEndpoint({
  method: "POST",
  path: "/api/mail/:id/schedule/send-now",
  params,
  body: z.object({}),
  response: z.object({ message: mailSchema }),
});
export const classifyMail = defineEndpoint({
  method: "POST",
  path: "/api/mail/:id/classify",
  params,
  body: z.object({ model: z.enum(["clef", "clef-flash"]).default("clef-flash") }),
  response: z.object({ message: mailSchema }),
});
export const listCategories = defineEndpoint({
  method: "GET",
  path: "/api/categories",
  response: z.object({ categories: z.array(categorySettingsSchema) }),
});
export const createCategory = defineEndpoint({
  method: "POST",
  path: "/api/categories",
  body: categorySettingsInput,
  response: z.object({ category: categorySettingsSchema }),
  status: 201,
});
export const updateCategory = defineEndpoint({
  method: "PUT",
  path: "/api/categories/:id",
  params,
  body: categorySettingsInput,
  response: z.object({ category: categorySettingsSchema }),
});
export const deleteCategory = defineEndpoint({
  method: "DELETE",
  path: "/api/categories/:id",
  params,
  response: z.object({ deleted: z.literal(true) }),
});
/** A catalog category the workspace lacks that several uncategorised messages fit (ADR 0219). */
export const categorySuggestionSchema = z.object({
  key: z.enum(CATALOG_KEYS),
  name: z.string(),
  description: z.string(),
  color: categoryInput.shape.color,
  view: categoryView,
  count: z.number().int().min(1),
});
const suggestionParams = z.object({ key: z.enum(CATALOG_KEYS) });
export const listCategorySuggestions = defineEndpoint({
  method: "GET",
  path: "/api/category-suggestions",
  response: z.object({ suggestions: z.array(categorySuggestionSchema) }),
});
/** Adds the catalog category and files the messages that suggested it there. */
export const acceptCategorySuggestion = defineEndpoint({
  method: "POST",
  path: "/api/category-suggestions/:key",
  params: suggestionParams,
  body: z.object({}),
  response: z.object({
    category: categorySettingsSchema,
    assigned: z.number().int().min(0),
  }),
  status: 201,
});
/** Forgets the suggestion; it returns only if new mail points at it again. */
export const dismissCategorySuggestion = defineEndpoint({
  method: "DELETE",
  path: "/api/category-suggestions/:key",
  params: suggestionParams,
  response: z.object({ dismissed: z.literal(true) }),
});
/** Shown before Send and returned by the send claim while the operator pauses sending. */
/** WebSocket for live mail signals (ADR 0216); messages carry no mail content. */
export const mailLivePath = "/api/mail/live";
export const mailLiveSignal = z.object({ type: z.literal("mail.changed") });
export const SENDING_STOPPED_MESSAGE =
  "Sending is paused for this workspace. Drafts are kept. Contact support to resume.";
export const listMailboxes = defineEndpoint({
  method: "GET",
  path: "/api/mailboxes",
  response: z.object({
    mailboxes: z.array(listedMailboxSchema),
    inboxUnread: z
      .number()
      .int()
      .nonnegative()
      .optional()
      .describe("Unread messages in the workspace inbox."),
    classificationAvailable: z.boolean(),
    deliveryMode: z.enum(["local", "cloudflare", "unconfigured"]),
    /** The operator paused sending for this workspace (ADR 0154). */
    sendingStopped: z.boolean().optional(),
  }),
});
export const eventQuery = z
  .object({
    start: eventInstant.optional().describe("Events ending after this ISO 8601 instant."),
    end: eventInstant.optional().describe("Events starting before this ISO 8601 instant."),
    sourceMailId: z.string().min(1).max(64).optional().describe("Events linked to this message."),
    q: z.string().trim().max(200).optional().describe("Text in title, location or attendees."),
    calendarId: z
      .string()
      .min(1)
      .max(64)
      .optional()
      .describe('Only events of this calendar; "default" is the workspace\'s default calendar.'),
    cursor: z
      .string()
      .min(1)
      .max(64)
      .optional()
      .describe("nextCursor from the previous page; keep the other filters identical."),
  })
  .refine((v) => !v.start || !v.end || v.end > v.start, {
    message: "End must be after start.",
    path: ["end"],
  });
export const eventPage = z.object({
  events: z.array(eventSchema),
  nextCursor: z.string().nullable(),
});
export const listEvents = defineEndpoint({
  method: "GET",
  path: "/api/events",
  query: eventQuery,
  response: eventPage,
});
export const getEvent = defineEndpoint({
  method: "GET",
  path: "/api/events/:id",
  params,
  response: z.object({ event: eventSchema }),
});
export const updateEvent = defineEndpoint({
  method: "PUT",
  path: "/api/events/:id",
  params,
  body: eventEditInput,
  response: z.object({ event: eventSchema }),
});
export const createEvent = defineEndpoint({
  method: "POST",
  path: "/api/events",
  body: eventInput,
  response: z.object({ event: eventSchema }),
  status: 201,
});
export const deleteEvent = defineEndpoint({
  method: "DELETE",
  path: "/api/events/:id",
  params,
  query: z.object({ scope: eventScope.optional() }),
  response: z.object({ deleted: z.literal(true) }),
});
export const loadDemo = defineEndpoint({
  method: "POST",
  path: "/api/demo",
  body: z.object({}),
  response: z.object({ loaded: z.literal(true) }),
});
export type Mail = z.infer<typeof mailSchema>;
export type Category = z.infer<typeof categorySettingsSchema>;
export type CategoryView = z.infer<typeof categoryView>;
export type CategorySuggestion = z.infer<typeof categorySuggestionSchema>;
export type Mailbox = z.infer<typeof mailboxSchema>;
export type ListedMailbox = z.infer<typeof listedMailboxSchema>;
export type CalendarEvent = z.infer<typeof eventSchema>;
