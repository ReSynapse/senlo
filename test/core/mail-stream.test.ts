import assert from "node:assert/strict";
import { test } from "node:test";
import {
  PERSON_TONES,
  looksLikePerson,
  personTone,
  replyName,
  readerView,
  rowPerson,
  streamAuthor,
} from "../../src/core/mail-stream.ts";

test("stream authorship follows the stored folder, including trashed mail", () => {
  assert.equal(streamAuthor({ folder: "inbox", originFolder: "inbox" }), "theirs");
  assert.equal(streamAuthor({ folder: "sent", originFolder: "sent" }), "mine");
  assert.equal(streamAuthor({ folder: "drafts", originFolder: "drafts" }), "draft");
  assert.equal(streamAuthor({ folder: "trash", originFolder: "sent" }), "mine");
  assert.equal(streamAuthor({ folder: "trash", originFolder: "drafts" }), "draft");
  assert.equal(streamAuthor({ folder: "spam", originFolder: "inbox" }), "theirs");
});

test("person tones are stable and ignore address case and padding", () => {
  const tone = personTone("theo@example.test");
  assert.ok(PERSON_TONES.includes(tone));
  assert.equal(personTone(" Theo@Example.test "), tone);
  const tones = new Set(
    ["a", "b", "c", "d", "e", "f", "g", "h"].map((n) => personTone(`${n}@example.test`)),
  );
  assert.ok(tones.size > 1);
});

test("a message reads as chat unless its category opens as a page", () => {
  const categories = [
    { id: "people", view: "chat" as const },
    { id: "updates", view: "page" as const },
  ];
  assert.equal(readerView(categories, { categoryId: "updates" }), "page");
  assert.equal(readerView(categories, { categoryId: "people" }), "chat");
  assert.equal(readerView(categories, { categoryId: null }), "chat");
  assert.equal(readerView(categories, { categoryId: "deleted" }), "chat");
});

test("rowPerson names the sender of received mail and the recipient of your own", () => {
  const base = { from: "me@senlo.test", senderName: "Robin", to: "", cc: "" };
  assert.deepEqual(
    rowPerson({
      ...base,
      folder: "inbox",
      originFolder: "inbox",
      from: "n@x.test",
      senderName: "Nina",
    }),
    { name: "Nina", label: "Nina", address: "n@x.test", recipient: false },
  );
  assert.deepEqual(
    rowPerson({
      ...base,
      folder: "drafts",
      originFolder: "drafts",
      to: '"Patel, Nina" <nina@x.test>, sam@x.test',
      cc: "lee@x.test",
    }),
    { name: "Patel, Nina", label: "Patel, Nina +2", address: "nina@x.test", recipient: true },
  );
  assert.equal(
    rowPerson({ ...base, folder: "trash", originFolder: "sent", to: "sam@x.test" }).label,
    "sam@x.test",
  );
  assert.deepEqual(rowPerson({ ...base, folder: "drafts", originFolder: "drafts" }), {
    name: "",
    label: "No recipient yet",
    address: "",
    recipient: true,
  });
});

test("people go by first name in the reply bar; companies keep their full name", () => {
  assert.equal(looksLikePerson("Nina Patel", "nina@example.test"), true);
  assert.equal(looksLikePerson("Nina Patel", "Nina Patel <nina.patel@example.test>"), true);
  assert.equal(looksLikePerson("Harbor Accounting", "billing@harbor.test"), false);
  assert.equal(looksLikePerson("Linear", "hello@linear.app"), false);
  assert.equal(looksLikePerson("", "nina@example.test"), false);
  assert.equal(replyName("Nina Patel", "nina@example.test"), "Nina");
  assert.equal(replyName("Studio North", "hello@studio.test"), "Studio North");
  assert.equal(replyName("  Linear ", "hello@linear.app"), "Linear");
});
