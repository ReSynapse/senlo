import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { test } from "node:test";
import * as contract from "../../src/core/contracts/account-security.ts";
import { createTestApp, mergeCookies } from "../support/app.ts";
import { journalEntries } from "../support/erasure-journal.ts";
import { createAuthenticator, type TestAuthenticator } from "../support/webauthn.ts";
import type { AppBindings } from "../../src/worker/env.ts";

// Independent RFC 4226 oracle for the authenticator-app paths these tests combine
// with passkeys.
function authenticatorCode(manualKey: string, counter = Math.floor(Date.now() / 30_000)) {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = 0,
    value = 0;
  const bytes: number[] = [];
  for (const character of manualKey) {
    value = (value << 5) | alphabet.indexOf(character);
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
const password = "correct-horse-battery";
const generation = "independent-security-generation-1";
type Fixture = Awaited<ReturnType<typeof createTestApp>>;

async function fixture(email: string) {
  const t = await createTestApp({
    APP_ENV: "staging",
    AUTH_SECURITY_GENERATION: generation,
    ACCOUNT_FACTOR_KEY: "independent-test-factor-key-at-least-32-characters",
  } as Partial<AppBindings>);
  await t.env.DB.prepare(
    "INSERT INTO account_security_environment(id,generation) VALUES('primary',?)",
  )
    .bind(generation)
    .run();
  return { t, ...(await account(t, email)) };
}
async function account(t: Fixture, email: string) {
  const created = await t.signUp(email, "Passkey Fixture");
  const cookie = await t.verifyEmail(email, created.cookie);
  const row = await t.env.DB.prepare("SELECT id FROM user WHERE email=?")
    .bind(email)
    .first<{ id: string }>();
  return { cookie, email, userId: row!.id };
}
function post(t: Fixture, path: string, cookie: string, body: unknown = {}, proof?: string) {
  return t.request(path, {
    method: "POST",
    cookie,
    body: JSON.stringify(body),
    ...(proof ? { headers: { "X-Senlo-Action-Proof": proof } } : {}),
  });
}
async function status(t: Fixture, cookie: string) {
  const response = await t.request(contract.getAccountSecurity.path, { cookie });
  assert.equal(response.status, 200);
  return contract.accountSecurityStatus.parse(await response.json());
}
async function primary(t: Fixture, cookie: string) {
  const response = await post(t, contract.verifyAccountPrimary.path, cookie, { password });
  assert.equal(response.status, 200);
  return mergeCookies(cookie, response);
}
async function errorCode(response: Response) {
  const body = (await response.json()) as { error?: { code?: string } };
  return body.error?.code;
}
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

/** First factor: a passkey, with its recovery codes. Returns the rotated cookie. */
async function enrollWithPasskey(t: Fixture, cookie: string, key: TestAuthenticator) {
  const started = await post(t, contract.startPasskeyRegistration.path, cookie, { password });
  assert.equal(started.status, 200, "the password in this request starts passkey setup");
  cookie = mergeCookies(cookie, started);
  const start = contract.startPasskeyRegistration.response.parse(await started.json());
  assert.equal(start.recoveryCodes?.length, 10, "enrollment issues offline recovery codes");
  const finished = await post(t, contract.finishPasskeyRegistration.path, cookie, {
    challengeId: start.challengeId,
    name: "Test key",
    credential: key.create(start.options),
    recoverySaved: true,
  });
  assert.equal(finished.status, 200, "a valid attestation enrolls the account");
  const result = contract.finishPasskeyRegistration.response.parse(await finished.json());
  return {
    cookie: mergeCookies(cookie, finished),
    old: cookie,
    passkey: result.passkey,
    recoveryCodes: start.recoveryCodes!,
  };
}
/** First factor: an authenticator app, as before passkeys existed. */
async function enrollWithAuthenticator(t: Fixture, cookie: string) {
  cookie = await primary(t, cookie);
  const started = await post(t, contract.startAccountEnrollment.path, cookie);
  const enrollment = contract.startAccountEnrollment.response.parse(await started.json());
  // The step whose code enrolled the account; later replays must use this one,
  // not a step read from a clock that may have crossed a 30s boundary since.
  const step = Math.floor(Date.now() / 30_000);
  const verified = await post(t, contract.confirmAccountEnrollment.path, cookie, {
    enrollmentId: enrollment.enrollmentId,
    code: authenticatorCode(enrollment.manualKey, step),
    recoverySaved: true,
  });
  assert.equal(verified.status, 200);
  return { cookie: mergeCookies(cookie, verified), enrollment, step };
}
async function signInWithPasskey(
  t: Fixture,
  key: TestAuthenticator,
  overrides: Parameters<TestAuthenticator["get"]>[1] = {},
  userHandle?: string,
) {
  const started = await post(t, contract.startPasskeySignIn.path, "");
  assert.equal(started.status, 200);
  const start = contract.startPasskeySignIn.response.parse(await started.json());
  assert.deepEqual(start.options.allowCredentials, [], "sign-in names no account or key");
  assert.equal(start.options.userVerification, "required");
  assert.equal(start.options.rpId, "app.test");
  const body = {
    challengeId: start.challengeId,
    credential: key.get(start.options, overrides, userHandle),
  };
  const browser = mergeCookies("", started);
  assert.match(browser, /senlo_passkey_sign_in=/, "the challenge is bound to this browser");
  const response = await post(t, contract.finishPasskeySignIn.path, browser, body);
  return { response, cookie: mergeCookies("", response), body, browser };
}
async function passwordSignIn(t: Fixture, email: string) {
  const response = await post(t, "/api/auth/sign-in/email", "", { email, password });
  assert.equal(response.status, 200);
  return mergeCookies("", response);
}
/** Mints the exact action proof with a passkey assertion bound to that action. */
async function proofWithPasskey(
  t: Fixture,
  cookie: string,
  key: TestAuthenticator,
  action: { method: string; path: string; bodySha256: string },
) {
  const started = await post(t, contract.startPasskeyAssertion.path, cookie, { action });
  assert.equal(started.status, 200);
  const start = contract.startPasskeyAssertion.response.parse(await started.json());
  const response = await post(t, contract.authorizeAccountAction.path, cookie, {
    ...action,
    passkey: { challengeId: start.challengeId, credential: key.get(start.options) },
  });
  return { response, cookie: mergeCookies(cookie, response) };
}
/** Within five minutes of a factor ceremony the server mints a proof without a new one. */
async function recentProof(
  t: Fixture,
  cookie: string,
  action: { method: string; path: string; bodySha256: string },
) {
  const response = await post(t, contract.authorizeAccountAction.path, cookie, action);
  assert.equal(response.status, 200, "a recent factor ceremony approves the action");
  return contract.authorizeAccountAction.response.parse(await response.json()).proofId;
}
async function addKeyAssertion(t: Fixture, cookie: string, existing: TestAuthenticator) {
  const started = await post(t, contract.startPasskeyAssertion.path, cookie, {
    purpose: "add-key",
  });
  assert.equal(started.status, 200);
  const start = contract.startPasskeyAssertion.response.parse(await started.json());
  return { challengeId: start.challengeId, credential: existing.get(start.options) };
}
async function addPasskey(
  t: Fixture,
  cookie: string,
  key: TestAuthenticator,
  proof: { code: string } | { existing: TestAuthenticator },
) {
  const started = await post(
    t,
    contract.startPasskeyRegistration.path,
    cookie,
    "code" in proof ? proof : { passkey: await addKeyAssertion(t, cookie, proof.existing) },
  );
  assert.equal(started.status, 200, "a proof made for this add starts it");
  const start = contract.startPasskeyRegistration.response.parse(await started.json());
  assert.equal(start.recoveryCodes, undefined, "adding a key issues no new recovery codes");
  const body = {
    challengeId: start.challengeId,
    name: "Second key",
    credential: key.create(start.options),
  };
  const response = await post(t, contract.finishPasskeyRegistration.path, cookie, body);
  return { response, cookie: mergeCookies(cookie, response), body, start };
}
/** Cookies a response sets, other than clearing the sign-in nonce. */
const sessionCookies = (response: Response) =>
  response.headers.getSetCookie().filter((value) => !value.startsWith("senlo_passkey_sign_in="))
    .length;
const passkeyCount = async (t: Fixture, userId: string) =>
  (await t.env.DB.prepare("SELECT count(*) AS n FROM account_passkey WHERE user_id=?")
    .bind(userId)
    .first<{ n: number }>())!.n;

test("a first passkey enrolls the account with recovery codes and no authenticator app", async () => {
  const { t, cookie: initial, userId, email } = await fixture("passkey-first@example.test");
  try {
    assert.equal((await status(t, initial)).state, "unenrolled");
    // A stolen session inside the sign-in window is not enough: the request
    // itself must carry the password.
    const primed = await primary(t, initial);
    assert.equal((await status(t, primed)).primaryReady, true);
    const bare = await post(t, contract.startPasskeyRegistration.path, primed, {});
    assert.equal(bare.status, 422, "no proof in the request");
    const wrongKind = await post(t, contract.startPasskeyRegistration.path, primed, {
      code: "123456",
    });
    assert.equal(wrongKind.status, 403);
    assert.equal(await errorCode(wrongKind), "primary_required");
    const wrong = await post(t, contract.startPasskeyRegistration.path, primed, {
      password: password + "x",
    });
    assert.equal(wrong.status, 403);
    assert.equal(await passkeyCount(t, userId), 0);
    const pending = await t.env.DB.prepare("SELECT pending_id FROM account_factor WHERE user_id=?")
      .bind(userId)
      .first<{ pending_id: string | null }>();
    assert.equal(pending?.pending_id ?? null, null, "a refused start issues no recovery codes");
    const key = createAuthenticator();
    const mail = t.outbox.length;
    const enrolled = await enrollWithPasskey(t, initial, key);
    const now = await status(t, enrolled.cookie);
    assert.equal(now.state, "assured");
    assert.equal(now.enrolled, true);
    assert.equal(now.mandatory, true);
    assert.equal(now.authenticatorApp, false);
    assert.equal(now.passkeys, 1);
    assert.equal(enrolled.passkey.signsIn, true);
    assert.equal(enrolled.passkey.synced, false);
    // The ceremony rotated the session; the earlier cookie opens nothing.
    assert.equal(
      (await t.request(contract.getAccountSecurity.path, { cookie: enrolled.old })).status,
      401,
    );
    assert.ok(
      t.outbox
        .slice(mail)
        .some((message) => message.to === email && message.template === "account-security-change"),
      "enrollment sends a security notice",
    );
    assert.ok(
      (await journalEntries(t.env)).some(
        (entry) => entry.kind === "factor_changed" && entry.userId === userId,
      ),
    );
    // Nothing secret is stored for the credential, and the key was never issued.
    const factor = await t.env.DB.prepare(
      "SELECT totp_unissued,last_step,secret FROM account_factor WHERE user_id=?",
    )
      .bind(userId)
      .first<{ totp_unissued: number; last_step: number; secret: string | null }>();
    assert.equal(factor!.totp_unissued, 1);
    assert.equal(factor!.last_step, -1);
    assert.ok(factor!.secret);
    // No authenticator code can prove a key nobody holds.
    const coded = await post(t, contract.verifyAccountFactor.path, enrolled.cookie, {
      code: "123456",
    });
    assert.equal(coded.status, 409);
    const listed = await t.request(contract.listAccountPasskeys.path, { cookie: enrolled.cookie });
    const list = contract.listAccountPasskeys.response.parse(await listed.json());
    assert.deepEqual(
      list.passkeys.map((item) => item.name),
      ["Test key"],
    );
    assert.doesNotMatch(JSON.stringify(list), new RegExp(key.id), "credential IDs are not listed");
  } finally {
    await t.dispose();
  }
});

test("enrollment needs saved recovery codes, its own challenge and a fresh attestation", async () => {
  const { t, cookie: initial, userId } = await fixture("passkey-ceremony@example.test");
  try {
    const cookie = initial;
    const key = createAuthenticator();
    const begin = async () =>
      contract.startPasskeyRegistration.response.parse(
        await (await post(t, contract.startPasskeyRegistration.path, cookie, { password })).json(),
      );
    const finish = (body: unknown) =>
      post(t, contract.finishPasskeyRegistration.path, cookie, body);
    let start = await begin();
    // Recovery codes must be acknowledged; the challenge survives that refusal.
    const unsaved = await finish({
      challengeId: start.challengeId,
      name: "Key",
      credential: key.create(start.options),
    });
    assert.equal(unsaved.status, 409);
    // A ceremony for another origin spends the challenge and enrolls nothing.
    const wrongOrigin = await finish({
      challengeId: start.challengeId,
      name: "Key",
      credential: key.create(start.options, { origin: "https://evil.example" }),
      recoverySaved: true,
    });
    assert.equal(wrongOrigin.status, 409);
    const replayed = await finish({
      challengeId: start.challengeId,
      name: "Key",
      credential: key.create(start.options),
      recoverySaved: true,
    });
    assert.equal(replayed.status, 409, "a challenge is single use, even after a refusal");
    assert.equal((await status(t, cookie)).state, "unenrolled");
    assert.equal(await passkeyCount(t, userId), 0);
    // An expired challenge is refused.
    start = await begin();
    await t.env.DB.prepare("UPDATE verification SET expires_at=1 WHERE id=?")
      .bind(start.challengeId)
      .run();
    const expired = await finish({
      challengeId: start.challengeId,
      name: "Key",
      credential: key.create(start.options),
      recoverySaved: true,
    });
    assert.equal(expired.status, 409);
    // A challenge issued to another session of the same account is refused there.
    start = await begin();
    const elsewhere = await primary(t, await passwordSignIn(t, "passkey-ceremony@example.test"));
    const crossSession = await post(t, contract.finishPasskeyRegistration.path, elsewhere, {
      challengeId: start.challengeId,
      name: "Key",
      credential: key.create(start.options),
      recoverySaved: true,
    });
    assert.equal(crossSession.status, 409);
    assert.equal(await passkeyCount(t, userId), 0);
    assert.equal(
      (await status(t, cookie)).state,
      "unenrolled",
      "abandoned setup leaves the account unenrolled",
    );
  } finally {
    await t.dispose();
  }
});

test("a passkey signs in with primary and factor evidence for exactly its session", async () => {
  const { t, cookie: initial, userId } = await fixture("passkey-signin@example.test");
  try {
    const key = createAuthenticator();
    await enrollWithPasskey(t, initial, key);
    const signedIn = await signInWithPasskey(t, key, {}, userId);
    assert.equal(signedIn.response.status, 200);
    const now = await status(t, signedIn.cookie);
    assert.equal(now.state, "assured");
    assert.equal(now.primaryReady, true);
    assert.ok(now.recentUntil, "the assertion counts as a recent factor ceremony");
    const row = await t.env.DB.prepare(
      "SELECT p.primary_kind,p.factor_at,p.factor_generation,f.generation,p.epoch,s.epoch AS current FROM account_session_protection p JOIN account_factor f ON f.user_id=p.user_id JOIN account_security s ON s.user_id=p.user_id WHERE p.user_id=? ORDER BY p.factor_at DESC LIMIT 1",
    )
      .bind(userId)
      .first<Record<string, number | string>>();
    assert.equal(row!.primary_kind, "passkey");
    assert.equal(row!.factor_generation, row!.generation);
    assert.equal(row!.epoch, row!.current);
    assert.equal((await t.request("/api/me", { cookie: signedIn.cookie })).status, 200);
    const used = await t.env.DB.prepare("SELECT last_used_at FROM account_passkey WHERE user_id=?")
      .bind(userId)
      .first<{ last_used_at: number | null }>();
    assert.ok(used!.last_used_at);
    // The same request again: its challenge is spent.
    const replay = await post(t, contract.finishPasskeySignIn.path, "", signedIn.body);
    assert.equal(replay.status, 403);
    assert.equal(await errorCode(replay), "passkey_sign_in_failed");
    assert.equal(sessionCookies(replay), 0, "a refused sign-in sets no cookie");
  } finally {
    await t.dispose();
  }
});

test("passkey sign-in refuses every invalid assertion with one answer and no session", async () => {
  const { t, cookie: initial, userId } = await fixture("passkey-refusals@example.test");
  try {
    const key = createAuthenticator();
    await enrollWithPasskey(t, initial, key);
    const sessions = async () =>
      (await t.env.DB.prepare("SELECT count(*) AS n FROM session").first<{ n: number }>())!.n;
    const before = await sessions();
    const cases: [string, Parameters<TestAuthenticator["get"]>[1], TestAuthenticator?][] = [
      ["wrong origin", { origin: "https://evil.example" }],
      ["wrong site", { rpId: "evil.example" }],
      ["another challenge", { challenge: "c29tZS1vdGhlci1jaGFsbGVuZ2U" }],
      ["no user verification", { userVerified: false }],
      ["no user presence", { userPresent: false }],
      ["bad signature", { corruptSignature: true }],
      ["unknown credential", {}, createAuthenticator()],
    ];
    for (const [label, overrides, other] of cases) {
      const attempt = await signInWithPasskey(t, other ?? key, overrides);
      assert.equal(attempt.response.status, 403, label);
      assert.equal(await errorCode(attempt.response), "passkey_sign_in_failed", label);
      assert.equal(sessionCookies(attempt.response), 0, label);
    }
    // A user handle naming another account is refused, and so is none at all.
    const mismatch = await signInWithPasskey(t, key, {}, "someone-else");
    assert.equal(mismatch.response.status, 403);
    const handleless = await signInWithPasskey(t, key, {}, "");
    assert.equal(handleless.response.status, 403);
    assert.equal(await errorCode(handleless.response), "passkey_sign_in_failed");
    // The challenge belongs to the browser that asked: without its cookie, or
    // with another browser's, a valid assertion is refused.
    for (const browser of ["", "other"] as const) {
      const begun = await post(t, contract.startPasskeySignIn.path, "");
      const begin = contract.startPasskeySignIn.response.parse(await begun.json());
      const other = mergeCookies("", await post(t, contract.startPasskeySignIn.path, ""));
      const moved = await post(
        t,
        contract.finishPasskeySignIn.path,
        browser === "other" ? other : "",
        { challengeId: begin.challengeId, credential: key.get(begin.options) },
      );
      assert.equal(moved.status, 403, `sign-in from ${browser || "no"} browser cookie`);
      assert.equal(await errorCode(moved), "passkey_sign_in_failed");
    }
    assert.equal(await sessions(), before, "no refused attempt leaves a session behind");
    // A challenge that expired is refused, and an unknown one too.
    const started = contract.startPasskeySignIn.response.parse(
      await (await post(t, contract.startPasskeySignIn.path, "")).json(),
    );
    await t.env.DB.prepare("UPDATE verification SET expires_at=1 WHERE id=?")
      .bind(started.challengeId)
      .run();
    const expired = await post(t, contract.finishPasskeySignIn.path, "", {
      challengeId: started.challengeId,
      credential: key.get(started.options),
    });
    assert.equal(expired.status, 403);
    // Suspension refuses passkey sign-in like every other sign-in path.
    await t.env.DB.prepare(
      "INSERT INTO operator_restriction(id,kind,subject_id,reason,started_at) VALUES(?,?,?,?,?)",
    )
      .bind(
        crypto.randomUUID(),
        "account_suspension",
        userId,
        "passkey suspension test",
        Date.now(),
      )
      .run();
    const suspended = await signInWithPasskey(t, key);
    assert.equal(suspended.response.status, 403);
    assert.equal(await errorCode(suspended.response), "account_suspended");
    assert.equal(await sessions(), before);
    // Nothing in the logs names a credential, key or challenge.
    assert.doesNotMatch(JSON.stringify(t.logs), new RegExp(key.id));
  } finally {
    await t.dispose();
  }
});

test("a security key answers the second step and a counter regression is refused", async () => {
  const { t, cookie: initial, userId, email } = await fixture("security-key@example.test");
  try {
    const app = await enrollWithAuthenticator(t, initial);
    // A device-bound key that counts and does not verify its user.
    const key = createAuthenticator({ userVerification: false, counter: 10 });
    const step = app.step;
    // The enrollment minutes ago left a recent-factor window, and its proof is
    // still mintable; neither adds a key.
    const windowProof = await post(t, contract.authorizeAccountAction.path, app.cookie, {
      method: "POST",
      path: contract.startPasskeyRegistration.path,
      bodySha256: sha256("{}"),
    });
    assert.equal(windowProof.status, 200, "the recent window still approves other actions");
    const minted = contract.authorizeAccountAction.response.parse(await windowProof.json());
    const silent = await post(
      t,
      contract.startPasskeyRegistration.path,
      app.cookie,
      {},
      minted.proofId,
    );
    assert.equal(silent.status, 422, "a recent-window proof is not a proof for this add");
    // The code that enrolled the account was already used.
    const replayed = await post(t, contract.startPasskeyRegistration.path, app.cookie, {
      code: authenticatorCode(app.enrollment.manualKey, step),
    });
    assert.equal(replayed.status, 409);
    const mail = t.outbox.length;
    const added = await addPasskey(t, app.cookie, key, {
      code: authenticatorCode(app.enrollment.manualKey, step + 1),
    });
    assert.equal(added.response.status, 200);
    const result = contract.finishPasskeyRegistration.response.parse(await added.response.json());
    assert.equal(
      result.passkey.signsIn,
      false,
      "a key without user verification is a second step only",
    );
    assert.equal(result.status.authenticatorApp, true);
    assert.equal(result.status.passkeys, 1);
    // Every add sends a notice that names the key and the time, and nothing secret.
    const notice = t.outbox.slice(mail).find((message) => message.to === email);
    assert.equal(notice?.template, "account-security-change");
    assert.match(notice!.text, /A passkey or security key was added/);
    assert.match(notice!.text, /Key: "Second key", \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC\./);
    assert.doesNotMatch(notice!.text + notice!.html, new RegExp(key.id));
    // The approval was for one key: its challenge cannot store another.
    const reused = await post(t, contract.finishPasskeyRegistration.path, added.cookie, {
      ...added.body,
      credential: createAuthenticator().create(added.start.options),
    });
    assert.equal(reused.status, 409);
    assert.equal(await passkeyCount(t, userId), 1);

    // It cannot sign in alone.
    const alone = await signInWithPasskey(t, key);
    assert.equal(alone.response.status, 403);

    // After the password it completes the challenge.
    let cookie = await passwordSignIn(t, email);
    assert.equal((await status(t, cookie)).state, "challenge-required");
    const begin = async () =>
      contract.startPasskeyAssertion.response.parse(
        await (await post(t, contract.startPasskeyAssertion.path, cookie, {})).json(),
      );
    let start = await begin();
    assert.deepEqual(
      start.options.allowCredentials.map((item) => item.id),
      [key.id],
    );
    // A replayed counter is a clone signal: refused, and the session stays restricted.
    const cloned = await post(t, contract.verifyAccountFactor.path, cookie, {
      passkey: {
        challengeId: start.challengeId,
        credential: key.get(start.options, { counter: 10 }),
      },
    });
    assert.equal(cloned.status, 409);
    assert.equal((await status(t, cookie)).state, "challenge-required");
    start = await begin();
    const verified = await post(t, contract.verifyAccountFactor.path, cookie, {
      passkey: { challengeId: start.challengeId, credential: key.get(start.options) },
    });
    assert.equal(verified.status, 200);
    cookie = mergeCookies(cookie, verified);
    const now = await status(t, cookie);
    assert.equal(now.state, "assured");
    const stored = await t.env.DB.prepare("SELECT counter FROM account_passkey WHERE user_id=?")
      .bind(userId)
      .first<{ counter: number }>();
    // The refused solo sign-in and this assertion each advanced the key's counter.
    assert.equal(stored!.counter, 12);
  } finally {
    await t.dispose();
  }
});

test("failed passkey proofs spend the durable verification budget", async () => {
  const { t, cookie: initial, email } = await fixture("passkey-budget@example.test");
  try {
    const key = createAuthenticator();
    await enrollWithPasskey(t, initial, key);
    const cookie = await passwordSignIn(t, email);
    const statuses: number[] = [];
    for (let attempt = 0; attempt < 6; attempt++) {
      const started = await post(t, contract.startPasskeyAssertion.path, cookie, {});
      const start = contract.startPasskeyAssertion.response.parse(await started.json());
      const response = await post(t, contract.verifyAccountFactor.path, cookie, {
        passkey: {
          challengeId: start.challengeId,
          credential: key.get(start.options, { corruptSignature: true }),
        },
      });
      statuses.push(response.status);
    }
    assert.deepEqual(
      statuses,
      [409, 409, 409, 409, 409, 429],
      "the sixth attempt in a session is limited",
    );
    // A correct assertion is refused too while the session budget is spent.
    const started = contract.startPasskeyAssertion.response.parse(
      await (await post(t, contract.startPasskeyAssertion.path, cookie, {})).json(),
    );
    const limited = await post(t, contract.verifyAccountFactor.path, cookie, {
      passkey: { challengeId: started.challengeId, credential: key.get(started.options) },
    });
    assert.equal(limited.status, 429);
    assert.equal((await status(t, cookie)).state, "challenge-required");
  } finally {
    await t.dispose();
  }
});

test("another account's key or session cannot prove this account's factor", async () => {
  const { t, cookie: initial, email } = await fixture("passkey-owner@example.test");
  try {
    const key = createAuthenticator();
    await enrollWithPasskey(t, initial, key);
    const other = await account(t, "passkey-other@example.test");
    const otherKey = createAuthenticator();
    await enrollWithPasskey(t, other.cookie, otherKey);
    const cookie = await passwordSignIn(t, email);
    const start = contract.startPasskeyAssertion.response.parse(
      await (await post(t, contract.startPasskeyAssertion.path, cookie, {})).json(),
    );
    assert.deepEqual(
      start.options.allowCredentials.map((item) => item.id),
      [key.id],
    );
    // A valid assertion from the other account's key, over this account's challenge.
    const foreign = await post(t, contract.verifyAccountFactor.path, cookie, {
      passkey: { challengeId: start.challengeId, credential: otherKey.get(start.options) },
    });
    assert.equal(foreign.status, 409);
    // This account's challenge used from the other account's session.
    const mine = contract.startPasskeyAssertion.response.parse(
      await (await post(t, contract.startPasskeyAssertion.path, cookie, {})).json(),
    );
    const otherSession = await passwordSignIn(t, other.email);
    const crossed = await post(t, contract.verifyAccountFactor.path, otherSession, {
      passkey: { challengeId: mine.challengeId, credential: otherKey.get(mine.options) },
    });
    assert.equal(crossed.status, 409);
    assert.equal((await status(t, cookie)).state, "challenge-required");
    assert.equal((await status(t, otherSession)).state, "challenge-required");
    // One credential belongs to one account: the same key cannot be added twice.
    const signedIn = await signInWithPasskey(t, otherKey);
    assert.equal(signedIn.response.status, 200);
    const listed = await t.request(contract.listAccountPasskeys.path, { cookie: signedIn.cookie });
    assert.equal(
      contract.listAccountPasskeys.response.parse(await listed.json()).passkeys.length,
      1,
    );
  } finally {
    await t.dispose();
  }
});

test("a passkey approves exactly the action its challenge names", async () => {
  const { t, cookie: initial, userId } = await fixture("passkey-proof@example.test");
  try {
    const key = createAuthenticator();
    const enrolled = await enrollWithPasskey(t, initial, key);
    let cookie = enrolled.cookie;
    // Let the enrollment ceremony age out so a proof needs a new assertion.
    await t.env.DB.prepare(
      "UPDATE account_session_protection SET factor_at=factor_at-600000 WHERE user_id=?",
    )
      .bind(userId)
      .run();
    const action = {
      method: "POST",
      path: contract.revokeAccountSessions.path,
      bodySha256: sha256("{}"),
    };
    const bare = await post(t, contract.authorizeAccountAction.path, cookie, action);
    assert.equal(bare.status, 403);
    assert.equal(await errorCode(bare), "mfa_step_up_required");
    // A challenge issued for another action cannot approve this one.
    const elsewhere = contract.startPasskeyAssertion.response.parse(
      await (
        await post(t, contract.startPasskeyAssertion.path, cookie, {
          action: { ...action, path: contract.regenerateAccountRecoveryCodes.path },
        })
      ).json(),
    );
    const mismatched = await post(t, contract.authorizeAccountAction.path, cookie, {
      ...action,
      passkey: { challengeId: elsewhere.challengeId, credential: key.get(elsewhere.options) },
    });
    assert.equal(mismatched.status, 409);
    // Nor can a plain second-step challenge.
    const plain = contract.startPasskeyAssertion.response.parse(
      await (await post(t, contract.startPasskeyAssertion.path, cookie, {})).json(),
    );
    const unbound = await post(t, contract.authorizeAccountAction.path, cookie, {
      ...action,
      passkey: { challengeId: plain.challengeId, credential: key.get(plain.options) },
    });
    assert.equal(unbound.status, 409);
    const approved = await proofWithPasskey(t, cookie, key, action);
    assert.equal(approved.response.status, 200);
    cookie = approved.cookie;
    const proof = contract.authorizeAccountAction.response.parse(await approved.response.json());
    // The proof opens that action only.
    const wrongAction = await post(
      t,
      contract.regenerateAccountRecoveryCodes.path,
      cookie,
      {},
      proof.proofId,
    );
    assert.equal(wrongAction.status, 403);
    const revoked = await post(t, contract.revokeAccountSessions.path, cookie, {}, proof.proofId);
    assert.equal(revoked.status, 200);
    // Revoke-all ended the session the passkey had signed in or approved.
    assert.equal((await t.request(contract.getAccountSecurity.path, { cookie })).status, 401);
    // The passkey itself stays: it signs in again.
    assert.equal((await signInWithPasskey(t, key)).response.status, 200);
  } finally {
    await t.dispose();
  }
});

test("the last factor stays; removing a key needs a proof and ends other sessions", async () => {
  const { t, cookie: initial, userId, email } = await fixture("passkey-remove@example.test");
  try {
    const first = createAuthenticator(),
      second = createAuthenticator({ synced: true });
    const enrolled = await enrollWithPasskey(t, initial, first);
    let cookie = enrolled.cookie;
    const remove = (id: string, session: string, proof?: string) =>
      t.request(contract.removeAccountPasskey.path.replace(":id", id), {
        method: "DELETE",
        cookie: session,
        ...(proof ? { headers: { "X-Senlo-Action-Proof": proof } } : {}),
      });
    const removal = (id: string) => ({
      method: "DELETE",
      path: contract.removeAccountPasskey.path.replace(":id", id),
      bodySha256: sha256(""),
    });
    // Without a proof nothing is removed.
    const unproven = await remove(enrolled.passkey.id, cookie);
    assert.equal(unproven.status, 403);
    assert.equal(await errorCode(unproven), "action_proof_required");
    // With a proof, the only factor of an account without an authenticator app stays.
    const approved = await proofWithPasskey(t, cookie, first, removal(enrolled.passkey.id));
    cookie = approved.cookie;
    const proof = contract.authorizeAccountAction.response.parse(await approved.response.json());
    const last = await remove(enrolled.passkey.id, cookie, proof.proofId);
    assert.equal(last.status, 409);
    assert.equal(await errorCode(last), "last_factor");
    assert.equal(await passkeyCount(t, userId), 1);

    // A second key, approved by the first.
    const added = await addPasskey(t, cookie, second, { existing: first });
    assert.equal(added.response.status, 200);
    cookie = added.cookie;
    const result = contract.finishPasskeyRegistration.response.parse(await added.response.json());
    assert.equal(result.passkey.synced, true);
    assert.equal(await passkeyCount(t, userId), 2);
    // Renaming is an ordinary signed-in change.
    const renamed = await t.request(
      contract.renameAccountPasskey.path.replace(":id", result.passkey.id),
      {
        method: "PATCH",
        cookie,
        body: JSON.stringify({ name: "  Laptop  " }),
      },
    );
    assert.equal(renamed.status, 200);
    assert.equal(
      contract.renameAccountPasskey.response.parse(await renamed.json()).passkey.name,
      "Laptop",
    );

    // Another signed-in session, which removal must end.
    const elsewhere = await signInWithPasskey(t, second);
    assert.equal(elsewhere.response.status, 200);
    const mail = t.outbox.length;
    const removed = await remove(
      enrolled.passkey.id,
      cookie,
      await recentProof(t, cookie, removal(enrolled.passkey.id)),
    );
    assert.equal(removed.status, 200);
    assert.equal(await passkeyCount(t, userId), 1);
    assert.equal((await status(t, cookie)).state, "assured", "this session stays signed in");
    assert.equal(
      (await t.request(contract.getAccountSecurity.path, { cookie: elsewhere.cookie })).status,
      401,
    );
    assert.ok(t.outbox.slice(mail).some((message) => message.to === email));
    const journal = await journalEntries(t.env);
    assert.ok(
      journal.some(
        (entry) =>
          entry.kind === "passkey_removed" &&
          entry.userId === userId &&
          entry.subjects[0] === enrolled.passkey.id,
      ),
    );
    // The removed key no longer signs in; the remaining one does.
    assert.equal((await signInWithPasskey(t, first)).response.status, 403);
    assert.equal((await signInWithPasskey(t, second)).response.status, 200);
    // An unknown key ID is not found, even with its own proof.
    const unknown = crypto.randomUUID();
    const missing = await remove(unknown, cookie, await recentProof(t, cookie, removal(unknown)));
    assert.equal(missing.status, 404);
  } finally {
    await t.dispose();
  }
});

test("an offline recovery code removes every key until protection is replaced", async () => {
  const { t, cookie: initial, userId, email } = await fixture("passkey-recovery@example.test");
  try {
    const key = createAuthenticator();
    const enrolled = await enrollWithPasskey(t, initial, key);
    // On a client without WebAuthn the path is a recovery code after the password.
    let cookie = await passwordSignIn(t, email);
    const recovered = await post(t, contract.recoverAccountFactor.path, cookie, {
      code: enrolled.recoveryCodes[0],
    });
    assert.equal(recovered.status, 200);
    cookie = mergeCookies(cookie, recovered);
    const restricted = await status(t, cookie);
    assert.equal(restricted.state, "recovery-required");
    assert.equal(restricted.repairReady, true);
    assert.equal(restricted.passkeys, 0);
    assert.equal(await passkeyCount(t, userId), 0);
    // The lost key cannot sign in or reopen the account.
    assert.equal((await signInWithPasskey(t, key)).response.status, 403);
    // Replacement may be a new passkey; it gets fresh recovery codes.
    const replacement = createAuthenticator();
    const replaced = await enrollWithPasskey(t, cookie, replacement);
    assert.equal((await status(t, replaced.cookie)).state, "assured");
    assert.notDeepEqual(replaced.recoveryCodes, enrolled.recoveryCodes);
    assert.equal((await signInWithPasskey(t, replacement)).response.status, 200);
    // ...or an authenticator app, which an older client can set up.
    const again = await passwordSignIn(t, email);
    const second = await post(t, contract.recoverAccountFactor.path, again, {
      code: replaced.recoveryCodes[0],
    });
    assert.equal(second.status, 200);
    const app = await enrollWithAuthenticator(t, mergeCookies(again, second));
    const now = await status(t, app.cookie);
    assert.equal(now.state, "assured");
    assert.equal(now.authenticatorApp, true);
    assert.equal(now.passkeys, 0);
  } finally {
    await t.dispose();
  }
});

test("an account holds a bounded number of keys and unenrolled accounts have none to assert", async () => {
  const { t, cookie: initial, userId } = await fixture("passkey-limit@example.test");
  try {
    const stale = await post(t, contract.startPasskeyAssertion.path, initial, {});
    assert.equal(stale.status, 403, "an unassured session confirms its sign-in first");
    const none = await post(t, contract.startPasskeyAssertion.path, await primary(t, initial), {});
    assert.equal(none.status, 409, "an account without a factor has no key to assert");
    const key = createAuthenticator();
    const enrolled = await enrollWithPasskey(t, initial, key);
    const now = Date.now();
    await t.env.DB.batch(
      Array.from({ length: contract.PASSKEY_LIMIT - 1 }, (_, index) =>
        t.env.DB.prepare(
          "INSERT INTO account_passkey(id,user_id,credential_id,public_key,name,created_at) VALUES(?,?,?,?,?,?)",
        ).bind(crypto.randomUUID(), userId, `filler-${index}`, "AA", `Filler ${index}`, now),
      ),
    );
    const full = await post(t, contract.startPasskeyRegistration.path, enrolled.cookie, {
      passkey: await addKeyAssertion(t, enrolled.cookie, key),
    });
    assert.equal(full.status, 409);
    assert.equal(await errorCode(full), "passkey_limit");
  } finally {
    await t.dispose();
  }
});

test("adding a key needs a proof made for that add, from an existing key or a new code", async () => {
  const { t, cookie: initial, userId, email } = await fixture("passkey-add-proof@example.test");
  try {
    const first = createAuthenticator();
    const enrolled = await enrollWithPasskey(t, initial, first);
    const cookie = enrolled.cookie;
    assert.ok((await status(t, cookie)).recentUntil, "the session is inside the recent window");
    const start = (body: unknown) => post(t, contract.startPasskeyRegistration.path, cookie, body);
    assert.equal((await start({})).status, 422);
    // The password alone does not add a key to a protected account.
    const passwordOnly = await start({ password });
    assert.equal(passwordOnly.status, 403);
    assert.equal(await errorCode(passwordOnly), "mfa_step_up_required");
    // An assertion made for the second step, or for another action, is not one for this add.
    const assertion = async (body: unknown) => {
      const begun = await post(t, contract.startPasskeyAssertion.path, cookie, body);
      const begin = contract.startPasskeyAssertion.response.parse(await begun.json());
      return { challengeId: begin.challengeId, credential: first.get(begin.options) };
    };
    assert.equal((await start({ passkey: await assertion({}) })).status, 409);
    const elsewhere = {
      method: "POST",
      path: contract.regenerateAccountRecoveryCodes.path,
      bodySha256: sha256("{}"),
    };
    assert.equal((await start({ passkey: await assertion({ action: elsewhere }) })).status, 409);
    assert.equal(await passkeyCount(t, userId), 1);
    const mail = t.outbox.length;
    const second = createAuthenticator({ synced: true });
    const added = await addPasskey(t, cookie, second, { existing: first });
    assert.equal(added.response.status, 200);
    assert.equal(await passkeyCount(t, userId), 2);
    const notice = t.outbox.slice(mail).find((message) => message.to === email);
    assert.match(notice!.text, /Key: "Second key"/);
    // A registration started in one session cannot be finished from another.
    const other = await signInWithPasskey(t, second);
    assert.equal(other.response.status, 200);
    // An add-key assertion approves nothing else.
    const misuse = await post(t, contract.authorizeAccountAction.path, other.cookie, {
      ...elsewhere,
      passkey: await addKeyAssertion(t, other.cookie, second),
    });
    assert.equal(misuse.status, 409);
    const begun = await start({ passkey: await addKeyAssertion(t, cookie, first) });
    const begin = contract.startPasskeyRegistration.response.parse(await begun.json());
    const crossed = await post(t, contract.finishPasskeyRegistration.path, other.cookie, {
      challengeId: begin.challengeId,
      name: "Planted",
      credential: createAuthenticator().create(begin.options),
    });
    assert.equal(crossed.status, 409);
    assert.equal(await passkeyCount(t, userId), 2);
  } finally {
    await t.dispose();
  }
});

test("a password reset and a sign-out everywhere keep keys, say so and ask for a review", async () => {
  const { t, cookie: initial, userId, email } = await fixture("passkey-review@example.test");
  try {
    const key = createAuthenticator();
    const enrolled = await enrollWithPasskey(t, initial, key);
    assert.equal((await status(t, enrolled.cookie)).passkeyReview, false);
    // The owner resets the password by email.
    const requested = await post(t, "/api/auth/request-password-reset", "", {
      email,
      redirectTo: "https://app.test/reset-password",
    });
    assert.equal(requested.status, 200);
    const token = new URLSearchParams(new URL(t.lastEmail(email)!.link!).hash.slice(1)).get(
      "token",
    );
    const mail = t.outbox.length;
    const changed = password + "-reset";
    const reset = await post(t, "/api/auth/reset-password", "", { token, newPassword: changed });
    assert.equal(reset.status, 200);
    assert.equal(await passkeyCount(t, userId), 1, "a reset never removes a factor");
    const notice = t.outbox
      .slice(mail)
      .find((message) => message.to === email && message.template === "account-security-change");
    assert.match(notice!.text, /Your password changed/);
    assert.match(notice!.text, /This account has 1 passkey or security key that still sign in/);
    assert.equal(
      (await t.request(contract.getAccountSecurity.path, { cookie: enrolled.cookie })).status,
      401,
    );
    // The key still signs in; that session is told to review and cannot dismiss it.
    const byKey = await signInWithPasskey(t, key);
    assert.equal(byKey.response.status, 200);
    assert.equal((await status(t, byKey.cookie)).passkeyReview, true);
    const dismissed = await post(t, contract.confirmPasskeyReview.path, byKey.cookie);
    assert.equal(dismissed.status, 403);
    assert.equal(await errorCode(dismissed), "primary_required");
    assert.equal((await status(t, byKey.cookie)).passkeyReview, true);
    // Only a session that proved the new password may say "these are mine".
    const signedIn = await post(t, "/api/auth/sign-in/email", "", { email, password: changed });
    assert.equal(signedIn.status, 200);
    let owner = mergeCookies("", signedIn);
    const begun = await post(t, contract.startPasskeyAssertion.path, owner, {});
    const begin = contract.startPasskeyAssertion.response.parse(await begun.json());
    // A key without user verification leaves the password as the primary proof.
    const stepped = await post(t, contract.verifyAccountFactor.path, owner, {
      passkey: {
        challengeId: begin.challengeId,
        credential: key.get(begin.options, { userVerified: false }),
      },
    });
    assert.equal(stepped.status, 200);
    owner = mergeCookies(owner, stepped);
    assert.equal((await status(t, owner)).passkeyReview, true);
    const confirmed = await post(t, contract.confirmPasskeyReview.path, owner);
    assert.equal(confirmed.status, 200);
    assert.equal((await status(t, owner)).passkeyReview, false);
    // Signing out everywhere asks again and its notice counts the keys too.
    const before = t.outbox.length;
    const action = {
      method: "POST",
      path: contract.revokeAccountSessions.path,
      bodySha256: sha256("{}"),
    };
    const proof = contract.authorizeAccountAction.response.parse(
      await (await post(t, contract.authorizeAccountAction.path, owner, action)).json(),
    );
    const revoked = await post(t, contract.revokeAccountSessions.path, owner, {}, proof.proofId);
    assert.equal(revoked.status, 200);
    const told = t.outbox.slice(before).find((message) => message.to === email);
    assert.match(told!.text, /1 passkey or security key that still sign in/);
    const again = await signInWithPasskey(t, key);
    assert.equal(again.response.status, 200);
    assert.equal((await status(t, again.cookie)).passkeyReview, true);
  } finally {
    await t.dispose();
  }
});
