import assert from "node:assert/strict";
import { test } from "node:test";
import { signal } from "@preact/signals-core";
import { Temporal } from "@js-temporal/polyfill";
import { createApiClient } from "../../src/core/api/client.ts";
import {
  autoReplyActive,
  autoReplyInput,
  signatureBlock,
  signatureInput,
} from "../../src/core/contracts/mailbox-settings.ts";
import {
  type AutoReplyClock,
  MailboxSettingsModel,
} from "../../src/core/models/mailbox-settings.ts";

const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
const clock: AutoReplyClock = {
  timezone: () => "Europe/Brussels",
  startOfDay: (date, zone) => Temporal.PlainDate.from(date).toZonedDateTime(zone).epochMilliseconds,
  dateOf: (instant, zone) =>
    Temporal.Instant.fromEpochMilliseconds(instant)
      .toZonedDateTimeISO(zone)
      .toPlainDate()
      .toString(),
  nextDay: (date) => Temporal.PlainDate.from(date).add({ days: 1 }).toString(),
};
const box = (overrides: Record<string, unknown> = {}, autoReply: Record<string, unknown> = {}) => ({
  mailboxId: "box",
  address: "owner@example.test",
  name: "Owner",
  yours: true,
  canEdit: true,
  signature: "",
  ...overrides,
  autoReply: {
    revision: 0,
    enabled: false,
    subject: "",
    body: "",
    startsAt: null,
    endsAt: null,
    timezone: "",
    active: false,
    ...autoReply,
  },
});

test("signature and automatic reply inputs are normalised and bounded", () => {
  assert.equal(signatureBlock("  Alex \n"), "\n\n-- \nAlex");
  assert.equal(signatureBlock(" \n "), "");
  assert.equal(signatureBlock(null), "");
  assert.deepEqual(signatureInput.parse({ signature: "A \r\nB\t\r\n\r\n" }), { signature: "A\nB" });
  assert.equal(signatureInput.safeParse({ signature: "a\u0000b" }).success, false);
  const reply = {
    revision: 0,
    enabled: true,
    subject: " Away ",
    body: "Back Monday.\r\n",
    startsAt: null,
    endsAt: null,
    timezone: "Europe/Brussels",
  };
  assert.deepEqual(autoReplyInput.parse(reply), {
    ...reply,
    subject: "Away",
    body: "Back Monday.",
  });
  assert.equal(autoReplyInput.safeParse({ ...reply, body: " " }).success, false);
  assert.equal(autoReplyInput.safeParse({ ...reply, enabled: false, body: "" }).success, true);
  assert.equal(autoReplyInput.safeParse({ ...reply, subject: "a\nb" }).success, false);
  assert.equal(autoReplyInput.safeParse({ ...reply, startsAt: 5, endsAt: 5 }).success, false);
  const window = { enabled: true, body: "x", startsAt: 10, endsAt: 20 };
  assert.deepEqual(
    [9, 10, 19, 20].map((now) => autoReplyActive(window, now)),
    [false, true, true, false],
  );
  assert.equal(autoReplyActive({ ...window, enabled: false }, 15), false);
  assert.equal(autoReplyActive({ ...window, startsAt: null, endsAt: null }, 15), true);
});

test("settings opens on the preferred company mailbox and retains an explicit choice", async () => {
  const company = box({ mailboxId: "company", address: "company@example.test", yours: false });
  const api = createApiClient({
    baseUrl: "",
    fetch: async () => json({ mailboxes: [box(), company], preferredMailboxId: company.mailboxId }),
  });
  const model = new MailboxSettingsModel(api, signal("owner:workspace:owner"), clock);
  try {
    await tick();
    assert.equal(model.selectedId.peek(), company.mailboxId);
    assert.equal(model.choose("box"), true);
    assert.equal(await model.load(), true);
    assert.equal(model.selectedId.peek(), "box");
  } finally {
    model[Symbol.dispose]();
  }
});

