import assert from "node:assert/strict";
import { test } from "node:test";
import { eq } from "drizzle-orm";
import { createTestApp } from "../support/app.ts";
import { sendInput } from "../support/send.ts";
import { connectMcpAgent } from "../support/mcp-access.ts";
import { createDb } from "../../src/worker/db/client.ts";
import {
  mail,
  mailSendAttempt,
  operatorRestriction,
  session,
} from "../../src/worker/db/schema/index.ts";
import {
  lookupStatement,
  operatorReason,
  operatorStatements,
  type OperatorStatement,
} from "../../src/worker/operator-restrictions.ts";
import { listMailboxes, SENDING_STOPPED_MESSAGE } from "../../src/core/contracts/mail.ts";
import { plan } from "../../scripts/operator/restrict.ts";
import { appendOperatorAudit, operatorActor } from "../../scripts/operator/audit.ts";
import { withBatchFile } from "../../scripts/operator/d1.ts";
import { existsSync, mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

type Fixture = Awaited<ReturnType<typeof createTestApp>>;
const password = "correct-horse-battery";

function run(t: Fixture, statements: OperatorStatement[]) {
  return t.env.DB.batch(statements.map((s) => t.env.DB.prepare(s.sql).bind(...s.params)));
}
function operate(
  t: Fixture,
  command: Parameters<typeof operatorStatements>[0],
  subjectId: string,
  reason = "ticket 7: reported phishing",
) {
  return run(
    t,
    operatorStatements(command, { subjectId, reason, now: Date.now(), id: crypto.randomUUID() }),
  );
}
async function signIn(t: Fixture, email: string) {
  return t.request("/api/auth/sign-in/email", {
    method: "POST",
    body: JSON.stringify({ email, password }),
  });
}
const cookieOf = (response: Response) =>
  response.headers
    .getSetCookie()
    .map((value) => value.split(";")[0])
    .join("; ");
async function workspace(t: Fixture, cookie: string) {
  const current = (await (await t.request("/api/auth/get-session", { cookie })).json()) as {
    user: { id: string };
    session: { activeOrganizationId: string };
  };
  return { userId: current.user.id, organizationId: current.session.activeOrganizationId };
}

test("operator reasons and subjects are validated, and production needs confirmation", () => {
  assert.throws(() => operatorReason("short"), /8 to 500/);
  assert.throws(() => operatorReason("reported by person@example.com"), /email addresses/);
  assert.throws(() => operatorReason("line one\u0007bell"), /control/);
  assert.equal(operatorReason("  ticket 9: spam run  "), "ticket 9: spam run");
  assert.throws(
    () =>
      operatorStatements("suspend-account", {
        subjectId: "x'; DROP",
        reason: "ticket 9: spam run",
        now: 1,
        id: "a",
      }),
    /account ID/,
  );
  assert.throws(() => plan(["suspend-account", "--user", "abcdefgh12"]), /--env/);
  assert.throws(
    () =>
      plan(["stop-sending", "--env", "production", "--workspace", "abcdefgh12", "--reason", "x"]),
    /confirm-production/,
  );
  assert.throws(() => plan(["erase", "--env", "development"]), /Unknown command/);
  const planned = plan(
    [
      "stop-sending",
      "--env",
      "production",
      "--confirm-production",
      "--workspace",
      "workspace-1234",
      "--reason",
      "ticket 9: spam run",
    ],
    5,
    "fixed-id",
  );
  // Values travel as bound parameters, never inside SQL text.
  assert.ok(planned.statements.every((s) => !s.sql.includes("ticket 9")));
  assert.deepEqual(planned.statements[0]!.params, [
    "fixed-id",
    "ticket 9: spam run",
    5,
    "workspace-1234",
  ]);
  assert.throws(() => lookupStatement({}), /--email/);
});

test("lookups take the address off the command line and every command names a ticket", async () => {
  const base = ["--env", "development", "--reason", "ticket 9: abuse report"];
  // An address on the command line is refused, never looked up.
  assert.throws(
    () => plan(["lookup", "--email", "reported@example.test", ...base]),
    /off the command line/,
  );
  assert.throws(() => plan(["lookup", "--email=reported@example.test", ...base]));
  assert.throws(() => plan(["lookup", ...base]), /--email/);
  assert.throws(() => plan(["lookup", "--email", "--env", "development"]), /reason/);
  assert.throws(() => plan(["history", "--user", "abcdefgh12", "--env", "development"]), /reason/);
  // Without the value the plan asks for stdin; with it the address is a bound value only.
  assert.equal(plan(["lookup", "--email", ...base]).lookup, true);
  const looked = plan(["lookup", "--email", ...base], 1, "id", "reported@example.test");
  assert.deepEqual(looked.statements[0]!.params, ["reported@example.test"]);
  assert.equal(looked.reason, "ticket 9: abuse report");
  assert.deepEqual(plan(["history", "--workspace", "workspace-1234", ...base]).subjectIds, [
    "workspace-1234",
  ]);

  // The audit is append-only JSONL, owner-only, and refuses addresses.
  const dir = mkdtempSync(join(tmpdir(), "operator-audit-")),
    path = join(dir, "nested", "audit.jsonl");
  const entry = {
    id: "a",
    at: new Date(0).toISOString(),
    phase: "started" as const,
    actor: operatorActor({ SENLO_OPERATOR: "on-call" }),
    command: "lookup",
    environment: "production",
    dryRun: false,
    subjectIds: [],
    reason: "ticket 9: abuse report",
  };
  appendOperatorAudit(entry, path);
  appendOperatorAudit({ ...entry, phase: "finished", subjectIds: ["user-1234"], rows: 1 }, path);
  assert.throws(
    () => appendOperatorAudit({ ...entry, subjectIds: ["reported@example.test"] }, path),
    /email addresses/,
  );
  const lines = readFileSync(path, "utf8").trim().split("\n");
  assert.deepEqual(
    lines.map((line) => JSON.parse(line).phase),
    ["started", "finished"],
  );
  assert.equal(JSON.parse(lines[0]!).actor, "on-call");
  assert.equal(statSync(path).mode & 0o777, 0o600);

  // Production batches reach cf through a private file, removed afterwards.
  let seen = "";
  await withBatchFile([{ sql: "SELECT ?", params: ["reported@example.test"] }], async (file) => {
    seen = file;
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.match(readFileSync(file, "utf8"), /reported@example\.test/);
  });
  assert.equal(existsSync(seen), false);
});

test("suspension revokes sessions and agents, refuses sign-in, and lifting restores access", async (context) => {
  const t = await createTestApp();
  context.after(t.dispose);
  const email = "suspend-me@example.test";
  const { cookie } = await t.signUp(email);
  const { userId } = await workspace(t, cookie);
  const second = cookieOf(await signIn(t, email));
  const agent = await connectMcpAgent(t, cookie);
  context.after(agent.dispose);
  assert.equal((await agent.profile()).status, 200);

  // The operator finds the account by address; only IDs come back.
  const [found] = await run(t, [lookupStatement({ email: email.toUpperCase() })]);
  assert.deepEqual(Object.keys(found!.results[0] as object).sort(), [
    "organization_id",
    "role",
    "user_id",
  ]);
  assert.equal((found!.results[0] as { user_id: string }).user_id, userId);

  await operate(t, "suspend-account", userId);
  const db = createDb(t.env.DB);
  assert.equal((await db.select().from(session).where(eq(session.userId, userId))).length, 0);
  for (const old of [cookie, second])
    assert.equal((await t.request("/api/me", { cookie: old })).status, 401);
  assert.equal((await agent.profile()).status, 401);
  const refused = await signIn(t, email);
  assert.equal(refused.status, 403);
  assert.match(await refused.text(), /suspended/);
  assert.equal(cookieOf(refused).includes("session_token="), false);

  // Repeating is safe: one active row, revocation repeats.
  await operate(t, "suspend-account", userId);
  const rows = await db
    .select()
    .from(operatorRestriction)
    .where(eq(operatorRestriction.subjectId, userId));
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.kind, "account_suspension");
  assert.equal(rows[0]!.reason, "ticket 7: reported phishing");
  assert.equal(rows[0]!.liftedAt, null);

  await operate(t, "lift-account", userId, "ticket 7: appeal accepted");
  const restored = await signIn(t, email);
  assert.equal(restored.status, 200);
  assert.equal((await t.request("/api/me", { cookie: cookieOf(restored) })).status, 200);
  const [audit] = await db
    .select()
    .from(operatorRestriction)
    .where(eq(operatorRestriction.subjectId, userId));
  assert.ok(audit!.liftedAt! >= audit!.startedAt);
  assert.equal(audit!.liftReason, "ticket 7: appeal accepted");

  // A second suspension keeps the first record.
  await operate(t, "suspend-account", userId);
  assert.equal(
    (await db.select().from(operatorRestriction).where(eq(operatorRestriction.subjectId, userId)))
      .length,
    2,
  );
});

