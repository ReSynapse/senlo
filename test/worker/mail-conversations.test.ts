import assert from "node:assert/strict";
import { test } from "node:test";
import { createTestApp } from "../support/app.ts";
import { createDb } from "../../src/worker/db/client.ts";
import { mail, mailbox } from "../../src/worker/db/schema/index.ts";
import { eq } from "drizzle-orm";
import {
  getMailConversation,
  describeMailConversations,
} from "../../src/core/contracts/mail-conversations.ts";

test("owned conversation reads distinguish audience branches, page full ancestry and preserve mail", async (context) => {
  const t = await createTestApp();
  try {
    const owner = await t.signUp("conversation-owner@example.test", "Conversation Owner");
    const foreign = await t.signUp("conversation-other@example.test", "Foreign");
    const db = createDb(t.env.DB);
    const boxes = (await (await t.request("/api/mailboxes", { cookie: owner.cookie })).json()) as {
      mailboxes: { id: string; address: string }[];
    };
    const box = (await db.select().from(mailbox).where(eq(mailbox.id, boxes.mailboxes[0]!.id)))[0]!;
    const a = "nina@example.test",
      c = "maya@example.test",
      own = box.address;
    const base = {
      organizationId: box.organizationId,
      mailboxId: box.id,
      from: a,
      to: own,
      headerTo: [own],
      cc: c,
      headersKnown: true,
      subject: "Coffee",
      text: "Group source",
      receivedAt: "2026-10-24T08:00:00.000Z",
    };
    const rows = [
      { ...base, id: "group-root", rfcMessageId: "<coffee@example.test>" },
      {
        ...base,
        id: "copy-reply-all",
        from: c,
        to: a,
        headerTo: [a],
        cc: own,
        rfcMessageId: "<all@example.test>",
        inReplyTo: ["<coffee@example.test>"],
        references: ["<coffee@example.test>"],
        text: "Group reply",
        receivedAt: "2026-10-24T09:00:00.000Z",
      },
      {
        ...base,
        id: "direct",
        from: c,
        to: own,
        headerTo: [own],
        cc: "",
        rfcMessageId: "<direct@example.test>",
        inReplyTo: ["<coffee@example.test>"],
        references: ["<coffee@example.test>"],
        text: "One-to-one",
        receivedAt: "2026-10-24T10:00:00.000Z",
      },
      {
        ...base,
        id: "direct-followup",
        from: own,
        to: c,
        headerTo: [c],
        cc: "",
        replyToId: "direct",
        folder: "sent" as const,
        originFolder: "sent" as const,
        deliveryState: "sent",
        text: "Still one-to-one",
        receivedAt: "2026-10-24T11:00:00.000Z",
      },
      {
        ...base,
        id: "unrelated",
        rfcMessageId: "<unrelated@example.test>",
        text: "Same people and subject, unrelated ancestry",
      },
      {
        ...base,
        id: "unknown",
        headersKnown: false,
        rfcMessageId: "<unknown@example.test>",
        references: ["<coffee@example.test>"],
        text: "Unknown headers stay separate",
      },
      {
        ...base,
        id: "trash",
        folder: "trash" as const,
        replyToId: "group-root",
        text: "Hidden trash",
      },
      {
        ...base,
        id: "spam",
        folder: "spam" as const,
        replyToId: "group-root",
        text: "Hidden spam",
      },
    ];
    for (const row of rows) await db.insert(mail).values(row);
    const read = async (id: string, cursor?: string) => {
      const response = await t.request(
        `/api/mail/${id}/conversation${cursor ? "?cursor=" + cursor : ""}`,
        { cookie: owner.cookie },
      );
      assert.equal(response.status, 200, await response.clone().text());
      return getMailConversation.response.parse(await response.json());
    };
    await context.test(
      "a CC participant's reply-all stays in the group while a direct reply becomes a linked branch",
      async () => {
        const group = await read("group-root"),
          direct = await read("direct");
        assert.deepEqual(
          group.messages.map((m) => m.id),
          ["group-root", "copy-reply-all"],
        );
        assert.deepEqual(
          direct.messages.map((m) => m.id),
          ["direct", "direct-followup"],
        );
        assert.notEqual(group.conversation.id, direct.conversation.id);
        assert.equal(direct.conversation.parentMailId, "group-root");
        const followup = await read("direct-followup");
        assert.equal(followup.conversation.id, direct.conversation.id);
        assert.equal(followup.conversation.parentMailId, "group-root");
        assert.notEqual((await read("unrelated")).conversation.id, group.conversation.id);
        assert.equal((await read("unknown")).conversation.linked, false);
      },
    );
    await context.test(
      "all routes enforce current ownership and reject foreign cursors and malformed requests",
      async () => {
        assert.equal((await t.request("/api/mail/group-root/conversation")).status, 401);
        assert.equal(
          (
            await t.request("/api/mail/group-root/conversation", {
              cookie: foreign.cookie,
            })
          ).status,
          404,
        );
        assert.equal(
          (
            await t.request("/api/mail/group-root/conversation?cursor=direct", {
              cookie: owner.cookie,
            })
          ).status,
          404,
        );
        const response = await t.request("/api/mail/conversation-descriptors", {
          cookie: owner.cookie,
          method: "POST",
          body: JSON.stringify({
            ids: ["group-root", "copy-reply-all", "direct"],
          }),
        });
        assert.equal(response.status, 200);
        const described = describeMailConversations.response.parse(await response.json());
        assert.equal(
          described.conversations.find((row) => row.mailId === "group-root")!.conversation.id,
          described.conversations.find((row) => row.mailId === "copy-reply-all")!.conversation.id,
        );
        assert.equal(JSON.stringify(described).includes("organizationId"), false);
        // Match the field name: random hex IDs in the response can contain "bcc".
        assert.equal(JSON.stringify(described).includes('"bcc"'), false);
        assert.equal(
          (
            await t.request("/api/mail/conversation-descriptors", {
              cookie: foreign.cookie,
              method: "POST",
              body: JSON.stringify({ ids: ["group-root"] }),
            })
          ).status,
          404,
        );
        assert.equal(
          (
            await t.request("/api/mail/conversation-descriptors", {
              cookie: owner.cookie,
              method: "POST",
              body: JSON.stringify({ ids: [] }),
            })
          ).status,
          422,
        );
      },
    );
    await context.test(
      "local reply chains without RFC IDs are grouped and older pages never cross branches",
      async () => {
        await db.insert(mail).values({ ...base, id: "local-root", rfcMessageId: null });
        for (let at = 0; at < 28; at++)
          await db.insert(mail).values({
            ...base,
            id: "local-" + at,
            replyToId: "local-root",
            receivedAt: new Date(Date.UTC(2026, 9, 24, 12, at)).toISOString(),
          });
        const first = await read("local-root");
        assert.equal(first.messages.length, 25);
        assert.ok(first.nextCursor);
        const earlier = await read("local-root", first.nextCursor!);
        assert.equal(earlier.messages.length, 4);
        assert.equal(earlier.messages[0]!.id, "local-root");
        assert.equal(earlier.nextCursor, null);
        assert.equal(
          new Set([...first.messages, ...earlier.messages].map((row) => row.id)).size,
          29,
        );
      },
    );
    await context.test(
      "mailbox boundaries and oversized families cannot leak or silently truncate history",
      async () => {
        await db.insert(mailbox).values({
          id: "second-box",
          organizationId: box.organizationId,
          address: "other-box@example.test",
          name: "Other box",
        });
        await db.insert(mail).values({
          ...base,
          id: "other-box-copy",
          mailboxId: "second-box",
          rfcMessageId: "<coffee@example.test>",
          text: "Other mailbox",
        });
        assert.deepEqual(
          (await read("group-root")).messages.map((row) => row.id),
          ["group-root", "copy-reply-all"],
        );
        await db.insert(mail).values({ ...base, id: "large-root" });
        for (let at = 0; at < 1000; at += 2)
          await db.insert(mail).values(
            Array.from({ length: 2 }, (_, offset) => ({
              ...base,
              id: `large-${at + offset}`,
              replyToId: "large-root",
            })),
          );
        const result = await t.request("/api/mail/large-root/conversation", {
          cookie: owner.cookie,
        });
        assert.equal(result.status, 409);
        assert.match(await result.text(), /too large to group safely/);
        assert.equal(
          (await t.request("/api/mail/large-root", { cookie: owner.cookie })).status,
          200,
        );
      },
    );
    await context.test(
      "cycles and ambiguous RFC parents stay unlinked and the reads do not mutate stored mail",
      async () => {
        await db.insert(mail).values({ ...base, id: "cycle-a", replyToId: "cycle-b" });
        await db.insert(mail).values({ ...base, id: "cycle-b", replyToId: "cycle-a" });
        assert.equal((await read("cycle-a")).conversation.linked, false);
        await db.insert(mail).values({
          ...base,
          id: "duplicate-parent",
          rfcMessageId: "<all@example.test>",
        });
        await db.insert(mail).values({
          ...base,
          id: "ambiguous-child",
          inReplyTo: ["<all@example.test>"],
        });
        assert.equal((await read("ambiguous-child")).conversation.linked, false);
        assert.equal((await read("duplicate-parent")).conversation.linked, false);
        const before = await db.select().from(mail);
        await read("group-root");
        assert.deepEqual(await db.select().from(mail), before);
      },
    );
  } finally {
    await t.dispose();
  }
});