test("saving a signature tells the open mailbox; picked dates become instants in the saved zone", async () => {
  const bodies: unknown[] = [];
  const saved: [string, string][] = [];
  const api = createApiClient({
    baseUrl: "",
    fetch: async (url, init) => {
      if (init?.method === "GET") return json({ mailboxes: [box()] });
      const body = JSON.parse(String(init?.body));
      bodies.push(body);
      if (String(url).endsWith("/signature")) return json({ settings: box({ signature: "Alex" }) });
      return json({
        settings: box(
          { signature: "Alex" },
          { ...body, revision: body.revision + 1, active: false },
        ),
      });
    },
  });
  const model = new MailboxSettingsModel(api, signal("owner:workspace:owner"), clock, (id, text) =>
    saved.push([id, text]),
  );
  try {
    await tick();
    assert.equal(model.selectedId.peek(), "box");
    assert.equal(model.dirty.peek(), false);
    model.update({ signature: " Alex " });
    assert.equal(model.signatureDirty.peek(), true);
    assert.equal(await model.saveSignature(), true);
    assert.deepEqual(saved, [["box", "Alex"]]);
    assert.equal(model.draft.peek()?.signature, "Alex");
    assert.equal(model.signatureDirty.peek(), false);
    assert.equal(model.notice.peek(), "Signature saved.");

    // On without a reply, and an end before the start, never reach the server.
    model.update({ enabled: true });
    assert.equal(model.autoReplyProblem.peek(), "Write the reply before turning it on.");
    assert.equal(await model.saveAutoReply(), false);
    model.update({ body: "Away", firstDay: "2026-12-24", lastDay: "2026-12-23" });
    assert.match(model.autoReplyProblem.peek() ?? "", /last day/);
    assert.equal(bodies.length, 1);

    model.update({ lastDay: "2027-01-03" });
    assert.equal(await model.saveAutoReply(), true);
    const sent = bodies[1] as { startsAt: number; endsAt: number; timezone: string };
    assert.equal(sent.timezone, "Europe/Brussels");
    // Midnight in Brussels (UTC+1 in winter); the end is the midnight after the last day.
    assert.equal(new Date(sent.startsAt).toISOString(), "2026-12-23T23:00:00.000Z");
    assert.equal(new Date(sent.endsAt).toISOString(), "2027-01-03T23:00:00.000Z");
    // The saved instants read back as the same days.
    assert.equal(model.draft.peek()?.firstDay, "2026-12-24");
    assert.equal(model.draft.peek()?.lastDay, "2027-01-03");
    assert.equal(model.autoReplyDirty.peek(), false);
    assert.equal(model.selected.peek()?.autoReply.revision, 1);
  } finally {
    model[Symbol.dispose]();
  }
});

test("a conflict or unknown outcome keeps the text and asks for a reload; read-only mailboxes never save", async () => {
  for (const failure of [409, 503, 0]) {
    let reads = 0;
    const api = createApiClient({
      baseUrl: "",
      fetch: async (_url, init) => {
        if (init?.method === "GET") {
          reads++;
          return json({ mailboxes: [box({ signature: reads > 1 ? "Newer" : "" })] });
        }
        if (failure === 0) throw new Error("offline");
        return json({ error: { code: "failed", message: "Changed elsewhere." } }, failure);
      },
    });
    const model = new MailboxSettingsModel(api, signal("owner:workspace:owner"), clock);
    try {
      await tick();
      model.update({ signature: "Mine" });
      assert.equal(await model.saveSignature(), false);
      assert.equal(model.stale.peek(), true);
      assert.equal(model.draft.peek()?.signature, "Mine", "the unsaved text stays");
      assert.ok(model.saveError.peek());
      assert.equal(await model.saveSignature(), false, "no blind retry while stale");
      assert.equal(await model.reload(), true);
      assert.equal(model.stale.peek(), false);
      assert.equal(model.draft.peek()?.signature, "Newer");
    } finally {
      model[Symbol.dispose]();
    }
  }
  let writes = 0;
  const api = createApiClient({
    baseUrl: "",
    fetch: async (_url, init) => {
      if (init?.method === "GET") return json({ mailboxes: [box({ canEdit: false })] });
      writes++;
      return json({}, 500);
    },
  });
  const model = new MailboxSettingsModel(api, signal("member:workspace:member"), clock);
  try {
    await tick();
    model.update({ signature: "Nope", enabled: true, body: "Away" });
    assert.equal(await model.saveSignature(), false);
    assert.equal(await model.saveAutoReply(), false);
    assert.equal(writes, 0);
  } finally {
    model[Symbol.dispose]();
  }
});
