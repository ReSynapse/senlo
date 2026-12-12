import assert from "node:assert/strict";
import { test } from "node:test";
import { draftInput, sendableDraftInput } from "../../src/core/contracts/mail.ts";
import {
  parseRecipientList,
  parseMailRecipients,
  replyRecipients,
  replySenderNotice,
  parseRfcMessageIds,
  mailRfcMessageId,
  buildReplyThread,
  outboundThreadHeaders,
  RecipientError,
  MAX_THREAD_HEADER_BYTES,
} from "../../src/core/mail-recipients.ts";

test("recipient tokenization accepts quoted display punctuation, escaped quotes and comma/semicolon address lists", () => {
  assert.deepEqual(
    parseRecipientList(
      '"Doe, Jane" <JANE@Example.test>; Bob <bob@example.test>, "Team <East>; \\"Ops\\"" <ops@example.test>'.replaceAll(
        '\\\\"',
        '\\"',
      ),
    ),
    ["jane@example.test", "bob@example.test", "ops@example.test"],
  );
  assert.deepEqual(
    parseRecipientList("Alice <alice@example.test>, ALICE@EXAMPLE.TEST; Bob <bob@example.test>"),
    ["alice@example.test", "bob@example.test"],
  );
  assert.deepEqual(parseRecipientList(""), []);
  assert.deepEqual(parseRecipientList("  <Alice@Example.test> "), ["alice@example.test"]);
  assert.deepEqual(parseRecipientList('"Ops: East, Sales" <ops@example.test>'), [
    "ops@example.test",
  ]);
});
test("strict sends reject incomplete recipients, ambiguous separators, unmatched syntax and header injection", () => {
  for (const value of [
    "Alice <",
    '"Unclosed <a@example.test>',
    "a@example.test,,b@example.test",
    "a@example.test;",
    "a@example.test b@example.test",
    "Team: a@example.test",
    "Alice <a@example.test> trailing",
    "a@example.test\r\nBcc: hidden@example.test",
    "a@example.test\0",
    "A <a@example.test><b@example.test>",
    "not-an-address",
  ])
    assert.throws(() => parseRecipientList(value), RecipientError, value);
  const partial = {
    mailboxId: "box",
    to: "  Alice <",
    cc: "team@",
    bcc: '"Partial, hidden',
    subject: "Working draft",
    text: "Body",
  };
  const saved = draftInput.parse(partial);
  assert.equal(saved.to, partial.to);
  assert.equal(saved.cc, partial.cc);
  assert.equal(saved.bcc, partial.bcc);
  assert.equal(sendableDraftInput.safeParse(partial).success, false);
  assert.equal(
    draftInput.safeParse({ mailboxId: "box", cc: "a@example.test\r\nSubject: injected" }).success,
    false,
  );
});
test("send validation deduplicates all recipient roles and enforces fifty unique recipients with a valid To", () => {
  const fifty = Array.from({ length: 50 }, (_, at) => `person-${at}@example.test`);
  const parsed = parseMailRecipients({
    to: fifty.slice(0, 25).join(", "),
    cc: fifty.slice(20, 45).join("; "),
    bcc: fifty.slice(40).join(", "),
  });
  assert.equal(parsed.to.length, 25);
  assert.equal(parsed.cc.length, 20);
  assert.equal(parsed.bcc.length, 5);
  assert.throws(
    () => parseMailRecipients({ to: fifty.join(", "), bcc: "extra@example.test" }),
    /at most 50/,
  );
  assert.deepEqual(
    parseMailRecipients({ to: fifty.join(", "), cc: fifty.join(", ").toUpperCase() }),
    { to: fifty, cc: [], bcc: [] },
  );
  assert.throws(() => parseMailRecipients({ to: "", cc: "only-cc@example.test" }), /To recipient/);
  assert.deepEqual(
    parseMailRecipients({ to: "", bcc: "blind@example.test" }, { requireTo: false }),
    { to: [], cc: [], bcc: ["blind@example.test"] },
  );
  assert.deepEqual(
    parseMailRecipients({ to: "", cc: "only-cc@example.test" }, { requireTo: false }),
    { to: [], cc: ["only-cc@example.test"], bcc: [] },
  );
  assert.throws(
    () => parseMailRecipients({ to: "", cc: "", bcc: "" }, { requireTo: false }),
    /valid recipient/,
  );
  assert.equal(
    sendableDraftInput.safeParse({
      mailboxId: "box",
      to: "",
      bcc: "blind@example.test",
      subject: "Private recipients",
      text: "Body",
    }).success,
    true,
  );
  assert.equal(
    sendableDraftInput.safeParse({
      mailboxId: "box",
      to: "",
      cc: "",
      bcc: "",
      subject: "No recipients",
      text: "Body",
    }).success,
    false,
  );
  assert.equal(
    sendableDraftInput.safeParse({
      mailboxId: "box",
      to: "One <one@example.test>; two@example.test",
      cc: "three@example.test",
      bcc: "four@example.test",
      subject: "Hello",
      text: "Body",
    }).success,
    true,
  );
});
test("Reply honors Reply-To and Reply-all preserves visible To/Cc roles, excludes every owned alias and never uses Bcc", () => {
  const message = {
    from: "author@example.test",
    to: "actual-delivery@owned.test",
    headerTo: ["owner@owned.test", "visible-to@example.test"],
    replyTo: ["reply@example.test"],
    cc: "alias@owned.test, Visible CC <cc@example.test>, reply@example.test",
    bcc: "private@example.test",
    folder: "inbox",
  };
  const own = ["owner@owned.test", "alias@owned.test", "actual-delivery@owned.test"];
  assert.deepEqual(replyRecipients(message, own), { to: ["reply@example.test"], cc: [], bcc: [] });
  assert.deepEqual(replyRecipients(message, own, true), {
    to: ["reply@example.test", "visible-to@example.test"],
    cc: ["cc@example.test"],
    bcc: [],
  });
  assert.deepEqual(replyRecipients({ ...message, replyTo: [] }, own), {
    to: ["author@example.test"],
    cc: [],
    bcc: [],
  });
});
test("Sent replies address original To and archived Sent keeps its direction; Reply-all adds visible Cc only", () => {
  const message = {
    from: "self@owned.test",
    to: "fallback@example.test",
    headerTo: ["original@example.test", "alias@owned.test"],
    replyTo: ["unrelated@example.test"],
    cc: "other@example.test, original@example.test",
    folder: "archive",
    originFolder: "sent",
  };
  assert.deepEqual(replyRecipients(message, ["self@owned.test", "alias@owned.test"]), {
    to: ["original@example.test"],
    cc: [],
    bcc: [],
  });
  assert.deepEqual(replyRecipients(message, ["self@owned.test", "alias@owned.test"], true), {
    to: ["original@example.test"],
    cc: ["other@example.test"],
    bcc: [],
  });
  assert.deepEqual(replyRecipients({ ...message, headerTo: [] }, ["self@owned.test"]), {
    to: ["fallback@example.test"],
    cc: [],
    bcc: [],
  });
});
test("Reply-all over fifty visible recipients fails explicitly instead of silently dropping a long source Cc list", () => {
  const cc = Array.from({ length: 51 }, (_, at) => `copy-${at}@example.test`).join(", ");
  assert.throws(
    () =>
      replyRecipients(
        { from: "author@example.test", to: "self@owned.test", cc },
        ["self@owned.test"],
        true,
      ),
    RecipientError,
  );
});
test("known catch-all envelope aliases are excluded from replies while imported MIME To stays a visible recipient", () => {
  const message = {
    from: "author@example.test",
    to: "alias@catchall.test",
    headerTo: ["alias@catchall.test", "visible@example.test"],
    cc: "copied@example.test",
    envelopeTo: "alias@catchall.test",
  };
  assert.deepEqual(replyRecipients(message, ["owner@owned.test"], true), {
    to: ["author@example.test", "visible@example.test"],
    cc: ["copied@example.test"],
    bcc: [],
  });
  assert.deepEqual(
    replyRecipients(
      { from: "author@example.test", to: "imported-header@example.test", envelopeTo: null },
      ["owner@owned.test"],
      true,
    ),
    { to: ["author@example.test", "imported-header@example.test"], cc: [], bcc: [] },
  );
});
test("RFC header normalization preserves all valid source IDs and omits malformed/control-bearing tokens", () => {
  const source = Array.from({ length: 400 }, (_, at) => `<message-${at}@example.test>`);
  assert.deepEqual(parseRfcMessageIds(source.join(" ")), source);
  assert.deepEqual(
    parseRfcMessageIds([
      "<one@example.test> <two@example.test>",
      "<one@example.test>",
      "<bad id@example.test>",
      "<missing-at>",
      "<two@bad..domain>",
      "<cr\nlf@example.test>",
    ]),
    ["<one@example.test>", "<two@example.test>"],
  );
  assert.deepEqual(parseRfcMessageIds('<"quoted@local"@example.test> <id@[IPv6:2001:db8::1]>'), [
    '<"quoted@local"@example.test>',
    "<id@[IPv6:2001:db8::1]>",
  ]);
  assert.deepEqual(parseRfcMessageIds(`<${"x".repeat(1000)}@example.test>`), []);
});
test("outbound reply chains retain the newest IDs within the provider header bound without changing source metadata", () => {
  const references = Array.from({ length: 400 }, (_, at) => `<message-${at}@example.test>`),
    parent = "<parent@example.test>";
  const result = buildReplyThread({
    rfcMessageId: parent,
    references,
    inReplyTo: [references.at(-1)!],
  });
  assert.deepEqual(result.inReplyTo, [parent]);
  assert.equal(result.references.at(-1), parent);
  assert.ok(result.references.join(" ").length <= MAX_THREAD_HEADER_BYTES);
  assert.ok(result.references.length < references.length);
  assert.equal(references.length, 400);
  assert.equal(new Set(result.references).size, result.references.length);
});
test("RFC ID scanning ignores nested/escaped CFWS comments and obsolete quoted phrases instead of inventing parent IDs", () => {
  const source = String.raw`<real@x> (comment <fake@y> (nested <nested@y>) escaped \) still <hidden@y>) "old phrase <quoted@y>" <next@x>`;
  assert.deepEqual(parseRfcMessageIds(source), ["<real@x>", "<next@x>"]);
  assert.deepEqual(parseRfcMessageIds("(unclosed <fake@y>"), []);
  assert.deepEqual(parseRfcMessageIds("<left(comment <not-another@y>)@right> <next@x>"), [
    "<left(comment <not-another@y>)@right>",
    "<next@x>",
  ]);
});
test("RFC 6532 UTF-8 and older quoted/literal IDs retain their exact identity, including protected angle brackets", () => {
  const quoted = String.raw`<"quoted>with<angle\"é"@例.test>`;
  const literal = String.raw`<id@[literal>with<angle\]é]>`;
  const ids = [
    "<消息@例.test>",
    "<🌿@example.test>",
    quoted,
    literal,
    "<e\u0301@例.test>",
    "<é@例.test>",
  ];
  assert.deepEqual(parseRfcMessageIds(ids.join(" ")), ids);
  assert.deepEqual(
    parseRfcMessageIds(["<bad\ud800@example.test>", "<bad\udfff@example.test>"]),
    [],
  );
  const short = `<${"é".repeat(490)}@x>`,
    oversized = `<${"é".repeat(500)}@x>`;
  assert.ok(oversized.length < 998);
  assert.ok(new TextEncoder().encode(oversized).length > 998);
  assert.deepEqual(parseRfcMessageIds([short, oversized]), [short]);
});
test("outbound UTF-8 reply headers are bounded by encoded bytes instead of JavaScript string length", () => {
  const references = Array.from({ length: 50 }, (_, at) => `<${"消息🌿".repeat(8)}-${at}@例.test>`);
  const result = outboundThreadHeaders({ inReplyTo: references, references });
  for (const ids of [result.references, result.inReplyTo]) {
    assert.ok(new TextEncoder().encode(ids.join(" ")).length <= MAX_THREAD_HEADER_BYTES);
    assert.equal(ids.at(-1), references.at(-1));
    assert.ok(ids.length < references.length);
  }
  assert.equal(references.length, 50);
});
test("legacy incoming IDs can be validated, while native Sent provider IDs and known-invalid headers never become wire IDs", () => {
  const legacy = { messageId: "<legacy@example.test>", source: "native", originFolder: "inbox" };
  assert.equal(mailRfcMessageId(legacy), "<legacy@example.test>");
  assert.equal(mailRfcMessageId({ ...legacy, headersKnown: true, rfcMessageId: null }), null);
  assert.equal(
    mailRfcMessageId({
      messageId: "<opaque-provider@example.test>",
      source: "native",
      originFolder: "sent",
    }),
    null,
  );
  assert.equal(
    mailRfcMessageId({
      rfcMessageId: "<real@example.test>",
      messageId: "provider-only",
      source: "native",
      originFolder: "sent",
      headersKnown: true,
    }),
    "<real@example.test>",
  );
  const continued = buildReplyThread({
    source: "native",
    originFolder: "sent",
    messageId: "<provider-id@example.test>",
    references: ["<root@example.test>"],
    inReplyTo: ["<known-parent@example.test>"],
  });
  assert.deepEqual(continued, {
    inReplyTo: ["<known-parent@example.test>"],
    references: ["<root@example.test>", "<known-parent@example.test>"],
  });
});
test("sending an imported draft bounds its stored thread headers without appending its own Message-ID", () => {
  const references = Array.from({ length: 400 }, (_, at) => `<ancestor-${at}@example.test>`);
  const draft = {
    rfcMessageId: "<draft-original@example.test>",
    inReplyTo: ["<external-parent@example.test>"],
    references,
  };
  const headers = outboundThreadHeaders(draft);
  assert.deepEqual(headers.inReplyTo, ["<external-parent@example.test>"]);
  assert.equal(headers.references.at(-1), references.at(-1));
  assert.equal(headers.references.includes(draft.rfcMessageId), false);
  assert.equal(headers.references.includes("<external-parent@example.test>"), false);
  assert.ok(headers.references.join(" ").length <= MAX_THREAD_HEADER_BYTES);
  assert.equal(references.length, 400);
});

test("a reply to catch-all or alias mail names the mailbox the recipient will see", () => {
  const shop = { envelopeTo: "Shop@Example.test", folder: "inbox", originFolder: "inbox" };
  assert.equal(
    replySenderNotice(shop, "alex@example.test"),
    "Replies come from alex@example.test.",
  );
  // Mail delivered to the mailbox itself, sent copies and unknown delivery say nothing.
  assert.equal(replySenderNotice(shop, "shop@example.test"), null);
  assert.equal(replySenderNotice({ ...shop, folder: "sent" }, "alex@example.test"), null);
  assert.equal(
    replySenderNotice({ ...shop, folder: "archive", originFolder: "sent" }, "alex@example.test"),
    null,
  );
  assert.equal(replySenderNotice({ ...shop, envelopeTo: null }, "alex@example.test"), null);
  assert.equal(replySenderNotice(null, "alex@example.test"), null);
  assert.equal(replySenderNotice(shop, ""), null);
});
