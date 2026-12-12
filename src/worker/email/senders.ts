import type { EmailSender, OutgoingEmail } from "./types.ts";
import type { AppBindings } from "../env.ts";
import { outboundDeadline, outboundFetch, OUTBOUND_TIMEOUT_MS } from "../outbound.ts";
import { assertLiveService } from "../recovery-mode.ts";
type ModeBindings = Pick<AppBindings, "SERVICE_MODE">;

/** Cloudflare Email Service through the `send_email` binding (hosted environments). */
export function cloudflareSender(
  env: ModeBindings,
  binding: SendEmail,
  from: string | EmailAddress,
): EmailSender {
  assertLiveService(env);
  return {
    provider: "cloudflare",
    async send(message) {
      assertLiveService(env);
      // The binding accepts no abort signal. The deadline still stops the caller
      // waiting out a send that never completes, and names the failure.
      await outboundDeadline(
        "email.cloudflare",
        "cloudflare-email-binding",
        binding.send({
          from: message.from ?? from,
          to: message.toRecipients ?? message.to,
          cc: message.cc,
          bcc: message.bcc,
          headers: message.headers,
          replyTo: message.replyTo,
          subject: message.subject,
          text: message.text,
          html: message.html,
          attachments: message.attachments,
        }),
        OUTBOUND_TIMEOUT_MS,
      );
    },
  };
}

/** Resend's HTTP API, for accounts without Cloudflare Email Service. */
export function resendSender(
  env: ModeBindings,
  apiKey: string,
  from: string,
  doFetch: typeof fetch = fetch,
): EmailSender {
  assertLiveService(env);
  return {
    provider: "resend",
    async send(message) {
      assertLiveService(env);
      if (
        message.toRecipients ||
        message.cc?.length ||
        message.bcc?.length ||
        message.headers ||
        message.replyTo
      )
        throw new Error("User mail requires Cloudflare Email Service.");
      if (message.attachments?.length)
        throw new Error("User attachments require Cloudflare Email Service.");
      const response = await outboundFetch("email.resend", "https://api.resend.com/emails", {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          from,
          to: [message.to],
          subject: message.subject,
          text: message.text,
          html: message.html,
        }),
        timeoutMs: OUTBOUND_TIMEOUT_MS,
        fetch: doFetch,
      });
      // The body can echo the recipient; only the status is surfaced.
      if (!response.ok) throw new Error(`Resend rejected the message (HTTP ${response.status}).`);
    },
  };
}

const MAILBOX_SCHEMA = `CREATE TABLE IF NOT EXISTS dev_mailbox (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  recipient TEXT NOT NULL,
  subject TEXT NOT NULL,
  text TEXT NOT NULL,
  html TEXT NOT NULL,
  template TEXT NOT NULL,
  created_at INTEGER NOT NULL
)`;

export interface MailboxMessage {
  id: number;
  to: string;
  from: string | null;
  toRecipients: string[];
  cc: string[];
  bcc: string[];
  headers: Record<string, string>;
  replyTo: string | null;
  subject: string;
  text: string;
  html: string;
  template: string;
  createdAt: string;
  attachments: { filename: string; type: string; size: number; sha256: string }[];
}

/**
 * Development only: messages land in a `dev_mailbox` table in the local D1
 * instead of being delivered, and `/dev/mailbox` shows them. The table is
 * created on first use and is not part of the migrations, so hosted databases
 * never have it.
 */
