import assert from "node:assert/strict";
import { test } from "node:test";
import {
  mailboxFromSearch,
  mailboxHref,
  navigationContext,
  readerHref,
} from "../../src/web/lib/reader-url.ts";

const origin = "https://senlo.test";

test("readerHref mirrors the open message as the existing app link", () => {
  assert.equal(readerHref(`${origin}/app`, "m1", "w1"), "/app?workspace=w1&mail=m1");
  assert.equal(
    readerHref(`${origin}/app?view=calendar&event=e1`, "m2", "w1"),
    "/app?view=calendar&workspace=w1&mail=m2",
  );
  assert.equal(readerHref(`${origin}/app?workspace=w1&mail=m1`, "m1", "w1"), null);
  assert.equal(
    readerHref(`${origin}/app?workspace=w1&mail=m1`, "m3", "w1"),
    "/app?workspace=w1&mail=m3",
  );
});

test("readerHref clears the message when the reader closes", () => {
  assert.equal(readerHref(`${origin}/app?workspace=w1&mail=m1`, null, "w1"), "/app");
  assert.equal(
    readerHref(`${origin}/app?view=agents&workspace=w1&mail=m1#x`, null, null),
    "/app?view=agents#x",
  );
  assert.equal(readerHref(`${origin}/app`, null, "w1"), null);
});

test("navigationContext ignores the open message but not navigation", () => {
  const base = navigationContext(`${origin}/app`);
  assert.equal(navigationContext(`${origin}/app?workspace=w1&mail=m1`), base);
  assert.notEqual(navigationContext(`${origin}/app/team`), base);
  assert.notEqual(navigationContext(`${origin}/app?event=e1`), base);
});

const inbox = { folder: "inbox", category: "", starred: false, view: "mail" } as const;

test("mailboxHref keeps the open folder, category and filter in the address", () => {
  assert.equal(mailboxHref(`${origin}/app`, inbox), null);
  assert.equal(
    mailboxHref(`${origin}/app`, { ...inbox, folder: "archive" }),
    "/app?folder=archive",
  );
  assert.equal(
    mailboxHref(`${origin}/app?workspace=w1&mail=m1`, { ...inbox, category: "c1", starred: true }),
    "/app?workspace=w1&mail=m1&category=c1&starred=1",
  );
  assert.equal(
    mailboxHref(`${origin}/app?folder=archive&starred=1`, inbox),
    "/app",
    "the Inbox drops every mailbox key",
  );
  assert.equal(mailboxHref(`${origin}/app?view=calendar`, { ...inbox, view: "calendar" }), null);
});

test("mailboxFromSearch restores known folders and falls back to the Inbox", () => {
  assert.deepEqual(mailboxFromSearch("?folder=trash&category=c1&starred=1"), {
    folder: "trash",
    category: "c1",
    starred: true,
    view: "mail",
  });
  assert.deepEqual(mailboxFromSearch("?folder=../../etc&view=nope"), inbox);
});

test("navigationContext ignores the mailbox view", () => {
  assert.equal(
    navigationContext(`${origin}/app?folder=archive&category=c1&starred=1&view=calendar`),
    navigationContext(`${origin}/app`),
  );
});
