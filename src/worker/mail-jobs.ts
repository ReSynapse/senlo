import { z } from "zod";
import type { AppBindings } from "./env.ts";
import { dispatchAutomationCalls, processAutomationCalls } from "./automation-calls.ts";
import { evaluateCategoryForwarding } from "./forward-category.ts";
import { processForwardDeliveries } from "./forward-delivery.ts";
import { processMailExtractions } from "./mail-extraction-jobs.ts";
import { notifyMailChanged } from "./mail-live.ts";
import { dispatchHeldSend } from "./mail-later.ts";
import { categoriseIncoming } from "./mail-spam-filter.ts";
import { announcesArrival, notifyNewMail } from "./push.ts";
import { sendAutoReply, skipAutoReply } from "./mail-auto-reply.ts";
import type { EmailSender } from "./email/index.ts";
import { errorSummary, type Logger } from "./observability/log.ts";
import { assertLiveService } from "./recovery-mode.ts";

const id = z.string().min(1).max(64);
/** A queue message only names D1 work ("process job X"). D1 rows stay the
 * durable, idempotent source of truth, so a lost or repeated message is
 * harmless: the minute cron still sweeps forwarding and extraction (ADR 0166). */
export const mailJobSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("inbound"),
    organizationId: id,
    mailId: id,
    /** Arrival-time extraction admissions for rules that wait on facts. */
    extractionIds: z.array(id).max(2),
    awaitingCategory: z.boolean(),
  }),
  z.strictObject({
    kind: z.literal("forward"),
    organizationId: id,
    deliveryIds: z.array(id).min(1).max(20),
  }),
  /** Endpoint calls of automations (ADR 0251); D1 rows hold their state. */
  z.strictObject({
    kind: z.literal("automation_call"),
    organizationId: id,
    callIds: z.array(id).min(1).max(50),
  }),
  /** A held draft is due (ADR 0218); sent with the queue's delivery delay. */
  z.strictObject({
    kind: z.literal("held_send"),
    organizationId: id,
    mailId: id,
  }),
]);
export type MailJob = z.infer<typeof mailJobSchema>;

/** Seconds before retry `attempts` (1-based): 30 s doubling, capped at 10 minutes. */
export function mailJobRetryDelay(attempts: number) {
  return Math.min(30 * 2 ** Math.max(0, attempts - 1), 600);
}

/** Durable hand-off. False when no queue is bound or the send failed; callers
 * then fall back to in-invocation work, which the cron also backs up. */
export async function enqueueMailJob(env: AppBindings, job: MailJob, log: Logger) {
  if (!env.MAIL_JOBS) return false;
  try {
    await env.MAIL_JOBS.send(mailJobSchema.parse(job), { contentType: "json" });
    return true;
  } catch (error) {
    log.warn("mail.job_enqueue_failed", { kind: job.kind, ...errorSummary(error) });
    return false;
  }
}

/** Arrival post-processing: categorisation with the spam verdict, then the
 * extraction and category evaluation that waiting forwarding copies need. */
export async function processInboundArrival(
  env: AppBindings,
  job: Extract<MailJob, { kind: "inbound" }>,
  log: Logger,
  options: {
    dispatchForwarding?: boolean;
    failOpen?: boolean;
    autoReplySender?: EmailSender;
  } = {},
) {
  const categorised = await categoriseIncoming(env, job.organizationId, job.mailId, {
    log,
    // Fail-open work is not retried, so a model failure lets filters act now.
    finalAttempt: options.failOpen,
  }).catch(async (error: unknown) => {
    // The mail is already listed; open pages show it while the job retries.
    await notifyMailChanged(env, job.organizationId, log);
    if (options.failOpen) return null;
    throw error;
  });
  // Signalled once its folder and category are settled, so spam never flashes
  // in an open inbox (ADR 0216).
  if (categorised) await notifyMailChanged(env, job.organizationId, log);
  // Endpoint calls the automations queued go out as their own mail job, so a
  // slow endpoint never holds the arrival; without a queue they run in this
  // invocation. A failure stays on its row for the minute sweep and never
  // fails the arrival.
  const called = categorised?.callIds.length
    ? dispatchAutomationCalls(env, job.organizationId, categorised.callIds, log).catch(
        (error: unknown) => log.warn("automation.call_dispatch_failed", errorSummary(error)),
      )
    : undefined;
  // Devices hear about it at the same point, so spam never notifies (ADR 0223).
  // Once per message: a repeated job finds it already classified. A failed
  // categorisation that nothing retries leaves the message in the Inbox, so it
  // is announced too. It runs beside the forwarding work and never rejects.
  const announced = (categorised ? announcesArrival(categorised) : options.failOpen === true)
    ? notifyNewMail(env, job.organizationId, job.mailId, log)
    : undefined;
  try {
    // An automatic reply waits for a settled spam verdict. Without one nothing
    // is sent: a job that retries keeps its candidate, one that failed open
    // settles it as skipped so it does not hold the sender's place. Its own
    // failure never fails the arrival, and a claimed reply is never sent again
    // (ADR 0232).
    await (
      categorised
        ? sendAutoReply(env, job.organizationId, job.mailId, {
            log,
            spam: categorised.spam,
            sender: options.autoReplySender,
          })
        : skipAutoReply(env, job.organizationId, job.mailId, "skipped_unsettled", log)
    ).catch((error: unknown) => log.warn("mail.auto_reply_failed", errorSummary(error)));
    // Spam blocked every forwarding copy in the same batch.
    if (!job.awaitingCategory || categorised?.spam) return;
    // The invoice and details extractions are independent jobs: run them together.
    await Promise.all(
      job.extractionIds.map((extractionId) =>
        processMailExtractions(env, {
          jobIds: [extractionId],
          organizationId: job.organizationId,
          limit: 1,
        }),
      ),
    );
    const { released } = await evaluateCategoryForwarding(env, job.organizationId, job.mailId);
    if (released.length && options.dispatchForwarding !== false)
      await processForwardDeliveries(env, { deliveryIds: released, limit: 5 });
  } finally {
    await announced;
    await called;
  }
}

