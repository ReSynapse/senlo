/** Actual Chromium IndexedDB v2→v4 upgrade and publication recovery transactions.
 * Own local static harness only; no Worker, provider, or application activation. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { createServer } from "node:http";
import { once } from "node:events";
import { buildBrowserHarness } from "../build-browser-harness.mjs";
import { chromium } from "@playwright/test";

test(
  "browser publication storage preserves v2 drafts and atomic scoped histories across tabs/reopen/faults",
  { timeout: 60000 },
  async () => {
    const built = await buildBrowserHarness({
      contents:
        'export * from "./src/web/lib/import-mapping-draft.ts";export * from "./src/core/source-mapping-publication-storage.ts";export * from "./src/core/source-mapping-publication-intent.ts";export * from "./src/core/import-mapping-draft.ts";export * from "./src/core/import-mapping-pending.ts";export * from "./src/core/import-mapping-manifest.ts";',
      sourcefile: "publication-storage-browser-check.ts",
      globalName: "PublicationStorageTest",
    });
    const server = createServer((request, response) => {
      response.writeHead(200, {
        "Content-Type": request.url === "/adapter.js" ? "text/javascript" : "text/html",
        "Content-Security-Policy": "default-src 'self'; script-src 'self'",
      });
      response.end(
        request.url === "/adapter.js"
          ? built
          : '<!doctype html><title>Private publication storage test</title><script src="/adapter.js"></script>',
      );
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const origin = "http://127.0.0.1:" + address.port;
    let browser;
    try {
      browser = await chromium.launch({ headless: true });
      const context = await browser.newContext(),
        a = await context.newPage(),
        b = await context.newPage();
      async function install(page) {
        await page.goto(origin);
        await page.evaluate(() => {
          globalThis.T = PublicationStorageTest;
          globalThis.check = (ok, label) => {
            if (!ok) throw Error(label);
          };
          globalThis.rejected = async (action) => {
            let failed = false;
            try {
              await action;
            } catch {
              failed = true;
            }
            check(failed, "expected_rejection");
          };
          globalThis.uuid = (n) => "bd000000-0000-4000-8000-" + String(n).padStart(12, "0");
          globalThis.scope = JSON.stringify(["publication-user", "publication-org"]);
          globalThis.binding = (n, source = 10) => ({
            publicationId: uuid(n),
            sourceJournalId: uuid(source),
            sourceRootSha256: "a".repeat(64),
            mailboxId: "mailbox",
            mappingReviewId: uuid(20),
            mappingRootSha256: "b".repeat(64),
            verifiedIndexRevision: 42,
            predecessorPublicationId: null,
          });
          globalThis.reference = (n, source = 10) =>
            T.encodeSourceMappingPublicationIntent(scope, binding(n, source));
          globalThis.receipt = (ref, current = true) => {
            const saved = T.decodeSourceMappingPublicationIntent(ref, scope);
            return {
              ...saved,
              state: "active",
              current,
              currentPublicationId: current ? saved.publicationId : uuid(999),
            };
          };
          IDBObjectStore.prototype.getAll = () => {
            throw Error("unbounded_getAll");
          };
          IDBObjectStore.prototype.getAllKeys = () => {
            throw Error("unbounded_getAllKeys");
          };
        });
      }
      await install(a);
      await install(b);
      assert.deepEqual(
        await a.evaluate(async () => {
          const source = { kind: "source-v2", rootSha256: "c".repeat(64) },
            selector = { kind: "source-folder-group", originFolder: "inbox", folder: "inbox" };
          async function* records() {
            yield {
              ordinal: 0,
              selector,
              selectorSha256: T.importMappingSelectorHash(source, selector),
              witness: null,
            };
          }
          const chunks = [];
          for await (const packet of T.packImportMappingPages({
            source,
            stream: "catalog",
            records: records(),
          }))
            chunks.push(packet.bytes);
          const summary = T.createImportMappingStreamSummary("catalog");
          for (const packet of chunks) summary.accept(packet);
          const empty = T.createImportMappingStreamSummary("rules").finish(),
            root = {
              format: "senlo-import-mapping-v1",
              encoding: "typed-tree-v1",
              source,
              precedence: "first-match-per-field-v1",
              policy: "mail-import-projection-v1",
              catalog: summary.finish(),
              rules: empty,
            },
            rootBytes = T.encodeImportMappingRoot(root),
            saved = T.encodeImportMappingRecovery(scope, uuid(1), root),
            pending = T.encodeImportMappingPending(scope, {
              nextReference: T.encodeImportMappingRecovery(scope, uuid(3), root),
              expectedReference: saved,
            });
          const old = await new Promise((resolve, reject) => {
            const request = indexedDB.open(T.BROWSER_IMPORT_MAPPING_DATABASE, 2);
            request.onupgradeneeded = () => {
              const db = request.result;
              db.createObjectStore("drafts", { keyPath: ["scope", "id"] });
              db.createObjectStore("pages", { keyPath: ["scope", "id", "stream", "index"] });
              db.createObjectStore("references", { keyPath: "scope" });
              db.createObjectStore("retired", { keyPath: ["scope", "id"] });
              db.createObjectStore("pending", { keyPath: "scope" });
            };
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error);
          });
          await new Promise((resolve, reject) => {
            const tx = old.transaction(
              ["drafts", "pages", "references", "retired", "pending"],
              "readwrite",
            );
            tx.objectStore("drafts").add({
              scope,
              id: uuid(1),
              source,
              revision: chunks.length,
              bytes: root.catalog.bytes,
              rootBytes,
            });
            for (const [index, bytes] of chunks.entries())
              tx.objectStore("pages").add({ scope, id: uuid(1), stream: "catalog", index, bytes });
            tx.objectStore("references").add({ scope, value: saved });
            tx.objectStore("pending").add({ scope, value: pending });
            tx.objectStore("retired").add({ scope, id: uuid(2) });
            tx.oncomplete = resolve;
            tx.onabort = () => reject(tx.error);
          });
          let upgraded = false;
          old.onversionchange = (event) => {
            upgraded = event.oldVersion === 2 && event.newVersion === 4;
            old.close();
          };
          globalThis.storage = await T.createBrowserImportMappingDraftStorage();
          check(upgraded, "v2_upgrade_observed");
          check((await storage.readReference(scope)) === saved, "draft_reference_preserved");
          check((await storage.readPending(scope)) === pending, "pending_exact_preserved");
          const header = await storage.readHeader(scope, uuid(1));
          check(
            header.revision === chunks.length &&
              header.rootBytes.every((byte, index) => byte === rootBytes[index]),
            "draft_header_preserved",
          );
          let pages = 0;
          for await (const bytes of storage.pages(scope, uuid(1), "catalog")) {
            check(
              bytes.every((byte, index) => byte === chunks[pages][index]),
              "page_exact",
            );
            pages++;
          }
          await rejected(storage.begin(scope, uuid(2), source));
          check(
            (await storage.publications.readReference(scope, uuid(10))) === null,
            "publication_empty",
          );
          check(
            (await storage.publications.readHistory(scope, uuid(100))) === null,
            "history_empty",
          );
          globalThis.oldEvidence = { saved, pending, rootBytes: Array.from(rootBytes) };
          return { upgrade: true, pages, pending: true, retired: true };
        }),
        { upgrade: true, pages: 1, pending: true, retired: true },
      );
      await b.evaluate(async () => {
        globalThis.storage = await T.createBrowserImportMappingDraftStorage();
      });
      const raced = await Promise.all([
        a.evaluate(() =>
          storage.publications.compareExchangeReference(scope, uuid(10), null, reference(100)),
        ),
        b.evaluate(() =>
          storage.publications.compareExchangeReference(scope, uuid(10), null, reference(101)),
        ),
      ]);
      assert.equal(raced.filter(Boolean).length, 1);
      const winner = raced[0] ? 100 : 101,
        loser = raced[0] ? 101 : 100;
      await a.evaluate(
        async ({ winner, loser }) => {
          const publications = storage.publications,
            ref = reference(winner);
          check((await publications.readReference(scope, uuid(10))) === ref, "race_pointer_exact");
          check(
            (await publications.readHistory(scope, uuid(winner))).reference === ref,
            "race_history_exact",
          );
          check((await publications.readHistory(scope, uuid(loser))) === null, "loser_no_history");
          check(
            await publications.compareExchangeReference(scope, uuid(10), ref, ref),
            "identical_replay",
          );
          check(
            !(await publications.compareExchangeReference(scope, uuid(10), ref, reference(102))),
            "unresolved_not_replaced",
          );
          check(
            !(await publications.compareExchangeReference(
              scope,
              uuid(11),
              null,
              reference(winner, 11),
            )),
            "UUID_history_binding_immutable",
          );
          check(
            (await publications.readReference(scope, uuid(11))) === null,
            "cross_source_no_pointer",
          );
          await rejected(
            publications.readReference(
              JSON.stringify(["foreign-user", "publication-org"]) + " ",
              uuid(10),
            ),
          );
          check(
            (await publications.readReference(
              JSON.stringify(["foreign-user", "publication-org"]),
              uuid(10),
            )) === null,
            "scope_isolation",
          );
          check(
            !(await publications.recordAdmission(scope, reference(900), receipt(reference(900)))),
            "missing_history_not_created",
          );
          await rejected(
            publications.recordAdmission(scope, ref, {
              ...receipt(ref),
              mappingRootSha256: "f".repeat(64),
            }),
          );
          check(
            !(await publications.readHistory(scope, uuid(winner))).admitted,
            "mismatch_not_marked",
          );
          check(
            await publications.recordAdmission(scope, ref, receipt(ref, false)),
            "historical_receipt_admitted",
          );
          const replacement = T.encodeSourceMappingPublicationIntent(scope, {
            ...binding(102),
            predecessorPublicationId: uuid(888),
          });
          check(
            await publications.compareExchangeReference(scope, uuid(10), ref, replacement),
            "external_predecessor_allowed",
          );
          check(
            await publications.recordAdmission(scope, ref, receipt(ref, false)),
            "old_admission_stays_monotonic",
          );
          check(
            (await publications.readReference(scope, uuid(10))) === replacement,
            "historical_mark_never_moves_pointer",
          );
          check(
            (await publications.readHistory(scope, uuid(winner))).admitted,
            "history_marker_retained",
          );
          globalThis.replacement = replacement;
        },
        { winner, loser },
      );
      assert.equal(
        await a.evaluate(async () => {
          const publications = storage.publications,
            ref = reference(103, 12),
            add = IDBObjectStore.prototype.add;
          IDBObjectStore.prototype.add = function (value, ...args) {
            if (this.name === "publication-history")
              throw new DOMException("Synthetic quota", "QuotaExceededError");
            return add.call(this, value, ...args);
          };
          try {
            await rejected(publications.compareExchangeReference(scope, uuid(12), null, ref));
          } finally {
            IDBObjectStore.prototype.add = add;
          }
          check((await publications.readReference(scope, uuid(12))) === null, "quota_no_pointer");
          check((await publications.readHistory(scope, uuid(103))) === null, "quota_no_history");
          const put = IDBObjectStore.prototype.put;
          IDBObjectStore.prototype.put = function (value, ...args) {
            if (this.name === "publication-current")
              throw new DOMException("Synthetic pointer fault", "UnknownError");
            return put.call(this, value, ...args);
          };
          try {
            await rejected(publications.compareExchangeReference(scope, uuid(12), null, ref));
          } finally {
            IDBObjectStore.prototype.put = put;
          }
          check(
            (await publications.readReference(scope, uuid(12))) === null,
            "aborted_pointer_missing",
          );
          check(
            (await publications.readHistory(scope, uuid(103))) === null,
            "history_rolled_back_with_pointer",
          );
          check(
            await publications.compareExchangeReference(scope, uuid(12), null, ref),
            "lost_reply_commit",
          );
          let lost = false;
          try {
            await publications.recordAdmission(scope, ref, receipt(ref));
            throw Error("Synthetic caller reply loss after committed IDB transaction");
          } catch {
            lost = true;
          }
          check(lost, "lost_reply_observed");
          await storage.close();
          globalThis.storage = await T.createBrowserImportMappingDraftStorage();
          check(
            (await storage.publications.readReference(scope, uuid(12))) === ref,
            "reopen_same_pointer",
          );
          check(
            (await storage.publications.readHistory(scope, uuid(103))).admitted,
            "reopen_monotonic_marker",
          );
          check(
            (await storage.readReference(scope)) === oldEvidence.saved,
            "reopen_draft_preserved",
          );
          check(
            (await storage.readPending(scope)) === oldEvidence.pending,
            "reopen_pending_preserved",
          );
          return true;
        }),
        true,
      );
      await b.evaluate(async () => {
        await storage.close();
        globalThis.storage = await T.createBrowserImportMappingDraftStorage();
      });
      assert.deepEqual(
        await a.evaluate(async () => {
          const publications = storage.publications;
          for (let n = 0; n < 23; n++)
            check(
              await publications.compareExchangeReference(
                scope,
                uuid(1000 + n),
                null,
                reference(2000 + n, 1000 + n),
              ),
              "paged_insert",
            );
          const seen = [],
            sources = [];
          let after = null,
            pages = 0;
          do {
            const page = await publications.pageReferences(scope, after, 20);
            check(page.references.length <= 20, "page_bound");
            for (const ref of page.references) {
              const binding = T.decodeSourceMappingPublicationIntent(ref, scope);
              seen.push(ref);
              sources.push(binding.sourceJournalId);
              check(
                (await publications.readHistory(scope, binding.publicationId)).reference === ref,
                "paged_history_proven",
              );
            }
            after = page.nextCursor;
            pages++;
          } while (after !== null);
          check(seen.length === 25 && new Set(seen).size === 25, "complete_paged_unique");
          check(
            sources.every((source, index) => index === 0 || sources[index - 1] < source),
            "source_UUID_order",
          );
          return { references: seen.length, pages };
        }),
        { references: 25, pages: 2 },
      );
      const capturedExpected = await a.evaluate(() =>
        storage.publications.readReference(scope, uuid(10)),
      );
      await a.evaluate(async (old) => {
        check(
          await storage.publications.recordAdmission(scope, old, receipt(old)),
          "admitted_race_precondition",
        );
      }, capturedExpected);
      const admittedRace = await Promise.all([
        a.evaluate(
          (old) =>
            storage.publications.compareExchangeReference(scope, uuid(10), old, reference(105)),
          capturedExpected,
        ),
        b.evaluate(
          (old) =>
            storage.publications.compareExchangeReference(scope, uuid(10), old, reference(106)),
          capturedExpected,
        ),
      ]);
      assert.equal(admittedRace.filter(Boolean).length, 1);
      await checkBrowserAbandonment(a, b, browser, install);
      await a.evaluate(async () => {
        const ref = await storage.publications.readReference(scope, uuid(10));
        globalThis.finalReference = ref;
        await storage.close();
        await rejected(storage.publications.readReference(scope, uuid(10)));
      });
      await a.reload();
      await a.evaluate(async () => {
        const T = PublicationStorageTest,
          scope = JSON.stringify(["publication-user", "publication-org"]),
          source = "bd000000-0000-4000-8000-000000000010",
          store = await T.createBrowserImportMappingDraftStorage();
        try {
          const ref = await store.publications.readReference(scope, source);
          if (!ref) throw Error("reload_identity_missing");
          const binding = T.decodeSourceMappingPublicationIntent(ref, scope),
            history = await store.publications.readHistory(scope, binding.publicationId);
          if (history.reference !== ref) throw Error("reload_history_mismatch");
        } finally {
          await store.close();
        }
      });
      await b.evaluate(() => storage.close());
      await context.close();
    } finally {
      await browser?.close();
      await new Promise((resolve) => server.close(resolve));
    }
  },
);

async function checkBrowserAbandonment(a, b, browser, install) {
  assert.deepEqual(
    await a.evaluate(async () => {
      const store = storage.publications,
        one = reference(300, 30),
        two = reference(302, 30),
        fence = (ref) => ({
          outcome: "fenced",
          binding: T.decodeSourceMappingPublicationIntent(ref, scope),
        });
      check(
        !(await store.retireAbandonedReference(scope, uuid(30), one, fence(one))),
        "absent_history_not_created",
      );
      check(
        await store.compareExchangeReference(scope, uuid(30), null, one),
        "retirement_pending_saved",
      );
      await rejected(
        store.retireAbandonedReference(scope, uuid(30), one, {
          outcome: "fenced",
          binding: { ...binding(300, 30), mappingRootSha256: "f".repeat(64) },
        }),
      );
      await rejected(
        store.retireAbandonedReference(scope, uuid(30), one, {
          outcome: "missing",
          binding: binding(300, 30),
        }),
      );
      check(
        !(await store.readHistory(scope, uuid(300))).abandoned,
        "invalid_fence_never_marks_history",
      );
      const remove = IDBObjectStore.prototype.delete;
      IDBObjectStore.prototype.delete = function (...args) {
        if (this.name === "publication-current")
          throw new DOMException("Synthetic retirement fault", "UnknownError");
        return remove.apply(this, args);
      };
      try {
        await rejected(store.retireAbandonedReference(scope, uuid(30), one, fence(one)));
      } finally {
        IDBObjectStore.prototype.delete = remove;
      }
      check((await store.readReference(scope, uuid(30))) === one, "retirement_pointer_rollback");
      check(!(await store.readHistory(scope, uuid(300))).abandoned, "retirement_history_rollback");
      check(
        await store.retireAbandonedReference(scope, uuid(30), one, fence(one)),
        "positive_fence_atomic_retirement",
      );
      check(
        (await store.readReference(scope, uuid(30))) === null,
        "retirement_exact_pointer_removed",
      );
      const history = await store.readHistory(scope, uuid(300));
      check(
        history.reference === one && !history.admitted && history.abandoned,
        "retirement_history_forever",
      );
      check(
        await store.retireAbandonedReference(scope, uuid(30), one, fence(one)),
        "retirement_idempotent_null",
      );
      check(
        !(await store.compareExchangeReference(scope, uuid(30), null, one)),
        "fenced_UUID_never_reinstalled",
      );
      check(!(await store.recordAdmission(scope, one, receipt(one))), "fenced_never_admitted");
      check(
        await store.compareExchangeReference(scope, uuid(30), null, two),
        "replacement_new_identity",
      );
      check(
        !(await store.retireAbandonedReference(scope, uuid(30), one, fence(one))),
        "late_retirement_preserves_peer",
      );
      check((await store.readReference(scope, uuid(30))) === two, "peer_pointer_preserved");
      const admitted = reference(303, 31);
      await store.compareExchangeReference(scope, uuid(31), null, admitted);
      await store.recordAdmission(scope, admitted, receipt(admitted));
      check(
        !(await store.retireAbandonedReference(scope, uuid(31), admitted, fence(admitted))),
        "admitted_never_abandoned",
      );
      const uncertain = reference(304, 32);
      await store.compareExchangeReference(scope, uuid(32), null, uncertain);
      let lost = false;
      try {
        await store.retireAbandonedReference(scope, uuid(32), uncertain, fence(uncertain));
        throw Error("Synthetic lost retirement receipt");
      } catch {
        lost = true;
      }
      check(lost, "unknown_retirement_observed");
      await storage.close();
      globalThis.storage = await T.createBrowserImportMappingDraftStorage();
      check(
        (await storage.publications.readReference(scope, uuid(32))) === null,
        "unknown_retirement_reopen_pointer",
      );
      check(
        (await storage.publications.readHistory(scope, uuid(304))).abandoned,
        "unknown_retirement_reopen_fence",
      );
      check(
        await storage.publications.retireAbandonedReference(
          scope,
          uuid(32),
          uncertain,
          fence(uncertain),
        ),
        "unknown_retirement_same_ID_recovery",
      );
      return { atomic: true, rollback: true, peer: true, unknown: true };
    }),
    { atomic: true, rollback: true, peer: true, unknown: true },
  );
  const raceReference = await a.evaluate(async () => {
    const ref = reference(400, 40);
    check(
      await storage.publications.compareExchangeReference(scope, uuid(40), null, ref),
      "outcome_race_pending",
    );
    return ref;
  });
  const outcomeRace = await Promise.all([
    a.evaluate(
      (ref) => storage.publications.recordAdmission(scope, ref, receipt(ref)),
      raceReference,
    ),
    b.evaluate(
      (ref) =>
        storage.publications.retireAbandonedReference(scope, uuid(40), ref, {
          outcome: "fenced",
          binding: T.decodeSourceMappingPublicationIntent(ref, scope),
        }),
      raceReference,
    ),
  ]);
  assert.equal(outcomeRace.filter(Boolean).length, 1);
  await a.evaluate(async () => {
    const history = await storage.publications.readHistory(scope, uuid(400));
    check(history.admitted !== history.abandoned, "outcomes_mutually_exclusive");
  });
  const context = await browser.newContext(),
    page = await context.newPage();
  await install(page);
  assert.deepEqual(
    await page.evaluate(async () => {
      const old = await new Promise((resolve, reject) => {
        const request = indexedDB.open(T.BROWSER_IMPORT_MAPPING_DATABASE, 3);
        request.onupgradeneeded = () => {
          const db = request.result;
          for (const [name, keyPath] of [
            ["drafts", ["scope", "id"]],
            ["pages", ["scope", "id", "stream", "index"]],
            ["references", "scope"],
            ["retired", ["scope", "id"]],
            ["pending", "scope"],
            ["publication-current", ["scope", "sourceJournalId"]],
            ["publication-history", ["scope", "publicationId"]],
          ])
            db.createObjectStore(name, { keyPath });
        };
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      const one = reference(500, 50),
        two = reference(501, 51);
      await new Promise((resolve, reject) => {
        const tx = old.transaction(
          ["publication-current", "publication-history", "pending"],
          "readwrite",
        );
        for (const [pub, source, ref, admitted] of [
          [500, 50, one, true],
          [501, 51, two, false],
        ]) {
          tx.objectStore("publication-history").add({
            scope,
            publicationId: uuid(pub),
            reference: ref,
            admitted,
          });
          tx.objectStore("publication-current").add({
            scope,
            sourceJournalId: uuid(source),
            reference: ref,
          });
        }
        tx.objectStore("pending").add({ scope, value: "unchanged legacy pending bytes" });
        tx.oncomplete = resolve;
        tx.onabort = () => reject(tx.error);
      });
      let upgraded = false;
      old.onversionchange = (event) => {
        upgraded = event.oldVersion === 3 && event.newVersion === 4;
        old.close();
      };
      const next = await T.createBrowserImportMappingDraftStorage();
      try {
        check(upgraded, "version_three_upgrade_observed");
        for (const [pub, ref, admitted] of [
          [500, one, true],
          [501, two, false],
        ]) {
          const history = await next.publications.readHistory(scope, uuid(pub));
          check(
            history.reference === ref && history.admitted === admitted && !history.abandoned,
            "legacy_history_normalized_only_on_read",
          );
        }
        const raw = await new Promise((resolve, reject) => {
          const request = indexedDB.open(T.BROWSER_IMPORT_MAPPING_DATABASE);
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });
        try {
          const row = await new Promise((resolve, reject) => {
            const request = raw
              .transaction("publication-history")
              .objectStore("publication-history")
              .get([scope, uuid(501)]);
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error);
          });
          check(!Object.hasOwn(row, "abandoned"), "upgrade_did_not_rewrite_history");
          const pending = await new Promise((resolve, reject) => {
            const request = raw.transaction("pending").objectStore("pending").get(scope);
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error);
          });
          check(pending.value === "unchanged legacy pending bytes", "legacy_pending_unchanged");
        } finally {
          raw.close();
        }
        let fencedOld = false;
        try {
          old.transaction("publication-history", "readwrite");
        } catch {
          fencedOld = true;
        }
        check(fencedOld, "old_connection_closed_before_new_writes");
        check(
          await next.publications.retireAbandonedReference(scope, uuid(51), two, {
            outcome: "fenced",
            binding: binding(501, 51),
          }),
          "upgraded_pending_retired",
        );
        await rejected(
          new Promise((resolve, reject) => {
            const request = indexedDB.open(T.BROWSER_IMPORT_MAPPING_DATABASE, 3);
            request.onsuccess = () => {
              request.result.close();
              resolve();
            };
            request.onerror = () => reject(request.error);
          }),
        );
        return { version3: true, noRewrite: true, oldFenced: true };
      } finally {
        await next.close();
      }
    }),
    { version3: true, noRewrite: true, oldFenced: true },
  );
  await context.close();
}
