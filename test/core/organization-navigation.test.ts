import assert from "node:assert/strict";
import { test } from "node:test";
import { effect, signal } from "@preact/signals-core";
import { ApiError } from "../../src/core/api/client.ts";
import { createActionProofFetch } from "../../src/core/auth/action-proof-fetch.ts";
import {
  betterAuthOrganizationPort,
  type BetterAuthOrganizationClientLike,
  type OrganizationPort,
} from "../../src/core/auth/organization-port.ts";
import type { FullOrganization } from "../../src/core/contracts/organizations.ts";
import { OrganizationsModel } from "../../src/core/models/organizations.ts";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
const aborted = () => Object.assign(new Error("Action cancelled."), { name: "AbortError" });
function workspace(): FullOrganization {
  return {
    id: "workspace",
    name: "Example workspace",
    slug: "example",
    members: [
      {
        id: "member",
        userId: "owner",
        role: "owner",
        user: { name: "Owner", email: "owner@example.test" },
      },
    ],
    invitations: [],
  };
}
function fixture() {
  const user = signal<string | undefined>("owner");
  const writes: string[] = [];
  const port: OrganizationPort = {
    list: async () => [workspace()],
    active: async () => workspace(),
    setActive: async () => {
      writes.push("setActive");
    },
    create: async () => {
      writes.push("create");
      return workspace();
    },
    invite: async () => {
      writes.push("invite");
    },
    cancelInvitation: async () => {
      writes.push("cancelInvitation");
    },
    removeMember: async () => {
      writes.push("removeMember");
    },
    updateRole: async () => {
      writes.push("updateRole");
    },
    leave: async () => {
      writes.push("leave");
    },
    getInvitation: async () => {
      throw new Error("Unexpected invitation read");
    },
    acceptInvitation: async () => {
      writes.push("acceptInvitation");
    },
    rejectInvitation: async () => {
      writes.push("rejectInvitation");
    },
  };
  const model = new OrganizationsModel(port, user);
  return { user, writes, port, model };
}

// Mirrors the proposed web startup condition, including busy as a dependency.
// Reads resume when a committed operation finishes; no mutation is repeated.
function startup(model: OrganizationsModel, loads: Promise<void>[]) {
  return effect(() => {
    if (model.status.value === "idle" && !model.busy.value) loads.push(model.load());
  });
}

test(
  "route-cancelled protected fetch survives organization unwrap and a new layout replaces the read",
  { timeout: 5000 },
  async () => {
    const held = deferred<Response>();
    const replaced = deferred<void>();
    let route = "/app?verified=1",
      lists = 0,
      activeReads = 0;
    const fetch = createActionProofFetch({
      origin: "https://app.test",
      context: () => route,
      authorize: async () => {
        throw new Error("Reads must not request a proof");
      },
      fetch: async (input) => {
        const url = new URL(String(input), "https://app.test");
        if (url.pathname.endsWith("/list")) {
          lists++;
          if (lists === 1) return held.promise;
          replaced.resolve();
          return Response.json([workspace()]);
        }
        activeReads++;
        return Response.json(workspace());
      },
    });
    const read = async (path: string) => ({ data: await (await fetch(path)).json(), error: null });
    const unexpected = async () => {
      throw new Error("Unexpected organization mutation");
    };
    const client: BetterAuthOrganizationClientLike = {
      organization: {
        list: () => read("/api/auth/organization/list"),
        getFullOrganization: () => read("/api/auth/organization/get-full-organization"),
        setActive: unexpected,
        create: unexpected,
        inviteMember: unexpected,
        cancelInvitation: unexpected,
        removeMember: unexpected,
        updateMemberRole: unexpected,
        leave: unexpected,
        getInvitation: unexpected,
        acceptInvitation: unexpected,
        rejectInvitation: unexpected,
      },
    };
    const model = new OrganizationsModel(betterAuthOrganizationPort(client), signal("owner"));
    const loads: Promise<void>[] = [];
    let stop = startup(model, loads);
    try {
      assert.equal(model.status.peek(), "loading");
      stop();
      route = "/app/team";
      stop = startup(model, loads);
      assert.equal(lists, 1, "mounting while old read is pending does not race another read");
      held.resolve(Response.json([workspace()]));
      await loads[0];
      await replaced.promise;
      assert.equal(loads.length, 2);
      await loads[1];
      assert.equal(lists, 2);
      // Each load reads its list and active workspace together; the superseded
      // one starts nothing after it is replaced.
      assert.equal(activeReads, 2, "one active read per load, none after replacement");
      assert.equal(model.status.peek(), "ready");
      assert.equal(model.activeId.peek(), "workspace");
      assert.equal(model.error.peek(), null);
    } finally {
      stop();
      model[Symbol.dispose]();
    }
  },
);

test("ordinary current network failure stays manual and does not become an automatic retry", async () => {
  const f = fixture();
  let lists = 0;
  f.port.list = async () => {
    lists++;
    throw new ApiError(0, "network_error", "Could not reach the server.");
  };
  const loads: Promise<void>[] = [];
  const stop = startup(f.model, loads);
  try {
    await loads[0];
    assert.equal(lists, 1);
    assert.equal(f.model.status.peek(), "error");
    assert.equal(f.model.error.peek(), "Could not reach the server.");
    f.port.list = async () => {
      lists++;
      return [workspace()];
    };
    await f.model.load();
    assert.equal(lists, 2);
    assert.equal(f.model.status.peek(), "ready");
  } finally {
    stop();
    f.model[Symbol.dispose]();
  }
});

test("cancelled active read replaces only the read, without selecting a fallback", async () => {
  const f = fixture(),
    old = deferred<FullOrganization | null>();
  let activeReads = 0;
  f.port.active = () => (++activeReads === 1 ? old.promise : Promise.resolve(workspace()));
  const loads: Promise<void>[] = [];
  const stop = startup(f.model, loads);
  try {
    // The list resolves before the controlled old active promise can reject.
    await Promise.resolve();
    old.reject(aborted());
    await loads[0];
    assert.equal(loads.length, 2);
    await loads[1];
    assert.equal(f.model.status.peek(), "ready");
    assert.deepEqual(f.writes, []);
    assert.equal(activeReads, 2);
  } finally {
    stop();
    f.model[Symbol.dispose]();
  }
});

test("an aborted fallback selection is an uncertain write and cannot automatically dispatch a second selection", async () => {
  const f = fixture();
  f.port.active = async () => null;
  f.port.setActive = async () => {
    f.writes.push("setActive");
    throw aborted();
  };
  const loads: Promise<void>[] = [];
  const stop = startup(f.model, loads);
  try {
    await loads[0];
    assert.deepEqual(f.writes, ["setActive"]);
    assert.equal(loads.length, 1);
    assert.equal(f.model.status.peek(), "error");
  } finally {
    stop();
    f.model[Symbol.dispose]();
  }
});

test("a cancelled old account read cannot set idle or start another read after sign-out", async () => {
  const f = fixture(),
    old = deferred<ReturnType<typeof workspace>[]>();
  f.port.list = () => old.promise;
  try {
    const pending = f.model.load();
    f.user.value = undefined;
    old.reject(aborted());
    await pending;
    assert.equal(f.model.status.peek(), "idle");
    assert.equal(f.model.error.peek(), null);
    assert.deepEqual(f.model.organizations.peek(), []);
    assert.deepEqual(f.writes, []);
  } finally {
    f.model[Symbol.dispose]();
  }
});
