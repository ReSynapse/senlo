import assert from "node:assert/strict";
import { test } from "node:test";
import { signal } from "@preact/signals-core";
import { createApiClient } from "../../src/core/api/client.ts";
import {
  eventCreationInput,
  type EventCreationResult,
} from "../../src/core/contracts/event-creations.ts";
import {
  EventCreationModel,
  MAX_EVENT_CREATION_RECOVERIES,
  type EventCreationContext,
  type EventCreationStore,
} from "../../src/core/models/event-creation.ts";
import {
  createBrowserEventCreationStore,
  createNativeEventCreationStore,
  type EventCreationBrowserStorage,
} from "../../src/core/event-creation-storage.ts";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const input = eventCreationInput.parse({
  title: "Planning review",
  start: "2026-11-02T09:00:00Z",
  end: "2026-11-02T09:30:00Z",
  timezone: "Europe/Brussels",
  sourceMailId: null,
});
const scope: EventCreationContext = { storageKey: "owner:workspace", authorityKey: "session:1" };
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
const tick = () => new Promise<void>((done) => setImmediate(done));
function memory() {
  const values = new Map<string, string>();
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
  return { store, values };
}
type Request = { method: string; id: string; input: unknown; path: string };
function fixture(
  options: {
    storage?: ReturnType<typeof memory>;
    receipts?: Map<string, EventCreationResult>;
    hook?: (request: Request, execute: () => Response) => Promise<Response>;
  } = {},
) {
  const storage = options.storage ?? memory(),
    receipts = options.receipts ?? new Map<string, EventCreationResult>(),
    context = signal<EventCreationContext | null>({ ...scope }),
    requests: Request[] = [];
  let nextId = 1,
    creates = 0;
  const api = createApiClient({
    baseUrl: "",
    fetch: async (url, init) => {
      const path = String(url),
        request = {
          method: init?.method ?? "GET",
          id: path.split("/")[3]!,
          input: init?.body ? JSON.parse(String(init.body)) : null,
          path,
        };
      requests.push(request);
      const execute = () => {
        if (request.method === "GET") {
          const result = receipts.get(request.id);
          return result
            ? Response.json(result)
            : Response.json(
                { error: { code: "not_found", message: "No receipt." } },
                { status: 404 },
              );
        }
        let result = receipts.get(request.id);
        if (!result) {
          const body = eventCreationInput.parse(request.input);
          if (request.path.endsWith("/cancel"))
            result = {
              creation: {
                id: request.id,
                input: body,
                createdAt: 1,
                state: "cancelled",
                eventId: null,
              },
              event: null,
            };
          else {
            creates++;
            const eventId = id(10_000 + creates);
            result = {
              creation: { id: request.id, input: body, createdAt: 1, state: "created", eventId },
              event: { ...body, id: eventId, revision: 0, isDemo: false },
            };
          }
          receipts.set(request.id, result);
        }
        return Response.json(result);
      };
      return options.hook ? options.hook(request, execute) : execute();
    },
  });
  const model = new EventCreationModel(api, context, storage.store, () => id(nextId++));
  return {
    model,
    context,
    storage,
    receipts,
    requests,
    creates: () => creates,
    dispose: () => model[Symbol.dispose](),
  };
}

test("event save records normalized input before dispatch and known-created callbacks never repeat PUT", async () => {
  const f = fixture();
  try {
    assert.equal(f.model.status.peek(), "ready");
    const operation = f.model.begin({ ...input, title: "  Planning review  " })!;
    assert.equal(operation, id(1));
    assert.deepEqual(f.requests, []);
    assert.deepEqual(JSON.parse(f.storage.store.read(scope.storageKey, operation)!), {
      id: operation,
      input,
    });
    assert.equal(await f.model.send(operation), true);
    assert.equal(await f.model.send(operation), true);
    assert.equal(f.requests.length, 1);
    assert.equal(f.creates(), 1);
    assert.equal(f.model.records.peek()[0]?.state, "created");
    assert.equal(f.model.dismiss(operation), true);
    assert.equal(f.storage.values.size, 0);
  } finally {
    f.dispose();
  }
});

