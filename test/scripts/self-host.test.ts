import { strict as assert } from "node:assert";
import { test } from "node:test";
import { createTestD1 } from "../support/d1.ts";
import { initializeEnvironment } from "../../scripts/self-host/bootstrap.ts";
import type { D1Statement } from "../../scripts/operator/d1.ts";
import { provision } from "../../scripts/self-host/cloudflare.mjs";
import { checkInstallation } from "../../scripts/self-host/config.mjs";
import template from "../../product.example.json" with { type: "json" };

test("only configured single-owner installations may deploy", () => {
  const product = structuredClone(template);
  assert.throws(() => checkInstallation(product));
  product.mailDomain = "example.org";
  product.workspaceOwnerEmail = "owner@example.org";
  const settings = product.environments.production;
  settings.url = "https://mail.example.org";
  settings.email.from = "noreply@example.org";
  settings.domainServices.accountId = "a".repeat(32);
  settings.d1DatabaseId = crypto.randomUUID();
  settings.auth.turnstile.siteKey = "fixture-site-key";
  checkInstallation(product);
  assert.throws(() => checkInstallation({ ...product, selfHost: false }));
  assert.throws(() =>
    checkInstallation({ ...product, workspaceOwnerEmail: "owner@elsewhere.org" }),
  );
  settings.auth.publicSignupEnabled = true;
  assert.throws(() => checkInstallation(product));
  settings.auth.publicSignupEnabled = false;
  settings.d1DatabaseId = product.environments.development.d1DatabaseId;
  assert.throws(() => checkInstallation(product));
});

test("first installation binds the migrated database once and refuses a different generation", async () => {
  const fixture = await createTestD1();
  try {
    const query = async (statements: D1Statement[]) => {
      const result = await fixture.db.batch<Record<string, unknown>>(
        statements.map(({ sql, params }) => fixture.db.prepare(sql).bind(...params)),
      );
      return result.map((batch) => batch.results);
    };
    const generation = crypto.randomUUID();
    await initializeEnvironment(generation, query);
    await initializeEnvironment(generation, query);
    await assert.rejects(
      initializeEnvironment(crypto.randomUUID(), query),
      /different installation/,
    );
    await initializeEnvironment(generation, query);
  } finally {
    await fixture.dispose();
  }
});

test("provisioning checks the account before creating the named resources", () => {
  const account = "a".repeat(32);
  const database = crypto.randomUUID();
  const created: string[] = [];
  function cf(...args: string[]) {
    if (args[0] === "auth")
      return { authenticated: true, tokenValid: true, accounts: [{ id: account }] };
    const name = args.at(-1)!;
    created.push(name);
    return { name, queue_name: name, uuid: database };
  }
  assert.throws(() => provision("post", "b".repeat(32), cf), /single Cloudflare account/);
  assert.deepEqual(created, []);
  assert.equal(provision("post", account, cf), database);
  assert.deepEqual(created, [
    "post-production",
    "post-attachments-production",
    "post-erasure-journal-production",
    "post-mail-jobs-production",
    "post-mail-jobs-dlq-production",
  ]);
});
