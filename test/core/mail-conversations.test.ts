import assert from "node:assert/strict";
import { test } from "node:test";
import { audienceChange, conversationAudience } from "../../src/core/mail-conversations.ts";

const group = {
  from: "author@example.test",
  to: "owner@example.test",
  cc: "copy@example.test",
  headersKnown: true,
  isDemo: false,
};
test("conversation audiences ignore sender/To/CC roles and never incorporate hidden recipients", () => {
  const audience = conversationAudience(group);
  assert.deepEqual(audience, ["author@example.test", "copy@example.test", "owner@example.test"]);
  assert.deepEqual(
    conversationAudience({
      ...group,
      from: "copy@example.test",
      to: "author@example.test",
      cc: "owner@example.test",
    }),
    audience,
  );
  assert.equal(
    audienceChange(audience, {
      from: "copy@example.test",
      to: "author@example.test",
      cc: "owner@example.test",
    }),
    "same",
  );
  assert.equal(
    audienceChange(audience, { from: "copy@example.test", to: "author@example.test", cc: "" }),
    "direct",
  );
  assert.equal(
    audienceChange(audience, {
      from: "owner@example.test",
      to: "author@example.test",
      cc: "extra@example.test",
    }),
    "group",
  );
});
test("unknown headers, incomplete recipients and unverified aliases cannot guess a conversation audience", () => {
  assert.equal(conversationAudience({ ...group, headersKnown: false }), null);
  assert.equal(conversationAudience({ ...group, to: "unfinished" }), null);
  assert.equal(
    audienceChange(conversationAudience(group), {
      from: "owner@example.test",
      to: "unfinished",
      cc: "",
    }),
    "unknown",
  );
  assert.deepEqual(
    conversationAudience(
      { ...group, to: "alias@example.test", envelopeTo: "alias@example.test" },
      "owner@example.test",
    ),
    conversationAudience(group),
  );
  assert.notDeepEqual(
    conversationAudience({ ...group, to: "alias@example.test" }, "owner@example.test"),
    conversationAudience(group),
  );
});
