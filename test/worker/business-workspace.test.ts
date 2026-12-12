import assert from "node:assert/strict";
import { test } from "node:test";
import { createTestApp } from "../support/app.ts";

test("local dogfooding accounts use reserved preview addresses and cannot claim the owner mailbox", async () => {
  const t = await createTestApp({
    MAIL_DOMAIN: "business.test",
    WORKSPACE_OWNER_EMAIL: "alex@business.test",
  });
  try {
    const local = await t.signUp("test@example.test", "Alex");
    const boxes = (await (await t.request("/api/mailboxes", { cookie: local.cookie })).json()) as {
      mailboxes: { address: string }[];
    };
    assert.deepEqual(
      boxes.mailboxes.map((box) => box.address),
      ["alex@example.test"],
    );
  } finally {
    await t.dispose();
  }
});
