import {
  PUSH_SUBSCRIPTION_LIMIT,
  type PushPayload,
  type PushSubscriptionInput,
  type PushSubscriptionRecord,
} from "../core/contracts/push.ts";
import type { AppBindings } from "./env.ts";
import { outboundFailureFields, outboundFetch } from "./outbound.ts";
import { errorSummary, type Logger } from "./observability/log.ts";
import { unrestrictedSql } from "./operator-restrictions.ts";
import { serviceMode } from "./recovery-mode.ts";
import {
  allowedPushEndpoint,
  base64UrlEncode,
  buildPushRequest,
  generateVapidKeys,
  type PushRequest,
  validPushKeys,
  type VapidKeys,
} from "./web-push.ts";

/**
 * New-mail notifications through Web Push (ADR 0223, docs/notifications.md).
 * A subscription belongs to an account; the workspaces it hears about are that
 * person's memberships when a message arrives. Nothing here logs an endpoint,
 * a key, a sender or a subject.
 */

/** How long a push service keeps a notification for an offline device. Mail
 * that old is read in the app, not announced. */
export const PUSH_TTL_SECONDS = 4 * 60 * 60;
/** Delivered promptly, but not waking a device that is saving power (RFC 8030). */
export const PUSH_URGENCY = "normal";
/** Devices notified for one message; the most recently reached come first. */
export const PUSH_RECIPIENT_LIMIT = 50;
const PUSH_TIMEOUT_MS = 5000;

/** Sends one request to a push service and returns its HTTP status. */
export type PushTransport = (request: PushRequest) => Promise<number>;

type PushBindings = Pick<
  AppBindings,
  | "APP_ENV"
  | "APP_URL"
  | "DB"
  | "SERVICE_MODE"
  | "WEB_PUSH_PUBLIC_KEY"
  | "WEB_PUSH_PRIVATE_KEY"
  | "pushTransport"
>;

function configuredKeys(env: PushBindings): VapidKeys | null {
  const publicKey = env.WEB_PUSH_PUBLIC_KEY?.trim() ?? "",
    privateKey = env.WEB_PUSH_PRIVATE_KEY?.trim() ?? "";
  return publicKey && privateKey ? { publicKey, privateKey } : null;
}

/** Closed unless the environment names its key pair. Development always
 * answers, with a key generated locally and a sender that records instead of
 * calling a push service. */
export function pushAvailable(env: PushBindings) {
  return configuredKeys(env) !== null || env.APP_ENV === "development";
}

const DEV_KEY_SCHEMA =
  "CREATE TABLE IF NOT EXISTS dev_push_key (id INTEGER PRIMARY KEY CHECK (id = 1), public_key TEXT NOT NULL, private_key TEXT NOT NULL)";
const DEV_PUSH_SCHEMA =
  "CREATE TABLE IF NOT EXISTS dev_push (id INTEGER PRIMARY KEY AUTOINCREMENT, subscription_id TEXT NOT NULL, user_id TEXT NOT NULL, payload TEXT NOT NULL, ttl INTEGER NOT NULL, urgency TEXT NOT NULL, topic TEXT NOT NULL, created_at INTEGER NOT NULL)";

/** Development only: one key pair per local database, created on first use in
 * a table outside the migrations (as the dev mailbox is), so hosted databases
 * never have it. */
async function devKeys(db: D1Database): Promise<VapidKeys> {
  const generated = await generateVapidKeys();
  const [, , row] = await db.batch<{ public_key: string; private_key: string }>([
    db.prepare(DEV_KEY_SCHEMA),
    db
      .prepare("INSERT OR IGNORE INTO dev_push_key(id,public_key,private_key) VALUES(1,?,?)")
      .bind(generated.publicKey, generated.privateKey),
    db.prepare("SELECT public_key,private_key FROM dev_push_key WHERE id=1"),
  ]);
  const stored = row!.results[0]!;
  return { publicKey: stored.public_key, privateKey: stored.private_key };
}

/** The signing keys, or null while notifications are unavailable here. */
export async function pushKeys(env: PushBindings): Promise<VapidKeys | null> {
  return configuredKeys(env) ?? (env.APP_ENV === "development" ? devKeys(env.DB) : null);
}

/** Why a subscription a browser offers is refused, or null when it is usable. */
export async function pushSubscriptionProblem(
  input: PushSubscriptionInput,
): Promise<string | null> {
  if (!allowedPushEndpoint(input.endpoint))
    return "This browser's notification service is not supported.";
  if (!(await validPushKeys(input))) return "This browser's notification keys are invalid.";
  return null;
}

