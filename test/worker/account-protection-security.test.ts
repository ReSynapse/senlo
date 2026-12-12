import assert from "node:assert/strict";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { test } from "node:test";
import {
  accountSecurityStatus,
  startAccountEnrollment,
  confirmAccountEnrollment,
  getAccountSecurity,
  verifyAccountPrimary,
  verifyAccountFactor,
  recoverAccountFactor,
  authorizeAccountAction,
  revokeAccountSessions,
} from "../../src/core/contracts/account-security.ts";
import { createForwardDestination } from "../../src/core/contracts/mail-forwarding.ts";
import { createTestApp, mergeCookies, ORIGIN } from "../support/app.ts";
import type { AppBindings } from "../../src/worker/env.ts";
import { journalEntries } from "../support/erasure-journal.ts";

// Independent RFC4226 oracle. Production verification is not used to generate
// expected codes. Decode the standard setup key, then use Node's HMAC primitive.
function authenticatorCode(manualKey: string, counter: number) {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = 0,
    value = 0;
  const bytes: number[] = [];
  for (const character of manualKey) {
    const digit = alphabet.indexOf(character);
    assert.ok(digit >= 0, "synthetic enrollment key must use standard base32");
    value = (value << 5) | digit;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((value >>> bits) & 255);
    }
  }
  const moving = Buffer.alloc(8);
  moving.writeBigUInt64BE(BigInt(counter));
  const digest = createHmac("sha1", Buffer.from(bytes)).update(moving).digest();
  const offset = digest[digest.length - 1]! & 15;
  return ((digest.readUInt32BE(offset) & 0x7fffffff) % 1_000_000).toString().padStart(6, "0");
}
const currentCounter = () => Math.floor(Date.now() / 30_000);
const password = "correct-horse-battery";
const generation = "independent-security-generation-1";
const factorKey = "independent-test-factor-key-at-least-32-characters";
type Fixture = Awaited<ReturnType<typeof createTestApp>>;

async function fixture(email: string) {
  const t = await createTestApp({
    APP_ENV: "staging",
    AUTH_SECURITY_GENERATION: generation,
    ACCOUNT_FACTOR_KEY: factorKey,
  } as Partial<AppBindings>);
  try {
    // Explicit independently owned environment admission. Missing this fence is
    // tested separately; it must never be synthesized from restored account rows.
    await t.env.DB.prepare(
      "INSERT INTO account_security_environment(id,generation) VALUES('primary',?)",
    )
      .bind(generation)
      .run();
    const created = await t.signUp(email, "Independent Security Fixture");
    const cookie = await t.verifyEmail(email, created.cookie);
    return { t, cookie, email };
  } catch (error) {
    await t.dispose();
    throw error;
  }
}
async function requestJson(t: Fixture, path: string, cookie: string, body?: unknown) {
  return t.request(path, {
    cookie,
    ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
  });
}
async function status(t: Fixture, cookie: string) {
  const response = await requestJson(t, getAccountSecurity.path, cookie);
  assert.equal(response.status, 200, "owned security status should be readable");
  const parsed = accountSecurityStatus.safeParse(await response.json());
  assert.ok(parsed.success, "security status must match the allowlisted contract");
  return parsed.data;
}
async function primary(t: Fixture, cookie: string) {
  const response = await requestJson(t, verifyAccountPrimary.path, cookie, { password });
  assert.equal(response.status, 200, "current primary proof should succeed");
  return mergeCookies(cookie, response);
}
async function enroll(t: Fixture, cookie: string) {
  cookie = await primary(t, cookie);
  const response = await requestJson(t, startAccountEnrollment.path, cookie, {});
  assert.equal(response.status, 200, "owned first enrollment should start");
  const parsed = startAccountEnrollment.response.safeParse(await response.json());
  assert.ok(parsed.success, "enrollment response must match the secret-bearing contract");
  const enrollment = parsed.data;
  const verified = await requestJson(t, confirmAccountEnrollment.path, cookie, {
    enrollmentId: enrollment.enrollmentId,
    code: authenticatorCode(enrollment.manualKey, currentCounter()),
    recoverySaved: true,
  });
  assert.equal(verified.status, 200, "independent authenticator should verify");
  cookie = mergeCookies(cookie, verified);
  assert.equal((await status(t, cookie)).state, "assured");
  return { cookie, enrollment };
}
async function login(t: Fixture, email: string) {
  const response = await requestJson(t, "/api/auth/sign-in/email", "", { email, password });
  assert.equal(response.status, 200, "real primary login should create a restricted session");
  const cookie = mergeCookies("", response);
  assert.equal((await status(t, cookie)).state, "challenge-required");
  return cookie;
}
const businessTables = [
  "mail",
  "mail_original",
  "mail_send_attempt",
  "mail_import_job",
  "forward_destination",
  "forward_rule",
  "notion_connection",
  "notion_task",
] as const;
async function census(t: Fixture) {
  const rows = await t.env.DB.batch(
    businessTables.map((name) => t.env.DB.prepare(`SELECT count(*) AS n FROM "${name}"`)),
  );
  return rows.map((row) => (row.results[0] as { n: number } | undefined)?.n);
}
async function assuredSessions(t: Fixture) {
  const rows = await t.env.DB.prepare(
    "SELECT p.session_id FROM account_session_protection p JOIN account_security s ON s.user_id=p.user_id WHERE p.factor_at IS NOT NULL AND p.epoch=s.epoch ORDER BY p.session_id",
  ).all<{ session_id: string }>();
  return rows.results.map((row) => row.session_id);
}
async function assuredCount(t: Fixture) {
  const row = await t.env.DB.prepare(
    "SELECT count(*) AS n FROM account_session_protection p JOIN account_security s ON s.user_id=p.user_id WHERE p.factor_at IS NOT NULL AND p.epoch=s.epoch",
  ).first<{ n: number }>();
  return row!.n;
}
async function expectError(response: Response, expected: number, code?: string) {
  assert.equal(response.status, expected, "request must fail at the protection boundary");
  if (code) {
    const body = (await response.json()) as { error?: { code?: unknown } };
    assert.equal(body.error?.code, code, "request must have the specific no-effect denial");
  }
}