test("a sending stop refuses Send, keeps the draft and lifts cleanly", async (context) => {
  const t = await createTestApp();
  context.after(t.dispose);
  const signedUp = await t.signUp("stopped@example.test");
  const cookie = await t.verifyEmail("stopped@example.test", signedUp.cookie);
  const { organizationId } = await workspace(t, cookie);
  const boxes = listMailboxes.response.parse(
    await (await t.request("/api/mailboxes", { cookie })).json(),
  );
  assert.equal(boxes.sendingStopped, false);
  const created = await t.request("/api/mail/drafts", {
    cookie,
    method: "POST",
    body: JSON.stringify({
      requestId: crypto.randomUUID(),
      mailboxId: boxes.mailboxes[0]!.id,
      to: "recipient@example.test",
      subject: "Held",
      text: "Body",
    }),
  });
  assert.equal(created.status, 201);
  const id = ((await created.json()) as { message: { id: string } }).message.id;

  await operate(t, "stop-sending", organizationId);
  const stoppedBoxes = listMailboxes.response.parse(
    await (await t.request("/api/mailboxes", { cookie })).json(),
  );
  assert.equal(stoppedBoxes.sendingStopped, true);
  const refused = await t.request(`/api/mail/${id}/send`, {
    cookie,
    method: "POST",
    body: JSON.stringify(await sendInput(t, id)),
  });
  assert.equal(refused.status, 403);
  assert.equal(
    ((await refused.json()) as { error: { message: string } }).error.message,
    SENDING_STOPPED_MESSAGE,
  );
  const db = createDb(t.env.DB);
  const [draft] = await db.select().from(mail).where(eq(mail.id, id));
  assert.equal(draft!.folder, "drafts");
  assert.equal(draft!.deliveryState, "idle");
  assert.equal((await db.select().from(mailSendAttempt)).length, 0);
  assert.equal(t.outbox.filter((m) => m.template === "user-message").length, 0);

  // Invitations carry workspace names to any address, so they stop too.
  const invite = await t.request("/api/auth/organization/invite-member", {
    cookie,
    method: "POST",
    body: JSON.stringify({ email: "mate@example.test", role: "member" }),
  });
  assert.equal(invite.status, 403);
  assert.match(await invite.text(), /Sending is paused/);

  // Reading and drafting continue.
  assert.equal((await t.request("/api/mail", { cookie })).status, 200);

  await operate(t, "resume-sending", organizationId, "ticket 7: owner fixed the script");
  const sent = await t.request(`/api/mail/${id}/send`, {
    cookie,
    method: "POST",
    body: JSON.stringify(await sendInput(t, id)),
  });
  assert.equal(sent.status, 200, await sent.clone().text());
  assert.equal(t.outbox.filter((m) => m.template === "user-message").length, 1);
});