export function devMailbox(
  env: ModeBindings,
  d1: D1Database,
): EmailSender & {
  list(to?: string): Promise<MailboxMessage[]>;
} {
  assertLiveService(env);
  let ready: Promise<unknown> | undefined;
  const ensure = () =>
    (ready ??= d1.batch([
      d1.prepare(MAILBOX_SCHEMA),
      d1.prepare(
        "CREATE TABLE IF NOT EXISTS dev_mailbox_files (mailbox_id INTEGER PRIMARY KEY REFERENCES dev_mailbox(id) ON DELETE CASCADE, receipt TEXT NOT NULL)",
      ),
      d1.prepare(
        "CREATE TABLE IF NOT EXISTS dev_mailbox_envelope (mailbox_id INTEGER PRIMARY KEY REFERENCES dev_mailbox(id) ON DELETE CASCADE, receipt TEXT NOT NULL)",
      ),
    ]));
  return {
    provider: "dev-mailbox",
    async send(message: OutgoingEmail) {
      assertLiveService(env);
      await ensure();
      assertLiveService(env);
      const inserted = await d1
        .prepare(
          "INSERT INTO dev_mailbox (recipient, subject, text, html, template, created_at) VALUES (?, ?, ?, ?, ?, ?)",
        )
        .bind(message.to, message.subject, message.text, message.html, message.template, Date.now())
        .run();
      const attachments = [];
      for (const file of message.attachments ?? []) {
        const bytes = file.content;
        const hash = await crypto.subtle.digest("SHA-256", bytes);
        attachments.push({
          filename: file.filename,
          type: file.type,
          size: bytes.byteLength,
          sha256: Array.from(new Uint8Array(hash), (value) =>
            value.toString(16).padStart(2, "0"),
          ).join(""),
        });
      }
      await d1
        .prepare("INSERT INTO dev_mailbox_files (mailbox_id, receipt) VALUES (?, ?)")
        .bind(inserted.meta.last_row_id, JSON.stringify(attachments))
        .run();
      await d1
        .prepare("INSERT INTO dev_mailbox_envelope (mailbox_id, receipt) VALUES (?, ?)")
        .bind(
          inserted.meta.last_row_id,
          JSON.stringify({
            from: message.from ?? null,
            toRecipients: message.toRecipients ?? [message.to],
            cc: message.cc ?? [],
            bcc: message.bcc ?? [],
            headers: message.headers ?? {},
            replyTo: message.replyTo ?? null,
          }),
        )
        .run();
    },
    async list(to?: string) {
      assertLiveService(env);
      await ensure();
      assertLiveService(env);
      const statement = to
        ? d1
            .prepare(
              `SELECT m.*, f.receipt, e.receipt AS envelope FROM dev_mailbox m
                LEFT JOIN dev_mailbox_files f ON f.mailbox_id = m.id
                LEFT JOIN dev_mailbox_envelope e ON e.mailbox_id = m.id
                WHERE recipient = ? OR EXISTS (SELECT 1 FROM json_each(e.receipt, '$.toRecipients') WHERE value = ?)
                  OR EXISTS (SELECT 1 FROM json_each(e.receipt, '$.cc') WHERE value = ?)
                  OR EXISTS (SELECT 1 FROM json_each(e.receipt, '$.bcc') WHERE value = ?)
                ORDER BY m.id DESC LIMIT 50`,
            )
            .bind(to, to, to, to)
        : d1.prepare(
            "SELECT m.*, f.receipt, e.receipt AS envelope FROM dev_mailbox m LEFT JOIN dev_mailbox_files f ON f.mailbox_id = m.id LEFT JOIN dev_mailbox_envelope e ON e.mailbox_id = m.id ORDER BY m.id DESC LIMIT 50",
          );
      const { results } = await statement.all<{
        id: number;
        recipient: string;
        subject: string;
        text: string;
        html: string;
        template: string;
        created_at: number;
        receipt: string | null;
        envelope: string | null;
      }>();
      return results.map((row) => ({
        id: row.id,
        to: row.recipient,
        ...(row.envelope
          ? (JSON.parse(row.envelope) as Pick<
              MailboxMessage,
              "from" | "toRecipients" | "cc" | "bcc" | "headers" | "replyTo"
            >)
          : {
              from: null,
              toRecipients: [row.recipient],
              cc: [],
              bcc: [],
              headers: {},
              replyTo: null,
            }),
        subject: row.subject,
        text: row.text,
        html: row.html,
        template: row.template,
        createdAt: new Date(row.created_at).toISOString(),
        attachments: row.receipt ? (JSON.parse(row.receipt) as MailboxMessage["attachments"]) : [],
      }));
    },
  };
}

/** Hosted environment with no provider configured: fail loudly, never silently drop. */
export function unconfiguredSender(env: ModeBindings): EmailSender {
  assertLiveService(env);
  return {
    provider: "none",
    async send() {
      assertLiveService(env);
      throw new Error("No email provider is configured for this environment (see docs/email.md).");
    },
  };
}