async function runMailJob(env: AppBindings, job: MailJob, log: Logger) {
  if (job.kind === "inbound") return processInboundArrival(env, job, log);
  if (job.kind === "held_send") {
    await dispatchHeldSend(env, job.organizationId, job.mailId, { log });
    return;
  }
  if (job.kind === "automation_call") {
    await processAutomationCalls(env, {
      organizationId: job.organizationId,
      callIds: job.callIds,
      limit: job.callIds.length,
      log,
    });
    return;
  }
  for (let offset = 0; offset < job.deliveryIds.length; offset += 5)
    await processForwardDeliveries(env, {
      limit: 5,
      organizationId: job.organizationId,
      deliveryIds: job.deliveryIds.slice(offset, offset + 5),
    });
}

/** Queue consumer: acknowledge each finished job, retry failures with backoff.
 * After `maxRetries` Cloudflare moves a message to the dead-letter queue. */
export async function consumeMailJobs(batch: MessageBatch<unknown>, env: AppBindings, log: Logger) {
  try {
    assertLiveService(env);
  } catch {
    log.warn("mail.job_deferred", { count: batch.messages.length });
    batch.retryAll({ delaySeconds: 300 });
    return;
  }
  // Messages are independent D1 jobs (at most 5 per batch): run them together,
  // still acknowledging or retrying each one on its own.
  await Promise.all(
    batch.messages.map(async (message) => {
      const parsed = mailJobSchema.safeParse(message.body);
      if (!parsed.success) {
        // A malformed body can never succeed; retrying only delays the DLQ alert.
        log.error("mail.job_invalid", { attempts: message.attempts });
        message.ack();
        return;
      }
      try {
        await runMailJob(env, parsed.data, log);
        message.ack();
      } catch (error) {
        const delaySeconds = mailJobRetryDelay(message.attempts);
        log.warn("mail.job_retry", {
          kind: parsed.data.kind,
          attempts: message.attempts,
          delaySeconds,
          ...errorSummary(error),
        });
        message.retry({ delaySeconds });
      }
    }),
  );
}

/** Dead-letter consumer: one operator-visible error per exhausted job. The D1
 * rows remain and the minute cron keeps sweeping forwarding and extraction.
 * An exhausted arrival gets one last categorisation as its final attempt, so
 * the workspace's filters apply even when the model never answered (ADR 0233);
 * a failure there is logged and the message stays as it arrived. A message
 * still in the Inbox afterwards is announced here (ADR 0223). */
export async function consumeDeadMailJobs(
  batch: MessageBatch<unknown>,
  log: Logger,
  env?: AppBindings,
) {
  for (const message of batch.messages) {
    const parsed = mailJobSchema.safeParse(message.body);
    log.error("mail.job_dead_lettered", {
      kind: parsed.success ? parsed.data.kind : "invalid",
      attempts: message.attempts,
      ...(parsed.success
        ? {
            organizationId: parsed.data.organizationId,
            ...(parsed.data.kind === "forward"
              ? { deliveryCount: parsed.data.deliveryIds.length }
              : parsed.data.kind === "automation_call"
                ? { callCount: parsed.data.callIds.length }
                : { mailId: parsed.data.mailId }),
          }
        : {}),
    });
    if (env && parsed.success && parsed.data.kind === "inbound") {
      const { organizationId, mailId } = parsed.data;
      await categoriseIncoming(env, organizationId, mailId, { log, finalAttempt: true })
        .catch((error: unknown) =>
          log.warn("mail.dead_letter_settle_failed", { mailId, ...errorSummary(error) }),
        )
        .then(() => notifyMailChanged(env, organizationId, log))
        .catch(() => {});
      // The arrival job is over: its automatic reply is off the table (ADR 0232).
      await skipAutoReply(env, organizationId, mailId, "skipped_dead_lettered", log).catch(
        (error: unknown) => log.warn("mail.auto_reply_failed", errorSummary(error)),
      );
      await notifyNewMail(env, organizationId, mailId, log);
    }
    message.ack();
  }
}