test("lost accepted response survives relaunch and GET adopts the sole event without another write", async () => {
  const f = fixture({
    hook: async (request, execute) => {
      const response = execute();
      return request.method === "PUT"
        ? Response.json(
            { error: { code: "unavailable", message: "Lost response." } },
            { status: 503 },
          )
        : response;
    },
  });
  const operation = f.model.begin(input)!;
  assert.equal(await f.model.send(operation), false);
  assert.equal(f.model.dismiss(operation), false);
  assert.equal(await f.model.send(operation), false);
  assert.equal(f.requests.length, 1);
  f.dispose();
  const next = fixture({ storage: f.storage, receipts: f.receipts });
  try {
    await tick();
    assert.equal(next.model.records.peek()[0]?.state, "created");
    assert.equal(next.requests.length, 1);
    assert.equal(next.requests[0]?.method, "GET");
    assert.equal(next.receipts.size, 1);
    assert.equal(next.creates(), 0);
    assert.equal(await next.model.send(operation), true);
    assert.equal(next.requests.length, 1);
  } finally {
    next.dispose();
  }
});

test("a missing check permits only the original exact retry after an unaccepted response", async () => {
  let refuse = true;
  const f = fixture({
    hook: async (request, execute) =>
      request.method === "PUT" && refuse
        ? Response.json(
            { error: { code: "unavailable", message: "Not confirmed." } },
            { status: 503 },
          )
        : execute(),
  });
  try {
    const operation = f.model.begin(input)!;
    assert.equal(await f.model.send(operation), false);
    assert.equal(f.model.begin({ ...input, title: "A second event" }), null);
    assert.equal(await f.model.send(operation), false);
    assert.equal(await f.model.check(operation), true);
    assert.equal(f.model.records.peek()[0]?.state, "missing");
    refuse = false;
    assert.equal(await f.model.send(operation), true);
    assert.deepEqual(
      f.requests.map((request) => request.method),
      ["PUT", "GET", "PUT"],
    );
    assert.deepEqual(f.requests[0]?.input, f.requests[2]?.input);
    assert.equal(f.requests[0]?.id, f.requests[2]?.id);
  } finally {
    f.dispose();
  }
});

test("cancellation tombstone wins before a held old PUT, without another event or stale adoption", async () => {
  const entered = deferred<void>(),
    release = deferred<void>();
  const f = fixture({
    hook: async (request, execute) => {
      if (request.method === "PUT") {
        entered.resolve();
        await release.promise;
      }
      return execute();
    },
  });
  let pending: Promise<boolean> | undefined;
  try {
    const operation = f.model.begin(input)!;
    pending = f.model.send(operation);
    await entered.promise;
    f.context.value = null;
    f.context.value = { ...scope, authorityKey: "session:2" };
    await tick();
    assert.equal(f.model.records.peek()[0]?.state, "missing");
    assert.equal(await f.model.cancel(operation), true);
    assert.equal(f.model.records.peek()[0]?.state, "cancelled");
    release.resolve();
    assert.equal(await pending, false);
    assert.equal(f.creates(), 0);
    assert.equal(f.model.records.peek()[0]?.state, "cancelled");
    assert.equal(f.model.dismiss(operation), true);
  } finally {
    release.resolve();
    await pending;
    f.dispose();
  }
});

test("cancel after server acceptance recovers created and never deletes its event", async () => {
  const f = fixture({
    hook: async (request, execute) => {
      const response = execute();
      return request.method === "PUT"
        ? Response.json(
            { error: { code: "unavailable", message: "Lost response." } },
            { status: 503 },
          )
        : response;
    },
  });
  try {
    const operation = f.model.begin(input)!;
    assert.equal(await f.model.send(operation), false);
    assert.equal(await f.model.cancel(operation), true);
    assert.equal(f.model.records.peek()[0]?.state, "created");
    assert.notEqual(f.model.records.peek()[0]?.result?.event, null);
    assert.equal(f.creates(), 1);
    assert.equal(f.requests.filter((request) => request.method === "DELETE").length, 0);
  } finally {
    f.dispose();
  }
});

test("write failure or failed readback starts no request and keeps an unresolved journal", () => {
  for (const mode of ["throw", "drop"] as const) {
    const storage = memory();
    storage.store.write = () => {
      if (mode === "throw") throw new Error("Storage denied");
    };
    const f = fixture({ storage });
    try {
      assert.equal(f.model.begin(input), null);
      assert.equal(f.requests.length, 0);
      assert.notEqual(f.model.error.peek(), null);
    } finally {
      f.dispose();
    }
  }
});

