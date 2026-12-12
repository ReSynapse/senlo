import assert from "node:assert/strict";
import { test } from "node:test";
import { createTestApp } from "../support/app.ts";
import { eventSchema, eventPage } from "../../src/core/contracts/mail.ts";

const input = {
  title: "Planning",
  start: "2026-10-10T10:00:00Z",
  end: "2026-10-10T11:00:00Z",
  timezone: "Europe/Brussels",
  location: "Studio",
  attendees: "team@example.test",
  sourceMailId: null,
};

test("calendar edits preserve links and reject foreign IDs, invalid dates/zones and concurrent revisions", async () => {
  const t = await createTestApp();
  try {
    const owner = await t.signUp("calendar-owner@example.test"),
      other = await t.signUp("calendar-other@example.test");
    const call = (path: string, method = "GET", body?: unknown, cookie = owner.cookie) =>
      t.request(path, {
        cookie,
        method,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    const boxes = (await (await call("/api/mailboxes")).json()) as { mailboxes: { id: string }[] };
    const draft = (await (
      await call("/api/mail/drafts", "POST", {
        requestId: crypto.randomUUID(),
        mailboxId: boxes.mailboxes[0]!.id,
        text: "Conversation",
      })
    ).json()) as { message: { id: string } };
    const response = await call("/api/events", "POST", {
      ...input,
      sourceMailId: draft.message.id,
    });
    assert.equal(response.status, 201);
    const original = eventSchema.parse(((await response.json()) as { event: unknown }).event);
    assert.equal(original.start, "2026-10-10T10:00:00.000Z");
    assert.equal(original.revision, 0);
    assert.ok(!JSON.stringify(original).includes("organizationId"));
    const edit = { ...input, sourceMailId: draft.message.id, title: "Changed", revision: 0 };
    assert.equal((await call(`/api/events/${original.id}`, "GET", undefined, "")).status, 401);
    for (const method of ["GET", "PUT", "DELETE"])
      assert.equal(
        (
          await call(
            `/api/events/${original.id}`,
            method,
            method === "PUT" ? edit : undefined,
            other.cookie,
          )
        ).status,
        404,
      );
    assert.equal((await call(`/api/events/${original.id}`, "PUT", edit, "")).status, 401);
    const { sourceMailId: _source, ...omittedLink } = edit;
    assert.equal((await call(`/api/events/${original.id}`, "PUT", omittedLink)).status, 422);
    for (const body of [
      { ...edit, end: edit.start },
      { ...edit, end: "2026-10-10T09:00:00Z" },
      { ...edit, timezone: "Invalid/Zone" },
      { ...edit, revision: -1 },
      { ...edit, start: "2026-10-10T10:00" },
    ])
      assert.equal((await call(`/api/events/${original.id}`, "PUT", body)).status, 422);
    const foreign = (await (await call("/api/events", "POST", input, other.cookie)).json()) as {
      event: { id: string };
    };
    assert.equal(
      (await call(`/api/events/${original.id}`, "PUT", { ...edit, sourceMailId: "not-owned" }))
        .status,
      404,
    );
    const writes = await Promise.all([
      call(`/api/events/${original.id}`, "PUT", edit),
      call(`/api/events/${original.id}`, "PUT", { ...edit, title: "Other concurrent edit" }),
    ]);
    assert.deepEqual(writes.map((r) => r.status).sort(), [200, 409]);
    const current = eventSchema.parse(
      ((await (await call(`/api/events/${original.id}`)).json()) as { event: unknown }).event,
    );
    assert.equal(current.sourceMailId, draft.message.id);
    assert.equal(current.revision, 1);
    assert.equal((await call(`/api/events/${original.id}`, "PUT", edit)).status, 409);
    assert.equal(
      (
        await call(`/api/events/${original.id}`, "PUT", {
          ...edit,
          revision: 1,
          sourceMailId: null,
        })
      ).status,
      200,
    );
    assert.equal((await call(`/api/events/${original.id}`, "DELETE")).status, 200);
    assert.equal((await call(`/api/mail/${draft.message.id}`)).status, 200);
    assert.equal((await call(`/api/events/${original.id}`)).status, 404);
    assert.equal((await call(`/api/events?cursor=${foreign.event.id}`)).status, 404);
    assert.equal(t.logs.filter((r) => r.level === "error").length, 0);
  } finally {
    await t.dispose();
  }
});

test("calendar queries page beyond 200, use instant ordering and half-open overlap windows", async () => {
  const t = await createTestApp();
  try {
    const owner = await t.signUp("calendar-pages@example.test");
    const call = (path: string) => t.request(path, { cookie: owner.cookie });
    const org = (await (await call("/api/auth/organization/get-full-organization")).json()) as {
      id: string;
    };
    const create = (id: string, title: string, start: string, end: string) =>
      t.env.DB.prepare(
        "INSERT INTO calendar_event (id, organization_id, title, starts_at, ends_at, timezone, location, attendees) VALUES (?, ?, ?, ?, ?, 'UTC', 'Studio', 'team@example.test')",
      ).bind(id, org.id, title, start, end);
    await t.env.DB.batch(
      Array.from({ length: 211 }, (_, i) =>
        create(
          `page-${String(i).padStart(3, "0")}`,
          i === 210 ? "Needle 10%_done" : "Recent 10xxdone",
          i % 2 ? input.start : "2026-10-10T10:00:00.000Z",
          input.end,
        ),
      ),
    );
    const ids: string[] = [];
    let cursor: string | null = null;
    do {
      const response = await call(`/api/events${cursor ? `?cursor=${cursor}` : ""}`);
      assert.equal(response.status, 200);
      const page = eventPage.parse(await response.json());
      ids.push(...page.events.map((e) => e.id));
      cursor = page.nextCursor;
    } while (cursor);
    assert.equal(ids.length, 211);
    assert.equal(new Set(ids).size, 211);
    assert.equal(ids[210], "page-210");
    const searched = eventPage.parse(await (await call("/api/events?q=10%25_")).json());
    assert.deepEqual(
      searched.events.map((e) => e.title),
      ["Needle 10%_done"],
    );
    assert.equal(
      eventPage.parse(await (await call("/api/events?q=team%40example.test")).json()).events.length,
      50,
    );
    await t.env.DB.batch([
      create("cross-month", "Cross month", "2026-09-30T22:00:00Z", "2026-10-01T02:00:00Z"),
      create("ends-at-window", "Already ended", "2026-09-30T22:00:00Z", "2026-10-01T00:00:00Z"),
      create("starts-after-window", "Next month", "2026-11-01T00:00:00Z", "2026-11-01T01:00:00Z"),
    ]);
    const overlap = eventPage.parse(
      await (await call("/api/events?start=2026-10-01T00:00:00Z&end=2026-11-01T00:00:00Z")).json(),
    );
    assert.equal(overlap.events[0]?.id, "cross-month");
    assert.ok(
      overlap.events.every((e) => !["ends-at-window", "starts-after-window"].includes(e.id)),
    );
    assert.equal(
      (await call("/api/events?start=2026-11-01T00:00:00Z&end=2026-10-01T00:00:00Z")).status,
      422,
    );
    assert.equal((await call("/api/events?sourceMailId=not-owned")).status, 404);
  } finally {
    await t.dispose();
  }
});