interface SubscriptionRow {
  id: string;
  created_at: number;
  last_success_at: number | null;
}
const record = (row: SubscriptionRow): PushSubscriptionRecord => ({
  id: row.id,
  createdAt: row.created_at,
  lastSuccessAt: row.last_success_at,
});
const SAME_OWNER = "push_subscription.user_id=excluded.user_id";

/**
 * Stores the browser's subscription for this account. The same browser again
 * refreshes its keys; a browser another account subscribed moves to this one
 * as a new record, because one browser notifies only the person who last
 * turned it on. Past the cap, the subscription unreached for longest goes.
 */
export async function savePushSubscription(
  db: D1Database,
  userId: string,
  input: PushSubscriptionInput,
  now = Date.now(),
): Promise<PushSubscriptionRecord> {
  const [, , saved] = await db.batch<SubscriptionRow>([
    db
      .prepare(
        `INSERT INTO push_subscription(id,user_id,endpoint,p256dh,auth,created_at) VALUES(?,?,?,?,?,?)
         ON CONFLICT(endpoint) DO UPDATE SET
           id=CASE WHEN ${SAME_OWNER} THEN push_subscription.id ELSE excluded.id END,
           created_at=CASE WHEN ${SAME_OWNER} THEN push_subscription.created_at ELSE excluded.created_at END,
           last_success_at=CASE WHEN ${SAME_OWNER} THEN push_subscription.last_success_at ELSE NULL END,
           user_id=excluded.user_id,p256dh=excluded.p256dh,auth=excluded.auth`,
      )
      .bind(crypto.randomUUID(), userId, input.endpoint, input.p256dh, input.auth, now),
    db
      .prepare(
        `DELETE FROM push_subscription WHERE user_id=?1 AND id IN (
           SELECT id FROM push_subscription WHERE user_id=?1 AND endpoint<>?2
           ORDER BY coalesce(last_success_at,created_at) DESC,id LIMIT -1 OFFSET ?3)`,
      )
      .bind(userId, input.endpoint, PUSH_SUBSCRIPTION_LIMIT - 1),
    db
      .prepare(
        "SELECT id,created_at,last_success_at FROM push_subscription WHERE user_id=? AND endpoint=?",
      )
      .bind(userId, input.endpoint),
  ]);
  return record(saved!.results[0]!);
}

export async function findPushSubscription(db: D1Database, userId: string, endpoint: string) {
  const row = await db
    .prepare(
      "SELECT id,created_at,last_success_at FROM push_subscription WHERE user_id=? AND endpoint=?",
    )
    .bind(userId, endpoint)
    .first<SubscriptionRow>();
  return row ? record(row) : null;
}

/** False when the id is not one of this account's subscriptions. */
export async function removePushSubscription(db: D1Database, userId: string, id: string) {
  const removed = await db
    .prepare("DELETE FROM push_subscription WHERE id=? AND user_id=?")
    .bind(id, userId)
    .run();
  return removed.meta.changes > 0;
}

function clip(value: string, limit: number) {
  const text = value.replace(/\s+/g, " ").trim(),
    points = [...text];
  return points.length <= limit ? text : `${points.slice(0, limit - 1).join("")}…`;
}

/** Sender name and subject for the lock screen, and the link that opens the
 * message. No message text (ADR 0223). */
export function newMailPayload(input: {
  organizationId: string;
  mailId: string;
  senderName: string;
  sender: string;
  subject: string;
}): PushPayload {
  return {
    v: 1,
    title: clip(input.senderName, 120) || clip(input.sender, 120) || "New mail",
    body: clip(input.subject, 200) || "(no subject)",
    url: `/app?workspace=${encodeURIComponent(input.organizationId)}&mail=${encodeURIComponent(input.mailId)}`,
    tag: input.mailId,
  };
}

/** One topic per announced thing, so a repeated job replaces a pending notification
 * instead of adding one. A digest keeps it inside the 32 URL-safe characters. */
async function pushTopic(key: string) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key));
  return base64UrlEncode(new Uint8Array(digest)).slice(0, 32);
}

async function send(request: PushRequest) {
  const response = await outboundFetch("push.send", request.endpoint, {
    method: "POST",
    headers: request.headers,
    body: request.body,
    // A push service never needs to send this server elsewhere.
    redirect: "manual",
    timeoutMs: PUSH_TIMEOUT_MS,
  });
  await response.body?.cancel();
  return response.status;
}

/** Development only: what would have been sent, readable through `/api/dev/push`. */
export async function listCapturedPushes(db: D1Database, userId: string) {
  const [, rows] = await db.batch<{
    subscription_id: string;
    payload: string;
    ttl: number;
    urgency: string;
    topic: string;
    created_at: number;
  }>([
    db.prepare(DEV_PUSH_SCHEMA),
    db
      .prepare(
        "SELECT subscription_id,payload,ttl,urgency,topic,created_at FROM dev_push WHERE user_id=? ORDER BY id DESC LIMIT 50",
      )
      .bind(userId),
  ]);
  return rows!.results.map((row) => ({
    subscriptionId: row.subscription_id,
    payload: JSON.parse(row.payload) as PushPayload,
    ttl: row.ttl,
    urgency: row.urgency,
    topic: row.topic,
    createdAt: row.created_at,
  }));
}

