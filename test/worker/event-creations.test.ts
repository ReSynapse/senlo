import assert from "node:assert/strict";
import { test } from "node:test";
import { and, eq } from "drizzle-orm";
import {
  eventCreationResult,
  type EventCreationResult,
} from "../../src/core/contracts/event-creations.ts";
import { createDb } from "../../src/worker/db/client.ts";
import {
  calendarEvent,
  eventCreation,
  mail,
  mailbox,
  member,
  session,
  user,
} from "../../src/worker/db/schema/index.ts";
import { createTestApp } from "../support/app.ts";
import { finishFixtureSetup } from "../support/fixture-setup.ts";
import { enrollFixtureAccountProtection } from "../support/account-protection.ts";
import { registerStorageFailureDiagnostics } from "../support/storage-diagnostics.ts";

registerStorageFailureDiagnostics();
const input = {
  title: "Planning",
  start: "2026-11-01T10:00:00Z",
  end: "2026-11-01T11:00:00Z",
  timezone: "Europe/Brussels",
  location: "Studio",
  attendees: "team@example.test",
  sourceMailId: null as string | null,
};
async function setup() {
  const t = await createTestApp();
  return finishFixtureSetup(t, async () => {
    const owner = await t.signUp("event-owner@example.test"),
      other = await t.signUp("event-other@example.test"),
      db = createDb(t.env.DB);
    for (const actor of [owner, other])
      assert.equal((await t.request("/api/mailboxes", { cookie: actor.cookie })).status, 200);
    const [person] = await db.select().from(user).where(eq(user.email, "event-owner@example.test")),
      [stranger] = await db.select().from(user).where(eq(user.email, "event-other@example.test"));
    assert.ok(person && stranger);
    const [box] = await db.select().from(mailbox).where(eq(mailbox.userId, person.id)),
      [foreignBox] = await db.select().from(mailbox).where(eq(mailbox.userId, stranger.id));
    assert.ok(box && foreignBox);
    const source = crypto.randomUUID();
    await db.insert(mail).values({
      id: source,
      organizationId: box.organizationId,
      mailboxId: box.id,
      from: "sender@example.test",
      to: box.address,
      subject: "Calendar source",
      text: "Synthetic calendar source",
      receivedAt: "2026-10-27T00:00:00.000Z",
    });
    const call = (id: string, method = "PUT", body: unknown = input, cookie = owner.cookie) =>
      t.request(`/api/event-creations/${id}${method === "CANCEL" ? "/cancel" : ""}`, {
        method: method === "CANCEL" ? "POST" : method,
        cookie,
        ...(method === "GET" ? {} : { body: JSON.stringify(body) }),
      });
    const result = async (response: Response): Promise<EventCreationResult> => {
      assert.equal(response.status, 200, await response.clone().text());
      return eventCreationResult.parse(await response.json());
    };
    const counts = async () => ({
      creations: (await db.select().from(eventCreation)).length,
      events: (await db.select().from(calendarEvent)).length,
    });
    return {
      ...t,
      db,
      owner,
      other,
      person,
      stranger,
      box,
      foreignBox,
      source,
      call,
      result,
      counts,
    };
  });
}
function batchHook(raw: D1Database, action: () => Promise<void>, fail = false): D1Database {
  let armed = true;
  return new Proxy(raw, {
    get(target, property) {
      if (property === "batch")
        return async (statements: D1PreparedStatement[]) => {
          if (armed) {
            armed = false;
            await action();
            if (fail)
              return target.batch([
                statements[0]!,
                target.prepare("INSERT INTO calendar_event(id) VALUES(NULL)"),
              ]);
          }
          return target.batch(statements);
        };
      const value = Reflect.get(target, property);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

test("lost creation response recovers exact identity; semantic retries never overwrite edits or resurrect deletion", async () => {
  const t = await setup();
  try {
    const id = crypto.randomUUID(),
      body = { ...input, sourceMailId: t.source };
    const accepted = await t.result(await t.call(id, "PUT", body));
    assert.equal(accepted.creation.state, "created");
    assert.equal(accepted.event?.id, accepted.creation.eventId);
    assert.equal(accepted.creation.input.start, "2026-11-01T10:00:00.000Z");
    assert.deepEqual(await t.result(await t.call(id, "GET")), accepted);
    assert.deepEqual(
      await t.result(await t.call(id, "PUT", { ...body, title: " Planning " })),
      accepted,
    );
    assert.equal((await t.call(id, "PUT", { ...body, title: "Different" })).status, 409);
    assert.equal((await t.call(id, "CANCEL", { ...body, title: "Different" })).status, 409);
    await t.db
      .update(calendarEvent)
      .set({ title: "Later human edit", revision: 1 })
      .where(eq(calendarEvent.id, accepted.creation.eventId!));
    const edited = await t.result(await t.call(id, "PUT", body));
    assert.equal(edited.event?.title, "Later human edit");
    assert.equal(edited.event?.revision, 1);
    assert.equal(edited.creation.input.title, "Planning");
    const cancelledTooLate = await t.result(await t.call(id, "CANCEL", body));
    assert.equal(cancelledTooLate.creation.state, "created");
    assert.equal(cancelledTooLate.event?.title, "Later human edit");
    await t.db.delete(mail).where(eq(mail.id, t.source));
    const sourceGone = await t.result(await t.call(id, "PUT", body));
    assert.equal(sourceGone.creation.input.sourceMailId, t.source);
    assert.equal(sourceGone.event?.sourceMailId, null);
    await t.db.delete(calendarEvent).where(eq(calendarEvent.id, accepted.creation.eventId!));
    assert.equal((await t.result(await t.call(id, "PUT", body))).event, null);
    assert.deepEqual(await t.counts(), { creations: 1, events: 0 });
  } finally {
    await t.dispose();
  }
});

test("cancelled identity fences a delayed PUT even when its frozen source was deleted", async () => {
  const t = await setup();
  try {
    const id = crypto.randomUUID(),
      body = { ...input, sourceMailId: t.source };
    assert.equal((await t.call(id, "GET")).status, 404);
    await t.db.delete(mail).where(eq(mail.id, t.source));
    const cancelled = await t.result(await t.call(id, "CANCEL", body));
    assert.equal(cancelled.creation.state, "cancelled");
    assert.equal(cancelled.creation.eventId, null);
    assert.equal(cancelled.event, null);
    assert.deepEqual(await t.result(await t.call(id, "PUT", body)), cancelled);
    assert.deepEqual(await t.result(await t.call(id, "CANCEL", body)), cancelled);
    assert.equal((await t.call(id, "PUT", input)).status, 409);
    assert.deepEqual(await t.counts(), { creations: 1, events: 0 });
  } finally {
    await t.dispose();
  }
});

test("concurrent same-ID creates and create/cancel races retain exactly one winner", async () => {
  const t = await setup();
  try {
    const id = crypto.randomUUID();
    const values = await Promise.all(Array.from({ length: 5 }, () => t.call(id).then(t.result)));
    assert.ok(values.every((v) => v.creation.eventId === values[0]!.creation.eventId));
    assert.deepEqual(await t.counts(), { creations: 1, events: 1 });
    const raceId = crypto.randomUUID();
    const race = await Promise.all([
      t.call(raceId).then(t.result),
      t.call(raceId, "CANCEL").then(t.result),
    ]);
    assert.deepEqual(race[0], race[1]);
    const counts = await t.counts();
    assert.equal(counts.creations, 2);
    assert.equal(counts.events, race[0]!.creation.state === "created" ? 2 : 1);
    const conflictId = crypto.randomUUID();
    const conflict = await Promise.all([
      t.call(conflictId),
      t.call(conflictId, "PUT", { ...input, title: "Other choices" }),
    ]);
    assert.deepEqual(conflict.map((r) => r.status).sort(), [200, 409]);
    assert.equal((await t.counts()).creations, 3);
  } finally {
    await t.dispose();
  }
});

test("creation receipts retain member access but remain private to the initiating user and current workspace", async () => {
  const t = await setup();
  try {
    const id = crypto.randomUUID();
    assert.equal((await t.call(id, "PUT", input, "")).status, 401);
    assert.equal((await t.call(id, "GET", undefined, "")).status, 401);
    await t.result(await t.call(id));
    for (const method of ["GET", "PUT", "CANCEL"])
      assert.equal((await t.call(id, method, input, t.other.cookie)).status, 404);
    await t.db.insert(member).values({
      id: crypto.randomUUID(),
      userId: t.stranger.id,
      organizationId: t.box.organizationId,
      role: "member",
      createdAt: new Date(),
    });
    await t.db
      .update(session)
      .set({ activeOrganizationId: t.box.organizationId })
      .where(eq(session.userId, t.stranger.id));
    for (const method of ["GET", "PUT", "CANCEL"])
      assert.equal((await t.call(id, method, input, t.other.cookie)).status, 404);
    const memberId = crypto.randomUUID();
    assert.equal(
      (await t.result(await t.call(memberId, "PUT", input, t.other.cookie))).creation.state,
      "created",
    );
    assert.equal((await t.call(memberId, "GET")).status, 404);
    assert.deepEqual(await t.counts(), { creations: 2, events: 2 });
  } finally {
    await t.dispose();
  }
});

test("GET is a pure receipt read and validation/foreign sources admit neither event nor receipt", async () => {
  const t = await setup();
  try {
    const id = crypto.randomUUID();
    assert.equal((await t.call(id, "GET")).status, 404);
    assert.deepEqual(await t.counts(), { creations: 0, events: 0 });
    for (const body of [
      { ...input, end: input.start },
      { ...input, timezone: "Unknown/Zone" },
      { ...input, sourceMailId: "x".repeat(65) },
    ])
      assert.equal((await t.call(id, "PUT", body)).status, 422);
    assert.equal((await t.call("not-a-uuid")).status, 422);
    assert.equal(
      (await t.call(id, "PUT", { ...input, sourceMailId: crypto.randomUUID() })).status,
      404,
    );
    await t.db
      .update(mail)
      .set({ organizationId: t.foreignBox.organizationId, mailboxId: t.foreignBox.id })
      .where(eq(mail.id, t.source));
    assert.equal((await t.call(id, "PUT", { ...input, sourceMailId: t.source })).status, 404);
    assert.deepEqual(await t.counts(), { creations: 0, events: 0 });
    const saved = await t.result(await t.call(id));
    const before = await t.db.select().from(eventCreation);
    assert.deepEqual(await t.result(await t.call(id, "GET")), saved);
    assert.deepEqual(await t.db.select().from(eventCreation), before);
    const wire = JSON.stringify(saved);
    for (const field of ["organizationId", "userId", "sessionId", "account_security"])
      assert.equal(wire.includes(field), false);
    for (const table of ["notion_task", "forward_delivery"])
      assert.equal(
        (await t.env.DB.prepare(`SELECT count(*) AS n FROM ${table}`).first<{ n: number }>())?.n,
        0,
      );
  } finally {
    await t.dispose();
  }
});

for (const boundary of ["membership", "session", "source"] as const)
  test(`atomic creation admission rechecks ${boundary} before persisting its receipt`, async () => {
    const t = await setup();
    try {
      const raw = t.env.DB;
      t.env.DB = batchHook(raw, async () => {
        if (boundary === "membership")
          await t.db
            .delete(member)
            .where(
              and(eq(member.userId, t.person.id), eq(member.organizationId, t.box.organizationId)),
            );
        else if (boundary === "session")
          await t.db
            .update(session)
            .set({ expiresAt: new Date(0) })
            .where(eq(session.userId, t.person.id));
        else await t.db.delete(mail).where(eq(mail.id, t.source));
      });
      assert.equal(
        (await t.call(crypto.randomUUID(), "PUT", { ...input, sourceMailId: t.source })).status,
        boundary === "source" ? 404 : 403,
      );
      assert.deepEqual(await t.counts(), { creations: 0, events: 0 });
    } finally {
      await t.dispose();
    }
  });

test("an event insert failure rolls back the receipt in the same real D1 batch", async () => {
  const t = await setup();
  try {
    t.env.DB = batchHook(t.env.DB, async () => {}, true);
    assert.equal((await t.call(crypto.randomUUID())).status, 500);
    assert.deepEqual(await t.counts(), { creations: 0, events: 0 });
  } finally {
    await t.dispose();
  }
});

test("a held private receipt read cannot publish after current membership is revoked", async () => {
  const t = await setup();
  try {
    const id = crypto.randomUUID();
    await t.result(await t.call(id));
    const raw = t.env.DB;
    let armed = true;
    t.env.DB = new Proxy(raw, {
      get(target, property) {
        if (property === "prepare")
          return (query: string) => {
            const wrap = (statement: D1PreparedStatement): D1PreparedStatement =>
              new Proxy(statement, {
                get(value, key) {
                  if (key === "bind") return (...args: unknown[]) => wrap(value.bind(...args));
                  if (key === "first" && query.startsWith("SELECT r.id"))
                    return async (...args: unknown[]) => {
                      const result = await Reflect.apply(value.first, value, args);
                      if (armed) {
                        armed = false;
                        await t.db
                          .delete(member)
                          .where(
                            and(
                              eq(member.userId, t.person.id),
                              eq(member.organizationId, t.box.organizationId),
                            ),
                          );
                      }
                      return result;
                    };
                  const item = Reflect.get(value, key);
                  return typeof item === "function" ? item.bind(value) : item;
                },
              });
            return wrap(target.prepare(query));
          };
        const value = Reflect.get(target, property);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const response = await t.call(id, "GET");
    assert.equal(response.status, 403);
    assert.equal((await response.text()).includes("Planning"), false);
  } finally {
    await t.dispose();
  }
});

test("current MFA security scope gates real creation admission without adding a new action-proof requirement", async () => {
  const t = await setup();
  try {
    const verified = await t.verifyEmail("event-owner@example.test", t.owner.cookie);
    t.owner.cookie = await enrollFixtureAccountProtection(t, verified, "correct-horse-battery");
    assert.equal((await t.result(await t.call(crypto.randomUUID()))).creation.state, "created");
    const raw = t.env.DB;
    t.env.DB = batchHook(raw, async () => {
      await raw
        .prepare("UPDATE account_security SET epoch=epoch+1 WHERE user_id=?")
        .bind(t.person.id)
        .run();
    });
    assert.equal((await t.call(crypto.randomUUID())).status, 403);
    assert.deepEqual(await t.counts(), { creations: 1, events: 1 });
  } finally {
    await t.dispose();
  }
});

test("removing an event erases its creation's choices while exact replay still recovers", async () => {
  const t = await setup();
  try {
    const id = crypto.randomUUID(),
      body = {
        ...input,
        title: "PRIVATE-TITLE",
        location: "PRIVATE-ROOM",
        attendees: "PRIVATE-GUEST",
      };
    const accepted = await t.result(await t.call(id, "PUT", body));
    const removed = await t.request(`/api/events/${accepted.creation.eventId}`, {
      method: "DELETE",
      cookie: t.owner.cookie,
    });
    assert.equal(removed.status, 200, await removed.clone().text());
    const [row] = await t.db.select().from(eventCreation).where(eq(eventCreation.id, id));
    assert.ok(row);
    assert.match(row.input, /^erased-v1:[0-9a-f]{64}$/);
    for (const copied of ["PRIVATE-TITLE", "PRIVATE-ROOM", "PRIVATE-GUEST"])
      assert.ok(!row.input.includes(copied));
    assert.equal(row.state, "created");
    assert.equal(row.eventId, accepted.creation.eventId);
    // A read carries no input, so the erased receipt is not found.
    assert.equal((await t.call(id, "GET")).status, 404);
    // The same request still recovers its receipt without creating anything.
    const replay = await t.result(await t.call(id, "PUT", body));
    assert.deepEqual(replay.creation, accepted.creation);
    assert.equal(replay.event, null);
    assert.equal((await t.call(id, "PUT", { ...body, title: "Different" })).status, 409);
    assert.equal((await t.call(id, "CANCEL", body)).status, 200);
    assert.deepEqual(await t.counts(), { creations: 1, events: 0 });
  } finally {
    await t.dispose();
  }
});
