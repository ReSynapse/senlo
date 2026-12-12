export { MetadataEgress } from "./metadata-egress.ts";
export { MailLive } from "./mail-live.ts";
import { sweepAttachments } from "./attachments.ts";
import { sweepDrive } from "./drive.ts";
import { reconcileDomains } from "./domains.ts";
import { receiveEmail } from "./inbound.ts";
import { createApp } from "./app.ts";
import { encryptLegacyFiles } from "./object-migration.ts";
import { withObjectEncryption } from "./object-store.ts";
import { reconcileBilling } from "./billing/reconcile.ts";
import { createDb } from "./db/client.ts";
import { logOutboundFailure } from "./outbound.ts";
import { createLogger } from "./observability/log.ts";
import { expireSendAttempts, sweepDeletedMailSendRecords } from "./mail-send-attempts.ts";
import { dispatchDueHeldSends } from "./mail-later.ts";
import { dispatchDueReminders } from "./calendar-reminders.ts";
import { purgeExpiredMail } from "./mail-retention.ts";
import { sweepAutoReplies } from "./mail-auto-reply.ts";
import { processForwardDeliveries } from "./forward-delivery.ts";
import { processAutomationCalls, pruneAutomationCalls } from "./automation-calls.ts";
import { recoverCategoryForwarding } from "./forward-category.ts";
import { sweepInboundOriginals } from "./inbound-originals.ts";
import { sweepPrivateObjects } from "./private-object-sweep.ts";
import { sweepFormerMemberDrive } from "./workspace-erasure.ts";
import { purgeRetiredObjects } from "./object-purge.ts";
import { erasureBacklog, flushErasureJournal } from "./erasure-journal.ts";
import { expireAgentDraftIntents } from "./agent-drafts.ts";
import { assertLiveService } from "./recovery-mode.ts";
import { consumeDeadMailJobs, consumeMailJobs } from "./mail-jobs.ts";
import { sweepExpiredAccountSecurity } from "./account-security-cleanup.ts";
import { sweepExpiredSessions } from "./session-retention.ts";
import { sweepUnusedOAuthClients } from "./oauth-consent.ts";
import { HEALTH_CRON, runHealthCheck } from "./service-health.ts";

// Static assets are served before the Worker runs; only /api/* and /healthz
// reach `fetch` (see `assets.runWorkerFirst` in cloudflare.config.ts).
const app = createApp();

