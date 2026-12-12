import assert from "node:assert/strict";
import { test } from "node:test";
import { signal } from "@preact/signals-core";
import { AppLinkModel } from "../../src/core/models/app-link.ts";
import type { OrganizationsModel } from "../../src/core/models/organizations.ts";
import type { MailModel } from "../../src/core/models/mail.ts";
import { monthOf, type CalendarModel } from "../../src/core/models/calendar.ts";
import type { CalendarEvent } from "../../src/core/contracts/mail.ts";
import { appPath } from "../../src/core/agent-results.ts";

function fixture() {
  const actions: string[] = [];
  const organizations = {
    activeId: signal<string | null>("personal"),
    organizations: signal([{ id: "personal" }, { id: "team" }]),
    error: signal<string | null>(null),
    switching: signal(false),
    async switchTo(id: string) {
      actions.push(`switch:${id}`);
      organizations.switching.value = true;
      organizations.activeId.value = null;
      await Promise.resolve();
      organizations.activeId.value = id;
      organizations.switching.value = false;
      return true;
    },
  };
  const mail = {
    status: signal("idle"),
    error: signal<string | null>(null),
    view: signal("mail"),
    async load() {
      actions.push("load");
      mail.status.value = "ready";
    },
    async openById(id: string) {
      actions.push(`mail:${id}`);
      return true;
    },
  };
  const event: CalendarEvent = {
    id: "meeting",
    revision: 0,
    title: "Linked meeting",
    start: "2026-10-31T23:30:00Z",
    end: "2026-11-01T00:30:00Z",
    timezone: "UTC",
    location: "",
    attendees: "",
    sourceMailId: "message",
    isDemo: false,
  };
  const calendar = {
    month: signal("2026-10"),
    timezone: signal("Asia/Tokyo"),
    error: signal<string | null>(null),
    focus(instant: string) {
      calendar.month.value = monthOf(instant, calendar.timezone.peek());
    },
    async read(id: string) {
      actions.push(`event:${id}`);
      return event;
    },
  };
  const model = new AppLinkModel(
    organizations as unknown as OrganizationsModel,
    mail as unknown as MailModel,
    calendar as unknown as CalendarModel,
  );
  return { model, organizations, mail, calendar, actions, event };
}
test("owned links switch workspace before reading and calendar links use the viewing timezone", async () => {
  const f = fixture();
  try {
    assert.equal(await f.model.open({ workspace: "team", mail: "archived-message" }), true);
    assert.deepEqual(f.actions, ["switch:team", "load", "mail:archived-message"]);
    assert.equal(await f.model.open({ workspace: "team", event: "meeting" }), true);
    assert.equal(f.model.event.peek()?.id, "meeting");
    assert.equal(f.calendar.month.peek(), "2026-11");
    assert.equal(f.mail.view.peek(), "calendar");
    assert.equal(
      appPath("team?x=bad", "mail", "mail&event=other"),
      "/app?workspace=team%3Fx%3Dbad&mail=mail%26event%3Dother",
    );
  } finally {
    f.model[Symbol.dispose]();
  }
});
test("unavailable workspaces and malformed links do not fetch or switch; owned read errors stay visible", async () => {
  const f = fixture();
  try {
    assert.equal(await f.model.open({ workspace: "foreign", mail: "message" }), false);
    assert.match(f.model.error.peek()!, /no longer have access/);
    assert.equal(await f.model.open({ mail: "message", event: "meeting" }), false);
    assert.match(f.model.error.peek()!, /invalid/);
    assert.deepEqual(f.actions, []);
    f.mail.openById = async () => {
      f.mail.error.value = "Message not found.";
      return false;
    };
    assert.equal(await f.model.open({ workspace: "personal", mail: "foreign-message" }), false);
    assert.equal(f.model.error.peek(), "Message not found.");
    assert.equal(f.model.busy.peek(), false);
  } finally {
    f.model[Symbol.dispose]();
  }
});
test("cancelled reads and workspace changes cannot open stale linked events", async () => {
  const f = fixture();
  let resolve!: (event: CalendarEvent) => void;
  f.calendar.read = () =>
    new Promise<CalendarEvent>((done) => {
      resolve = done;
    });
  try {
    const pending = f.model.open({ event: "meeting" });
    await new Promise((done) => setTimeout(done, 0));
    f.model.cancel();
    resolve(f.event);
    assert.equal(await pending, false);
    assert.equal(f.model.event.peek(), null);
    const switched = f.model.open({ event: "meeting" });
    await new Promise((done) => setTimeout(done, 0));
    f.organizations.activeId.value = "team";
    resolve(f.event);
    assert.equal(await switched, false);
    assert.equal(f.model.event.peek(), null);
  } finally {
    f.model[Symbol.dispose]();
  }
});

test("invalid replacement links clear pending state and unexpected read failures are visible", async () => {
  const f = fixture();
  let resolve!: (event: CalendarEvent) => void;
  f.calendar.read = () =>
    new Promise<CalendarEvent>((done) => {
      resolve = done;
    });
  try {
    const pending = f.model.open({ event: "meeting" });
    await new Promise((done) => setTimeout(done, 0));
    assert.equal(f.model.busy.peek(), true);
    assert.equal(await f.model.open({ mail: "message", event: "meeting" }), false);
    assert.equal(f.model.busy.peek(), false);
    resolve(f.event);
    assert.equal(await pending, false);
    assert.equal(f.model.event.peek(), null);
    f.calendar.read = async () => {
      throw new Error("Connection interrupted.");
    };
    assert.equal(await f.model.open({ event: "meeting" }), false);
    assert.equal(f.model.error.peek(), "Something went wrong. Try again.");
    assert.equal(f.model.busy.peek(), false);
  } finally {
    f.model[Symbol.dispose]();
  }
});

test("a link reports an unresolved own workspace transition and cancellation prevents its late read", async () => {
  const f = fixture();
  try {
    f.organizations.switchTo = async () => {
      f.organizations.switching.value = true;
      f.organizations.activeId.value = null;
      await Promise.resolve();
      f.organizations.error.value = "Could not establish the active workspace.";
      f.organizations.switching.value = false;
      return false;
    };
    assert.equal(await f.model.open({ workspace: "team", mail: "message" }), false);
    assert.equal(f.model.error.peek(), "Could not establish the active workspace.");
    assert.equal(f.model.busy.peek(), false);
    assert.deepEqual(f.actions, []);
    f.organizations.activeId.value = "personal";
    let release!: () => void;
    f.organizations.switchTo = async (id: string) => {
      f.organizations.switching.value = true;
      f.organizations.activeId.value = null;
      await new Promise<void>((done) => {
        release = done;
      });
      f.organizations.activeId.value = id;
      f.organizations.switching.value = false;
      return true;
    };
    const pending = f.model.open({ workspace: "team", mail: "message" });
    assert.equal(f.model.busy.peek(), true);
    f.model.cancel();
    release();
    assert.equal(await pending, false);
    assert.deepEqual(f.actions, []);
    assert.equal(f.model.busy.peek(), false);
  } finally {
    f.model[Symbol.dispose]();
  }
});