test("corrupt or full recovery blocks new writes without deleting saved entries", async () => {
  for (const mode of ["corrupt", "full"] as const) {
    const storage = memory();
    if (mode === "corrupt") storage.store.write(scope.storageKey, id(1), "{broken");
    else
      for (let n = 1; n <= MAX_EVENT_CREATION_RECOVERIES; n++)
        storage.store.write(scope.storageKey, id(n), JSON.stringify({ id: id(n), input }));
    const f = fixture({ storage });
    try {
      await tick();
      const before = [...storage.values];
      assert.equal(f.model.begin(input), null);
      assert.deepEqual([...storage.values], before);
      assert.equal(
        f.requests.every((request) => request.method === "GET"),
        true,
      );
    } finally {
      f.dispose();
    }
  }
});

for (const boundary of ["workspace", "authority-ABA", "disposal"] as const) {
  test(`a late accepted save after ${boundary} cannot publish into the new context`, async () => {
    const entered = deferred<void>(),
      release = deferred<void>();
    const f = fixture({
      hook: async (request, execute) => {
        const result = execute();
        if (request.method === "PUT") {
          entered.resolve();
          await release.promise;
        }
        return result;
      },
    });
    let pending: Promise<boolean> | undefined,
      disposed = false;
    try {
      const operation = f.model.begin(input)!;
      pending = f.model.send(operation);
      await entered.promise;
      if (boundary === "workspace")
        f.context.value = { storageKey: "owner:other", authorityKey: "session:1" };
      else if (boundary === "authority-ABA") {
        f.context.value = null;
        f.context.value = { ...scope };
      } else {
        f.dispose();
        disposed = true;
      }
      await tick();
      release.resolve();
      assert.equal(await pending, false);
      assert.equal(f.model.busy.peek(), false);
      // The returning context confirms the receipt, so only it releases the stored copy.
      assert.equal(
        f.storage.store.read(scope.storageKey, operation) !== null,
        boundary !== "authority-ABA",
      );
      if (boundary === "authority-ABA") {
        assert.equal(f.model.records.peek()[0]?.state, "created");
        assert.equal(f.requests.filter((request) => request.method === "PUT").length, 1);
      } else assert.equal(f.model.records.peek().length, 0);
      if (boundary === "disposal") {
        assert.equal(f.model.begin(input), null);
        assert.equal(await f.model.send(operation), false);
        assert.equal(await f.model.cancel(operation), false);
      }
    } finally {
      release.resolve();
      await pending;
      if (!disposed) f.dispose();
    }
  });
}

test("a foreign or changed receipt is never adopted or made dismissible", async () => {
  for (const corrupt of ["id", "input", "event"] as const) {
    const f = fixture({
      hook: async (_request, execute) => {
        const response = execute(),
          value = (await response.json()) as EventCreationResult;
        if (corrupt === "id") value.creation.id = id(999);
        if (corrupt === "input") value.creation.input.title = "Changed private result";
        if (corrupt === "event") value.event!.id = id(999);
        return Response.json(value);
      },
    });
    try {
      const operation = f.model.begin(input)!;
      assert.equal(await f.model.send(operation), false);
      assert.equal(f.model.records.peek()[0]?.state, "unknown");
      assert.equal(f.model.records.peek()[0]?.result, null);
      assert.equal(f.model.dismiss(operation), false);
    } finally {
      f.dispose();
    }
  }
});

test("edited and deleted current events retain the immutable original creation receipt", async () => {
  const f = fixture();
  try {
    const operation = f.model.begin(input)!;
    assert.equal(await f.model.send(operation), true);
    const receipt = f.receipts.get(operation)!;
    f.receipts.set(operation, {
      ...receipt,
      event: { ...receipt.event!, title: "Edited later", revision: 2 },
    });
    assert.equal(await f.model.check(operation), true);
    assert.equal(f.model.records.peek()[0]?.result?.event?.title, "Edited later");
    assert.equal(f.model.records.peek()[0]?.input.title, input.title);
    f.receipts.set(operation, { ...receipt, event: null });
    assert.equal(await f.model.check(operation), true);
    assert.equal(f.model.records.peek()[0]?.state, "created");
    assert.equal(f.model.records.peek()[0]?.result?.event, null);
    assert.equal(await f.model.send(operation), true);
    assert.equal(f.creates(), 1);
  } finally {
    f.dispose();
  }
});

