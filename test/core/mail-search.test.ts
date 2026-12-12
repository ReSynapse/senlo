import assert from "node:assert/strict";
import { test } from "node:test";
import type { ApiClient } from "../../src/core/api/client.ts";
import type { Endpoint } from "../../src/core/api/endpoint.ts";
import * as contracts from "../../src/core/contracts/mail.ts";
import { setMailSpam } from "../../src/core/contracts/mail-spam.ts";
import { mailSearchQuery, parseMailSearch } from "../../src/core/mail-search.ts";
import { MailModel } from "../../src/core/models/mail.ts";

test("search operators become filters and the rest stays one phrase", () => {
  assert.deepEqual(
    parseMailSearch('from:"Nina Patel" quarterly  plan has:attachment is:UNREAD is:starred'),
    {
      text: "quarterly plan",
      from: "Nina Patel",
      hasAttachment: true,
      unread: true,
      starred: true,
    },
  );
  assert.deepEqual(
    parseMailSearch("To:billing subject:invoice after:2026-01-31 before:2026-02-28"),
    {
      text: "",
      to: "billing",
      subject: "invoice",
      after: "2026-01-31",
      before: "2026-02-28",
    },
  );
  // The last of a repeated operator wins.
  assert.equal(parseMailSearch("from:a from:b").from, "b");
});

test("text without valid operators is searched exactly as typed", () => {
  for (const input of [
    "  Re: meeting notes ",
    'say "quoted" OR NEAR(x*)',
    "http://example.test/a:b",
    "from: nina",
    'subject:""',
    "has:pdf",
    "is:important",
    "before:2026-02-30",
    "after:yesterday",
    "label:work",
  ])
    assert.deepEqual(parseMailSearch(input), { text: input });
  // With an operator present, unknown ones stay as words of the phrase.
  assert.deepEqual(parseMailSearch("label:work is:unread"), { text: "label:work", unread: true });
  // An unclosed quote keeps the rest as the value.
  assert.equal(parseMailSearch('subject:"weekly plan').subject, "weekly plan");
});

test("dates cover whole days in the device's time zone", () => {
  const query = mailSearchQuery(parseMailSearch("after:2026-01-31 before:2026-02-28 memo"));
  assert.equal(query.q, "memo");
  assert.equal(query.after, new Date(new Date(2026, 0, 31).getTime() - 1).toISOString());
  assert.equal(query.before, new Date(2026, 1, 28).toISOString());
  assert.deepEqual(
    mailSearchQuery(parseMailSearch("from:nina to:me subject:x has:attachment is:unread")),
    { from: "nina", to: "me", subject: "x", hasAttachment: "true", unread: "true" },
  );
  // Every produced query passes the list contract.
  assert.ok(contracts.listMail.query!.safeParse(query).success);
});

test("the mail model sends operators as filters and highlights only the free text", async () => {
  const queries: Record<string, unknown>[] = [];
  const model = new MailModel(
    apiWith((endpoint, input) => {
      if (endpoint === contracts.listMail) {
        queries.push(input.query as Record<string, unknown>);
        return { messages: [], nextCursor: null };
      }
      return initial(endpoint);
    }),
  );
  try {
    model.query.value = 'from:"Nina Patel" is:starred roadmap';
    await model.load();
    assert.deepEqual(queries.at(-1), {
      folder: "inbox",
      q: "roadmap",
      from: "Nina Patel",
      starred: "true",
      body: "preview",
    });
    assert.equal(model.searchText.peek(), "roadmap");
    model.query.value = "Nina Patel";
    assert.equal(model.searchText.peek(), "Nina Patel");
  } finally {
    model[Symbol.dispose]();
  }
});

test("Block sender marks the message as spam and says whether the sender was blocked", async () => {
  const incoming: contracts.Mail = {
    id: "block-me",
    mailboxId: "box",
    from: "promo@example.test",
    to: "me@senlo.me",
    senderName: "Promo",
    subject: "Offer",
    text: "Offer",
    folder: "inbox",
    originFolder: "inbox",
    unread: false,
    starred: false,
    categoryId: null,
    confidence: null,
    classificationModel: null,
    receivedAt: "2026-10-09T00:00:00.000Z",
    replyToId: null,
    isDemo: false,
    deliveryState: "idle",
    sendRevision: 0,
    spamVerdict: "unknown",
    spamSource: "none",
    spamRevision: 0,
    spamClassifiedAt: null,
  };
  let rule: "block" | null = "block",
    current = incoming;
  const model = new MailModel(
    apiWith((endpoint, input) => {
      if (endpoint === setMailSpam) {
        assert.deepEqual(input.body, { verdict: "spam", revision: current.spamRevision });
        current = {
          ...current,
          folder: "spam",
          spamVerdict: "spam",
          spamSource: "manual",
          spamRevision: current.spamRevision + 1,
        };
        return { message: current, senderRule: rule };
      }
      return initial(endpoint);
    }),
  );
  try {
    await model.load();
    model.open(current);
    assert.equal(await model.blockSender(current), true);
    assert.equal(model.notice.peek(), "Sender blocked. This message moved to Spam.");
    assert.equal(model.selected.peek()?.folder, "spam");
    rule = null;
    assert.equal(await model.blockSender(current), true);
    assert.match(model.notice.peek(), /isn't verified/);
  } finally {
    model[Symbol.dispose]();
  }
});

function apiWith(
  handler: (endpoint: Endpoint, input: Record<string, unknown>) => unknown,
): ApiClient {
  return {
    call: async (endpoint: Endpoint, input: Record<string, unknown> = {}) =>
      handler(endpoint, input),
  } as ApiClient;
}
function initial(endpoint: Endpoint) {
  if (endpoint === contracts.listMailboxes)
    return { mailboxes: [], classificationAvailable: false, deliveryMode: "local" };
  if (endpoint === contracts.listMail) return { messages: [], nextCursor: null };
  if (endpoint === contracts.listCategories) return { categories: [] };
  if (endpoint === contracts.listEvents) return { events: [], nextCursor: null };
  throw new Error(`Unexpected endpoint ${endpoint.path}`);
}