/** Whether a categorisation that just finished is the moment to announce the
 * message: not spam, and not a repeat that found it already settled. */
export function announcesArrival(result: { outcome: string; spam: boolean }) {
  return (
    !result.spam &&
    result.outcome !== "already_classified" &&
    result.outcome !== "skipped_not_incoming"
  );
}

/** An HTTP status from the push service, or why no request was answered. */
type Outcome = number | "refused" | "unsigned" | "failed";

interface Recipient {
  id: string;
  user_id: string;
  endpoint: string;
  p256dh: string;
  auth: string;
}

/**
 * Encrypts, signs and sends one payload to each device, then records which
 * devices were reached and removes the ones the push service no longer knows.
 * `topicKey` names the thing announced, so a repeat replaces a pending
 * notification; `fields` identify it in logs (identifiers only).
 */
async function deliver(
  env: PushBindings,
  devices: Recipient[],
  payload: PushPayload,
  topicKey: string,
  fields: Record<string, string | number>,
  log: Logger,
) {
  const db = env.DB;
  const vapid = await pushKeys(env);
  if (!vapid) return;
  const bytes = new TextEncoder().encode(JSON.stringify(payload)),
    topic = await pushTopic(topicKey),
    subject = env.APP_URL.startsWith("https://") ? env.APP_URL : "https://localhost",
    now = Date.now(),
    capture = !env.pushTransport && env.APP_ENV === "development",
    transport = env.pushTransport ?? send;
  let failure: { target?: string; reason?: string } | undefined;
  const outcomes = await Promise.all(
    devices.map(async (device): Promise<Outcome> => {
      let request: PushRequest;
      try {
        // Encrypted and signed in every environment, also when only recorded.
        request = await buildPushRequest({
          subscription: device,
          payload: bytes,
          vapid,
          subject,
          ttl: PUSH_TTL_SECONDS,
          urgency: PUSH_URGENCY,
          topic,
          now,
        });
      } catch (error) {
        // An endpoint off the allowlist or unusable browser keys can never be
        // sent to. Anything else, such as an unusable signing pair, is this
        // server's fault and must not cost anyone their subscription.
        const reason = error instanceof Error ? error.message : "";
        return reason === "push_endpoint_refused" || reason === "push_subscription_keys_invalid"
          ? "refused"
          : "unsigned";
      }
      try {
        if (!capture) return await transport(request);
        await db.batch([
          db.prepare(DEV_PUSH_SCHEMA),
          db
            .prepare(
              "INSERT INTO dev_push(subscription_id,user_id,payload,ttl,urgency,topic,created_at) VALUES(?,?,?,?,?,?,?)",
            )
            .bind(
              device.id,
              device.user_id,
              JSON.stringify(payload),
              PUSH_TTL_SECONDS,
              PUSH_URGENCY,
              topic,
              now,
            ),
        ]);
        return 201;
      } catch (error) {
        const fields = outboundFailureFields(error);
        failure ??= {
          ...(typeof fields.target === "string" ? { target: fields.target } : {}),
          ...(typeof fields.reason === "string" ? { reason: fields.reason } : {}),
        };
        return "failed";
      }
    }),
  );
  const ids = (keep: (outcome: Outcome) => boolean) =>
    devices.filter((_, index) => keep(outcomes[index]!)).map((device) => device.id);
  const delivered = ids((outcome) => typeof outcome === "number" && outcome < 300),
    // 404 and 410 mean the browser unsubscribed or the subscription expired.
    gone = ids((outcome) => outcome === 404 || outcome === 410 || outcome === "refused"),
    statuses = outcomes.filter(
      (outcome) =>
        outcome === "failed" ||
        outcome === "unsigned" ||
        (typeof outcome === "number" && outcome >= 300 && outcome !== 404 && outcome !== 410),
    );
  const writes = [
    ...(delivered.length
      ? [
          db
            .prepare(
              "UPDATE push_subscription SET last_success_at=? WHERE id IN (SELECT value FROM json_each(?))",
            )
            .bind(now, JSON.stringify(delivered)),
        ]
      : []),
    ...(gone.length
      ? [
          db
            .prepare("DELETE FROM push_subscription WHERE id IN (SELECT value FROM json_each(?))")
            .bind(JSON.stringify(gone)),
        ]
      : []),
  ];
  if (writes.length) await db.batch(writes);
  log.info("push.sent", {
    ...fields,
    delivered: delivered.length,
    removed: gone.length,
    failed: statuses.length,
  });
  if (statuses.length) {
    const details = { ...fields, statuses: [...new Set(statuses)] };
    // A request that could not be signed, or a push service rejecting the
    // signature, needs the operator: the key pair is wrong, or the public
    // key changed under existing subscriptions.
    if (statuses.some((status) => status === "unsigned" || status === 401 || status === 403))
      log.error("push.signature_rejected", details);
    else log.warn("push.send_failed", { ...details, ...failure });
  }
}

