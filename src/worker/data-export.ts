import { endpointHost } from "../core/automation-endpoint.ts";
import type { Context } from "hono";
import type { AppEnv } from "./env.ts";
import { AccountProtectionError } from "./account-security-error.ts";
import { SECURITY_NOW_SQL } from "./account-security-clock.ts";
import { parseReminders, remindersJson } from "./calendar-reminders.ts";
import { guestsJson, parseGuests } from "./calendar-guests.ts";
import {
  DATA_EXPORT_FORMAT,
  DATA_EXPORT_LIMIT,
  type DataExport,
} from "../core/contracts/data-export.ts";

type Ctx = Context<AppEnv>;
type Row = Record<string, unknown>;

const LIMIT = DATA_EXPORT_LIMIT + 1;
const REFRESH = "Refresh before downloading your data.";

/** Stored times are epoch milliseconds or ISO text; anything else is null. */
function iso(value: unknown) {
  if (typeof value === "number" && Number.isFinite(value)) return new Date(value).toISOString();
  if (typeof value === "string" && value && !Number.isNaN(Date.parse(value)))
    return new Date(value).toISOString();
  return null;
}
const text = (value: unknown) => (typeof value === "string" ? value : null);
const flag = (value: unknown) => value === 1 || value === true;
/** Only the push service's host: the full subscription address is a capability. */
function pushService(endpoint: unknown) {
  try {
    return new URL(String(endpoint)).hostname;
  } catch {
    return "";
  }
}

/**
 * Everything about the signed-in person that Mail transfer does not export
 * (ADR 0174). Account rows are read by `user_id`; workspace rows only for the
 * active organization the session is still a member of. Selected columns are
 * the allowlist; the contract schema strips anything else.
 */
