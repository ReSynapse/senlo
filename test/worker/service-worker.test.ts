import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { runInNewContext } from "node:vm";

const source = await readFile(new URL("../../public/sw.js", import.meta.url), "utf8");

interface Shown {
  title: string;
  options: { body: string; tag?: string; icon: string; data: { url: string } };
}
interface WindowClient {
  focused: boolean;
  visibilityState: string;
  messages: unknown[];
  focusedNow: boolean;
}

const plain = <T>(value: T) => JSON.parse(JSON.stringify(value)) as T;

/** Runs public/sw.js against a recorded service worker global. */
function worker(windows: WindowClient[] = []) {
  const listeners = new Map<string, (event: Record<string, unknown>) => void>();
  const shown: Shown[] = [];
  const opened: string[] = [];
  let skipped = false;
  const self = {
    location: { origin: "https://example.net" },
    addEventListener(type: string, listener: (event: Record<string, unknown>) => void) {
      listeners.set(type, listener);
    },
    skipWaiting() {
      skipped = true;
    },
    registration: {
      async showNotification(title: string, options: Shown["options"]) {
        // Copied out of the worker's realm, so deep equality compares plain objects.
        shown.push(plain({ title, options }));
      },
    },
    clients: {
      async matchAll(query: { type: string; includeUncontrolled: boolean }) {
        assert.deepEqual({ ...query }, { type: "window", includeUncontrolled: true });
        return windows.map((client) => ({
          focused: client.focused,
          visibilityState: client.visibilityState,
          postMessage: (message: unknown) => client.messages.push(plain(message)),
          focus: async () => {
            client.focusedNow = true;
          },
        }));
      },
      async openWindow(url: string) {
        opened.push(url);
      },
    },
  };
  runInNewContext(source, { self, URL });
  async function dispatch(type: string, event: Record<string, unknown>) {
    const waits: Promise<unknown>[] = [];
    listeners.get(type)!({
      ...event,
      waitUntil: (promise: Promise<unknown>) => waits.push(promise),
    });
    await Promise.all(waits);
  }
  return {
    listeners,
    shown,
    opened,
    skipped: () => skipped,
    push: (data: unknown) =>
      dispatch("push", {
        data:
          data === undefined
            ? null
            : {
                json() {
                  if (data === "unreadable") throw new Error("not json");
                  return data;
                },
              },
      }),
    async click(url: unknown) {
      let closed = false;
      await dispatch("notificationclick", {
        notification: { data: { url }, close: () => (closed = true) },
      });
      return closed;
    },
  };
}
const client = (focused: boolean, visibilityState = "hidden"): WindowClient => ({
  focused,
  visibilityState,
  messages: [],
  focusedNow: false,
});

test("the service worker only handles notifications: no fetch handler, no cache", async () => {
  const w = worker();
  assert.deepEqual([...w.listeners.keys()].sort(), ["install", "notificationclick", "push"]);
  assert.doesNotMatch(source, /caches\b|respondWith|importScripts|fetch\(/);
  w.listeners.get("install")!({});
  assert.equal(w.skipped(), true);
  const rules = await readFile(new URL("../../public/_headers", import.meta.url), "utf8");
  assert.match(rules, /^\/sw\.js\n\s+Cache-Control: no-cache$/m);
});

test("a push shows the sender and subject, and an unreadable one still shows a notification", async () => {
  const w = worker();
  await w.push({
    v: 1,
    title: "Remote Person",
    body: "Quarterly planning notes",
    url: "/app?workspace=w1&mail=m1",
    tag: "m1",
  });
  assert.deepEqual(w.shown, [
    {
      title: "Remote Person",
      options: {
        body: "Quarterly planning notes",
        tag: "m1",
        icon: "/icon-192.png",
        data: { url: "/app?workspace=w1&mail=m1" },
      },
    },
  ]);
  await w.push("unreadable");
  await w.push(undefined);
  await w.push({ title: 7, url: "https://attacker.example/app" });
  for (const fallback of w.shown.slice(1)) {
    assert.equal(fallback.title, "New mail");
    assert.equal(fallback.options.data.url, "/app");
  }
});

test("a click opens the message in an open senlo window, or opens the app at it", async () => {
  const idle = client(false),
    visible = client(false, "visible"),
    focused = client(true, "visible");
  const open = worker([idle, visible, focused]);
  assert.equal(await open.click("/app?workspace=w1&mail=m1"), true, "the notification closes");
  assert.deepEqual(focused.messages, [{ type: "senlo:open", url: "/app?workspace=w1&mail=m1" }]);
  assert.equal(focused.focusedNow, true);
  assert.deepEqual([idle.messages, visible.messages, open.opened], [[], [], []]);

  const background = worker([idle, visible]);
  await background.click("/app?workspace=w1&mail=m2");
  assert.equal(visible.messages.length, 1);

  const closed = worker();
  await closed.click("/app?workspace=w1&mail=m3");
  assert.deepEqual(closed.opened, ["/app?workspace=w1&mail=m3"]);
  // Only same-origin app links are followed.
  for (const url of ["https://attacker.example/", "//attacker.example/app", "/api/me", 42])
    await closed.click(url);
  assert.deepEqual(closed.opened.slice(1), ["/app", "/app", "/app", "/app"]);
});
