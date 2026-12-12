/** Runs ONLY in the archived pre-change planner snapshot created by the capture tool. */
import assert from "node:assert/strict";
import { mkdtemp, realpath, rm, readdir } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { indexArchiveSelection } from "../../src/core/archive-selection.ts";
import { planSourceArchive } from "../../src/core/mail-source-plan.ts";
import { archiveSha256 } from "../../src/core/archive-hash.ts";
import { encodeArchiveMetadata } from "../../src/core/archive-metadata.ts";
import { createSqliteArchiveStore } from "./sqlite-store.ts";
import {
  createSourceDateResourceFixture,
  sourceDateFixtureIdentity,
  SOURCE_DATE_RESOURCE_FIXTURE,
  type SourceDateResourceFixture,
} from "../../test/support/source-date-resource-fixture.ts";
assert.equal(process.env.TZ, SOURCE_DATE_RESOURCE_FIXTURE.timezone);
const kind = process.argv[2] as SourceDateResourceFixture;
assert.ok(["wide", "large-mbox"].includes(kind));
const directory = await realpath(await mkdtemp(join(tmpdir(), "senlo-source-date-history-"))),
  metrics = { calls: 0, totalBytes: 0, maxReadBytes: 0, fixtureResidentBytes: 0 },
  fixture = createSourceDateResourceFixture(kind, metrics);
const selection = await indexArchiveSelection(fixture.files, {
  store: (signal) => createSqliteArchiveStore(join(directory, "selection"), signal),
});
let plan: Awaited<ReturnType<typeof planSourceArchive>> | undefined;
try {
  plan = await planSourceArchive(selection, {
    source: fixture.source,
    mboxDialect: "mboxrd",
    store: (signal) => createSqliteArchiveStore(join(directory, "evidence"), signal),
  });
  const root = plan.summary;
  assert.equal(root.totalCount, fixture.expected.messages);
  assert.equal(root.readyCount, fixture.expected.ready);
  assert.equal(root.rejectedCount, fixture.expected.rejected);
  const first = await plan.entry(0);
  assert.equal(first.receivedAt, "2024-01-01T18:30:00.000Z");
  if (kind === "large-mbox") {
    assert.equal(first.issue, null);
    assert.equal(first.mime?.size, fixture.expected.canonicalLargeMimeBytes);
  }
  process.stdout.write(
    JSON.stringify({
      fixtureIdentity: sourceDateFixtureIdentity(),
      root,
      rootSha256: archiveSha256(encodeArchiveMetadata(root, 16384)),
    }) + "\n",
  );
} finally {
  await plan?.dispose();
  await selection.dispose();
  assert.deepEqual(await readdir(directory), []);
  await rm(directory, { recursive: true, force: true });
}
