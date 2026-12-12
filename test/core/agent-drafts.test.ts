import assert from "node:assert/strict";
import { test } from "node:test";
import { signal } from "@preact/signals-core";
import { createApiClient } from "../../src/core/api/client.ts";
import { AgentDraftsModel } from "../../src/core/models/agent-drafts.ts";
const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
const cursor = "1000:30000000-0000-4000-8000-000000000001";
const row = (id: string, subject = id) => ({
  id,
  subject,
  kind: "create",
  via: "browser",
  preparedAt: 1000,
  changed: false,
  sendNeedsReview: false,
});
function setup(fetch: (url: string, init?: RequestInit) => Promise<Response>) {
  const authority = signal<string | null>(null);
  const model = new AgentDraftsModel(
    createApiClient({
      baseUrl: "https://app.test",
      fetch: (url, init) => fetch(String(url), init),
    }),
    authority,
  );
  return { model, authority };
}
test("draft pagination retains acknowledged rows on failure, deduplicates updates and explicitly refreshes", async () => {
  let fail = true;
  const calls: string[] = [];
  const s = setup(async (url) => {
    calls.push(url);
    assert.match(url, /\/api\/agent\/drafts/);
    if (url.includes("cursor=")) {
      if (fail) throw Error("offline");
      return Response.json({
        drafts: [row("first", "Current title"), row("second")],
        nextCursor: null,
      });
    }
    return Response.json({ drafts: [row("first")], nextCursor: cursor });
  });
  s.authority.value = "owner:workspace:1";
  await tick();
  await s.model.more();
  assert.equal(s.model.status.value, "ready");
  assert.ok(s.model.error.value);
  assert.equal(s.model.drafts.value.length, 1);
  assert.equal(s.model.nextCursor.value, cursor);
  fail = false;
  await s.model.more();
  assert.deepEqual(
    s.model.drafts.value.map(({ subject }) => subject),
    ["Current title", "second"],
  );
  assert.equal(s.model.nextCursor.value, null);
  const before = calls.length;
  await s.model.more();
  assert.equal(calls.length, before);
  await s.model.load();
  assert.equal(s.model.drafts.value.length, 1);
  s.model[Symbol.dispose]();
});
test("authority changes and disposal abort and discard late private responses", async () => {
  const pending: { signal?: AbortSignal | null; resolve(response: Response): void }[] = [];
  const s = setup(
    (_url, init) => new Promise((resolve) => pending.push({ signal: init?.signal, resolve })),
  );
  s.authority.value = "owner:workspace:1";
  await tick();
  s.authority.value = "owner:other-workspace:1";
  await tick();
  assert.equal(pending[0]?.signal?.aborted, true);
  pending[0]!.resolve(Response.json({ drafts: [row("old")], nextCursor: null }));
  pending[1]!.resolve(Response.json({ drafts: [row("current")], nextCursor: null }));
  await tick();
  assert.equal(s.model.drafts.value[0]?.id, "current");
  const load = s.model.load();
  await tick();
  s.authority.value = null;
  pending[2]!.resolve(Response.json({ drafts: [row("signed-out")], nextCursor: null }));
  await load;
  assert.deepEqual(s.model.drafts.value, []);
  assert.equal(s.model.status.value, "idle");
  s.authority.value = "different-account:workspace:1";
  await tick();
  s.model[Symbol.dispose]();
  assert.equal(pending[3]?.signal?.aborted, true);
  pending[3]!.resolve(Response.json({ drafts: [row("disposed")], nextCursor: null }));
  await tick();
  assert.deepEqual(s.model.drafts.value, []);
});
test("stalled pagination and initial failures require explicit retry", async () => {
  let fail = true;
  let calls = 0;
  const s = setup(async () => {
    calls++;
    if (fail) throw Error("offline");
    return Response.json({ drafts: [row("first")], nextCursor: cursor });
  });
  s.authority.value = "owner:workspace:1";
  await tick();
  assert.equal(s.model.status.value, "error");
  assert.equal(calls, 1);
  fail = false;
  await s.model.load();
  await s.model.more();
  assert.match(s.model.error.value!, /did not advance/);
  assert.equal(s.model.drafts.value.length, 1);
  s.model[Symbol.dispose]();
});