/** One fixture-only hold at the actual SQL dispatch. Values never leave the
 * binding, and both individual statements and D1.batch retain real execution. */
function holdSql(db: D1Database, matches: (sql: string) => boolean) {
  let reached!: () => void,
    release!: () => void,
    held = false;
  const entered = new Promise<void>((resolve) => {
    reached = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const underlying = new WeakMap<object, D1PreparedStatement>();
  const queries = new WeakMap<object, string>();
  async function before(sql: string) {
    if (!held && matches(sql)) {
      held = true;
      reached();
      await gate;
    }
  }
  function statement(raw: D1PreparedStatement, sql: string): D1PreparedStatement {
    const wrapped = new Proxy(raw, {
      get(target, key) {
        if (key === "bind") return (...values: unknown[]) => statement(target.bind(...values), sql);
        if (key === "all" || key === "run" || key === "first" || key === "raw")
          return async (...args: unknown[]) => {
            await before(sql);
            const execute = Reflect.get(target, key) as (...input: unknown[]) => Promise<unknown>;
            return execute.apply(target, args);
          };
        const value: unknown = Reflect.get(target, key);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    underlying.set(wrapped, raw);
    queries.set(wrapped, sql);
    return wrapped;
  }
  const wrapped = new Proxy(db, {
    get(target, key) {
      if (key === "prepare") return (sql: string) => statement(target.prepare(sql), sql);
      if (key === "batch")
        return async (statements: D1PreparedStatement[]) => {
          for (const item of statements) await before(queries.get(item) ?? "");
          return target.batch(statements.map((item) => underlying.get(item) ?? item));
        };
      const value: unknown = Reflect.get(target, key);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return {
    db: wrapped,
    release,
    async wait() {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          entered,
          new Promise<never>((_, reject) => {
            timer = setTimeout(
              () => reject(new Error("synthetic SQL checkpoint was not reached")),
              10_000,
            );
          }),
        ]);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    },
  };
}

test("old-password login held after verification cannot capture reset's new epoch", async (ctx) => {
  const f = await fixture("independent-reset-race@example.test");
  ctx.after(f.t.dispose);
  const { t, email } = f;
  await enroll(t, f.cookie);
  const requested = await requestJson(t, "/api/auth/request-password-reset", "", {
    email,
    redirectTo: "https://app.test/reset-password",
  });
  assert.equal(requested.status, 200);
  const link = t.lastEmail(email)?.link;
  assert.ok(link, "synthetic reset should produce captured email");
  const resetUrl = new URL(link);
  const token = new URLSearchParams(resetUrl.hash.slice(1)).get("token");
  assert.ok(token, "captured reset has an opaque token");
  const original = t.env.DB;
  const held = holdSql(original, (sql) => /insert\s+into\s+["`]?session["`]?\s*\(/i.test(sql));
  t.env.DB = held.db;
  const pending = requestJson(t, "/api/auth/sign-in/email", "", { email, password });
  try {
    await held.wait();
    const reset = await requestJson(t, "/api/auth/reset-password", "", {
      token,
      newPassword: password + "-reset",
    });
    assert.equal(reset.status, 200, "reset must commit through the real credential barrier");
    held.release();
    const stale = await pending;
    const staleCookie = mergeCookies("", stale);
    assert.notEqual((await requestJson(t, "/api/mailboxes", staleCookie)).status, 200);
    const row = await original
      .prepare(
        "SELECT count(*) AS n FROM account_session_protection p JOIN account_security s ON s.user_id=p.user_id WHERE p.epoch=s.epoch AND (p.primary_at IS NOT NULL OR p.factor_at IS NOT NULL)",
      )
      .first<{ n: number }>();
    assert.equal(row!.n, 0, "held pre-reset credential cannot stamp current authority");
    const obsolete = await requestJson(t, "/api/auth/sign-in/email", "", { email, password });
    assert.equal(obsolete.status, 401);
    const current = await requestJson(t, "/api/auth/sign-in/email", "", {
      email,
      password: password + "-reset",
    });
    assert.equal(current.status, 200);
    assert.equal((await status(t, mergeCookies("", current))).state, "challenge-required");
  } finally {
    held.release();
    await pending.catch(() => undefined);
    t.env.DB = original;
  }
});

test("hosted verification sessions cannot self-enroll without fresh primary or use raw private auth", async (ctx) => {
  const f = await fixture("independent-bootstrap@example.test");
  ctx.after(f.t.dispose);
  const { t, cookie } = f;
  // Unenrolled accounts open the app without a factor (ADR 0171), yet cannot enroll
  // from a verification session alone.
  const optional = await status(t, cookie);
  assert.deepEqual([optional.state, optional.mandatory], ["unenrolled", false]);
  assert.equal((await requestJson(t, startAccountEnrollment.path, cookie, {})).status, 403);
  assert.equal((await requestJson(t, "/api/mailboxes", cookie)).status, 200);
  // An account that requires its factor (operator-required here) keeps the full gate.
  await t.env.DB.prepare(
    "UPDATE account_security SET required=1 WHERE user_id=(SELECT id FROM user WHERE email=?)",
  )
    .bind(f.email)
    .run();
  const initial = await status(t, cookie);
  assert.equal(initial.state, "setup-required");
  assert.equal(initial.mandatory, true);
  assert.equal(initial.primaryReady, false);
  const before = await census(t);
  assert.equal((await requestJson(t, startAccountEnrollment.path, cookie, {})).status, 403);
  assert.equal((await requestJson(t, "/api/mailboxes", cookie)).status, 403);
  const org = await t.env.DB.prepare("SELECT id FROM organization LIMIT 1").first<{ id: string }>();
  assert.ok(org);
  const raw: { path: string; body?: unknown }[] = [
    { path: "/api/auth/organization/list" },
    { path: "/api/auth/organization/get-full-organization?organizationId=" + org.id },
    { path: "/api/auth/organization/set-active", body: { organizationId: org.id } },
    {
      path: "/api/auth/update-user",
      body: { name: "Forbidden private change", twoFactorEnabled: true },
    },
    {
      path: "/api/auth/change-password",
      body: { currentPassword: password, newPassword: password + "-changed" },
    },
    { path: "/api/auth/list-sessions" },
    { path: "/api/auth/token" },
    { path: "/api/auth/oauth2/consent", body: { accept: true, oauth_query: "client_id=missing" } },
  ];
  for (const item of raw)
    await expectError(await requestJson(t, item.path, cookie, item.body), 403);
  assert.deepEqual(await census(t), before);
  assert.equal(await assuredCount(t), 0);
  for (const path of ["verify-totp", "verify-backup-code", "disable", "generate-backup-codes"]) {
    const response = await requestJson(t, "/api/auth/two-factor/" + path, cookie, {
      code: "000000",
      password,
      trustDevice: true,
    });
    assert.ok(
      response.status === 403 || response.status === 404,
      "alternate factor endpoints must be closed",
    );
  }
  const serverOnly = await requestJson(t, "/api/auth/set-password", cookie, {
    newPassword: password + "-changed",
  });
  assert.ok(
    serverOnly.status === 403 || serverOnly.status === 404,
    "server-only credential methods stay off HTTP",
  );
});

test("one moving-step code cannot assure two real primary sessions", async (ctx) => {
  const f = await fixture("independent-totp-race@example.test");
  ctx.after(f.t.dispose);
  const { t, email } = f;
  const setup = await enroll(t, f.cookie);
  const first = await login(t, email),
    second = await login(t, email);
  const before = await census(t),
    assuredBefore = await assuredCount(t);
  // Enrollment used the current step; the next step is valid within the fixed
  // reviewed tolerance, without a sleep or changing production clock policy.
  const code = authenticatorCode(setup.enrollment.manualKey, currentCounter() + 1);
  const cookies = [first, second];
  const responses = await Promise.all(
    cookies.map((cookie) => requestJson(t, verifyAccountFactor.path, cookie, { code })),
  );
  assert.equal(responses.filter((response) => response.status === 200).length, 1);
  assert.equal(await assuredCount(t), assuredBefore + 1);
  for (let index = 0; index < responses.length; index++) {
    const response = responses[index]!;
    if (response.status !== 200) {
      assert.ok(response.status === 403 || response.status === 409 || response.status === 429);
      assert.notEqual((await status(t, cookies[index]!)).state, "assured");
    }
  }
  const third = await login(t, email);
  assert.notEqual((await requestJson(t, verifyAccountFactor.path, third, { code })).status, 200);
  assert.equal(await assuredCount(t), assuredBefore + 1);
  assert.deepEqual(await census(t), before);
});

test("one offline recovery code grants only one restricted repair ceremony", async (ctx) => {
  const f = await fixture("independent-recovery-race@example.test");
  ctx.after(f.t.dispose);
  const { t, email } = f;
  const setup = await enroll(t, f.cookie);
  const cookies = [await login(t, email), await login(t, email)];
  const code = setup.enrollment.recoveryCodes[0]!;
  const before = await census(t),
    assuredBefore = await assuredSessions(t);
  const responses = await Promise.all(
    cookies.map((cookie) => requestJson(t, recoverAccountFactor.path, cookie, { code })),
  );
  const winner = responses.findIndex((response) => response.status === 200);
  assert.ok(winner >= 0);
  assert.equal(responses.filter((response) => response.status === 200).length, 1);
  const repairCookie = mergeCookies(cookies[winner]!, responses[winner]!);
  assert.equal((await status(t, repairCookie)).state, "recovery-required");
  assert.ok(
    (await assuredSessions(t)).every((id) => assuredBefore.includes(id)),
    "offline recovery cannot mint any business assurance",
  );
  assert.equal((await requestJson(t, "/api/mailboxes", repairCookie)).status, 403);
  assert.notEqual(
    (await requestJson(t, recoverAccountFactor.path, repairCookie, { code })).status,
    200,
  );
  assert.deepEqual(await census(t), before);
  const begin = await requestJson(t, startAccountEnrollment.path, repairCookie, {});
  assert.equal(begin.status, 200, "repair authority can replace the lost factor");
  const parsed = startAccountEnrollment.response.safeParse(await begin.json());
  assert.ok(parsed.success, "repair enrollment response must be bounded");
  const completed = await requestJson(t, confirmAccountEnrollment.path, repairCookie, {
    enrollmentId: parsed.data.enrollmentId,
    code: authenticatorCode(parsed.data.manualKey, currentCounter()),
    recoverySaved: true,
  });
  assert.equal(completed.status, 200);
  const current = mergeCookies(repairCookie, completed);
  assert.equal((await status(t, current)).state, "assured");
  assert.notEqual((await requestJson(t, "/api/mailboxes", setup.cookie)).status, 200);
  assert.notEqual((await requestJson(t, "/api/mailboxes", cookies[1 - winner]!)).status, 200);
});

test("factor computation held before its batch cannot consume or promote after revoke-all", async (ctx) => {
  const f = await fixture("independent-promotion-race@example.test");
  ctx.after(f.t.dispose);
  const { t, email } = f;
  const setup = await enroll(t, f.cookie);
  const bootstrap = await login(t, email);
  const code = authenticatorCode(setup.enrollment.manualKey, currentCounter() + 1);
  const revokeBody = "{}";
  const revokeProof = await boundProof(
    t,
    setup.cookie,
    "POST",
    revokeAccountSessions.path,
    revokeBody,
  );
  const original = t.env.DB;
  const prior = await original
    .prepare("SELECT last_step FROM account_factor LIMIT 1")
    .first<{ last_step: number }>();
  assert.ok(prior);
  const held = holdSql(
    original,
    (sql) => /update\s+["`]?account_factor["`]?/i.test(sql) && /last_step/i.test(sql),
  );
  t.env.DB = held.db;
  const pending = requestJson(t, verifyAccountFactor.path, bootstrap, { code });
  try {
    await held.wait();
    const revoked = await t.request(revokeAccountSessions.path, {
      method: "POST",
      cookie: setup.cookie,
      body: revokeBody,
      headers: { "X-Senlo-Action-Proof": revokeProof },
    });
    assert.equal(revoked.status, 200);
    held.release();
    const stale = await pending;
    assert.ok(
      [401, 403, 409, 429].includes(stale.status),
      "raced factor promotion must deliberately refuse",
    );
    const current = await original
      .prepare("SELECT last_step FROM account_factor LIMIT 1")
      .first<{ last_step: number }>();
    assert.equal(
      current?.last_step,
      prior.last_step,
      "refused atomic promotion cannot consume a moving step",
    );
    assert.equal(await assuredCount(t), 0, "revocation leaves no old or newly promoted assurance");
    assert.notEqual(
      (await requestJson(t, "/api/mailboxes", mergeCookies(bootstrap, stale))).status,
      200,
    );
  } finally {
    held.release();
    await pending.catch(() => undefined);
    t.env.DB = original;
  }
});

test("action proofs bind exact serialized body, query, session and a one-use server reservation", async (ctx) => {
  const f = await fixture("independent-action-proof@example.test");
  ctx.after(f.t.dispose);
  const { t } = f;
  const setup = await enroll(t, f.cookie);
  const body = JSON.stringify({
    id: crypto.randomUUID(),
    address: "proof-destination@example.test",
  });
  const path = createForwardDestination.path;
  const proofResponse = await requestJson(t, authorizeAccountAction.path, setup.cookie, {
    method: "POST",
    path,
    bodySha256: createHash("sha256").update(body).digest("hex"),
  });
  assert.equal(proofResponse.status, 200, "recent factor may mint one exact proof");
  const parsed = authorizeAccountAction.response.safeParse(await proofResponse.json());
  assert.ok(parsed.success);
  const proof = parsed.data.proofId;
  const before = await census(t),
    messagesBefore = t.outbox.length;
  const send = (query: string, bytes: string) =>
    t.request(path + query, {
      method: "POST",
      cookie: setup.cookie,
      body: bytes,
      headers: { "X-Senlo-Action-Proof": proof, "cf-ray": "reused-untrusted-request-label" },
    });
  await expectError(await send("?unexpected=1", body), 403, "action_proof_required");
  await expectError(await send("", body.replace("{", "{ ")), 403, "action_proof_required");
  assert.deepEqual(await census(t), before);
  assert.equal(t.outbox.length, messagesBefore);
  assert.equal((await send("", body)).status, 200);
  const after = await census(t),
    sent = t.outbox.length;
  await expectError(await send("", body), 403, "action_proof_required");
  assert.deepEqual(await census(t), after);
  assert.equal(t.outbox.length, sent);
  const logs = JSON.stringify(t.logs);
  for (const [category, secret] of [
    ["password", password],
    ["authenticator secret", setup.enrollment.manualKey],
    ["authenticator URI", setup.enrollment.totpUri],
    ...setup.enrollment.recoveryCodes.map((value) => ["offline recovery code", value]),
  ])
    assert.ok(!logs.includes(secret!), `logs must not contain synthetic ${category}`);
});

test("real mailbox bulk export requires a bound proof and aged assurance can step up with a fresh factor", async (ctx) => {
  const f = await fixture("independent-bulk-export@example.test");
  ctx.after(f.t.dispose);
  const { t } = f;
  const setup = await enroll(t, f.cookie);
  const mailbox = await t.env.DB.prepare("SELECT id FROM mailbox LIMIT 1").first<{ id: string }>();
  assert.ok(mailbox);
  const path = "/api/mailboxes/" + mailbox.id + "/export";
  await expectError(await t.request(path, { cookie: setup.cookie }), 403, "action_proof_required");
  const now = Date.now();
  await t.env.DB.prepare(
    "UPDATE account_session_protection SET primary_at=?,factor_at=? WHERE factor_at IS NOT NULL",
  )
    .bind(now - 20 * 60_000, now - 6 * 60_000)
    .run();
  const action = {
    method: "GET",
    path,
    bodySha256: createHash("sha256").update("").digest("hex"),
  };
  await expectError(
    await requestJson(t, authorizeAccountAction.path, setup.cookie, action),
    403,
    "mfa_step_up_required",
  );
  const stepped = await requestJson(t, authorizeAccountAction.path, setup.cookie, {
    ...action,
    code: authenticatorCode(setup.enrollment.manualKey, currentCounter() + 1),
  });
  assert.equal(
    stepped.status,
    200,
    "an assured session's fresh factor must complete the advertised code step-up",
  );
  const parsed = authorizeAccountAction.response.safeParse(await stepped.json());
  assert.ok(parsed.success);
  const exported = await t.request(path, {
    cookie: setup.cookie,
    headers: { "X-Senlo-Action-Proof": parsed.data.proofId },
  });
  assert.equal(exported.status, 200);
  await expectError(
    await t.request(path, {
      cookie: setup.cookie,
      headers: { "X-Senlo-Action-Proof": parsed.data.proofId },
    }),
    403,
    "action_proof_required",
  );
});

async function boundProof(
  t: Fixture,
  cookie: string,
  method: "GET" | "POST",
  path: string,
  body = "",
) {
  const response = await requestJson(t, authorizeAccountAction.path, cookie, {
    method,
    path,
    bodySha256: createHash("sha256").update(body).digest("hex"),
  });
  assert.equal(response.status, 200, "reviewed action should receive a current bound proof");
  const parsed = authorizeAccountAction.response.safeParse(await response.json());
  assert.ok(parsed.success, "action-proof response must match its allowlist");
  return parsed.data.proofId;
}
async function redirectedTo(response: Response) {
  const header = response.headers.get("location");
  if (header) return new URL(header, ORIGIN);
  const body = (await response.json()) as { url?: unknown };
  assert.equal(typeof body.url, "string", "OAuth response must contain a redirect target");
  return new URL(body.url as string, ORIGIN);
}
type OAuthTokens = { access_token: string; refresh_token: string };
async function tokenSet(response: Response) {
  assert.equal(response.status, 200, "owned OAuth token exchange should succeed");
  const data = (await response.json()) as Partial<OAuthTokens>;
  assert.equal(typeof data.access_token, "string", "OAuth response has an access token");
  assert.equal(typeof data.refresh_token, "string", "OAuth response has a refresh token");
  return data as OAuthTokens;
}
async function mcpProfileStatus(t: Fixture, accessToken: string) {
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url === ORIGIN + "/api/auth/jwks")
        throw new Error("The MCP route fetched its own key set over HTTP.");
      return originalFetch(input, init);
    };
    const response = await t.request("/api/mcp", {
      method: "POST",
      headers: {
        authorization: `Bearer ${accessToken}`,
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2025-11-25",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "get_profile", arguments: {} },
      }),
    });
    return response.status;
  } finally {
    globalThis.fetch = originalFetch;
  }
}

test("credential revocation blocks cached OAuth refresh replay even after primary reauthentication", async (ctx) => {
  const f = await fixture("independent-refresh-replay@example.test");
  ctx.after(f.t.dispose);
  const { t } = f;
  const setup = await enroll(t, f.cookie);
  const callback = "https://independent-client.example.test/callback";
  const scope = "openid profile offline_access profile:read";
  const registered = await requestJson(t, "/api/auth/oauth2/register", "", {
    client_name: "Independent refresh boundary",
    redirect_uris: [callback],
    token_endpoint_auth_method: "none",
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    scope,
  });
  assert.equal(registered.status, 201);
  const client = (await registered.json()) as { client_id?: unknown };
  assert.equal(typeof client.client_id, "string");
  const clientId = client.client_id as string;
  const verifier = randomBytes(32).toString("base64url");
  const query = new URLSearchParams({
    client_id: clientId,
    redirect_uri: callback,
    response_type: "code",
    scope,
    state: crypto.randomUUID(),
    prompt: "consent",
    resource: ORIGIN + "/api/mcp",
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
  });
  const authorizePath = "/api/auth/oauth2/authorize?" + query;
  let authorized = await t.request(authorizePath, {
    cookie: setup.cookie,
    headers: { accept: "text/html" },
  });
  if (authorized.status === 403) {
    await expectError(authorized, 403, "action_proof_required");
    const proof = await boundProof(t, setup.cookie, "GET", authorizePath);
    authorized = await t.request(authorizePath, {
      cookie: setup.cookie,
      headers: { accept: "text/html", "X-Senlo-Action-Proof": proof },
    });
  }
  const consent = await redirectedTo(authorized);
  assert.equal(consent.pathname, "/consent");
  const consentCookie = mergeCookies(setup.cookie, authorized);
  const decisionBody = JSON.stringify({ accept: true, oauth_query: consent.search.slice(1) });
  const consentProof = await boundProof(
    t,
    consentCookie,
    "POST",
    "/api/auth/oauth2/consent",
    decisionBody,
  );
  const decision = await t.request("/api/auth/oauth2/consent", {
    method: "POST",
    cookie: consentCookie,
    body: decisionBody,
    headers: { "X-Senlo-Action-Proof": consentProof },
  });
  if (decision.status !== 200) {
    const failure = (await decision
      .clone()
      .json()
      .catch(() => null)) as {
      error?: { code?: unknown };
      code?: unknown;
    } | null;
    const code = failure?.error?.code ?? failure?.code;
    const categories = new Map([
      ["action_proof_required", "exact action proof refused"],
      ["account_protection_required", "current factor assurance refused"],
      ["security_conflict", "security state changed"],
      ["INVALID_ORIGIN", "request origin refused"],
      ["INVALID_REQUEST", "OAuth request refused"],
      ["INVALID_CLIENT", "OAuth client refused"],
      ["INVALID_GRANT", "OAuth grant refused"],
    ]);
    assert.fail(
      categories.get(typeof code === "string" ? code : "") ??
        "reviewed OAuth consent failed with an unclassified safe error",
    );
  }
  const redirect = await redirectedTo(decision);
  assert.equal(redirect.origin + redirect.pathname, callback);
  const code = redirect.searchParams.get("code");
  assert.ok(code, "reviewed OAuth consent yields an authorization code");
  const exchange = (body: Record<string, string>) =>
    t.request("/api/auth/oauth2/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(body).toString(),
    });
  const original = await tokenSet(
    await exchange({
      grant_type: "authorization_code",
      client_id: clientId,
      code,
      code_verifier: verifier,
      redirect_uri: callback,
      resource: ORIGIN + "/api/mcp",
    }),
  );
  const refresh = (refreshToken: string) =>
    exchange({
      grant_type: "refresh_token",
      client_id: clientId,
      refresh_token: refreshToken,
      resource: ORIGIN + "/api/mcp",
    });
  const rotated = await tokenSet(await refresh(original.refresh_token));
  const replay = await tokenSet(await refresh(original.refresh_token));
  assert.ok(
    replay.access_token === rotated.access_token,
    "valid retry uses the cached rotation response",
  );
  assert.ok(
    replay.refresh_token === rotated.refresh_token,
    "valid retry returns the same rotated credential",
  );
  assert.equal(
    await mcpProfileStatus(t, rotated.access_token),
    200,
    "the freshly consented current grant must work before security revocation",
  );
  const changePath = "/api/auth/change-password";
  const newPassword = password + "-rotated";
  const changeBody = JSON.stringify({
    currentPassword: password,
    newPassword,
    revokeOtherSessions: false,
  });
  const changeProof = await boundProof(t, setup.cookie, "POST", changePath, changeBody);
  const changed = await t.request(changePath, {
    method: "POST",
    cookie: setup.cookie,
    body: changeBody,
    headers: { "X-Senlo-Action-Proof": changeProof },
  });
  assert.equal(
    changed.status,
    200,
    "reviewed credential mutation must finish with its revocation barrier",
  );
  let currentCookie = mergeCookies(setup.cookie, changed);
  const observed = await requestJson(t, getAccountSecurity.path, currentCookie);
  if (observed.status === 401) {
    const newLogin = await requestJson(t, "/api/auth/sign-in/email", "", {
      email: f.email,
      password: newPassword,
    });
    assert.equal(newLogin.status, 200);
    currentCookie = mergeCookies("", newLogin);
  } else assert.equal(observed.status, 200);
  const primaryAgain = await requestJson(t, verifyAccountPrimary.path, currentCookie, {
    password: newPassword,
  });
  assert.equal(primaryAgain.status, 200);
  currentCookie = mergeCookies(currentCookie, primaryAgain);
  const factorAgain = await requestJson(t, verifyAccountFactor.path, currentCookie, {
    code: authenticatorCode(setup.enrollment.manualKey, currentCounter() + 1),
  });
  assert.equal(factorAgain.status, 200);
  currentCookie = mergeCookies(currentCookie, factorAgain);
  assert.equal((await status(t, currentCookie)).state, "assured");
  for (const prior of [original.refresh_token, rotated.refresh_token]) {
    const refused = await refresh(prior);
    assert.ok(
      [400, 401, 403].includes(refused.status),
      "reauthentication cannot resurrect a retired refresh family",
    );
    const body = (await refused.json()) as Record<string, unknown>;
    assert.ok(
      !("access_token" in body) && !("refresh_token" in body),
      "retired cached credentials stay unavailable",
    );
  }
  assert.equal(
    await mcpProfileStatus(t, rotated.access_token),
    401,
    "reauthenticating the same session cannot revive its previously issued JWT",
  );
  const revokeBody = "{}";
  const revokeProof = await boundProof(
    t,
    currentCookie,
    "POST",
    revokeAccountSessions.path,
    revokeBody,
  );
  const revoked = await t.request(revokeAccountSessions.path, {
    method: "POST",
    cookie: currentCookie,
    body: revokeBody,
    headers: { "X-Senlo-Action-Proof": revokeProof },
  });
  assert.equal(revoked.status, 200);
  // Revoking every session is journalled for restore replay (ADR 0157).
  assert.equal(
    (await journalEntries(t.env)).filter((entry) => entry.kind === "sessions_revoked").length,
    1,
  );
  const before = await census(t);
  for (const prior of [original.refresh_token, rotated.refresh_token]) {
    const refused = await refresh(prior);
    assert.ok(
      [400, 401, 403].includes(refused.status),
      "revoked refresh must be a deliberate refusal",
    );
    const body = (await refused.json()) as Record<string, unknown>;
    assert.ok(
      !("access_token" in body) && !("refresh_token" in body),
      "revocation cannot return cached credentials",
    );
  }
  assert.equal(
    await mcpProfileStatus(t, rotated.access_token),
    401,
    "revoked JWT must fail before even read-only SDK dispatch",
  );
  assert.deepEqual(await census(t), before);
});

test("restored factor/code history and missing pre-MFA rows cannot self-admit a new service generation", async (ctx) => {
  const f = await fixture("independent-restored-generation@example.test");
  ctx.after(f.t.dispose);
  const { t, email } = f;
  const setup = await enroll(t, f.cookie);
  const before = await census(t);
  const env = t.env as AppBindings & { AUTH_SECURITY_GENERATION: string };
  env.AUTH_SECURITY_GENERATION = "independent-security-generation-2";
  const closed = await requestJson(t, getAccountSecurity.path, setup.cookie);
  if (closed.status === 200) {
    const parsed = accountSecurityStatus.safeParse(await closed.json());
    assert.ok(parsed.success);
    assert.equal(parsed.data.state, "recovery-required");
    assert.equal(parsed.data.operatorRecoveryRequired, true);
    assert.equal(parsed.data.primaryReady, false);
    assert.equal(parsed.data.recentUntil, null);
  } else
    assert.ok(
      [401, 403, 503].includes(closed.status),
      "restored global environment mismatch stays closed",
    );
  // Admit only the global environment, not this restored user's factor/repair
  // history. An operator's service-level fence is not a per-account recovery.
  await t.env.DB.prepare("UPDATE account_security_environment SET generation=? WHERE id='primary'")
    .bind(env.AUTH_SECURITY_GENERATION)
    .run();
  const signed = await requestJson(t, "/api/auth/sign-in/email", "", { email, password });
  const currentCookie = mergeCookies("", signed);
  const refused = (response: Response) =>
    assert.ok(
      [401, 403, 409, 503].includes(response.status),
      "restored account authority needs explicit independent operator recovery",
    );
  refused(
    await requestJson(t, verifyAccountFactor.path, currentCookie, {
      code: authenticatorCode(setup.enrollment.manualKey, currentCounter() + 1),
    }),
  );
  refused(
    await requestJson(t, recoverAccountFactor.path, currentCookie, {
      code: setup.enrollment.recoveryCodes[0],
    }),
  );
  refused(await requestJson(t, startAccountEnrollment.path, currentCookie, {}));
  refused(await requestJson(t, "/api/mailboxes", currentCookie));
  const owner = await t.env.DB.prepare("SELECT id FROM user WHERE email=?")
    .bind(email)
    .first<{ id: string }>();
  assert.ok(owner);
  await t.env.DB.batch([
    t.env.DB.prepare("DELETE FROM account_action_proof WHERE user_id=?").bind(owner.id),
    t.env.DB.prepare("DELETE FROM account_session_protection WHERE user_id=?").bind(owner.id),
    t.env.DB.prepare("DELETE FROM account_factor WHERE user_id=?").bind(owner.id),
    t.env.DB.prepare("DELETE FROM account_security WHERE user_id=?").bind(owner.id),
  ]);
  // This is the pre-MFA-backup shape. A retained old password plus no factor row
  // must not be interpreted as a new user's invitation to enroll automatically.
  const preMfa = await requestJson(t, "/api/auth/sign-in/email", "", { email, password });
  const preMfaCookie = mergeCookies("", preMfa);
  refused(await requestJson(t, verifyAccountPrimary.path, preMfaCookie, { password }));
  refused(await requestJson(t, startAccountEnrollment.path, preMfaCookie, {}));
  refused(await requestJson(t, "/api/mailboxes", preMfaCookie));
  assert.deepEqual(await census(t), before);
});

function assertNoSyntheticSecuritySecrets(
  t: Fixture,
  setup: Awaited<ReturnType<typeof enroll>>,
  responseText = "",
) {
  const logged = JSON.stringify(t.logs);
  for (const [category, value] of [
    ["password", password],
    ["factor encryption key", factorKey],
    ["authenticator setup key", setup.enrollment.manualKey],
    ["authenticator URI", setup.enrollment.totpUri],
    ...setup.enrollment.recoveryCodes.map((code) => ["offline recovery code", code]),
  ]) {
    assert.ok(!logged.includes(value!), `logs must exclude synthetic ${category}`);
    assert.ok(
      !responseText.includes(value!),
      `failure response must exclude synthetic ${category}`,
    );
  }
}
async function safeSecurityFailure(response: Response) {
  assert.ok(
    [401, 403, 409, 500, 503].includes(response.status),
    "security storage failure must deny authority",
  );
  const text = await response.text();
  let body: { error?: { code?: unknown; message?: unknown } };
  try {
    body = JSON.parse(text);
  } catch {
    assert.fail("security failure must use the safe JSON error contract");
  }
  assert.equal(typeof body.error?.code, "string", "safe failure has a fixed error category");
  assert.equal(typeof body.error?.message, "string", "safe failure has an actionable message");
  assert.ok(
    !text.includes("synthetic-storage-outcome-unknown"),
    "raw storage failure stays out of the response",
  );
  return text;
}
for (const keyFailure of ["wrong"] as const) {
  test(`${keyFailure} independent factor key cannot consume a factor or promote a bootstrap session`, async (ctx) => {
    const f = await fixture(`independent-${keyFailure}-factor-key@example.test`);
    ctx.after(f.t.dispose);
    const { t } = f;
    const setup = await enroll(t, f.cookie);
    const bootstrap = await login(t, f.email);
    const before = await census(t),
      assuredBefore = await assuredCount(t);
    const factorBefore = await t.env.DB.prepare(
      "SELECT secret,recovery_codes,last_step FROM account_factor",
    ).first();
    t.env.ACCOUNT_FACTOR_KEY = "incorrect-independent-factor-key-at-least-32-characters";
    let text = await safeSecurityFailure(
      await requestJson(t, verifyAccountFactor.path, bootstrap, {
        code: authenticatorCode(setup.enrollment.manualKey, currentCounter() + 1),
      }),
    );
    text += await safeSecurityFailure(
      await requestJson(t, recoverAccountFactor.path, bootstrap, {
        code: setup.enrollment.recoveryCodes[0],
      }),
    );
    text += await safeSecurityFailure(await requestJson(t, "/api/mailboxes", bootstrap));
    assert.equal(
      await assuredCount(t),
      assuredBefore,
      "unavailable factor key cannot create assurance",
    );
    assert.deepEqual(
      await t.env.DB.prepare("SELECT secret,recovery_codes,last_step FROM account_factor").first(),
      factorBefore,
      "unreadable encrypted state must remain unchanged",
    );
    assert.deepEqual(await census(t), before);
    assertNoSyntheticSecuritySecrets(t, setup, text);
  });
  test(`${keyFailure} factor key fails closed for an already assured hosted session`, async (ctx) => {
    const f = await fixture(`independent-${keyFailure}-current-key@example.test`);
    ctx.after(f.t.dispose);
    const { t } = f;
    const setup = await enroll(t, f.cookie),
      before = await census(t);
    t.env.ACCOUNT_FACTOR_KEY = "incorrect-independent-factor-key-at-least-32-characters";
    const response = await requestJson(t, getAccountSecurity.path, setup.cookie);
    let text = "";
    if (response.status === 200) {
      const parsed = accountSecurityStatus.safeParse(await response.json());
      assert.ok(parsed.success, "restricted failure status remains allowlisted");
      assert.notEqual(
        parsed.data.state,
        "assured",
        "key unavailability cannot advertise usable assurance",
      );
      assert.equal(parsed.data.recentUntil, null);
      assert.equal(parsed.data.primaryReady, false);
    } else text += await safeSecurityFailure(response);
    text += await safeSecurityFailure(await requestJson(t, "/api/mailboxes", setup.cookie));
    text += await safeSecurityFailure(
      await requestJson(t, authorizeAccountAction.path, setup.cookie, {
        method: "POST",
        path: revokeAccountSessions.path,
        bodySha256: createHash("sha256").update("{}").digest("hex"),
      }),
    );
    assert.deepEqual(await census(t), before);
    assertNoSyntheticSecuritySecrets(t, setup, text);
  });
}

/** Dispatch uncertainty is injected once at the real atomic factor-promotion
 * batch. The after-commit case deliberately permits an unreachable persisted
 * candidate; it must not issue its credential, replay, or expose private data. */
function uncertainFactorBatch(db: D1Database, outcome: "before" | "after") {
  const raw = new WeakMap<object, D1PreparedStatement>();
  const sql = new WeakMap<object, string>();
  let failures = 0;
  function statement(value: D1PreparedStatement, query: string): D1PreparedStatement {
    const wrapped = new Proxy(value, {
      get(target, key) {
        if (key === "bind")
          return (...values: unknown[]) => statement(target.bind(...values), query);
        const item: unknown = Reflect.get(target, key);
        return typeof item === "function" ? item.bind(target) : item;
      },
    });
    raw.set(wrapped, value);
    sql.set(wrapped, query);
    return wrapped;
  }
  const wrapped = new Proxy(db, {
    get(target, key) {
      if (key === "prepare") return (query: string) => statement(target.prepare(query), query);
      if (key === "batch")
        return async (statements: D1PreparedStatement[]) => {
          const selected =
            failures === 0 &&
            statements.some((item) =>
              /UPDATE account_factor SET last_step=/i.test(sql.get(item) ?? ""),
            );
          if (selected) {
            failures++;
            if (outcome === "before") throw new Error("synthetic-storage-outcome-unknown");
          }
          const result = await target.batch(statements.map((item) => raw.get(item) ?? item));
          if (selected) throw new Error("synthetic-storage-outcome-unknown");
          return result;
        };
      const value: unknown = Reflect.get(target, key);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return { db: wrapped, failures: () => failures };
}
for (const outcome of ["before", "after"] as const) {
  test(`unknown ${outcome}-commit factor storage outcome never grants the requesting bootstrap session`, async (ctx) => {
    const f = await fixture(`independent-unknown-${outcome}-factor@example.test`);
    ctx.after(f.t.dispose);
    const { t } = f;
    const setup = await enroll(t, f.cookie),
      bootstrap = await login(t, f.email);
    const before = await census(t),
      original = t.env.DB;
    const previousStep = await original
      .prepare("SELECT last_step FROM account_factor")
      .first<{ last_step: number }>();
    const issuedBefore = await assuredSessions(t),
      uncertain = uncertainFactorBatch(original, outcome);
    const counter = currentCounter() + 1;
    t.env.DB = uncertain.db;
    let failed: Response;
    try {
      failed = await requestJson(t, verifyAccountFactor.path, bootstrap, {
        code: authenticatorCode(setup.enrollment.manualKey, counter),
      });
    } finally {
      t.env.DB = original;
    }
    const text = await safeSecurityFailure(failed);
    assert.equal(uncertain.failures(), 1, "server must not replay an uncertain factor transaction");
    const originalCookies = new Set(bootstrap.split("; "));
    for (const header of failed.headers.getSetCookie()) {
      const pair = header.split(";", 1)[0]!;
      const separator = pair.indexOf("=");
      const name = pair.slice(0, separator),
        value = pair.slice(separator + 1);
      if (name.endsWith("session_token"))
        assert.ok(
          value === "" || originalCookies.has(pair),
          "uncertain promotion may only clear or retain the old unusable session credential",
        );
    }
    await safeSecurityFailure(
      await requestJson(t, "/api/mailboxes", mergeCookies(bootstrap, failed)),
    );
    const current = await original
      .prepare("SELECT last_step FROM account_factor")
      .first<{ last_step: number }>();
    assert.equal(
      current?.last_step,
      outcome === "before" ? previousStep?.last_step : counter,
      "independent storage observation distinguishes refused dispatch from committed lost outcome",
    );
    if (outcome === "before") assert.deepEqual(await assuredSessions(t), issuedBefore);
    else {
      // A durable commit may exist without a delivered credential. A new primary
      // session must reconcile and supply a fresh moving step, never reuse it.
      const recoveredBootstrap = await login(t, f.email);
      await expectError(
        await requestJson(t, verifyAccountFactor.path, recoveredBootstrap, {
          code: authenticatorCode(setup.enrollment.manualKey, counter),
        }),
        409,
        "security_conflict",
      );
      await safeSecurityFailure(await requestJson(t, "/api/mailboxes", recoveredBootstrap));
    }
    assert.deepEqual(await census(t), before);
    assertNoSyntheticSecuritySecrets(t, setup, text);
  });
}
