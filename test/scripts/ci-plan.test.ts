import assert from "node:assert/strict";
import { test } from "node:test";
import { mergeReach, planCi, shardCount } from "../../scripts/ci-plan.mjs";

const tier = ["test/a.test.ts", "test/b.test.ts", "test/c.test.ts"];
const flows = ["tophat/flows/inbox.ts", "tophat/flows/settings.ts", "tophat/flows/new.ts"];
const reach = {
  "tophat/flows/inbox.ts": ["src/web/main.tsx", "src/web/pages/mail.tsx"],
  "tophat/flows/settings.ts": ["src/web/main.tsx", "src/web/pages/settings.tsx"],
};
// Static reach stand-ins: tests reach test files and worker code; flows reach their helpers.
const reachedTests = (changed: string[]) =>
  tier.filter((file) => changed.includes(file) || changed.some((c) => c.startsWith("src/worker/")));
const reachedFlows = (changed: string[]) =>
  flows.filter(
    (file) =>
      changed.includes(file) ||
      (file === "tophat/flows/inbox.ts" && changed.includes("tophat/lib/inbox-helper.ts")) ||
      (file === "tophat/flows/settings.ts" && changed.includes("test/support/fixture.ts")),
  );
const plan = (changes: { status: string; file: string }[] | null, recorded = reach) =>
  planCi({ changes, tier, flows, reach: recorded, reachedTests, reachedFlows });
const modified = (...files: string[]) => files.map((file) => ({ status: "M", file }));

test("docs and mobile-only changes walk no flows and select only reached tests", () => {
  const docs = plan(modified("docs/verification.md", "STATUS.md", "skills/x/SKILL.md"));
  assert.deepEqual(docs.tophat, { files: [], reason: "no change reaches the browser", shards: 0 });
  assert.deepEqual(docs.tests.files, []);
  assert.equal(docs.tests.shards, 0);
  assert.equal(docs.mobile, false);
  const mobile = plan(modified("apps/mobile/app.tsx"));
  assert.equal(mobile.mobile, true);
  assert.equal(mobile.tophat.shards, 0);
});

test("a client file walks the flows that loaded it and flows without a record", () => {
  const result = plan(modified("src/web/pages/mail.tsx"));
  assert.deepEqual(result.tophat.files, ["tophat/flows/inbox.ts", "tophat/flows/new.ts"]);
  assert.equal(result.tophat.shards, 1);
  assert.equal(result.mobile, false);
  const shared = plan(modified("src/web/main.tsx"));
  assert.deepEqual(shared.tophat.files, [...flows].sort());
});

test("unrecorded client files, missing records and non-client code walk every flow", () => {
  assert.equal(plan(modified("src/web/sw.ts")).tophat.all, true);
  assert.equal(plan(modified("src/web/pages/mail.tsx"), null as never).tophat.all, true);
  for (const file of ["src/worker/app.ts", "src/core/x.ts", "index.html", "vite.config.ts"])
    assert.equal(plan(modified(file)).tophat.all, true, file);
  assert.equal(plan(modified("tophat/run.ts")).tophat.all, true);
  assert.equal(plan(modified("tophat/lib/run-flows.ts")).tophat.all, true);
});

test("new client files rely on their changed importer; deleted flows walk nothing", () => {
  const added = plan([
    { status: "A", file: "src/web/pages/new-thing.tsx" },
    { status: "M", file: "src/web/pages/settings.tsx" },
  ]);
  assert.deepEqual(added.tophat.files, ["tophat/flows/new.ts", "tophat/flows/settings.ts"]);
  assert.deepEqual(plan([{ status: "D", file: "tophat/flows/old.ts" }]).tophat.files, []);
});

test("flow code and test fixtures walk only the flows that import them", () => {
  assert.deepEqual(plan(modified("tophat/flows/settings.ts")).tophat.files, [
    "tophat/flows/settings.ts",
  ]);
  assert.deepEqual(plan(modified("tophat/lib/inbox-helper.ts")).tophat.files, [
    "tophat/flows/inbox.ts",
  ]);
  assert.deepEqual(plan(modified("test/support/fixture.ts")).tophat.files, [
    "tophat/flows/settings.ts",
  ]);
  assert.deepEqual(plan(modified("test/a.test.ts")).tophat.files, []);
});

test("toolchain, CI and base gaps run everything", () => {
  const lock = plan(modified("package-lock.json"));
  assert.deepEqual(lock.tests.files, tier);
  assert.equal(lock.tophat.all, true);
  assert.equal(lock.mobile, true);
  for (const changes of [null, [], modified(".github/workflows/verify.yml", "docs/x.md")]) {
    const result = plan(changes);
    assert.deepEqual(result.tests.files, tier);
    assert.equal(result.tophat.all, true);
    assert.equal(result.tophat.shards, 1);
    assert.equal(result.mobile, true);
    assert.match(result.reason ?? "", /everything runs/);
  }
});

test("runner counts grow with the selection and stay capped", () => {
  assert.deepEqual(
    [0, 1, 120, 121, 406].map((count) => shardCount(count, 120, 2)),
    [0, 1, 1, 2, 2],
  );
  assert.deepEqual(
    [0, 5, 27, 28, 82, 200].map((count) => shardCount(count, 27, 3)),
    [0, 1, 1, 2, 3, 3],
  );
});

test("reach keeps passing records and drops planned flows that did not pass", () => {
  const previous = { "a.ts": ["src/web/x.tsx"], "b.ts": ["src/web/y.tsx"], "c.ts": ["old"] };
  const fragments = [
    { ran: [{ file: "a.ts", ok: true, modules: ["src/web/z.tsx", "src/web/x.tsx"] }] },
    { ran: [{ file: "b.ts", ok: false, modules: ["src/web/y.tsx"] }], skipped: ["c.ts"] },
  ];
  assert.deepEqual(mergeReach(previous, fragments, ["a.ts", "b.ts", "c.ts"]), {
    "a.ts": ["src/web/x.tsx", "src/web/z.tsx"],
  });
  // Unplanned flows keep their record; a cancelled shard's flows lose theirs.
  assert.deepEqual(mergeReach(previous, [], ["b.ts"]), {
    "a.ts": ["src/web/x.tsx"],
    "c.ts": ["old"],
  });
  assert.deepEqual(mergeReach(previous, fragments, "all"), {
    "a.ts": ["src/web/x.tsx", "src/web/z.tsx"],
  });
});