export default {
  fetch(request, env, ctx) {
    return app.fetch(
      request,
      withObjectEncryption({
        ...env,
        CIMD_EGRESS: ctx.exports.MetadataEgress,
        MAIL_LIVE: ctx.exports.MailLive,
      }),
      ctx,
    );
  },
  email(message, env, ctx) {
    return receiveEmail(
      message,
      withObjectEncryption({ ...env, MAIL_LIVE: ctx.exports.MailLive }),
      ctx,
    );
  },
  // Mail jobs (ADR 0166): the dead-letter queue only alerts; D1 rows remain
  // and the minute cron below keeps sweeping forwarding and extraction.
  async queue(batch, rawEnv, ctx) {
    const log = createLogger({ env: rawEnv.APP_ENV, trigger: "queue" });
    if (batch.queue === `${rawEnv.PRODUCT_NAME}-mail-jobs-dlq-${rawEnv.APP_ENV}`)
      return consumeDeadMailJobs(
        batch,
        log,
        withObjectEncryption({ ...rawEnv, MAIL_LIVE: ctx.exports.MailLive }),
      );
    await consumeMailJobs(
      batch,
      withObjectEncryption({ ...rawEnv, MAIL_LIVE: ctx.exports.MailLive }),
      log,
    );
  },
  // Minute recovery drains bounded extraction/classification work separately
  // from transport attempts; nightly reconciliation/cleanup remains independent.
  scheduled(controller, rawEnv, ctx) {
    assertLiveService(rawEnv);
    const env = withObjectEncryption(rawEnv);
    const log = createLogger({ env: env.APP_ENV, cron: controller.cron });
    // Hourly self-check: each problem is one `error`, so Issues alerts the owner (ADR 0168).
    if (controller.cron === HEALTH_CRON) {
      ctx.waitUntil(
        runHealthCheck(env, log).catch((error: unknown) =>
          logOutboundFailure(log, "ops.health_failed", "ops.health", error),
        ),
      );
      return;
    }
    if (controller.cron === "* * * * *") {
      ctx.waitUntil(
        sweepExpiredAccountSecurity(env)
          .then((result) => {
            if (
              result.deletedProofs ||
              result.clearedEnrollments ||
              result.oldestExpiredProofAgeMs !== null ||
              result.oldestExpiredEnrollmentAgeMs !== null
            )
              log.info("account.security_cleanup", result);
          })
          .catch((error: unknown) =>
            logOutboundFailure(
              log,
              "account.security_cleanup_failed",
              "account.security_cleanup",
              error,
            ),
          ),
      );
      ctx.waitUntil(
        expireSendAttempts(env).catch((error: unknown) =>
          logOutboundFailure(log, "mail.send_expiration_failed", "mail.send_expiration", error),
        ),
      );
      // Held sends the delayed queue job missed or could not hold (over 12 hours out).
      ctx.waitUntil(
        dispatchDueHeldSends(env, { log, waitUntil: (task) => ctx.waitUntil(task) }).catch(
          (error: unknown) =>
            logOutboundFailure(log, "mail.held_send_sweep_failed", "mail.held_send", error),
        ),
      );
      // Event reminders that are due (ADR 0239); reads only when none is.
      ctx.waitUntil(
        dispatchDueReminders(env, { log })
          .then((result) => {
            if (result.claimed) log.info("calendar.reminders", result);
          })
          .catch((error: unknown) =>
            logOutboundFailure(log, "calendar.reminder_sweep_failed", "calendar.reminders", error),
          ),
      );
      // Retries erasure journal rows the request could not copy (ADR 0157).
      ctx.waitUntil(
        flushErasureJournal(env)
          .then((result) => {
            if (result.flushed) log.info("erasure.journal_flushed", { flushed: result.flushed });
          })
          .catch((error: unknown) =>
            logOutboundFailure(log, "erasure.journal_flush_failed", "erasure.journal_flush", error),
          ),
      );
      ctx.waitUntil(
        processForwardDeliveries(env, { limit: 5, log }).catch((error: unknown) =>
          logOutboundFailure(
            log,
            "mail.forward_processing_failed",
            "mail.forward_processing",
            error,
          ),
        ),
      );
      // Automation endpoint calls that are due: new, retrying or orphaned (ADR 0251).
      ctx.waitUntil(
        processAutomationCalls(env, { limit: 10, log }).catch((error: unknown) =>
          logOutboundFailure(log, "automation.call_sweep_failed", "automation.call", error),
        ),
      );
      ctx.waitUntil(
        recoverCategoryForwarding(env, { limit: 5 }).catch((error: unknown) =>
          logOutboundFailure(
            log,
            "mail.category_forwarding_failed",
            "mail.category_forwarding",
            error,
          ),
        ),
      );
      ctx.waitUntil(
        purgeExpiredMail(env)
          .then((result) => {
            if (result.deleted) log.info("mail.retention_purge", result);
          })
          .catch((error: unknown) =>
            logOutboundFailure(log, "mail.retention_purge_failed", "mail.retention_purge", error),
          ),
      );
      return;
    }
    ctx.waitUntil(
      sweepInboundOriginals(env).catch((error: unknown) =>
        logOutboundFailure(log, "mail.original_cleanup_failed", "mail.original_cleanup", error),
      ),
    );
    ctx.waitUntil(
      sweepAttachments(env).catch((error: unknown) =>
        logOutboundFailure(log, "mail.attachment_cleanup_failed", "mail.attachment_cleanup", error),
      ),
    );
    ctx.waitUntil(
      pruneAutomationCalls(env)
        .then((result) => {
          if (result.removed) log.info("automation.call_retention", result);
        })
        .catch((error: unknown) =>
          logOutboundFailure(log, "automation.call_retention_failed", "automation.call", error),
        ),
    );
    ctx.waitUntil(
      sweepAutoReplies(env)
        .then((removed) => {
          if (removed.markers || removed.drafts) log.info("mail.auto_reply_retention", removed);
        })
        .catch((error: unknown) =>
          logOutboundFailure(
            log,
            "mail.auto_reply_retention_failed",
            "mail.auto_reply_retention",
            error,
          ),
        ),
    );
    ctx.waitUntil(
      sweepDrive(env)
        .then((removed) => {
          if (removed) log.info("drive.retention_sweep", { removed });
        })
        .catch((error: unknown) =>
          logOutboundFailure(log, "drive.retention_sweep_failed", "drive.retention_sweep", error),
        ),
    );
    ctx.waitUntil(
      sweepFormerMemberDrive(env)
        .then((settled) => {
          if (settled) log.info("drive.former_member_sweep", { settled });
        })
        .catch((error: unknown) =>
          logOutboundFailure(
            log,
            "drive.former_member_sweep_failed",
            "drive.former_member_sweep",
            error,
          ),
        ),
    );
    ctx.waitUntil(
      sweepPrivateObjects(env)
        .then((removed) => {
          if (removed) log.info("mail.private_object_cleanup", { retired: removed });
        })
        .catch((error: unknown) =>
          logOutboundFailure(
            log,
            "mail.private_object_cleanup_failed",
            "mail.private_object_cleanup",
            error,
          ),
        ),
    );
    // A row unflushed for an hour means the journal bucket is missing or failing.
    ctx.waitUntil(
      erasureBacklog(env.DB)
        .then((backlog) => {
          if (backlog.oldestAgeMs !== null && backlog.oldestAgeMs > 60 * 60 * 1000)
            log.error("erasure.journal_backlog", backlog);
        })
        .catch((error: unknown) =>
          logOutboundFailure(
            log,
            "erasure.journal_backlog_failed",
            "erasure.journal_backlog",
            error,
          ),
        ),
    );
    // Deletes stored files retired more than 31 days ago (ADR 0157).
    ctx.waitUntil(
      purgeRetiredObjects(env)
        .then((result) => {
          if (result.purged || result.kept) log.info("mail.object_purge", result);
        })
        .catch((error: unknown) =>
          logOutboundFailure(log, "mail.object_purge_failed", "mail.object_purge", error),
        ),
    );
    ctx.waitUntil(
      encryptLegacyFiles(env)
        .then((pass) => {
          if (pass && (pass.encrypted || pass.rebound || pass.deferred))
            log.info("mail.file_encryption", { ...pass });
        })
        .catch((error: unknown) =>
          logOutboundFailure(log, "mail.file_encryption_failed", "mail.file_encryption", error),
        ),
    );
    ctx.waitUntil(
      expireAgentDraftIntents(env)
        .then((expired) => {
          if (expired) log.info("agent.draft_intent_expired", { expired });
        })
        .catch((error: unknown) =>
          logOutboundFailure(
            log,
            "agent.draft_intent_expiry_failed",
            "agent.draft_intent_expiry",
            error,
          ),
        ),
    );
    ctx.waitUntil(
      sweepExpiredSessions(env)
        .then((result) => {
          if (result.deletedSessions || result.deletedVerifications || result.deletedInvitations)
            log.info("account.session_retention", result);
        })
        .catch((error: unknown) =>
          logOutboundFailure(
            log,
            "account.session_retention_failed",
            "account.session_retention",
            error,
          ),
        ),
    );
    ctx.waitUntil(
      sweepDeletedMailSendRecords(env)
        .then((removed) => {
          if (removed) log.info("mail.send_record_retention", { removed });
        })
        .catch((error: unknown) =>
          logOutboundFailure(
            log,
            "mail.send_record_retention_failed",
            "mail.send_record_retention",
            error,
          ),
        ),
    );
    ctx.waitUntil(
      sweepUnusedOAuthClients(env).catch((error: unknown) =>
        logOutboundFailure(log, "oauth.client_cleanup_failed", "oauth.client_cleanup", error),
      ),
    );
    ctx.waitUntil(
      reconcileDomains(createDb(env.DB), env).catch((error: unknown) =>
        logOutboundFailure(log, "domains.reconcile_failed", "domains.reconcile", error),
      ),
    );
    ctx.waitUntil(
      reconcileBilling(createDb(env.DB), env, log).catch((error: unknown) =>
        logOutboundFailure(log, "billing.reconcile_crashed", "billing.reconcile", error),
      ),
    );
  },
} satisfies ExportedHandler<Env>;
