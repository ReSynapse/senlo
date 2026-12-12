import assert from "node:assert/strict";
import { test } from "node:test";
import { signal } from "@preact/signals-core";
import { ApiError } from "../../src/core/api/client.ts";
import type { OrganizationPort } from "../../src/core/auth/organization-port.ts";
import type {
  FullOrganization,
  OrganizationSummary,
} from "../../src/core/contracts/organizations.ts";
import { OrganizationsModel } from "../../src/core/models/organizations.ts";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
function workspace(user: string): FullOrganization {
  return {
    id: user + "-workspace",
    name: user + " private workspace",
    slug: user,
    members: [
      {
        id: user + "-member",
        userId: user,
        role: "owner",
        user: { name: user, email: user + "@example.test" },
      },
    ],
    invitations: [],
  };
}
function fixture() {
  const user = signal<string | undefined>("first");
  const switches: string[] = [];
  const port: OrganizationPort = {
    list: async () => [workspace(user.peek()!)],
    active: async () => workspace(user.peek()!),
    setActive: async (id: string) => {
      switches.push(id);
    },
    create: async () => workspace(user.peek()!),
    invite: async () => {},
    cancelInvitation: async () => {},
    removeMember: async () => {},
    updateRole: async () => {},
    leave: async () => {},
    getInvitation: async () => {
      throw new Error("Unexpected invitation read");
    },
    acceptInvitation: async () => {},
    rejectInvitation: async () => {},
  };
  const model = new OrganizationsModel(port, user);
  return { model, user, port, switches };
}
test("sign-out clears workspace names, roles and private form fields; another account loads its own workspace", async () => {
  const f = fixture();
  try {
    await f.model.load();
    assert.equal(f.model.isOwner.peek(), true);
    f.model.createOrganization.fields.name.value = "Private first project";
    f.model.invite.fields.email.value = "first-teammate@example.test";
    f.model.error.value = "First account error";
    f.user.value = undefined;
    assert.deepEqual(f.model.organizations.peek(), []);
    assert.equal(f.model.active.peek(), null);
    assert.equal(f.model.isOwner.peek(), false);
    assert.equal(f.model.status.peek(), "idle");
    assert.equal(f.model.error.peek(), null);
    assert.equal(f.model.createOrganization.fields.name.peek(), "");
    assert.equal(f.model.invite.fields.email.peek(), "");
    assert.equal(await f.model.switchTo("first-workspace"), false);
    assert.deepEqual(f.switches, []);
    f.user.value = "second";
    await f.model.load();
    assert.equal(f.model.activeId.peek(), "second-workspace");
    assert.deepEqual(
      f.model.organizations.peek().map((item) => item.id),
      ["second-workspace"],
    );
  } finally {
    f.model[Symbol.dispose]();
  }
});
test("a late workspace list cannot start follow-up reads or overwrite the next account", async () => {
  const f = fixture(),
    oldList = deferred<OrganizationSummary[]>();
  let activeCalls = 0;
  f.port.list = () => oldList.promise;
  f.port.active = async () => {
    activeCalls++;
    return workspace(f.user.peek()!);
  };
  try {
    const pending = f.model.load();
    f.user.value = "second";
    f.port.list = async () => [workspace("second")];
    await f.model.load();
    // Both loads read their active workspace alongside the list.
    assert.equal(activeCalls, 2);
    oldList.resolve([workspace("first")]);
    await pending;
    assert.equal(activeCalls, 2, "the late list starts no follow-up read");
    assert.equal(f.model.activeId.peek(), "second-workspace");
    assert.equal(f.model.status.peek(), "ready");
  } finally {
    f.model[Symbol.dispose]();
  }
});
test("a late active-workspace failure cannot trigger fallback or expose an old error", async () => {
  const f = fixture(),
    oldActive = deferred<FullOrganization | null>();
  const started = deferred<void>();
  f.port.active = () => {
    started.resolve();
    return oldActive.promise;
  };
  try {
    const pending = f.model.load();
    await started.promise;
    f.user.value = "second";
    f.port.active = async () => workspace("second");
    await f.model.load();
    oldActive.reject(new ApiError(403, "forbidden", "Removed from the first workspace."));
    await pending;
    assert.deepEqual(f.switches, []);
    assert.equal(f.model.activeId.peek(), "second-workspace");
    assert.equal(f.model.error.peek(), null);
  } finally {
    f.model[Symbol.dispose]();
  }
});
test("a failed workspace transition clears the previous authority until a fresh read establishes it", async () => {
  const f = fixture();
  try {
    await f.model.load();
    f.port.setActive = async () => {
      throw new ApiError(503, "unavailable", "The switch outcome is unknown.");
    };
    assert.equal(await f.model.switchTo("next-workspace"), false);
    assert.equal(f.model.activeId.peek(), null);
    assert.equal(f.model.active.peek(), null);
    assert.equal(f.model.canManage.peek(), false);
    assert.equal(f.model.status.peek(), "error");
    assert.equal(f.model.switching.peek(), false);
    await f.model.load();
    assert.equal(f.model.activeId.peek(), "first-workspace");
    assert.equal(f.model.status.peek(), "ready");
  } finally {
    f.model[Symbol.dispose]();
  }
});