/**
 * Tells the subscribed devices of a workspace's current members that a message
 * reached its Inbox. Called once the spam decision is settled. It rereads the
 * message, so mail that went to Spam, left the Inbox on arrival, was imported or
 * is someone's own sent copy announces nothing. Membership and suspension are
 * read now, not when the device subscribed.
 *
 * Never throws: a notification must not fail or repeat the mail job.
 */
export async function notifyNewMail(
  env: PushBindings,
  organizationId: string,
  mailId: string,
  log: Logger,
): Promise<void> {
  try {
    if (!pushAvailable(env) || serviceMode(env) !== "live") return;
    const db = env.DB;
    const [messages, recipients] = await db.batch<Record<string, unknown>>([
      db
        .prepare(
          `SELECT sender_name,sender,subject FROM mail WHERE id=? AND organization_id=?
           AND source='inbound' AND origin_folder='inbox' AND folder='inbox'
           AND spam_verdict<>'spam' AND is_demo=0`,
        )
        .bind(mailId, organizationId),
      db
        .prepare(
          `SELECT s.id,s.user_id,s.endpoint,s.p256dh,s.auth FROM push_subscription s
           WHERE EXISTS(SELECT 1 FROM member m WHERE m.user_id=s.user_id AND m.organization_id=?)
           AND ${unrestrictedSql("account_suspension", "s.user_id")}
           ORDER BY coalesce(s.last_success_at,s.created_at) DESC,s.id LIMIT ?`,
        )
        .bind(organizationId, PUSH_RECIPIENT_LIMIT),
    ]);
    const message = messages!.results[0] as
        | { sender_name: string; sender: string; subject: string }
        | undefined,
      devices = recipients!.results as unknown as Recipient[];
    if (!message || !devices.length) return;
    await deliver(
      env,
      devices,
      newMailPayload({
        organizationId,
        mailId,
        senderName: message.sender_name,
        sender: message.sender,
        subject: message.subject,
      }),
      `mail:${mailId}`,
      { organizationId, mailId },
      log,
    );
  } catch (error) {
    log.warn("push.notify_failed", { organizationId, mailId, ...errorSummary(error) });
  }
}

/**
 * Tells the subscribed devices of a workspace's people that an event reminder
 * is due (ADR 0239). Only people who left reminders in senlo on; membership and
 * suspension are read now. Never throws: a notification must not fail the sweep.
 */
export async function notifyEventReminder(
  env: PushBindings,
  organizationId: string,
  reminder: { eventId: string; offset: number; title: string; when: string; location: string },
  log: Logger,
): Promise<void> {
  try {
    if (!pushAvailable(env) || serviceMode(env) !== "live") return;
    const devices = await env.DB.prepare(
      `SELECT s.id,s.user_id,s.endpoint,s.p256dh,s.auth FROM push_subscription s
       WHERE EXISTS(SELECT 1 FROM member m WHERE m.user_id=s.user_id AND m.organization_id=?)
       AND NOT EXISTS(SELECT 1 FROM calendar_reminder_setting c
         WHERE c.organization_id=? AND c.user_id=s.user_id AND c.in_app=0)
       AND ${unrestrictedSql("account_suspension", "s.user_id")}
       ORDER BY coalesce(s.last_success_at,s.created_at) DESC,s.id LIMIT ?`,
    )
      .bind(organizationId, organizationId, PUSH_RECIPIENT_LIMIT)
      .all<Recipient>();
    if (!devices.results.length) return;
    await deliver(
      env,
      devices.results,
      {
        v: 1,
        title: clip(reminder.title, 120) || "Event",
        body: clip([reminder.when, reminder.location].filter(Boolean).join(" · "), 200),
        url: `/app?workspace=${encodeURIComponent(organizationId)}&view=calendar`,
        tag: `reminder:${reminder.eventId}:${reminder.offset}`.slice(0, 64),
      },
      `reminder:${reminder.eventId}:${reminder.offset}`,
      { organizationId, eventId: reminder.eventId },
      log,
    );
  } catch (error) {
    log.warn("push.notify_failed", {
      organizationId,
      eventId: reminder.eventId,
      ...errorSummary(error),
    });
  }
}
