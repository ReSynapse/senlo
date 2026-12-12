import assert from "node:assert/strict";
import { test } from "node:test";
import { signal } from "@preact/signals-core";
import { createApiClient } from "../../src/core/api/client.ts";
import { MailRoutingModel } from "../../src/core/models/mail-routing.ts";

const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
const routing = (revision = 0, catchAllMailboxId: string | null = null) => ({
  routing: {
    revision,
    catchAllMailboxId,
    canRoute: true,
    mailboxes: [{ id: "box", address: "owner@example.test", name: "Owner" }],
  },
});
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
test("catch-all confirmed writes keep their receipt; conflicts and ambiguous failures require a fresh read", async () => {
  for (const failure of [409, 503, 0]) {
    let reads = 0,
      fail = false;
    const api = createApiClient({
      baseUrl: "",
      fetch: async (_url, init) => {
        if (init?.method === "GET") {
          reads++;
          return json(routing());
        }
        if (!fail) return json(routing(1, "box"));
        if (failure === 0) throw new Error("offline");
        return json({ error: { code: "failed", message: "Refresh needed." } }, failure);
      },
    });
    const model = new MailRoutingModel(api, signal("owner:workspace"), "domain");
    try {
      await tick();
      model.selectedMailboxId.value = "box";
      assert.equal(await model.save(), true);
      assert.equal(reads, 1);
      assert.equal(model.settings.peek()?.revision, 1);
      assert.match(model.notice.peek(), /saved/);
      fail = true;
      model.selectedMailboxId.value = "";
      assert.equal(await model.save(), false);
      assert.equal(model.status.peek(), "error");
      assert.equal(model.canSave.peek(), false);
      assert.equal(await model.save(), false);
      assert.equal(await model.load(), true);
      assert.equal(model.status.peek(), "ready");
      assert.equal(model.selectedMailboxId.peek(), "");
    } finally {
      model[Symbol.dispose]();
    }
  }
});
test("account/workspace replacement cancels old routing reads and writes and clears private state", async () => {
  for (const operation of ["read", "write"]) {
    const pending = deferred<Response>(),
      scope = signal<string | null>("account-a:one");
    let heldSignal: AbortSignal | undefined;
    const api = createApiClient({
      baseUrl: "",
      fetch: async (_url, init) => {
        if (scope.peek() === "account-a:one" && (operation === "read" || init?.method !== "GET")) {
          heldSignal = init?.signal as AbortSignal;
          return pending.promise;
        }
        return json(routing());
      },
    });
    const model = new MailRoutingModel(api, scope, "domain");
    try {
      let saving: Promise<boolean> | undefined;
      await tick();
      if (operation === "write") {
        model.selectedMailboxId.value = "box";
        saving = model.save();
        await tick();
      }
      scope.value = "account-b:two";
      await tick();
      assert.equal(heldSignal?.aborted, true);
      pending.resolve(json(routing(9, "box")));
      if (saving) assert.equal(await saving, false);
      await tick();
      assert.equal(model.settings.peek()?.revision, 0);
      assert.equal(model.selectedMailboxId.peek(), "");
      assert.equal(model.notice.peek(), "");
      scope.value = null;
      assert.equal(model.settings.peek(), null);
      assert.equal(await model.save(), false);
    } finally {
      model[Symbol.dispose]();
    }
  }
});
