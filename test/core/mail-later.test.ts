import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DEFAULT_UNDO_SEND_WINDOW,
  isHeld,
  laterLabel,
  listedTime,
  scheduleChoices,
  undoSendWindow,
} from "../../src/core/mail-later.ts";

test("undo send windows accept only the offered choices", () => {
  assert.equal(DEFAULT_UNDO_SEND_WINDOW, 5);
  assert.equal(undoSendWindow("0"), 0);
  assert.equal(undoSendWindow("30"), 30);
  assert.equal(undoSendWindow(20), 20);
  assert.equal(undoSendWindow("10"), 10);
  assert.equal(undoSendWindow("45"), 5);
  assert.equal(undoSendWindow(null), 5);
});

test("schedule choices drop Monday when it is tomorrow", () => {
  const sunday = new Date(2026, 10, 1, 15, 0);
  assert.deepEqual(
    scheduleChoices(sunday).map((c) => c.label),
    ["Tomorrow morning", "Tomorrow afternoon"],
  );
  const friday = new Date(2026, 9, 30, 15, 0);
  const choices = scheduleChoices(friday);
  assert.equal(choices.length, 3);
  assert.equal(new Date(choices[2]!.at).getDay(), 1);
});

test("held state and the listed time", () => {
  assert.equal(isHeld({ folder: "drafts", deliveryState: "scheduled" }), true);
  assert.equal(isHeld({ folder: "drafts", deliveryState: "idle" }), false);
  assert.equal(
    listedTime({ receivedAt: "2026-10-01T00:00:00.000Z", listedAt: "2026-10-31T08:00:00.000Z" }),
    "2026-10-31T08:00:00.000Z",
  );
  assert.equal(listedTime({ receivedAt: "2026-10-01T00:00:00.000Z" }), "2026-10-01T00:00:00.000Z");
});

test("later labels name today, tomorrow, the weekday or the date", () => {
  const now = new Date(2026, 9, 28, 9, 0);
  assert.match(laterLabel(new Date(2026, 9, 28, 15, 0).getTime(), now), /^today /);
  assert.match(laterLabel(new Date(2026, 9, 29, 8, 0).getTime(), now), /^tomorrow /);
  assert.doesNotMatch(laterLabel(new Date(2026, 10, 2, 8, 0).getTime(), now), /today|tomorrow/);
});
