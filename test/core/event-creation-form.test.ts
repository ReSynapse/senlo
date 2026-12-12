import assert from "node:assert/strict";
import { test } from "node:test";
import { signal } from "@preact/signals-core";
import { createApiClient } from "../../src/core/api/client.ts";
import {
  eventCreationInput,
  type EventCreationResult,
} from "../../src/core/contracts/event-creations.ts";
import { CalendarModel, EventFormModel, eventLocal } from "../../src/core/models/calendar.ts";
import {
  EventCreationModel,
  type EventCreationContext,
  type EventCreationStore,
} from "../../src/core/models/event-creation.ts";

const operationId = "00000000-0000-4000-8000-000000000001",
  eventId = "00000000-0000-4000-8000-000000001001",
  now = "2026-11-01T12:00:00Z";
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
const tick = () => new Promise<void>((done) => setImmediate(done));
type Request = { path: string; method: string; body: unknown };
function fixture(
  hook?: (request: Request, execute: () => Response) => Promise<Response>,
  headers?: () => Promise<Record<string, string>>,
) {
  const context = signal<EventCreationContext | null>({
      storageKey: "owner:workspace",
      authorityKey: "session:1",
    }),
    values = new Map<string, string>(),
    receipts = new Map<string, EventCreationResult>(),
    requests: Request[] = [];
  const key = (scope: string, id: string) => `${scope}\0${id}`;
  const store: EventCreationStore = {
    list: (scope) =>
      [...values.keys()]
        .filter((name) => name.startsWith(scope + "\0"))
        .map((name) => name.slice(scope.length + 1)),
    read: (scope, id) => values.get(key(scope, id)) ?? null,
    write: (scope, id, raw) => {
      values.set(key(scope, id), raw);
    },
    remove: (scope, id) => {
      values.delete(key(scope, id));
    },
  };
  let creates = 0;
  const api = createApiClient({
    baseUrl: "",
    headers,
    fetch: async (url, init) => {
      const request = {
        path: String(url),
        method: init?.method ?? "GET",
        body: init?.body ? JSON.parse(String(init.body)) : null,
      };
      requests.push(request);
      const execute = () => {
        if (request.path.startsWith("/api/events?"))
          return Response.json({
            events: [...receipts.values()].flatMap((row) => (row.event ? [row.event] : [])),
            nextCursor: null,
          });
        if (request.path === "/api/events" && request.method === "POST")
          throw new Error("Legacy creation must not be used.");
        const id = request.path.split("/")[3]!;
        if (request.method === "GET")
          return receipts.has(id)
            ? Response.json(receipts.get(id))
            : Response.json(
                { error: { code: "not_found", message: "Missing receipt." } },
                { status: 404 },
              );
        let result = receipts.get(id);
        if (!result) {
          const input = eventCreationInput.parse(request.body);
          creates++;
          result = {
            creation: { id, input, createdAt: 1, state: "created", eventId },
            event: { ...input, id: eventId, revision: 0, isDemo: false },
          };
          receipts.set(id, result);
        }
        return Response.json(result);
      };
      return hook ? hook(request, execute) : execute();
    },
  });
  const creations = new EventCreationModel(api, context, store, () => operationId),
    calendar = new CalendarModel(api, "Europe/Brussels", now, creations),
    form = new EventFormModel(calendar, null, null, "Europe/Brussels", now);
  form.title.value = "Planning review";
  return {
    form,
    calendar,
    creations,
    context,
    requests,
    store,
    values,
    receipts,
    creates: () => creates,
    dispose() {
      form[Symbol.dispose]();
      calendar[Symbol.dispose]();
      creations[Symbol.dispose]();
    },
  };
}

test("real EventForm pins its creation ID before awaiting and configured Calendar never uses legacy POST", async () => {
  const entered = deferred<void>(),
    release = deferred<void>();
  const f = fixture(async (request, execute) => {
    const response = execute();
    if (request.method === "PUT") {
      entered.resolve();
      await release.promise;
    }
    return response;
  });
  let pending: Promise<boolean> | undefined;
  try {
    pending = f.form.submit();
    await entered.promise;
    assert.equal(f.form.creationId.peek(), operationId);
    assert.equal(f.form.locked.peek(), true);
    assert.equal(await f.form.submit(), false);
    assert.equal(f.requests.filter((request) => request.method === "PUT").length, 1);
    const frozen = f.creations.records.peek()[0]!.input;
    assert.equal(frozen.title, "Planning review");
    assert.equal(frozen.start, "2026-11-02T09:00:00.000Z");
    release.resolve();
    assert.equal(await pending, true);
    assert.equal(f.form.saved.peek(), true);
    assert.equal(f.calendar.events.peek()[0]?.id, eventId);
    assert.equal(f.creates(), 1);
    assert.equal(
      f.requests.some((request) => request.path === "/api/events" && request.method === "POST"),
      false,
    );
  } finally {
    release.resolve();
    await pending;
    f.dispose();
  }
});