test("separate unresolved records survive relaunch; confirmation releases each stored copy", async () => {
  const f = fixture({
    hook: async (request, execute) => {
      const response = execute();
      return request.method === "PUT"
        ? Response.json(
            { error: { code: "unavailable", message: "Lost response." } },
            { status: 503 },
          )
        : response;
    },
  });
  const first = f.model.begin(input)!;
  assert.equal(await f.model.send(first), false);
  f.dispose();
  const second = id(2);
  f.storage.store.write(
    scope.storageKey,
    second,
    JSON.stringify({ id: second, input: { ...input, title: "Second planning review" } }),
  );
  const next = fixture({ storage: f.storage, receipts: f.receipts });
  try {
    await tick();
    assert.deepEqual(
      next.model.records.peek().map((row) => row.state),
      ["created", "missing"],
    );
    assert.equal(
      next.requests.every((request) => request.method === "GET"),
      true,
    );
    // The confirmed save left storage; the unresolved one stays for another check.
    assert.equal(next.storage.store.read(scope.storageKey, first), null);
    assert.notEqual(next.storage.store.read(scope.storageKey, second), null);
    assert.equal(await next.model.check(first), true);
    assert.equal(next.model.dismiss(first), true);
    assert.equal(next.model.records.peek()[0]?.id, second);
    assert.notEqual(next.storage.store.read(scope.storageKey, second), null);
  } finally {
    next.dispose();
  }
  const relaunched = fixture({ storage: f.storage, receipts: f.receipts });
  try {
    await tick();
    assert.deepEqual(
      relaunched.model.records.peek().map((row) => row.id),
      [second],
    );
  } finally {
    relaunched.dispose();
  }
});

test("a confirmed save or cancellation leaves device storage without a dismiss", async () => {
  const f = fixture();
  try {
    const created = f.model.begin(input)!;
    assert.equal(await f.model.send(created), true);
    const cancelled = f.model.begin({ ...input, title: "Cancelled review" })!;
    assert.equal(await f.model.cancel(cancelled), true);
    assert.equal(f.storage.values.size, 0);
    assert.deepEqual(
      f.model.records.peek().map((row) => row.state),
      ["created", "cancelled"],
    );
  } finally {
    f.dispose();
  }
});

function browserStorage() {
  const values = new Map<string, string>();
  const storage: EventCreationBrowserStorage = {
    get length() {
      return values.size;
    },
    key: (index) => [...values.keys()][index] ?? null,
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => {
      values.set(key, value);
    },
    removeItem: (key) => {
      values.delete(key);
    },
  };
  return { storage, values };
}

test("browser operation keys preserve other tabs and collision-free scopes; denied access is lazy", () => {
  const memory = browserStorage(),
    first = createBrowserEventCreationStore(memory.storage),
    other = createBrowserEventCreationStore(memory.storage);
  first.write("a:b", id(1), "first");
  other.write("a:b", id(2), "second");
  first.write("a_b", id(1), "different scope");
  assert.deepEqual(first.list("a:b"), [id(1), id(2)]);
  first.remove("a:b", id(1));
  assert.equal(other.read("a:b", id(2)), "second");
  assert.equal(first.read("a_b", id(1)), "different scope");
  assert.throws(() => other.write("a:b", id(2), "replace"));
  let accesses = 0;
  const denied = createBrowserEventCreationStore(() => {
    accesses++;
    throw new Error("Denied");
  });
  assert.equal(accesses, 0);
  assert.throws(() => denied.list("owner"), /Denied/);
});

test("native vector retains identities and payloads atomically with bounded independent scopes", () => {
  const values = new Map<string, string>(),
    writes: string[] = [],
    store = createNativeEventCreationStore({
      getItem: (key) => values.get(key),
      setItem(key, value) {
        writes.push(value);
        values.set(key, value);
      },
    });
  store.write("a:b", id(1), "one");
  assert.deepEqual(JSON.parse(writes.at(-1)!), [{ id: id(1), raw: "one" }]);
  store.write("a:b", id(2), "two");
  store.write("a_b", id(1), "other");
  assert.deepEqual(store.list("a:b"), [id(1), id(2)]);
  assert.equal(store.read("a_b", id(1)), "other");
  assert.throws(() => store.write("a:b", id(2), "changed"));
  store.remove("a:b", id(1));
  assert.equal(store.read("a:b", id(2)), "two");
  assert.equal(store.read("a_b", id(1)), "other");
  for (let n = 3; n <= MAX_EVENT_CREATION_RECOVERIES + 1; n++) store.write("a:b", id(n), String(n));
  const before = [...values];
  assert.throws(() => store.write("a:b", id(999), "overfull"));
  assert.deepEqual([...values], before);
});