test("conversation descriptors read every parent of a page level by level, not one by one", async () => {
  const t = await createTestApp();
  try {
    const owner = await t.signUp("descriptor-owner@example.test", "Descriptor Owner");
    const db = createDb(t.env.DB);
    await t.request("/api/mailboxes", { cookie: owner.cookie });
    const [box] = await db.select().from(mailbox);
    const base = {
      organizationId: box!.organizationId,
      mailboxId: box!.id,
      from: "nina@example.test",
      to: box!.address,
      headerTo: [box!.address],
      headersKnown: true,
      subject: "Pairs",
      text: "Body",
    };
    // 30 roots outside the request; each reply finds its root by Message-ID or local id.
    for (let at = 0; at < 30; at++) {
      await db.insert(mail).values({
        ...base,
        id: `root-${at}`,
        rfcMessageId: `<root-${at}@example.test>`,
        receivedAt: new Date(Date.UTC(2026, 9, 1, 8, at)).toISOString(),
      });
      await db.insert(mail).values({
        ...base,
        id: `reply-${at}`,
        rfcMessageId: `<reply-${at}@example.test>`,
        ...(at % 2
          ? { replyToId: `root-${at}` }
          : {
              inReplyTo: [`<root-${at}@example.test>`],
              references: [`<root-${at}@example.test>`],
            }),
        receivedAt: new Date(Date.UTC(2026, 9, 1, 9, at)).toISOString(),
      });
    }
    const raw = t.env.DB;
    let trips = 0;
    const statement = (s: D1PreparedStatement): D1PreparedStatement =>
      new Proxy(s, {
        get(target, property) {
          if (property === "bind") return (...v: unknown[]) => statement(target.bind(...v));
          if (["run", "all", "first", "raw"].includes(String(property))) trips++;
          const value = Reflect.get(target, property);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    t.env.DB = new Proxy(raw, {
      get(target, property) {
        if (property === "prepare") return (sql: string) => statement(target.prepare(sql));
        if (property === "batch") trips++;
        const value = Reflect.get(target, property);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const ids = Array.from({ length: 30 }, (_, at) => `reply-${at}`);
    const response = await t.request("/api/mail/conversation-descriptors", {
      cookie: owner.cookie,
      method: "POST",
      body: JSON.stringify({ ids }),
    });
    t.env.DB = raw;
    assert.equal(response.status, 200, await response.clone().text());
    const described = describeMailConversations.response.parse(await response.json());
    const roots = await t.request("/api/mail/conversation-descriptors", {
      cookie: owner.cookie,
      method: "POST",
      body: JSON.stringify({
        ids: ids.map((id) => id.replace("reply", "root")),
      }),
    });
    const rootIds = new Map(
      describeMailConversations.response
        .parse(await roots.json())
        .conversations.map((row) => [row.mailId, row.conversation.id]),
    );
    for (const row of described.conversations) {
      assert.equal(row.conversation.linked, true);
      assert.equal(row.conversation.id, rootIds.get(row.mailId.replace("reply", "root")));
    }
    // Workspace guards, the page, owned mailboxes/duplicates and one parent
    // level: 8 locally, where one read per parent took 38.
    assert.ok(trips <= 10, `${trips} D1 round trips`);
  } finally {
    await t.dispose();
  }
});

test("a reply whose References name only its parent still reads the whole thread", async () => {
  const t = await createTestApp();
  try {
    const owner = await t.signUp("truncated-owner@example.test", "Truncated Owner");
    const db = createDb(t.env.DB);
    const boxes = (await (await t.request("/api/mailboxes", { cookie: owner.cookie })).json()) as {
      mailboxes: { id: string; address: string }[];
    };
    const box = (await db.select().from(mailbox).where(eq(mailbox.id, boxes.mailboxes[0]!.id)))[0]!;
    const friend = "lies@example.test",
      own = box.address;
    const sent = {
      organizationId: box.organizationId,
      mailboxId: box.id,
      from: own,
      to: friend,
      headerTo: [friend],
      headersKnown: true,
      folder: "sent" as const,
      originFolder: "sent" as const,
      deliveryState: "sent",
    };
    const received = {
      ...sent,
      from: friend,
      to: own,
      headerTo: [own],
      envelopeTo: own,
    };
    delete (received as { folder?: string }).folder;
    delete (received as { originFolder?: string }).originFolder;
    // The shape Apple Mail on iOS produced in production: its second reply's
    // References name only the message it answers, not the thread root.
    const rows = [
      {
        ...sent,
        id: "t1",
        subject: "Test",
        text: "Korting?",
        rfcMessageId: "<root@own.test>",
        receivedAt: "2026-11-26T15:21:00.000Z",
      },
      {
        ...received,
        id: "t2",
        subject: "Re: Test",
        text: "Waarop?",
        rfcMessageId: "<a@phone.test>",
        inReplyTo: ["<root@own.test>"],
        references: ["<root@own.test>"],
        receivedAt: "2026-11-26T15:49:00.000Z",
      },
      {
        ...sent,
        id: "t3",
        subject: "Re: Test",
        text: "Op wat wenst u korting",
        rfcMessageId: "<reply@own.test>",
        inReplyTo: ["<a@phone.test>"],
        references: ["<root@own.test>", "<a@phone.test>"],
        replyToId: "t2",
        receivedAt: "2026-11-26T15:50:00.000Z",
      },
      {
        ...received,
        id: "t4",
        subject: "Re: Test",
        text: "Gratis dessertjes?",
        rfcMessageId: "<b@phone.test>",
        inReplyTo: ["<reply@own.test>"],
        references: ["<reply@own.test>"],
        receivedAt: "2026-11-26T18:48:00.000Z",
      },
      {
        ...sent,
        id: "t5",
        subject: "Re: Test",
        text: "Ja",
        rfcMessageId: "<again@own.test>",
        inReplyTo: ["<b@phone.test>"],
        references: ["<reply@own.test>", "<b@phone.test>"],
        replyToId: "t4",
        receivedAt: "2026-11-27T10:26:00.000Z",
      },
    ];
    for (const row of rows) await db.insert(mail).values(row);
    for (const id of ["t1", "t4", "t5"]) {
      const response = await t.request(`/api/mail/${id}/conversation`, {
        cookie: owner.cookie,
      });
      assert.equal(response.status, 200, await response.clone().text());
      const thread = getMailConversation.response.parse(await response.json());
      assert.deepEqual(
        thread.messages.map((row) => row.id),
        ["t1", "t2", "t3", "t4", "t5"],
        `thread read from ${id}`,
      );
    }
  } finally {
    await t.dispose();
  }
});
