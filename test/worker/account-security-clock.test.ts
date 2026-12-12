import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { authorizeAccountAction } from "../../src/core/contracts/account-security.ts";
import { SECURITY_NOW_SQL } from "../../src/worker/account-security-clock.ts";
import type { DomainProvider } from "../../src/worker/domains.ts";
import { createTestApp } from "../support/app.ts";
import { enrollFixtureAccountProtection } from "../support/account-protection.ts";

/** Pause only the final raw transaction; preflight and all SQL stay real D1. */
function holdBatch(db: D1Database, match: (queries: string[]) => boolean) {
  const originals = new WeakMap<object, D1PreparedStatement>();
  const queries = new WeakMap<object, string>();
  let entered!: () => void,
    release!: () => void,
    dispatchAt: number | null = null;
  const reached = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  function wrap(raw: D1PreparedStatement, sql: string): D1PreparedStatement {
    const statement = new Proxy(raw, {
      get(target, key) {
        if (key === "bind") return (...values: unknown[]) => wrap(target.bind(...values), sql);
        const value: unknown = Reflect.get(target, key);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    originals.set(statement, raw);
    queries.set(statement, sql);
    return statement;
  }
  const wrapped = new Proxy(db, {
    get(target, key) {
      if (key === "prepare") return (sql: string) => wrap(target.prepare(sql), sql);
      if (key === "batch")
        return async (statements: D1PreparedStatement[]) => {
          if (dispatchAt === null && match(statements.map((s) => queries.get(s) ?? ""))) {
            // The old predicate had already bound Date.now() by this checkpoint.
            dispatchAt = Date.now();
            entered();
            await gate;
          }
          return target.batch(statements.map((s) => originals.get(s) ?? s));
        };
      const value: unknown = Reflect.get(target, key);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return {
    db: wrapped,
    release,
    dispatchAt: () => dispatchAt,
    async wait() {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          reached,
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error("final SQL checkpoint not reached")), 10_000);
          }),
        ]);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    },
  };
}

async function fixture(label: string) {
  let providerCalls = 0;
  const unexpected = async (): Promise<never> => {
    throw new Error("unexpected provider method");
  };
  const provider: DomainProvider = {
    quote: async (name) => {
      providerCalls++;
      return {
        name,
        registrable: true,
        registrationAmount: 1000,
        renewalAmount: 1000,
        currency: "usd",
        reason: null,
      };
    },
    txt: unexpected,
    zone: unexpected,
    setup: unexpected,
    register: unexpected,
    registration: unexpected,
  };
  const t = await createTestApp({ APP_ENV: "staging" }, { domains: () => provider });
  try {
    const email = `clock-${label}@example.test`;
    const created = await t.signUp(email);
    const verified = await t.verifyEmail(email, created.cookie);
    const cookie = await enrollFixtureAccountProtection(t, verified, "correct-horse-battery");
    return { t, cookie, providerCalls: () => providerCalls };
  } catch (error) {
    await t.dispose();
    throw error;
  }
}

async function proof(
  t: Awaited<ReturnType<typeof createTestApp>>,
  cookie: string,
  path: string,
  body: string,
) {
  const response = await t.request(authorizeAccountAction.path, {
    cookie,
    method: "POST",
    body: JSON.stringify({
      method: "POST",
      path,
      bodySha256: createHash("sha256").update(body).digest("hex"),
    }),
  });
  assert.equal(response.status, 200, "the owned exact action must pass current preflight");
  const parsed = authorizeAccountAction.response.safeParse(await response.json());
  assert.ok(parsed.success, "proof must match the allowlisted contract");
  const row = await t.env.DB.prepare("SELECT session_id FROM account_action_proof WHERE id=?")
    .bind(parsed.data.proofId)
    .first<{ session_id: string }>();
  assert.ok(row);
  return { id: parsed.data.proofId, sessionId: row.session_id };
}

/** Move only owned expiry after the real preflight. No clock mock or long sleep. */
async function expireAfterCapturedTime(
  db: D1Database,
  kind: "proof" | "session",
  id: string,
  capturedAt: number,
) {
  const deadline = performance.now() + 1000;
  let sqlNow = capturedAt;
  do {
    const row = await db.prepare(`SELECT ${SECURITY_NOW_SQL} AS now`).first<{ now: number }>();
    assert.ok(row);
    sqlNow = row.now;
  } while (sqlNow <= capturedAt + 2 && performance.now() < deadline);
  assert.ok(sqlNow > capturedAt + 2, "actual D1 clock must advance past the captured JS witness");
  const table = kind === "proof" ? "account_action_proof" : "session";
  const expired = await db
    .prepare(`UPDATE ${table} SET expires_at=${SECURITY_NOW_SQL}-1 WHERE id=? RETURNING expires_at`)
    .bind(id)
    .first<{ expires_at: number }>();
  assert.ok(expired);
  const after = await db.prepare(`SELECT ${SECURITY_NOW_SQL} AS now`).first<{ now: number }>();
  assert.ok(after);
  assert.ok(
    expired.expires_at > capturedAt,
    "the old pre-dispatch JS timestamp would admit this expiry",
  );
  assert.ok(expired.expires_at < after.now, "the executing SQL clock must refuse the same expiry");
}

