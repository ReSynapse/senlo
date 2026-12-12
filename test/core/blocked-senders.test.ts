import assert from "node:assert/strict";
import { test } from "node:test";
import { signal } from "@preact/signals-core";
import { ApiError, type ApiClient } from "../../src/core/api/client.ts";
import type { Endpoint } from "../../src/core/api/endpoint.ts";
import { listBlockedSenders, unblockSender } from "../../src/core/contracts/mail-spam.ts";
import { BlockedSendersModel } from "../../src/core/models/blocked-senders.ts";

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

test("blocked senders load per workspace and Unblock removes one", async () => {
  let senders = [
    { id: "a", sender: "promo@example.test", updatedAt: 2 },
    { id: "b", sender: "deals@example.test", updatedAt: 1 },
  ];
  const removed: string[] = [];
  const api = {
    call: async (endpoint: Endpoint, input: { params?: { id: string } } = {}) => {
      if (endpoint === listBlockedSenders) return { senders };
      if (endpoint === unblockSender) {
        const id = input.params!.id;
        if (!senders.some((entry) => entry.id === id))
          throw new ApiError(404, "not_found", "Blocked sender not found.");
        removed.push(id);
        senders = senders.filter((entry) => entry.id !== id);
        return { removed: true };
      }
      throw new Error(`Unexpected endpoint ${endpoint.path}`);
    },
  } as ApiClient;
  const context = signal<string | null>(null);
  const model = new BlockedSendersModel(api, context);
  try {
    assert.equal(model.status.peek(), "idle");
    context.value = "user:org:owner";
    await flush();
    assert.equal(model.status.peek(), "ready");
    assert.deepEqual(
      model.senders.peek().map((entry) => entry.sender),
      ["promo@example.test", "deals@example.test"],
    );
    assert.equal(await model.unblock("a"), true);
    assert.deepEqual(removed, ["a"]);
    assert.equal(model.notice.peek(), "Unblocked promo@example.test.");
    assert.deepEqual(
      model.senders.peek().map((entry) => entry.id),
      ["b"],
    );
    // Lifted elsewhere meanwhile: the row goes without an error.
    senders = [];
    assert.equal(await model.unblock("b"), true);
    assert.equal(model.error.peek(), null);
    assert.deepEqual(model.senders.peek(), []);
    // A workspace switch clears the list before the next load.
    context.value = null;
    assert.equal(model.status.peek(), "idle");
  } finally {
    model[Symbol.dispose]();
  }
});