test("native clear removes every indexed scope and keeps unrelated secure entries", () => {
  const values = new Map<string, string>([["senlo.composition.v1.index", "[]"]]),
    store = createNativeEventCreationStore({
      getItem: (key) => values.get(key),
      setItem: (key, value) => void values.set(key, value),
    });
  store.write(JSON.stringify(["user-1", "org-a"]), id(1), "planted-private-title-a");
  store.write(JSON.stringify(["user-2", "org-b"]), id(2), "planted-private-title-b");
  store.clear!();
  assert.deepEqual(store.list(JSON.stringify(["user-1", "org-a"])), []);
  assert.deepEqual(store.list(JSON.stringify(["user-2", "org-b"])), []);
  assert.equal(
    [...values.values()].some((value) => value.includes("planted-private")),
    false,
  );
  assert.equal(values.get("senlo.composition.v1.index"), "[]");
  store.write(JSON.stringify(["user-1", "org-a"]), id(3), "after");
  assert.deepEqual(store.list(JSON.stringify(["user-1", "org-a"])), [id(3)]);
});

test("a lost cancellation response requires a read and never grants another save", async () => {
  const f = fixture({
    hook: async (request, execute) => {
      const response = execute();
      return request.path.endsWith("/cancel")
        ? Response.json(
            { error: { code: "unavailable", message: "Lost cancellation response." } },
            { status: 503 },
          )
        : response;
    },
  });
  try {
    const operation = f.model.begin(input)!;
    assert.equal(await f.model.cancel(operation), false);
    assert.equal(f.model.records.peek()[0]?.state, "unknown");
    assert.equal(await f.model.send(operation), false);
    assert.equal(f.model.dismiss(operation), false);
    assert.equal(await f.model.check(operation), true);
    assert.equal(f.model.records.peek()[0]?.state, "cancelled");
    assert.equal(await f.model.send(operation), false);
    assert.equal(f.creates(), 0);
    assert.deepEqual(
      f.requests.map((request) => request.method),
      ["POST", "GET"],
    );
  } finally {
    f.dispose();
  }
});

test("held recovery reads stop on scope replacement before dispatching the next saved request", async () => {
  const storage = memory(),
    entered = deferred<void>(),
    release = deferred<void>();
  for (let n = 1; n <= 3; n++)
    storage.store.write(scope.storageKey, id(n), JSON.stringify({ id: id(n), input }));
  const f = fixture({
    storage,
    hook: async (_request, execute) => {
      entered.resolve();
      await release.promise;
      return execute();
    },
  });
  try {
    await entered.promise;
    assert.equal(f.model.busy.peek(), true);
    f.context.value = { storageKey: "other:workspace", authorityKey: "session:2" };
    release.resolve();
    await tick();
    assert.equal(f.requests.length, 1);
    assert.equal(f.model.records.peek().length, 0);
    assert.equal(f.model.busy.peek(), false);
    assert.equal(storage.store.list(scope.storageKey).length, 3);
  } finally {
    release.resolve();
    f.dispose();
  }
});

test("a synchronous storage callback changing authority cannot start or publish an old save", () => {
  const storage = memory(),
    originalWrite = storage.store.write;
  const f = fixture({ storage });
  try {
    storage.store.write = (key, operation, raw) => {
      originalWrite(key, operation, raw);
      f.context.value = { storageKey: "other:workspace", authorityKey: "session:2" };
    };
    assert.equal(f.model.begin(input), null);
    assert.equal(f.requests.length, 0);
    assert.equal(f.model.records.peek().length, 0);
    assert.equal(storage.store.list(scope.storageKey).length, 1);
    assert.equal(f.model.error.peek(), null);
  } finally {
    f.dispose();
  }
});

test("captured creation scope cannot become current again after authority ABA or disposal", () => {
  const f = fixture();
  try {
    const original = f.model.captureScope();
    assert.equal(original(), true);
    f.context.value = { storageKey: "other:workspace", authorityKey: "session:2" };
    f.context.value = { ...scope };
    assert.equal(original(), false);
    const restored = f.model.captureScope();
    assert.equal(restored(), true);
    f.dispose();
    assert.equal(restored(), false);
    assert.equal(f.model.captureScope()(), false);
  } finally {
    f.dispose();
  }
});
