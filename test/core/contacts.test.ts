import assert from "node:assert/strict";
import { test } from "node:test";
import { signal } from "@preact/signals-core";
import { createApiClient } from "../../src/core/api/client.ts";
import {
  formatContact,
  insertContact,
  rankContacts,
  recipientEntries,
  recipientToken,
  type CorrespondenceRow,
} from "../../src/core/contacts.ts";
import { parseRecipientList } from "../../src/core/mail-recipients.ts";
import { ContactSuggestionsModel } from "../../src/core/models/contacts.ts";
import { AttachmentsModel } from "../../src/core/models/attachments.ts";

const now = Date.parse("2026-11-19T12:00:00Z");
const daysAgo = (days: number) => new Date(now - days * 24 * 60 * 60 * 1000).toISOString();
const received = (from: string, senderName: string, days: number): CorrespondenceRow => ({
  direction: "received",
  from,
  senderName,
  to: "me@resynapse.test",
  cc: "",
  headerTo: ["me@resynapse.test"],
  receivedAt: daysAgo(days),
});
const sent = (to: string, days: number, cc = ""): CorrespondenceRow => ({
  direction: "sent",
  from: "me@resynapse.test",
  senderName: "",
  to,
  cc,
  headerTo: parseRecipientList(to),
  receivedAt: daysAgo(days),
});
const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
// A 0 ms timer can still be pending after setImmediate; wait one timer turn first.
const tick = () => new Promise<void>((done) => setTimeout(() => setImmediate(done), 1));

test("recipient entries keep names, unquote them and skip what is not an address", () => {
  assert.deepEqual(
    recipientEntries('"Patel, Nina" <Nina@Example.test>; sam@example.test, nonsense, Ann <bad>'),
    [
      { name: "Patel, Nina", address: "nina@example.test" },
      { name: "", address: "sam@example.test" },
    ],
  );
});

test("contacts rank word-start matches, then frequency and recency, without own addresses", () => {
  const rows = [
    received("nina@example.test", "Nina Patel", 2),
    received("nina@example.test", "", 40),
    sent("Sam Ninan <sam@example.test>", 1),
    received("annina@example.test", "Annina", 0),
    received("me@resynapse.test", "Me", 0),
    sent("old@example.test", 400, "Nina Old <nina.old@example.test>"),
  ];
  const ranked = rankContacts(rows, "nin", ["Me@resynapse.test"], now);
  assert.deepEqual(
    ranked.map((contact) => contact.address),
    ["sam@example.test", "nina@example.test", "nina.old@example.test", "annina@example.test"],
  );
  assert.equal(ranked[1]!.name, "Nina Patel");
  assert.equal(ranked[2]!.name, "Nina Old");
  assert.deepEqual(rankContacts(rows, "me@", ["me@resynapse.test"], now), []);
  assert.deepEqual(rankContacts(rows, "  ", [], now), []);
  const many = Array.from({ length: 20 }, (_, at) => received(`p${at}@example.test`, "", at));
  assert.equal(rankContacts(many, "example", [], now).length, 8);
});

test("a chosen person replaces the typed recipient in a form the recipient parser accepts", () => {
  assert.deepEqual(recipientToken("a@example.test, ni", 18), { start: 15, end: 18, text: "ni" });
  assert.deepEqual(recipientToken('"Doe, Jo" <jo@x.test>, s', 24).text, "s");
  const contact = { name: "Patel, Nina", address: "nina@example.test" };
  assert.equal(formatContact(contact), '"Patel, Nina" <nina@example.test>');
  assert.equal(formatContact({ name: "", address: "a@b.test" }), "a@b.test");
  const typed = "a@example.test, ni";
  const next = insertContact(typed, typed.length, contact);
  assert.equal(next.value, 'a@example.test, "Patel, Nina" <nina@example.test>, ');
  assert.equal(next.caret, next.value.length);
  assert.deepEqual(parseRecipientList(next.value.replace(/,\s*$/, "")), [
    "a@example.test",
    "nina@example.test",
  ]);
  // Editing in the middle keeps the recipients after the caret.
  const middle = insertContact("ni, b@example.test", 2, { name: "Nina", address: "n@x.test" });
  assert.equal(middle.value, "Nina <n@x.test>, b@example.test");
});

