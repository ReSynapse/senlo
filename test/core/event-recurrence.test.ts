import assert from "node:assert/strict";
import { test } from "node:test";
import {
  NO_REPEAT,
  describeRepeat,
  repeatChoice,
  repeatRule,
} from "../../src/core/models/event-recurrence.ts";

const zone = "Europe/Brussels";

test("editor choices and rules convert both ways", () => {
  assert.equal(repeatRule(NO_REPEAT, zone), null);
  for (const rule of [
    "FREQ=DAILY",
    "FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,WE",
    "FREQ=MONTHLY;COUNT=6",
    "FREQ=YEARLY;INTERVAL=3",
  ])
    assert.equal(repeatRule(repeatChoice(rule, zone), zone), rule, rule);
  // "Until 20 December" covers the whole day in the event's zone.
  const until = repeatRule(
    { ...NO_REPEAT, kind: "weekly", ends: "on", until: "2026-12-20", days: ["FR", "MO"] },
    zone,
  );
  assert.equal(until, "FREQ=WEEKLY;UNTIL=20261220T225959Z;BYDAY=MO,FR");
  assert.equal(repeatChoice(until, zone).until, "2026-12-20");
  assert.equal(repeatChoice(until, "America/Los_Angeles").until, "2026-12-20");
  assert.deepEqual(repeatChoice("FREQ=MONTHLY;COUNT=6", zone), {
    kind: "monthly",
    every: 1,
    days: [],
    ends: "after",
    until: "",
    count: 6,
    rule: "FREQ=MONTHLY;COUNT=6",
  });
});

test("rules the editor cannot express are kept as written", () => {
  for (const rule of [
    "FREQ=MONTHLY;BYDAY=-1FR",
    "FREQ=YEARLY;BYMONTH=3;BYDAY=2SU",
    "FREQ=MONTHLY;BYMONTHDAY=1,15",
    "not a rule",
  ]) {
    const choice = repeatChoice(rule, zone);
    assert.equal(choice.kind, "other", rule);
    assert.equal(repeatRule(choice, zone), rule);
  }
});

test("out-of-range choices are refused with a message", () => {
  assert.throws(() => repeatRule({ ...NO_REPEAT, kind: "daily", every: 0 }, zone), /Repeat every/);
  assert.throws(
    () => repeatRule({ ...NO_REPEAT, kind: "daily", every: 1.5 }, zone),
    /Repeat every/,
  );
  assert.throws(
    () => repeatRule({ ...NO_REPEAT, kind: "daily", ends: "after", count: 5000 }, zone),
    /End after/,
  );
  assert.throws(() => repeatRule({ ...NO_REPEAT, kind: "daily", ends: "on", until: "" }, zone));
});

test("rules read as a short description", () => {
  assert.equal(describeRepeat(null, zone), "");
  assert.equal(describeRepeat("FREQ=DAILY", zone), "Every day");
  assert.equal(
    describeRepeat("FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,WE", zone),
    "Every 2 weeks on Mon, Wed",
  );
  assert.equal(describeRepeat("FREQ=MONTHLY;COUNT=6", zone), "Every month, 6 times");
  assert.equal(describeRepeat("FREQ=MONTHLY;BYDAY=-1FR", zone), "Repeats");
});
