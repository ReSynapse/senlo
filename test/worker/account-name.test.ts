import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { createTestApp } from "../support/app.ts";
import { enrollFixtureAccountProtection } from "../support/account-protection.ts";
import { authorizeAccountAction } from "../../src/core/contracts/account-security.ts";
import { getMe, updateAccountName } from "../../src/core/contracts/session.ts";

type Fixture = Awaited<ReturnType<typeof createTestApp>>;

async function rename(t: Fixture, cookie: string | undefined, body: unknown, proof?: string) {
  return t.request(updateAccountName.path, {
    cookie,
    method: "POST",
    body: JSON.stringify(body),
    ...(proof ? { headers: { "X-Senlo-Action-Proof": proof } } : {}),
  });
}

async function nameOf(t: Fixture, cookie: string) {
  return getMe.response.parse(await (await t.request(getMe.path, { cookie })).json()).user.name;
}

test("a signed-in person renames their own account and nothing else", async () => {
  const t = await createTestApp();
  try {
    const { cookie } = await t.signUp("rename@example.test", "Old Name");
    const other = await t.signUp("bystander@example.test", "Bystander");

    const saved = await rename(t, cookie, { name: "New Name" });
    assert.equal(saved.status, 200, await saved.clone().text());
    assert.deepEqual(updateAccountName.response.parse(await saved.json()), { status: true });
    assert.equal(await nameOf(t, cookie), "New Name");
    assert.equal(await nameOf(t, other.cookie), "Bystander");
  } finally {
    await t.dispose();
  }
});

test("the Worker admits only a trimmed name of 1–100 characters", async () => {
  const t = await createTestApp();
  try {
    const { cookie } = await t.signUp("bounds@example.test", "Bounded");
    for (const body of [
      {},
      { name: "" },
      { name: "   " },
      { name: " Padded " },
      { name: "x".repeat(101) },
      { name: 42 },
      { name: "Fine", image: "https://tracker.example/pixel.png" },
      { image: "https://tracker.example/pixel.png" },
    ]) {
      const response = await rename(t, cookie, body);
      assert.equal(response.status, 422, JSON.stringify(body));
    }
    assert.equal(await nameOf(t, cookie), "Bounded");
    assert.equal((await rename(t, cookie, { name: "x".repeat(100) })).status, 200);
  } finally {
    await t.dispose();
  }
});

test("renaming needs a session", async () => {
  const t = await createTestApp();
  try {
    assert.equal((await rename(t, undefined, { name: "Nobody" })).status, 401);
  } finally {
    await t.dispose();
  }
});

test("a protected account approves the exact rename with an action proof", async () => {
  const t = await createTestApp();
  try {
    const { cookie: first } = await t.signUp("protected-rename@example.test", "Before");
    let cookie = await t.verifyEmail("protected-rename@example.test", first);
    cookie = await enrollFixtureAccountProtection(t, cookie, "correct-horse-battery");
    const body = JSON.stringify({ name: "After" });

    const unproven = await rename(t, cookie, { name: "After" });
    assert.equal(unproven.status, 403);
    const refusal = (await unproven.json()) as { code?: string; error?: { code?: string } };
    assert.equal(refusal.error?.code ?? refusal.code, "action_proof_required");

    const approved = await t.request(authorizeAccountAction.path, {
      cookie,
      method: "POST",
      body: JSON.stringify({
        method: "POST",
        path: updateAccountName.path,
        bodySha256: createHash("sha256").update(body).digest("hex"),
      }),
    });
    assert.equal(approved.status, 200, await approved.clone().text());
    const { proofId } = authorizeAccountAction.response.parse(await approved.json());
    const proven = await rename(t, cookie, { name: "After" }, proofId);
    assert.equal(proven.status, 200, await proven.clone().text());
    assert.equal(await nameOf(t, cookie), "After");
  } finally {
    await t.dispose();
  }
});