export async function buildDataExport(c: Ctx): Promise<DataExport> {
  const db = c.var.accountSecurityDB,
    session = c.var.session!,
    userId = session.user.id,
    sessionId = session.session.id;
  const activeId = session.session.activeOrganizationId ?? null;
  const member = activeId
    ? await db
        .prepare(
          "SELECT o.id,o.name,m.role FROM member m JOIN organization o ON o.id=m.organization_id WHERE m.organization_id=? AND m.user_id=?",
        )
        .bind(activeId, userId)
        .first<{ id: string; name: string; role: string }>()
    : null;
  // Forwarding settings are owner/admin-only in the app.
  const admin = Boolean(
    member?.role.split(",").some((part) => part.trim() === "owner" || part.trim() === "admin"),
  );
  const truncated: string[] = [];
  const cut = <T>(name: string, list: T[]) => {
    if (list.length <= DATA_EXPORT_LIMIT) return list;
    truncated.push(name);
    return list.slice(0, DATA_EXPORT_LIMIT);
  };

  const account = [
    db.prepare("SELECT id,name,email,email_verified,created_at FROM user WHERE id=?").bind(userId),
    db.prepare("SELECT DISTINCT provider_id FROM account WHERE user_id=? LIMIT 20").bind(userId),
    db
      .prepare("SELECT secret IS NOT NULL AS enabled FROM account_factor WHERE user_id=?")
      .bind(userId),
    db
      .prepare(
        "SELECT version,accepted_at FROM terms_acceptance WHERE user_id=? ORDER BY accepted_at LIMIT ?",
      )
      .bind(userId, LIMIT),
    db
      .prepare(
        "SELECT id,created_at,updated_at,expires_at,ip_address,user_agent FROM session WHERE user_id=? ORDER BY created_at DESC LIMIT ?",
      )
      .bind(userId, LIMIT),
    db
      .prepare(
        "SELECT o.id,o.name,m.role,m.created_at FROM member m JOIN organization o ON o.id=m.organization_id WHERE m.user_id=? ORDER BY m.created_at LIMIT ?",
      )
      .bind(userId, LIMIT),
    db
      .prepare(
        "SELECT oc.name AS client,c.scopes,c.created_at,c.updated_at FROM oauth_consent c LEFT JOIN oauth_client oc ON oc.client_id=c.client_id WHERE c.user_id=? ORDER BY c.created_at LIMIT ?",
      )
      .bind(userId, LIMIT),
    db
      .prepare(
        "SELECT endpoint,created_at,last_success_at FROM push_subscription WHERE user_id=? ORDER BY created_at,id LIMIT ?",
      )
      .bind(userId, LIMIT),
    db
      .prepare(
        "SELECT name,created_at,last_used_at FROM account_passkey WHERE user_id=? ORDER BY created_at LIMIT ?",
      )
      .bind(userId, LIMIT),
  ];
  const org = member?.id ?? "";
  const workspace = member
    ? [
        db
          .prepare(
            "SELECT address,name,user_id,signature,signature_logo_url,auto_reply_enabled,auto_reply_subject,auto_reply_body,auto_reply_starts_at,auto_reply_ends_at,auto_reply_timezone FROM mailbox WHERE organization_id=? ORDER BY address LIMIT ?",
          )
          .bind(org, LIMIT),
        db
          .prepare(
            "SELECT name,state,created_at FROM mail_domain WHERE organization_id=? ORDER BY name LIMIT ?",
          )
          .bind(org, LIMIT),
        db
          .prepare(
            "SELECT id,name,description,color FROM mail_category WHERE organization_id=? ORDER BY name LIMIT ?",
          )
          .bind(org, LIMIT),
        db
          .prepare(
            `SELECT id,title,starts_at,ends_at,timezone,location,attendees,source_mail_id,recurrence_rule,recurrence_exdates,series_id,recurrence_id,calendar_id,${remindersJson()} AS reminders,${guestsJson()} AS guests FROM calendar_event WHERE organization_id=? AND is_demo=0 ORDER BY starts_at,id LIMIT ?`,
          )
          .bind(org, LIMIT),
        db
          .prepare(
            `SELECT t.id,json_extract(a.payload,'$.snapshot.title') AS title,
              json_extract(a.payload,'$.snapshot.dueDate') AS due_date,t.state,
              t.source_mail_id,t.created_at,coalesce(a.updated_at,t.updated_at) AS updated_at
             FROM notion_task t LEFT JOIN notion_task_attempt a
               ON a.id=t.active_attempt_id AND a.task_id=t.id AND a.organization_id=t.organization_id
             WHERE t.organization_id=? ORDER BY t.created_at,t.id LIMIT ?`,
          )
          .bind(org, LIMIT),
        db
          .prepare(
            "SELECT address,state,verified_at,created_at FROM forward_destination WHERE organization_id=? AND ?=1 ORDER BY created_at,id LIMIT ?",
          )
          .bind(org, admin ? 1 : 0, LIMIT),
        db
          .prepare(
            "SELECT name,enabled,conditions,category_id,invoice_condition,created_at FROM forward_rule WHERE organization_id=? AND ?=1 ORDER BY created_at,id LIMIT ?",
          )
          .bind(org, admin ? 1 : 0, LIMIT),
        // Every member can read the workspace's automations in the app (ADR 0233, 0251).
        db
          .prepare(
            "SELECT name,enabled,mailbox_id,conditions,category_id,star,mark_read,trash,endpoint_url,created_at FROM mail_filter WHERE organization_id=? ORDER BY position,id LIMIT ?",
          )
          .bind(org, LIMIT),
        // Calendars beside the built-in one, and its chosen name and colour (ADR 0237).
        db
          .prepare(
            "SELECT id,name,color,is_default FROM calendar WHERE organization_id=? ORDER BY position,id LIMIT ?",
          )
          .bind(org, LIMIT),
        // Personal Drive items of other members stay private to them.
        db
          .prepare(
            `SELECT i.id,i.parent_id,i.owner_user_id,i.kind,i.name,i.type,v.size,
              i.created_at,i.updated_at,i.trashed_at
             FROM drive_item i LEFT JOIN drive_version v
               ON v.id=i.current_version_id AND v.item_id=i.id AND v.organization_id=i.organization_id
             WHERE i.organization_id=? AND (i.owner_user_id IS NULL OR i.owner_user_id=?)
             ORDER BY i.created_at,i.id LIMIT ?`,
          )
          .bind(org, userId, LIMIT),
        db
          .prepare(
            "SELECT workspace_name,state,connected_at FROM notion_connection WHERE organization_id=? ORDER BY updated_at DESC LIMIT 1",
          )
          .bind(org),
        db
          .prepare(
            "SELECT preferences FROM integration_layout WHERE organization_id=? AND user_id=? LIMIT 1",
          )
          .bind(org, userId),
        db
          .prepare("SELECT mail_ai FROM workspace_ai_setting WHERE organization_id=? LIMIT 1")
          .bind(org),
        db
          .prepare(
            "SELECT in_app,by_mail,default_offsets FROM calendar_reminder_setting WHERE organization_id=? AND user_id=? LIMIT 1",
          )
          .bind(org, userId),
      ]
    : [];
  const results = (await db.batch([...account, ...workspace])).map(
    (result) => (result.results ?? []) as Row[],
  );
  const [user, methods, factor, terms, sessions, memberships, consents, devices, passkeys] =
    results;
  const profile = user?.[0];
  if (!profile) throw new AccountProtectionError("account_protection_required", REFRESH);

  let content: DataExport["workspace"] = null;
  if (member) {
    const [
      mailboxes,
      domains,
      categories,
      events,
      tasks,
      destinations,
      rules,
      filters,
      calendars,
      drive,
      notion,
      layout,
      ai,
      reminderSetting,
    ] = results.slice(account.length) as Row[][];
    content = {
      id: member.id,
      name: member.name,
      mailboxes: cut("mailboxes", mailboxes!).map((row) => ({
        address: String(row.address),
        name: String(row.name),
        yours: row.user_id === userId,
        signature: String(row.signature),
        ...(typeof row.signature_logo_url === "string"
          ? { signatureLogoUrl: row.signature_logo_url }
          : {}),
        autoReply: {
          enabled: row.auto_reply_enabled === 1,
          subject: String(row.auto_reply_subject),
          body: String(row.auto_reply_body),
          startsAt: row.auto_reply_starts_at === null ? null : Number(row.auto_reply_starts_at),
          endsAt: row.auto_reply_ends_at === null ? null : Number(row.auto_reply_ends_at),
          timezone: String(row.auto_reply_timezone),
        },
      })),
      domains: cut("domains", domains!).map((row) => ({
        name: String(row.name),
        state: String(row.state),
        createdAt: String(row.created_at ?? ""),
      })),
      categories: cut("categories", categories!).map((row) => ({
        id: String(row.id),
        name: String(row.name),
        description: String(row.description ?? ""),
        color: String(row.color),
      })),
      calendarEvents: cut("calendarEvents", events!).map((row) => ({
        id: String(row.id),
        title: String(row.title),
        start: String(row.starts_at),
        end: String(row.ends_at),
        timezone: String(row.timezone),
        location: String(row.location ?? ""),
        attendees: String(row.attendees ?? ""),
        sourceMailId: text(row.source_mail_id),
        reminders: parseReminders(row.reminders),
        recurrence: text(row.recurrence_rule),
        removedOccurrences: String(row.recurrence_exdates ?? ""),
        seriesId: text(row.series_id),
        occurrence: text(row.recurrence_id),
        calendarId: text(row.calendar_id),
        guests: parseGuests(row.guests),
      })),
      calendars: cut("calendars", calendars!).map((row) => ({
        id: flag(row.is_default) ? "default" : String(row.id),
        name: String(row.name),
        color: String(row.color),
      })),
      tasks: cut("tasks", tasks!).map((row) => ({
        id: String(row.id),
        title: text(row.title),
        dueDate: text(row.due_date),
        state: String(row.state),
        sourceMailId: text(row.source_mail_id),
        createdAt: iso(row.created_at),
        updatedAt: iso(row.updated_at),
      })),
      forwardingDestinations: !admin
        ? null
        : cut("forwardingDestinations", destinations!).map((row) => ({
            address: String(row.address),
            state: String(row.state),
            verifiedAt: iso(row.verified_at),
            createdAt: iso(row.created_at),
          })),
      forwardingRules: !admin
        ? null
        : cut("forwardingRules", rules!).map((row) => ({
            name: String(row.name),
            enabled: flag(row.enabled),
            conditions: text(row.conditions),
            categoryId: text(row.category_id),
            invoiceCondition: text(row.invoice_condition),
            createdAt: iso(row.created_at),
          })),
      mailFilters: cut("mailFilters", filters!).map((row) => ({
        name: String(row.name),
        enabled: flag(row.enabled),
        mailboxId: text(row.mailbox_id),
        conditions: text(row.conditions),
        categoryId: text(row.category_id),
        star: flag(row.star),
        markRead: flag(row.mark_read),
        trash: flag(row.trash),
        // As in the app: members see only where it calls, never the path or query.
        endpointUrl:
          row.endpoint_url && !admin
            ? `https://${endpointHost(String(row.endpoint_url))}`
            : text(row.endpoint_url),
        createdAt: iso(row.created_at),
      })),
      driveItems: cut("driveItems", drive!).map((row) => ({
        id: String(row.id),
        parentId: text(row.parent_id),
        space: row.owner_user_id ? ("personal" as const) : ("shared" as const),
        kind: String(row.kind),
        name: String(row.name),
        type: text(row.type),
        size: typeof row.size === "number" ? row.size : null,
        createdAt: iso(row.created_at),
        updatedAt: iso(row.updated_at),
        trashedAt: iso(row.trashed_at),
      })),
      connections: {
        notion: notion![0]
          ? {
              workspaceName: text(notion![0].workspace_name),
              state: String(notion![0].state),
              connectedAt: iso(notion![0].connected_at),
            }
          : null,
      },
      layoutPreferences: text(layout![0]?.preferences),
      mailAi: ai![0]?.mail_ai !== 0,
      calendarReminders: reminderSetting![0]
        ? {
            inApp: flag(reminderSetting![0].in_app),
            email: flag(reminderSetting![0].by_mail),
            defaultReminders: parseReminders(reminderSetting![0].default_offsets),
          }
        : null,
    };
  }

  const document: DataExport = {
    format: DATA_EXPORT_FORMAT,
    exportedAt: new Date().toISOString(),
    account: {
      id: String(profile.id),
      name: String(profile.name),
      email: String(profile.email),
      emailVerified: flag(profile.email_verified),
      createdAt: iso(profile.created_at),
      signInMethods: methods!.map((row) => String(row.provider_id)),
      twoFactorEnabled: flag(factor![0]?.enabled),
      passkeys: passkeys!.map((row) => ({
        name: String(row.name),
        createdAt: iso(row.created_at),
        lastUsedAt: row.last_used_at === null ? null : iso(row.last_used_at),
      })),
      termsAccepted: cut("termsAccepted", terms!).map((row) => ({
        version: String(row.version),
        acceptedAt: iso(row.accepted_at),
      })),
    },
    sessions: cut("sessions", sessions!).map((row) => ({
      current: row.id === sessionId,
      createdAt: iso(row.created_at),
      updatedAt: iso(row.updated_at),
      expiresAt: iso(row.expires_at),
      ipAddress: text(row.ip_address),
      userAgent: text(row.user_agent),
    })),
    workspaces: cut("workspaces", memberships!).map((row) => ({
      id: String(row.id),
      name: String(row.name),
      role: String(row.role),
      joinedAt: iso(row.created_at),
      active: row.id === member?.id,
    })),
    agentAccess: cut("agentAccess", consents!).map((row) => ({
      client: text(row.client),
      scopes: String(row.scopes ?? ""),
      grantedAt: iso(row.created_at),
      updatedAt: iso(row.updated_at),
    })),
    notificationDevices: cut("notificationDevices", devices!).map((row) => ({
      service: pushService(row.endpoint),
      createdAt: iso(row.created_at),
      lastDeliveredAt: iso(row.last_success_at),
    })),
    workspace: content,
    truncated,
  };

  // Reading may outlive a sign-out, revocation or membership change. Release
  // the document only while the same session (and workspace, if included) is live.
  const scope = c.var.securityWriteScope?.predicate();
  const live = await db
    .prepare(
      `SELECT 1 AS live FROM session s WHERE s.id=? AND s.user_id=? AND s.expires_at>${SECURITY_NOW_SQL}
        AND (? IS NULL OR (s.active_organization_id=? AND EXISTS(SELECT 1 FROM member m WHERE m.organization_id=? AND m.user_id=s.user_id)))
        AND (${scope?.sql ?? "1"}) LIMIT 1`,
    )
    .bind(
      sessionId,
      userId,
      member?.id ?? null,
      member?.id ?? null,
      member?.id ?? null,
      ...(scope?.params ?? []),
    )
    .first<{ live: number }>();
  if (live?.live !== 1) throw new AccountProtectionError("account_protection_required", REFRESH);
  c.var.event.set({
    dataExportWorkspace: Boolean(member),
    dataExportTruncated: truncated.length,
  });
  return document;
}