test("suggestions follow the typed recipient, skip listed people and choose by keyboard", async () => {
  const queries: string[] = [];
  const context = signal<string | null>("alice:work");
  const model = new ContactSuggestionsModel(
    createApiClient({
      baseUrl: "https://app.test",
      fetch: async (url) => {
        queries.push(new URL(String(url)).searchParams.get("q") ?? "");
        return json({
          contacts: [
            { name: "Nina Patel", address: "nina@example.test" },
            { name: "", address: "a@example.test" },
            { name: "Nina Old", address: "nina.old@example.test" },
          ],
        });
      },
    }),
    context,
    0,
  );
  try {
    model.input("a@example.test, ni", 18);
    model.input("a@example.test, nin", 19);
    await tick();
    await tick();
    assert.deepEqual(queries, ["nin"]);
    assert.deepEqual(
      model.results.peek().map((contact) => contact.address),
      ["nina@example.test", "nina.old@example.test"],
    );
    assert.equal(model.active.peek(), 0);
    model.move(-1);
    assert.equal(model.active.peek(), 1);
    model.move(1);
    const chosen = model.choose(model.active.peek(), "a@example.test, nin", 19);
    assert.equal(chosen?.value, "a@example.test, Nina Patel <nina@example.test>, ");
    assert.equal(model.open.peek(), false);
    // The same query is answered from memory; a written address asks nothing.
    model.input("nin", 3);
    model.input('"Doe" <doe@x.test>', 18);
    model.input("nin", 3);
    assert.equal(model.open.peek(), true);
    model.close();
    assert.equal(model.open.peek(), false);
    assert.deepEqual(queries, ["nin"]);
    // Another workspace forgets earlier answers.
    context.value = "alice:home";
    model.input("nin", 3);
    await tick();
    await tick();
    assert.deepEqual(queries, ["nin", "nin"]);
    context.value = null;
    model.input("x", 1);
    await tick();
    assert.equal(queries.length, 2);
  } finally {
    model[Symbol.dispose]();
  }
});

test("forward copies the original's files onto the saved draft, and saves nothing without files", async () => {
  const calls: string[] = [];
  let sourceFiles = [
    { id: "f1", filename: "a.pdf", type: "application/pdf", size: 3, disposition: "attachment" },
    { id: "f2", filename: "b.png", type: "image/png", size: 4, disposition: "inline" },
  ].map((file) => ({ ...file, contentId: null }));
  let draftFiles: typeof sourceFiles = [];
  const model = new AttachmentsModel(
    createApiClient({
      baseUrl: "https://app.test",
      fetch: async (url, init) => {
        const path = new URL(String(url)).pathname;
        calls.push(`${init?.method ?? "GET"} ${path}`);
        if (path === "/api/mail/original/attachments") return json({ attachments: sourceFiles });
        if (path === "/api/mail/draft/attachments/copy") {
          assert.deepEqual(JSON.parse(String(init?.body)), {
            fromMailId: "original",
            attachmentIds: ["f1", "f2"],
          });
          draftFiles = sourceFiles.map((file) => ({ ...file, id: `copy-${file.id}` }));
          return json({ attachments: draftFiles }, 201);
        }
        if (path === "/api/mail/draft/attachments") return json({ attachments: draftFiles });
        throw new Error(`unexpected ${path}`);
      },
    }),
  );
  try {
    model.setContext("alice:work", null);
    let saves = 0;
    const carried = model.carryForward("original", async () => {
      saves++;
      model.setContext("alice:work", "draft");
      return "draft";
    });
    assert.equal(await carried, true);
    assert.equal(saves, 1);
    assert.deepEqual(
      model.files.peek().map((file) => file.id),
      ["copy-f1", "copy-f2"],
    );
    assert.equal(model.notice.peek(), "Attached the original's 2 files.");
    assert.ok(calls.includes("POST /api/mail/draft/attachments/copy"));
    sourceFiles = [];
    assert.equal(
      await model.carryForward("original", async () => {
        saves++;
        return "other";
      }),
      false,
    );
    assert.equal(saves, 1);
    // A draft that never becomes this model's draft copies nothing.
    sourceFiles = [{ ...draftFiles[0]!, id: "f3" }];
    model.setContext("alice:work", "elsewhere");
    assert.equal(await model.carryForward("original", async () => "draft"), false);
    assert.equal(calls.filter((call) => call.endsWith("/copy")).length, 1);
  } finally {
    model[Symbol.dispose]();
  }
});
