import assert from "node:assert/strict";
import { test } from "node:test";
import { previewText, splitQuotedReply } from "../../src/core/mail-quote.ts";

test("a reply folds the earlier mail quoted under its attribution", () => {
  const text = [
    "Test reply",
    "",
    "",
    "",
    "On Saturday, October 31st, 2026 at 1:24 PM, alex@platform.test <alex@platform.test> wrote:",
    "",
    "> This is a test where I'm sending stuff from senlo",
    ">",
    ">",
    "",
  ].join("\r\n");
  const split = splitQuotedReply(text);
  assert.equal(split.reply, "Test reply");
  assert.match(split.quote, /^On Saturday.*wrote:\n\n> This is a test/);
});

test("wrapped and Dutch attributions fold with their quote", () => {
  assert.equal(
    splitQuotedReply(
      "Sounds good\n\nOn Sat, Oct 31, 2026 at 1:24 PM Alex Example <\nalex@platform.test> wrote:\n> Lunch?\n",
    ).reply,
    "Sounds good",
  );
  assert.equal(
    splitQuotedReply(
      "Prima\n\nOp za 31 okt 2026 om 13:24 schreef Alex <alex@platform.test>:\n> Lunch?",
    ).reply,
    "Prima",
  );
  assert.equal(
    splitQuotedReply(
      "Gratis dessertjes?\n\nOp 26 nov 2026 om 16:50 heeft alex@platform.test het volgende geschreven:\n> Korting?",
    ).reply,
    "Gratis dessertjes?",
  );
});

test("Outlook header blocks fold without quote markers", () => {
  const split = splitQuotedReply(
    "Thanks!\n\n________________________________\nFrom: Nina <nina@example.test>\nSent: Saturday, 31 October 2026 13:24\nTo: Alex\nSubject: Lunch\n\nLunch?",
  );
  assert.equal(split.reply, "Thanks!");
  assert.match(split.quote, /^_+\nFrom: Nina/);
  assert.equal(
    splitQuotedReply("Yes\n\n-----Original Message-----\nLunch?").quote,
    "-----Original Message-----\nLunch?",
  );
});

test("inline answers, quote-only mail and plain mail stay whole", () => {
  const inline = "On Sat, Nina wrote:\n> Lunch?\nYes\n> Where?\nThe usual place";
  assert.deepEqual(splitQuotedReply(inline), { reply: inline, quote: "" });
  const only = "On Sat, Nina wrote:\n> Lunch?";
  assert.deepEqual(splitQuotedReply(only), { reply: only, quote: "" });
  const plain = "Line one\n\nLine two";
  assert.deepEqual(splitQuotedReply(plain), { reply: plain, quote: "" });
  const forwarded =
    "FYI\n\n---------- Forwarded message ---------\nFrom: Nina\nDate: Sat\nSubject: Lunch\n\nLunch?";
  assert.equal(splitQuotedReply(forwarded).reply, forwarded);
});

test("a trailing quote without attribution still folds", () => {
  assert.deepEqual(splitQuotedReply("Agreed.\n\n> We ship Friday.\n> Okay?"), {
    reply: "Agreed.",
    quote: "> We ship Friday.\n> Okay?",
  });
});

test("a collapsed preview keeps paragraphs and list items on their own lines", () => {
  assert.equal(
    previewText("Thanks, read it.\n\n1. Pricing first\n2. Then onboarding"),
    "Thanks, read it.\n1. Pricing first\n2. Then onboarding",
  );
  // Wrapped lines inside a paragraph join with a space.
  assert.equal(
    previewText("Two notes:\n- pricing\n- onboarding\nwith a wrapped\nline"),
    "Two notes:\n- pricing\n- onboarding with a wrapped line",
  );
  assert.equal(previewText("Sure.\n\nOn Tue, Nina wrote:\n> earlier"), "Sure.");
});

test("a preview shows Markdown labels and bold text without their markup", () => {
  assert.equal(
    previewText("Talk with [**Sam Rivera**](https://example.com/sam). **Read it.**"),
    "Talk with Sam Rivera. Read it.",
  );
});
