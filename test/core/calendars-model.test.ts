import assert from "node:assert/strict";
import { test } from "node:test";
import { signal } from "@preact/signals-core";
import { ApiError, type ApiClient } from "../../src/core/api/client.ts";
import { CalendarsModel } from "../../src/core/models/calendars.ts";

const builtIn = {
  id: "default",
  name: "Calendar",
  color: "violet",
  isDefault: true,
  revision: 0,
  hidden: false,
};
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

function fakeApi(
  handler: (path: string, input: { params?: { id: string }; body?: unknown }) => unknown,
) {
  const calls: string[] = [];
  const api = {
    call: async (endpoint: { method: string; path: string }, input: never) => {
      calls.push(`${endpoint.method} ${endpoint.path}`);
      return handler(`${endpoint.method} ${endpoint.path}`, input);
    },
  } as unknown as ApiClient;
  return { api, calls };
}

test("a failed change keeps its message, refreshes the list and leaves the model usable", async () => {
  let fail = true;
  const { api, calls } = fakeApi((path) => {
    if (path === "GET /api/calendars") return { calendars: [builtIn], canManage: true };
    if (path === "GET /api/calendar-feeds") return { feeds: [] };
    if (path === "POST /api/calendars/:id/import") {
      if (fail)
        throw new ApiError(
          422,
          "invalid_request",
          "This file is not a calendar ReSynapse Mail can read.",
        );
      return {
        events: 1,
        imported: 1,
        duplicates: 0,
        skipped: [],
        notes: [],
        first: null,
        last: null,
      };
    }
    if (path === "GET /api/calendars/:id/export")
      return { filename: "Calendar.ics", ics: "BEGIN:VCALENDAR", events: 0, truncated: false };
    throw new Error(path);
  });
  const model = new CalendarsModel(api, signal<string | null>("user:org"));
  await settle();
  const input = { ics: "x", zone: "UTC", keepReminders: false, review: true };
  assert.equal(await model.importFile(model.calendars.value[0]!, input), null);
  await settle();
  // The refresh after the failure neither clears the message nor leaves the model busy.
  assert.equal(model.error.value, "This file is not a calendar ReSynapse Mail can read.");
  assert.equal(model.busy.value, false);
  assert.equal(calls.filter((call) => call === "GET /api/calendars").length, 2);
  fail = false;
  assert.equal((await model.importFile(model.calendars.value[0]!, input))?.imported, 1);
  assert.equal(model.error.value, null);
  assert.equal((await model.exportFile(model.calendars.value[0]!))?.filename, "Calendar.ics");
});

test("hiding a calendar applies at once, returns on failure and is dropped with the scope", async () => {
  let refuse = false;
  const team = { ...builtIn, id: "team", name: "Team", color: "blue", isDefault: false };
  const { api } = fakeApi((path) => {
    if (path === "GET /api/calendars") return { calendars: [builtIn, team], canManage: false };
    if (path === "GET /api/calendar-feeds") return { feeds: [] };
    if (path === "PUT /api/calendars/:id/hidden") {
      if (refuse) throw new ApiError(404, "not_found", "Calendar not found.");
      return { hidden: true };
    }
    throw new Error(path);
  });
  const scope = signal<string | null>("user:org");
  const model = new CalendarsModel(api, scope);
  await settle();
  assert.equal(await model.setHidden(model.of("team"), true), true);
  assert.deepEqual([...model.hidden.value], ["team"]);
  refuse = true;
  assert.equal(await model.setHidden(model.of("default"), true), false);
  assert.deepEqual([...model.hidden.value], ["team"]);
  assert.equal(model.error.value, "Calendar not found.");
  // An unknown calendar id reads as the built-in calendar.
  assert.equal(model.of("gone").id, "default");
  scope.value = null;
  assert.deepEqual(
    model.calendars.value.map((item) => item.id),
    ["default"],
  );
  assert.equal(model.hidden.value.size, 0);
});
