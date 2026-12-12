import { z } from "zod";
import { defineEndpoint } from "../api/endpoint.ts";

/** Rows per collection. A larger collection is cut at this size and named in
 * `truncated`, so the document stays bounded (ADR 0174). */
export const DATA_EXPORT_LIMIT = 5_000;
export const DATA_EXPORT_FORMAT = "senlo-data-export-v1";

const time = z.iso.datetime().nullable();
const rows = <T extends z.ZodType>(item: T) => z.array(item).max(DATA_EXPORT_LIMIT);

/** The response is the allowlist: tokens, secrets, hashes and ciphertexts never
 * appear here. Workspace content is limited to what the member can already read
 * in the app; other members' sessions and personal Drive items are excluded.
 * Mail itself is exported from Mail transfer. */
export const dataExportSchema = z.object({
  format: z.literal(DATA_EXPORT_FORMAT),
  exportedAt: z.iso.datetime(),
  account: z.object({
    id: z.string(),
    name: z.string(),
    email: z.string(),
    emailVerified: z.boolean(),
    createdAt: time,
    signInMethods: z.array(z.string()).max(20),
    twoFactorEnabled: z.boolean(),
    /** Passkeys and security keys: the name the person gave each, never key material. */
    passkeys: rows(z.object({ name: z.string(), createdAt: time, lastUsedAt: time })),
    termsAccepted: rows(z.object({ version: z.string(), acceptedAt: time })),
  }),
  sessions: rows(
    z.object({
      current: z.boolean(),
      createdAt: time,
      updatedAt: time,
      expiresAt: time,
      ipAddress: z.string().nullable(),
      userAgent: z.string().nullable(),
    }),
  ),
  workspaces: rows(
    z.object({
      id: z.string(),
      name: z.string(),
      role: z.string(),
      joinedAt: time,
      active: z.boolean(),
    }),
  ),
  agentAccess: rows(
    z.object({
      client: z.string().nullable(),
      scopes: z.string(),
      grantedAt: time,
      updatedAt: time,
    }),
  ),
  /** Browsers with new-mail notifications on (ADR 0223): the push service's host
   * and dates only. The subscription address and keys never leave the server. */
  notificationDevices: rows(
    z.object({ service: z.string(), createdAt: time, lastDeliveredAt: time }),
  ),
  /** The active workspace's non-mail content; null without one. */
  workspace: z
    .object({
      id: z.string(),
      name: z.string(),
      mailboxes: rows(
        z.object({
          address: z.string(),
          name: z.string(),
          yours: z.boolean(),
          /** Signature and automatic reply text saved for the address (ADRs 0231, 0232). */
          signature: z.string(),
          signatureLogoUrl: z.string().nullable().optional(),
          autoReply: z.object({
            enabled: z.boolean(),
            subject: z.string(),
            body: z.string(),
            startsAt: z.number().nullable(),
            endsAt: z.number().nullable(),
            timezone: z.string(),
          }),
        }),
      ),
      domains: rows(z.object({ name: z.string(), state: z.string(), createdAt: z.string() })),
      categories: rows(
        z.object({ id: z.string(), name: z.string(), description: z.string(), color: z.string() }),
      ),
      calendarEvents: rows(
        z.object({
          id: z.string(),
          title: z.string(),
          start: z.string(),
          end: z.string(),
          timezone: z.string(),
          location: z.string(),
          attendees: z.string(),
          sourceMailId: z.string().nullable(),
          /** Reminder offsets in minutes before the start (ADR 0239). */
          reminders: z.array(z.number()),
          /** RRULE of a repeating event, with the occurrences removed from it. */
          recurrence: z.string().nullable(),
          removedOccurrences: z.string(),
          /** For an edited occurrence: its series and the occurrence it replaces. */
          seriesId: z.string().nullable(),
          occurrence: z.string().nullable(),
          /** Its calendar's id; null is the built-in calendar (ADR 0237). */
          calendarId: z.string().nullable(),
          /** Invited people and their answers (ADR 0240). */
          guests: z.array(
            z.object({ email: z.string(), name: z.string(), role: z.string(), status: z.string() }),
          ),
        }),
      ),
      /** Calendars beside the built-in one; `default` holds its chosen name and colour. */
      calendars: rows(z.object({ id: z.string(), name: z.string(), color: z.string() })),
      tasks: rows(
        z.object({
          id: z.string(),
          title: z.string().nullable(),
          dueDate: z.string().nullable(),
          state: z.string(),
          sourceMailId: z.string().nullable(),
          createdAt: time,
          updatedAt: time,
        }),
      ),
      /** Owner/admin-only settings; null for other members. */
      forwardingDestinations: rows(
        z.object({ address: z.string(), state: z.string(), verifiedAt: time, createdAt: time }),
      ).nullable(),
      forwardingRules: rows(
        z.object({
          name: z.string(),
          enabled: z.boolean(),
          conditions: z.string().nullable(),
          categoryId: z.string().nullable(),
          invoiceCondition: z.string().nullable(),
          createdAt: time,
        }),
      ).nullable(),
      /** Filters that act on new mail (ADR 0233); `conditions` is the saved JSON. */
      mailFilters: rows(
        z.object({
          name: z.string(),
          enabled: z.boolean(),
          mailboxId: z.string().nullable(),
          conditions: z.string().nullable(),
          categoryId: z.string().nullable(),
          star: z.boolean(),
          markRead: z.boolean(),
          trash: z.boolean(),
          endpointUrl: z.string().nullable(),
          createdAt: time,
        }),
      ),
      driveItems: rows(
        z.object({
          id: z.string(),
          parentId: z.string().nullable(),
          space: z.enum(["personal", "shared"]),
          kind: z.string(),
          name: z.string(),
          type: z.string().nullable(),
          size: z.number().int().nullable(),
          createdAt: time,
          updatedAt: time,
          trashedAt: time,
        }),
      ),
      connections: z.object({
        notion: z
          .object({ workspaceName: z.string().nullable(), state: z.string(), connectedAt: time })
          .nullable(),
      }),
      layoutPreferences: z.string().nullable(),
      /** The workspace's "AI for mail" switch (ADR 0176). */
      mailAi: z.boolean(),
      /** This person's calendar reminder choices; null while they use the defaults. */
      calendarReminders: z
        .object({
          inApp: z.boolean(),
          email: z.boolean(),
          defaultReminders: z.array(z.number()),
        })
        .nullable(),
    })
    .nullable(),
  /** Collections cut at DATA_EXPORT_LIMIT rows. */
  truncated: z.array(z.string()).max(30),
});
export type DataExport = z.output<typeof dataExportSchema>;

export const getDataExport = defineEndpoint({
  method: "GET",
  path: "/api/account/data-export",
  response: dataExportSchema,
});
