import assert from "node:assert/strict";
import { test } from "node:test";
import { mailSchema } from "../../src/core/contracts/mail.ts";
import { unsubscribeComposition } from "../../src/core/models/composer.ts";
import {
  listUnsubscribeFromHeaders,
  parseListUnsubscribe,
  unsubscribeMethod,
} from "../../src/core/mail-unsubscribe.ts";

const ONE_CLICK = "List-Unsubscribe=One-Click";

test("List-Unsubscribe keeps the first HTTPS and mailto addresses and one-click only with the exact POST header", () => {
  assert.deepEqual(
    parseListUnsubscribe(
      "<mailto:leave@lists.example.com?subject=unsubscribe%20me>, <https://news.example.com/u?t=abc>",
      ONE_CLICK,
    ),
    {
      url: "https://news.example.com/u?t=abc",
      mailto: { address: "leave@lists.example.com", subject: "unsubscribe me" },
      oneClick: true,
    },
  );
  // Folded across lines, with spaces inside the brackets.
  assert.deepEqual(
    parseListUnsubscribe(
      "<https://news.example.com/\r\n u/1>,\r\n <https://other.example.com/>",
      " list-unsubscribe=one-click ",
    ),
    { url: "https://news.example.com/u/1", mailto: null, oneClick: true },
  );
  // Without List-Unsubscribe-Post the link is a page to open, not a request to send.
  assert.deepEqual(parseListUnsubscribe("<https://news.example.com/u>", null), {
    url: "https://news.example.com/u",
    mailto: null,
    oneClick: false,
  });
  assert.equal(parseListUnsubscribe("<https://news.example.com/u>", "Other=1")?.oneClick, false);
  // A mailto without a subject gets a plain one.
  assert.deepEqual(parseListUnsubscribe("<mailto:Leave@Example.com>", ONE_CLICK), {
    url: null,
    mailto: { address: "leave@example.com", subject: "Unsubscribe" },
    oneClick: false,
  });
});

test("List-Unsubscribe ignores plain HTTP, credentials, bare text, local hosts and unusable mailto addresses", () => {
  for (const header of [
    "",
    "https://news.example.com/u",
    "<http://news.example.com/u>",
    "<https://user:pass@news.example.com/u>",
    "<javascript:alert(1)>",
    "<mailto:a@example.com,b@example.com>",
    "<mailto:not-an-address>",
    `<https://news.example.com/${"a".repeat(2000)}>`,
  ])
    assert.equal(parseListUnsubscribe(header, ONE_CLICK), null, header);
  // The server never POSTs to an IP address or a local name; the page still opens.
  for (const url of ["https://127.0.0.1/u", "https://intranet.local/u", "https://localhost/u"]) {
    const parsed = parseListUnsubscribe(`<${url}>`, ONE_CLICK);
    assert.equal(parsed?.oneClick, false, url);
  }
  assert.equal(parseListUnsubscribe(null, ONE_CLICK), null);
});

test("headers are read case-insensitively, first value wins", () => {
  assert.deepEqual(
    listUnsubscribeFromHeaders([
      { key: "List-Unsubscribe", value: "<https://first.example.com/u>" },
      { key: "list-unsubscribe", value: "<https://second.example.com/u>" },
      { key: "LIST-UNSUBSCRIBE-POST", value: ONE_CLICK },
    ]),
    { url: "https://first.example.com/u", mailto: null, oneClick: true },
  );
  assert.equal(listUnsubscribeFromHeaders([{ key: "subject", value: "Hi" }]), null);
});

test("the reader prefers one-click, then the page, then a message; responses drop stored values that no longer check out", () => {
  const url = "https://news.example.com/u",
    mailto = { address: "leave@example.com", subject: "Unsubscribe" };
  assert.equal(unsubscribeMethod({ url, mailto, oneClick: true }), "one-click");
  assert.equal(unsubscribeMethod({ url, mailto, oneClick: false }), "link");
  assert.equal(unsubscribeMethod({ url: null, mailto, oneClick: false }), "mailto");
  assert.equal(unsubscribeMethod(null), null);
  assert.equal(unsubscribeMethod(undefined), null);

  const row = {
    id: "m",
    mailboxId: "box",
    from: "news@example.com",
    to: "me@example.com",
    senderName: "News",
    subject: "Weekly",
    text: "Hello",
    folder: "inbox",
    unread: false,
    starred: false,
    categoryId: null,
    confidence: null,
    classificationModel: null,
    receivedAt: "2026-11-19T09:00:00.000Z",
    replyToId: null,
    isDemo: false,
    deliveryState: "idle",
  };
  assert.deepEqual(
    mailSchema.parse({ ...row, unsubscribe: { url, mailto, oneClick: true } }).unsubscribe,
    {
      url,
      mailto,
      oneClick: true,
    },
  );
  for (const stored of [
    { url: "javascript:alert(1)", mailto: null, oneClick: true },
    { url: "http://news.example.com/u", mailto: null, oneClick: false },
    "<https://news.example.com/u>",
  ])
    assert.equal(mailSchema.parse({ ...row, unsubscribe: stored }).unsubscribe, null);
  assert.equal(mailSchema.parse(row).unsubscribe, undefined);
});

test("an unsubscribe message goes to the list address from the mailbox the newsletter reached", () => {
  const boxes = [
    { id: "a", address: "a@example.com" },
    { id: "b", address: "b@example.com" },
  ];
  assert.deepEqual(
    unsubscribeComposition(
      {
        mailboxId: "b",
        unsubscribe: {
          url: null,
          mailto: { address: "leave@example.com", subject: "remove" },
          oneClick: false,
        },
      },
      boxes,
    ),
    {
      mailboxId: "b",
      to: "leave@example.com",
      cc: "",
      bcc: "",
      subject: "remove",
      text: "",
      replyToId: null,
    },
  );
  assert.throws(() => unsubscribeComposition({ mailboxId: "b", unsubscribe: null }, boxes));
});