for (const boundary of ["calendar-reset", "authority-ABA", "calendar-disposal"] as const) {
  test(`a retained existing-event editor after ${boundary} cannot update the event`, async () => {
    const f = fixture();
    const form = new EventFormModel(
      f.calendar,
      {
        id: eventId,
        revision: 3,
        title: "Existing review",
        start: "2026-11-02T09:00:00.000Z",
        end: "2026-11-02T09:30:00.000Z",
        timezone: "Europe/Brussels",
        location: "",
        attendees: "",
        sourceMailId: null,
        isDemo: false,
      },
      null,
      "Europe/Brussels",
      now,
    );
    try {
      form.title.value = "Unsubmitted private edit";
      if (boundary === "calendar-reset") f.calendar.reset();
      else if (boundary === "calendar-disposal") f.calendar[Symbol.dispose]();
      else {
        f.context.value = { storageKey: "other:workspace", authorityKey: "session:2" };
        f.context.value = { storageKey: "owner:workspace", authorityKey: "session:1" };
        await tick();
      }
      assert.equal(await form.submit(), false);
      assert.equal(f.values.size, 0);
      assert.deepEqual(f.requests, []);
      assert.equal(form.title.peek(), "Unsubmitted private edit");
    } finally {
      form[Symbol.dispose]();
      f.dispose();
    }
  });
}

for (const boundary of ["calendar-reset", "authority-change"] as const) {
  test(`native credential lookup completing after ${boundary} dispatches no existing-event edit`, async () => {
    const entered = deferred<void>(),
      headers = deferred<Record<string, string>>();
    const f = fixture(undefined, () => {
      entered.resolve();
      return headers.promise;
    });
    const form = new EventFormModel(
      f.calendar,
      {
        id: eventId,
        revision: 3,
        title: "Existing review",
        start: "2026-11-02T09:00:00.000Z",
        end: "2026-11-02T09:30:00.000Z",
        timezone: "Europe/Brussels",
        location: "",
        attendees: "",
        sourceMailId: null,
        isDemo: false,
      },
      null,
      "Europe/Brussels",
      now,
    );
    let pending: Promise<boolean> | undefined;
    try {
      form.title.value = "Private old form edit";
      pending = form.submit();
      await entered.promise;
      assert.deepEqual(f.requests, []);
      if (boundary === "calendar-reset") f.calendar.reset();
      else f.context.value = { storageKey: "other:workspace", authorityKey: "session:2" };
      headers.resolve({ Cookie: "synthetic-resolved-cookie" });
      assert.equal(await pending, false);
      assert.deepEqual(f.requests, []);
      assert.equal(f.values.size, 0);
      assert.equal(form.saved.peek(), false);
      assert.equal(f.calendar.notice.peek(), "");
    } finally {
      headers.resolve({});
      await pending;
      form[Symbol.dispose]();
      f.dispose();
    }
  });
}

for (const order of ["before", "after"] as const) {
  test(`a suggested time zone applied ${order} extracted meeting times preserves the saved instant`, async () => {
    const f = fixture();
    try {
      f.form.timezone.value = "UTC";
      if (order === "before") assert.equal(f.form.applyAssistanceTimezone("Europe/Brussels"), true);
      f.form.start.value = eventLocal("2026-11-03T10:00:00+01:00", f.form.timezone.peek());
      f.form.end.value = eventLocal("2026-11-03T11:00:00+01:00", f.form.timezone.peek());
      if (order === "after") assert.equal(f.form.applyAssistanceTimezone("Europe/Brussels"), true);
      assert.equal(f.form.start.peek(), "2026-11-03T10:00");
      assert.equal(f.form.end.peek(), "2026-11-03T11:00");
      assert.deepEqual(f.requests, []);
      assert.equal(await f.form.submit(), true);
      assert.deepEqual(
        f.creations.records.peek().map(({ input }) => [input.start, input.end, input.timezone]),
        [["2026-11-03T09:00:00.000Z", "2026-11-03T10:00:00.000Z", "Europe/Brussels"]],
      );
    } finally {
      f.dispose();
    }
  });
}

test("time-zone assistance refuses partial, ambiguous and stale conversions without changing fields", async () => {
  const f = fixture();
  const fields = () => [f.form.start.peek(), f.form.end.peek(), f.form.timezone.peek()];
  try {
    f.form.start.value = "2026-10-25T02:30";
    f.form.end.value = "invalid";
    const partial = fields();
    assert.equal(f.form.applyAssistanceTimezone("UTC"), false);
    assert.deepEqual(fields(), partial);
    f.form.end.value = "2026-10-25T03:30";
    const ambiguous = fields(),
      guard = f.form.captureAssistanceEdit();
    assert.equal(f.form.applyAssistanceTimezone("UTC"), false);
    assert.deepEqual(fields(), ambiguous);
    f.form.disambiguation.value = "later";
    assert.equal(guard(), false);
    assert.equal(f.form.applyAssistanceTimezone("UTC"), true);
    assert.deepEqual(fields(), ["2026-10-25T01:30", "2026-10-25T02:30", "UTC"]);
    const converted = fields();
    f.context.value = null;
    await tick();
    assert.equal(f.form.applyAssistanceTimezone("America/New_York"), false);
    assert.deepEqual(fields(), converted);
    assert.deepEqual(f.requests, []);
  } finally {
    f.dispose();
  }
});
