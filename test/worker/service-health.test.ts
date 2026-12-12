import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { createTestApp } from "../support/app.ts";
import { createLogger, type LogFields } from "../../src/worker/observability/log.ts";
import {
  checkServiceHealth,
  HEALTH_CRON,
  HEALTH_THRESHOLDS,
  healthProblems,
  runHealthCheck,
  type HealthReport,
} from "../../src/worker/service-health.ts";

const quiet: HealthReport = {
  forwardOverdue: 0,
  automationOverdue: 0,
  heldCopiesOld: 0,
  extractionOverdue: 0,
  sendingOverdue: 0,
  sendUnknownNew: 0,
  purgeOverdue: 0,
  aiProviderFailures: 0,
  aiBudgetWaiting: 0,
  databaseBytes: 1024,
  journalBucket: "ok",
};

test("a quiet service reports counts and no problems", async () => {
  const t = await createTestApp();
  try {
    const report = await checkServiceHealth(t.env, Date.now());
    assert.equal(report.journalBucket, "ok");
    assert.deepEqual({ ...report, databaseBytes: 0 }, { ...quiet, databaseBytes: 0 });
    assert.deepEqual(healthProblems(report), []);
  } finally {
    await t.dispose();
  }
});

test("overdue purges and a missing journal bucket each log one error", async () => {
  const t = await createTestApp();
  try {
    const now = Date.now();
    await t.env.DB.prepare("INSERT INTO object_purge(object_key,retired_at) VALUES (?,?),(?,?)")
      .bind("old", now - HEALTH_THRESHOLDS.purgeOverdueMs - 1, "new", now)
      .run();
    const records: LogFields[] = [];
    const log = createLogger({}, { sink: (_, record) => records.push(record) });
    const { problems } = await runHealthCheck({ DB: t.env.DB }, log, now);
    assert.deepEqual(
      problems.map((problem) => problem.event),
      ["ops.health.purge_overdue", "ops.health.journal_bucket"],
    );
    assert.deepEqual(
      records.map((record) => [record.level, record.event]),
      [
        ["info", "ops.health"],
        ["error", "ops.health.purge_overdue"],
        ["error", "ops.health.journal_bucket"],
      ],
    );
    assert.equal(records[1]!.count, 1);
    // Counts only: no object keys leave the database.
    assert.ok(!JSON.stringify(records).includes('"old"'));
  } finally {
    await t.dispose();
  }
});

test("each signal has its own event name and threshold", () => {
  const gb = 1024 ** 3;
  const events = (report: Partial<HealthReport>) =>
    healthProblems({ ...quiet, ...report }).map((problem) => problem.event);
  assert.deepEqual(events({ forwardOverdue: 1 }), ["ops.health.forward_stuck"]);
  assert.deepEqual(events({ automationOverdue: 1 }), ["ops.health.automation_call_stuck"]);
  assert.deepEqual(events({ heldCopiesOld: 2 }), ["ops.health.held_copies_waiting"]);
  assert.deepEqual(events({ extractionOverdue: 1 }), ["ops.health.extraction_stuck"]);
  assert.deepEqual(events({ sendingOverdue: 1 }), ["ops.health.send_stuck"]);
  assert.deepEqual(events({ sendUnknownNew: 1 }), ["ops.health.send_unknown"]);
  assert.deepEqual(events({ aiProviderFailures: 4 }), []);
  assert.deepEqual(events({ aiProviderFailures: 5 }), ["ops.health.ai_unavailable"]);
  assert.deepEqual(events({ aiBudgetWaiting: 20 }), ["ops.health.ai_budget_exhausted"]);
  assert.deepEqual(events({ databaseBytes: 3.9 * gb }), []);
  assert.deepEqual(healthProblems({ ...quiet, databaseBytes: 5 * gb })[0]?.fields, {
    databaseBytes: 5 * gb,
    revisit: true,
  });
  assert.deepEqual(events({ journalBucket: "failed" }), ["ops.health.journal_bucket"]);
});

test("the hourly cron is declared in the Worker config", () => {
  assert.ok(readFileSync("cloudflare.config.ts", "utf8").includes(`schedule: "${HEALTH_CRON}"`));
});