async function assertNoEffect(
  t: Awaited<ReturnType<typeof createTestApp>>,
  db: D1Database,
  proofId: string,
) {
  const domains = await db.prepare("SELECT count(*) AS n FROM mail_domain").first<{ n: number }>();
  assert.equal(domains?.n, 0, "held protected mutation must publish no domain row");
  const guard = await db.prepare("SELECT count(*) AS n FROM batch_guard").first<{ n: number }>();
  assert.equal(guard?.n, 0, "failed transaction must retain no guard");
  const receipt = await db
    .prepare("SELECT consumed_by FROM account_action_proof WHERE id=?")
    .bind(proofId)
    .first<{ consumed_by: string | null }>();
  assert.ok(receipt);
  assert.equal(receipt.consumed_by, null, "failed final authority cannot consume the action proof");
  assert.equal(
    t.logs.some((entry) => entry.level === "error"),
    false,
  );
}

for (const [kind, effect] of [
  ["proof", "mutation"],
  ["session", "provider"],
] as const)
  test(`${kind} expiry after preflight refuses a held ${effect} at SQL execution time`, async (ctx) => {
    const f = await fixture(`${kind}-${effect}`);
    ctx.after(f.t.dispose);
    const { t, cookie } = f;
    const path = effect === "mutation" ? "/api/domains" : "/api/domains/quote";
    const body = JSON.stringify({ name: "clock-expiry.example.test" });
    const action = await proof(t, cookie, path, body);
    const original = t.env.DB;
    const held = holdBatch(original, (queries) =>
      effect === "mutation"
        ? queries.some((sql) => /insert\s+into\s+["`]?mail_domain["`]?\s*\(/i.test(sql))
        : queries.some((sql) => /insert\s+into\s+batch_guard/i.test(sql)),
    );
    t.env.DB = held.db;
    const pending = t.request(path, {
      cookie,
      method: "POST",
      body,
      headers: { "X-Senlo-Action-Proof": action.id },
    });
    try {
      await held.wait();
      const captured = held.dispatchAt();
      assert.notEqual(captured, null);
      await expireAfterCapturedTime(
        original,
        kind,
        kind === "proof" ? action.id : action.sessionId,
        captured!,
      );
      held.release();
      const response = await pending;
      assert.equal(
        response.status,
        403,
        "final execution-time authority must refuse before effect",
      );
      assert.equal(f.providerCalls(), 0, "expired authority must not enter even the fake provider");
      await assertNoEffect(t, original, action.id);
    } finally {
      held.release();
      await pending.catch(() => undefined);
      t.env.DB = original;
    }
  });

test("a protection owner changed after actor admission cannot authorize the held write", async (ctx) => {
  const f = await fixture("foreign-protection");
  ctx.after(f.t.dispose);
  const { t, cookie } = f;
  const otherEmail = "clock-foreign-owner@example.test";
  await t.signUp(otherEmail);
  const foreign = await t.env.DB.prepare("SELECT id FROM user WHERE email=?")
    .bind(otherEmail)
    .first<{ id: string }>();
  assert.ok(foreign);
  const path = "/api/domains",
    body = JSON.stringify({ name: "clock-owner.example.test" });
  const action = await proof(t, cookie, path, body);
  const original = t.env.DB;
  const held = holdBatch(original, (queries) =>
    queries.some((sql) => /insert\s+into\s+["`]?mail_domain["`]?\s*\(/i.test(sql)),
  );
  t.env.DB = held.db;
  const pending = t.request(path, {
    cookie,
    method: "POST",
    body,
    headers: { "X-Senlo-Action-Proof": action.id },
  });
  try {
    await held.wait();
    await original
      .prepare("UPDATE account_session_protection SET user_id=? WHERE session_id=?")
      .bind(foreign.id, action.sessionId)
      .run();
    held.release();
    const response = await pending;
    assert.equal(response.status, 403, "final protection must belong to the current session user");
    assert.equal(f.providerCalls(), 0);
    await assertNoEffect(t, original, action.id);
  } finally {
    held.release();
    await pending.catch(() => undefined);
    t.env.DB = original;
  }
});
