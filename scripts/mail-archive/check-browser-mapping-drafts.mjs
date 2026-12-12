/** Real Chromium IndexedDB, two page contexts.
 * Run separately: node --test scripts/mail-archive/check-browser-mapping-drafts.mjs
 * Uses only an owned local static harness. No Worker, source API or provider. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { createServer } from "node:http";
import { once } from "node:events";
import { buildBrowserHarness } from "../build-browser-harness.mjs";
import { chromium } from "@playwright/test";

test(
  "durable browser mapping drafts preserve atomic identities across tabs, reload and faults",
  { timeout: 60000 },
  async (t) => {
    const built = await buildBrowserHarness({
      contents:
        'export * from "./src/web/lib/import-mapping-draft.ts";' +
        'export * from "./src/core/import-mapping-draft.ts";' +
        'export * from "./src/core/import-mapping-pending.ts";' +
        'export * from "./src/core/import-mapping-manifest.ts";' +
        'export {encodeArchiveMetadata,decodeArchiveMetadata,utf16Bytes} from "./src/core/archive-metadata.ts"; export {archiveSha256} from "./src/core/archive-hash.ts";' +
        'export {createBrowserArchiveStore} from "./src/web/archive-store.ts";',
      sourcefile: "mapping-draft-browser-check.ts",
      globalName: "MappingDraftTest",
    });
    const server = createServer((request, response) => {
      response.writeHead(200, {
        "Content-Type": request.url === "/adapter.js" ? "text/javascript" : "text/html",
        "Content-Security-Policy": "default-src 'self'; script-src 'self'",
      });
      response.end(
        request.url === "/adapter.js"
          ? built
          : '<!doctype html><title>Private durable mapping test</title><script src="/adapter.js"></script>',
      );
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const origin = "http://127.0.0.1:" + address.port;
    let browser;
    async function install(page) {
      await page.goto(origin);
      await page.evaluate(async () => {
        const T = globalThis.MappingDraftTest;
        IDBObjectStore.prototype.getAll = () => {
          throw Error("unbounded_getAll");
        };
        IDBObjectStore.prototype.getAllKeys = () => {
          throw Error("unbounded_getAllKeys");
        };
        globalThis.assert = (ok, label) => {
          if (!ok) throw Error(label);
        };
        globalThis.refused = async (action, code) => {
          let error;
          try {
            await action;
          } catch (caught) {
            error = caught;
          }
          assert(error && (!code || error.code === code), "expected_refusal_" + (code ?? "any"));
        };
        globalThis.scope = JSON.stringify(["synthetic-user", "synthetic-org"]);
        globalThis.ids = Array.from(
          { length: 12 },
          (_, i) => "bc000000-0000-4000-8000-" + String(i + 1).padStart(12, "0"),
        );
        globalThis.collect = async (stream) => {
          const rows = [];
          for await (const row of stream) rows.push(row);
          return rows;
        };
        globalThis.options = () => ({
          async createCatalogIndex() {
            const db = await T.createBrowserArchiveStore();
            return {
              insert: (row) =>
                db.insert("catalog/" + row.selectorSha256, T.encodeArchiveMetadata(row, 1048576)),
              async get(key) {
                const bytes = await db.get("catalog/" + key);
                return bytes ? T.decodeArchiveMetadata(bytes, 1048576) : null;
              },
              dispose: () => db.dispose(),
            };
          },
        });
        globalThis.fixture = async () => {
          const source = { kind: "source-v2", rootSha256: "a".repeat(64) };
          const selector = {
            kind: "source-folder-group",
            originFolder: "inbox",
            folder: "archive",
          };
          const record = {
            ordinal: 0,
            selector,
            selectorSha256: T.importMappingSelectorHash(source, selector),
            witness: null,
          };
          async function* catalogRecords() {
            yield record;
          }
          async function* ruleRecords() {
            for (let ordinal = 0; ordinal < 130; ordinal++)
              yield {
                ordinal,
                selector,
                when: { originFolder: "inbox", folder: "archive" },
                action: { unread: ordinal % 2 ? "preserve" : "unread" },
              };
          }
          const catalog = await collect(
            T.packImportMappingPages({ source, stream: "catalog", records: catalogRecords() }),
          );
          const rules = await collect(
            T.packImportMappingPages({ source, stream: "rules", records: ruleRecords() }),
          );
          const summary = (stream, pages) => {
            const state = T.createImportMappingStreamSummary(stream);
            for (const page of pages) state.accept(page.bytes);
            return state.finish();
          };
          return {
            source,
            catalog: catalog.map((row) => row.bytes),
            rules: rules.map((row) => row.bytes),
            root: {
              format: "senlo-import-mapping-v1",
              encoding: "typed-tree-v1",
              source,
              precedence: "first-match-per-field-v1",
              policy: "mail-import-projection-v1",
              catalog: summary("catalog", catalog),
              rules: summary("rules", rules),
            },
          };
        };
        globalThis.stream = async function* (rows) {
          for (const row of rows) yield row;
        };
        globalThis.save = async (storage, id, expectedReference = null) => {
          const f = await fixture();
          return T.saveImportMappingDraft(
            storage,
            {
              scope,
              draftId: id,
              root: f.root,
              expectedReference,
              catalog: stream(f.catalog),
              rules: stream(f.rules),
            },
            options(),
          );
        };
        globalThis.stage = async (storage, id) => {
          const f = await fixture();
          await storage.begin(scope, id, f.source);
          for (const kind of ["catalog", "rules"])
            for (const [index, bytes] of f[kind].entries())
              await storage.insertPage(scope, id, kind, index, bytes);
          const header = await storage.readHeader(scope, id);
          assert(
            !(await storage.seal(
              scope,
              id,
              header.revision - 1,
              T.encodeImportMappingRoot(f.root),
            )),
            "stale_seal_refused",
          );
          assert(
            await storage.seal(scope, id, header.revision, T.encodeImportMappingRoot(f.root)),
            "stage_seal",
          );
          return T.encodeImportMappingRecovery(scope, id, f.root);
        };
        globalThis.storage = await T.createBrowserImportMappingDraftStorage();
      });
    }
    try {
      browser = await chromium.launch({ headless: true });
      const context = await browser.newContext(),
        a = await context.newPage(),
        b = await context.newPage();
      await install(a);
      await install(b);
      const original = await a.evaluate(async () => {
        const T = MappingDraftTest,
          saved = await save(storage, ids[0]);
        const header = await storage.readHeader(scope, ids[0]);
        assert(header.revision === 4, "four_committed_pages");
        const owned = (await fixture()).catalog[0].slice(),
          expectedBytes = owned.slice();
        await storage.begin(scope, ids[7], header.source);
        const pendingWrite = storage.insertPage(scope, ids[7], "catalog", 0, owned);
        owned.fill(0);
        await pendingWrite;
        assert(
          (await collect(storage.pages(scope, ids[7], "catalog")))[0].every(
            (byte, i) => byte === expectedBytes[i],
          ),
          "owned_write",
        );
        const replay = (await fixture()).catalog[0];
        await storage.insertPage(scope, ids[0], "catalog", 0, replay);
        assert((await storage.readHeader(scope, ids[0])).revision === 4, "replay_no_revision");
        const bytes = await collect(storage.pages(scope, ids[0], "rules"));
        assert(
          bytes.length === 3 && bytes.every((row) => row.length <= 1048576),
          "bounded_complete_pages",
        );
        bytes[0].fill(0);
        assert(
          (await collect(storage.pages(scope, ids[0], "rules")))[0].some((v) => v !== 0),
          "owned_read",
        );
        const changed = T.decodeImportMappingPage((await fixture()).rules[0]);
        changed.records[0].action.unread = "read";
        await refused(
          storage.insertPage(scope, ids[0], "rules", 0, T.encodeImportMappingPage(changed)),
          "conflict",
        );
        await refused(
          storage.begin(scope, ids[0], { ...header.source, rootSha256: "b".repeat(64) }),
          "conflict",
        );
        assert((await storage.readHeader("foreign", ids[0])) === null, "foreign_header");
        await refused(storage.compareExchangeReference("foreign", null, saved.reference));
        return saved;
      });
      await a.evaluate(async () => {
        await storage.close();
      });
      await install(a);
      assert.deepEqual(
        await a.evaluate(async () =>
          MappingDraftTest.readImportMappingDraft(storage, scope, options()),
        ),
        original,
      );
      await a.evaluate(async () => storage.begin(scope, ids[8], (await fixture()).source));
      const pageRace = await Promise.all(
        [a, b].map((page, index) =>
          page.evaluate(async (mark) => {
            const T = MappingDraftTest,
              input = T.decodeImportMappingPage((await fixture()).rules[0]);
            input.records[0].action.unread = mark === 0 ? "read" : "preserve";
            try {
              await storage.insertPage(scope, ids[8], "rules", 0, T.encodeImportMappingPage(input));
              return "stored";
            } catch (error) {
              assert(error.code === "conflict", "page_race_conflict");
              return "conflict";
            }
          }, index),
        ),
      );
      assert.deepEqual([...pageRace].sort(), ["conflict", "stored"]);
      assert.equal(
        await a.evaluate(async () => (await storage.readHeader(scope, ids[8])).revision),
        1,
      );
      const peerRefs = await Promise.all([
        a.evaluate(async () => stage(storage, ids[1])),
        b.evaluate(async () => stage(storage, ids[2])),
      ]);
      const winners = await Promise.all([
        a.evaluate(
          async ({ expected, next }) => storage.compareExchangeReference(scope, expected, next),
          { expected: original.reference, next: peerRefs[0] },
        ),
        b.evaluate(
          async ({ expected, next }) => storage.compareExchangeReference(scope, expected, next),
          { expected: original.reference, next: peerRefs[1] },
        ),
      ]);
      assert.equal(winners.filter(Boolean).length, 1);
      const winner = peerRefs[winners[0] ? 0 : 1];
      const retirement = await a.evaluate(
        async ({ original, winner }) => {
          const T = MappingDraftTest;
          assert((await storage.readReference(scope)) === winner, "cross_tab_winner");
          assert(
            !(await T.retireImportMappingDraft(storage, scope, original.reference)),
            "old_cannot_retire_peer",
          );
          assert((await storage.readHeader(scope, ids[0])) !== null, "old_draft_preserved");
          const selected = T.decodeImportMappingRecovery(winner, scope);
          const actualRetire = storage.retire.bind(storage);
          storage.retire = async (...args) => {
            await actualRetire(...args);
            throw Error("lost_retire_receipt");
          };
          await refused(T.retireImportMappingDraft(storage, scope, winner));
          storage.retire = actualRetire;
          assert(await T.retireImportMappingDraft(storage, scope, winner), "retire_replay");
          await refused(storage.begin(scope, selected.draftId, selected.root.source), "conflict");
          assert(
            (await collect(storage.pages(scope, ids[0], "rules"))).length === 3,
            "peer_pages_not_deleted",
          );
          const absent = T.encodeImportMappingRecovery(scope, ids[3], (await fixture()).root);
          assert(await T.retireImportMappingDraft(storage, scope, absent), "absent_discard");
          await refused(save(storage, ids[3]), "conflict");
          return true;
        },
        { original, winner },
      );
      assert.equal(retirement, true);
      await a.evaluate(async () => {
        const T = MappingDraftTest,
          exchange = storage.compareExchangeReference.bind(storage);
        storage.compareExchangeReference = async (...args) => {
          await exchange(...args);
          throw Error("lost_local_receipt");
        };
        await refused(save(storage, ids[4]));
        storage.compareExchangeReference = exchange;
        assert(
          (await T.readImportMappingDraft(storage, scope, options())).draftId === ids[4],
          "lost_receipt_same_id",
        );
        await storage.close();
        await refused(storage.readReference(scope), "closed");
      });
      await install(a);
      assert.equal(
        await a.evaluate(
          async () =>
            (await MappingDraftTest.readImportMappingDraft(storage, scope, options())).draftId,
        ),
        "bc000000-0000-4000-8000-000000000005",
      );
      const rollback = await a.evaluate(async () => {
        const f = await fixture();
        await storage.begin(scope, ids[5], f.source);
        const put = IDBObjectStore.prototype.put;
        IDBObjectStore.prototype.put = function (value, ...args) {
          const request = put.call(this, value, ...args);
          if (this.name === "drafts" && value.id === ids[5])
            queueMicrotask(() => this.transaction.abort());
          return request;
        };
        try {
          await refused(storage.insertPage(scope, ids[5], "catalog", 0, f.catalog[0]), "io");
        } finally {
          IDBObjectStore.prototype.put = put;
        }
        assert((await storage.readHeader(scope, ids[5])).revision === 0, "abort_revision_rollback");
        assert(
          (await collect(storage.pages(scope, ids[5], "catalog"))).length === 0,
          "abort_page_rollback",
        );
        return true;
      });
      assert.equal(rollback, true);
      await a.evaluate(async () => {
        const T = MappingDraftTest,
          controller = new AbortController();
        const cancelled = await T.createBrowserImportMappingDraftStorage({
          signal: controller.signal,
        });
        const f = await fixture();
        await cancelled.begin(scope, ids[9], f.source);
        const writing = cancelled.insertPage(scope, ids[9], "catalog", 0, f.catalog[0]);
        controller.abort();
        await refused(writing, "closed");
        await cancelled.close();
        await refused(cancelled.readReference(scope), "closed");
        assert((await storage.readHeader(scope, ids[9])).revision === 0, "pending_cancel_rollback");
        assert(
          (await collect(storage.pages(scope, ids[9], "catalog"))).length === 0,
          "pending_cancel_no_page",
        );
        assert(
          (await T.readImportMappingDraft(storage, scope, options())).draftId === ids[4],
          "cancel_does_not_delete",
        );
        const open = IDBFactory.prototype.open;
        IDBFactory.prototype.open = function (...args) {
          if (args[0] === T.BROWSER_IMPORT_MAPPING_DATABASE)
            throw new DOMException("Denied", "SecurityError");
          return open.apply(this, args);
        };
        try {
          await refused(T.createBrowserImportMappingDraftStorage(), "io");
        } finally {
          IDBFactory.prototype.open = open;
        }
        const retainedReference = await storage.readReference(scope);
        const raw = await new Promise((resolve, reject) => {
          const request = indexedDB.open(T.BROWSER_IMPORT_MAPPING_DATABASE);
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(Error("corruption_open"));
        });
        try {
          await new Promise((resolve, reject) => {
            const transaction = raw.transaction("pages", "readwrite");
            transaction.objectStore("pages").delete([scope, ids[4], "rules", 1]);
            transaction.oncomplete = resolve;
            transaction.onabort = () => reject(Error("corruption_delete"));
          });
        } finally {
          raw.close();
        }
        await refused(T.readImportMappingDraft(storage, scope, options()));
        assert(
          (await storage.readReference(scope)) === retainedReference,
          "missing_page_keeps_reference",
        );
        await storage.close();
      });
      await b.evaluate(async () => storage.close());
      await context.close();

      const pendingContext = await browser.newContext(),
        pendingPage = await pendingContext.newPage();
      await install(pendingPage);
      const heldPending = await pendingPage.evaluate(async () => {
        const T = MappingDraftTest,
          a = await save(storage, ids[0]),
          f = await fixture();
        const next = T.encodeImportMappingRecovery(scope, ids[1], f.root);
        const raw = T.encodeImportMappingPending(scope, {
          nextReference: next,
          expectedReference: a.reference,
        });
        assert(
          await storage.compareExchangePending(scope, null, raw),
          "pending_reserved_before_begin",
        );
        const replacement = T.encodeImportMappingPending(scope, {
          nextReference: T.encodeImportMappingRecovery(scope, ids[2], f.root),
          expectedReference: a.reference,
        });
        assert(
          !(await storage.compareExchangePending(scope, raw, replacement)),
          "pending_no_replacement",
        );
        assert(await storage.compareExchangePending(scope, raw, raw), "pending_exact_replay");
        assert(!(await storage.clearPending(scope, raw)), "pending_unadopted_cannot_clear");
        await storage.begin(scope, ids[1], f.source);
        await storage.insertPage(scope, ids[1], "catalog", 0, f.catalog[0]);
        await storage.close();
        return { raw, reference: a.reference };
      });
      await install(pendingPage);
      assert.deepEqual(
        await pendingPage.evaluate(async ({ raw, reference }) => {
          const T = MappingDraftTest;
          assert((await storage.readPending(scope)) === raw, "pending_reload_exact");
          assert((await storage.readReference(scope)) === reference, "pending_keeps_old_reference");
          assert(await storage.abandonPending(scope, raw), "pending_partial_abandon");
          assert((await storage.readHeader(scope, ids[1])) === null, "pending_partial_removed");
          await refused(storage.begin(scope, ids[1], (await fixture()).source), "conflict");
          assert((await storage.readReference(scope)) === reference, "pending_abandon_preserves_A");
          const f = await fixture(),
            absent = T.encodeImportMappingPending(scope, {
              nextReference: T.encodeImportMappingRecovery(scope, ids[3], f.root),
              expectedReference: reference,
            });
          assert(
            await storage.compareExchangePending(scope, null, absent),
            "pending_absent_reserved",
          );
          const remove = IDBObjectStore.prototype.delete;
          IDBObjectStore.prototype.delete = function (...args) {
            const request = remove.apply(this, args);
            if (this.name === "pending") queueMicrotask(() => this.transaction.abort());
            return request;
          };
          try {
            await refused(storage.abandonPending(scope, absent), "io");
          } finally {
            IDBObjectStore.prototype.delete = remove;
          }
          assert((await storage.readPending(scope)) === absent, "pending_abandon_rollback");
          assert(
            (await storage.readReference(scope)) === reference,
            "pending_abort_preserves_reference",
          );
          assert(await storage.abandonPending(scope, absent), "pending_absent_abandon");
          await refused(storage.begin(scope, ids[3], f.source), "conflict");
          const adopted = T.encodeImportMappingPending(scope, {
            nextReference: T.encodeImportMappingRecovery(scope, ids[4], f.root),
            expectedReference: reference,
          });
          assert(
            await storage.compareExchangePending(scope, null, adopted),
            "pending_next_reserved",
          );
          const sealed = await stage(storage, ids[4]);
          assert(
            await storage.compareExchangeReference(scope, reference, sealed),
            "pending_next_adopted",
          );
          assert(!(await storage.abandonPending(scope, adopted)), "pending_adopted_cannot_abandon");
          const clear = storage.clearPending.bind(storage);
          storage.clearPending = async (...args) => {
            await clear(...args);
            throw Error("lost_clear_receipt");
          };
          await refused(storage.clearPending(scope, adopted));
          storage.clearPending = clear;
          assert(
            (await storage.readPending(scope)) === null,
            "pending_lost_clear_readonly_recovery",
          );
          assert(
            (await storage.readReference(scope)) === sealed,
            "pending_lost_clear_preserves_choices",
          );
          return {
            reloaded: true,
            partialFence: true,
            absentFence: true,
            atomicAbandon: true,
            sealedOnlyClear: true,
          };
        }, heldPending),
        {
          reloaded: true,
          partialFence: true,
          absentFence: true,
          atomicAbandon: true,
          sealedOnlyClear: true,
        },
      );
      const peerPending = await pendingContext.newPage();
      await install(peerPending);
      const alternatives = await pendingPage.evaluate(async () => {
        const T = MappingDraftTest,
          f = await fixture(),
          expectedReference = await storage.readReference(scope);
        return [5, 6].map((i) =>
          T.encodeImportMappingPending(scope, {
            nextReference: T.encodeImportMappingRecovery(scope, ids[i], f.root),
            expectedReference,
          }),
        );
      });
      const reservations = await Promise.all([
        pendingPage.evaluate(
          (raw) => storage.compareExchangePending(scope, null, raw),
          alternatives[0],
        ),
        peerPending.evaluate(
          (raw) => storage.compareExchangePending(scope, null, raw),
          alternatives[1],
        ),
      ]);
      assert.equal(reservations.filter(Boolean).length, 1);
      const pendingWinner = alternatives[reservations[0] ? 0 : 1];
      await peerPending.evaluate(async (raw) => {
        const old = await storage.readReference(scope),
          replacement = await stage(storage, ids[7]);
        assert(
          await storage.compareExchangeReference(scope, old, replacement),
          "pending_peer_reference_adopt",
        );
        assert(await storage.abandonPending(scope, raw), "pending_abandon_with_peer_reference");
        assert(
          (await storage.readReference(scope)) === replacement,
          "pending_preserves_peer_reference",
        );
      }, pendingWinner);
      const upgradeFixture = await pendingPage.evaluate(async () => {
        const f = await fixture();
        return {
          source: f.source,
          root: f.root,
          catalog: f.catalog.map((bytes) => Array.from(bytes)),
          rules: f.rules.map((bytes) => Array.from(bytes)),
        };
      });
      await pendingPage.evaluate(async () => storage.close());
      await peerPending.evaluate(async () => storage.close());
      await pendingContext.close();

      const upgradeContext = await browser.newContext(),
        upgradePage = await upgradeContext.newPage();
      await upgradePage.goto(origin);
      assert.deepEqual(
        await upgradePage.evaluate(async (fixture) => {
          const T = MappingDraftTest,
            scope = JSON.stringify(["upgrade-user", "upgrade-org"]),
            id = "bc100000-0000-4000-8000-000000000001",
            retiredId = "bc100000-0000-4000-8000-000000000002",
            f = {
              ...fixture,
              catalog: fixture.catalog.map((bytes) => Uint8Array.from(bytes)),
              rules: fixture.rules.map((bytes) => Uint8Array.from(bytes)),
            },
            rootBytes = T.encodeImportMappingRoot(f.root),
            reference = T.encodeImportMappingRecovery(scope, id, f.root),
            equal = (left, right) =>
              left.length === right.length && left.every((byte, index) => byte === right[index]);
          const check = (condition, label) => {
            if (!condition) throw Error(label);
          };
          check(f.catalog.length === 1 && f.rules.length === 3, "upgrade_fixture_four_pages");
          const old = await new Promise((resolve, reject) => {
            const request = indexedDB.open(T.BROWSER_IMPORT_MAPPING_DATABASE, 1);
            request.onupgradeneeded = () => {
              const db = request.result;
              db.createObjectStore("drafts", { keyPath: ["scope", "id"] });
              db.createObjectStore("pages", { keyPath: ["scope", "id", "stream", "index"] });
              db.createObjectStore("references", { keyPath: "scope" });
              db.createObjectStore("retired", { keyPath: ["scope", "id"] });
            };
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(Error("old_version_setup"));
          });
          await new Promise((resolve, reject) => {
            const tx = old.transaction(["drafts", "pages", "references", "retired"], "readwrite");
            tx.objectStore("retired").add({ scope, id: retiredId });
            tx.objectStore("drafts").add({
              scope,
              id,
              source: f.source,
              revision: 4,
              bytes: f.root.catalog.bytes + f.root.rules.bytes,
              rootBytes,
            });
            for (const stream of ["catalog", "rules"])
              for (const [index, bytes] of f[stream].entries())
                tx.objectStore("pages").add({ scope, id, stream, index, bytes });
            tx.objectStore("references").add({ scope, value: reference });
            tx.oncomplete = resolve;
            tx.onabort = () => reject(Error("old_draft_seed"));
          });
          let closed = false;
          old.onversionchange = (event) => {
            closed = event.oldVersion === 1 && event.newVersion === 4;
            old.close();
          };
          const upgraded = await T.createBrowserImportMappingDraftStorage();
          try {
            check(closed && (await upgraded.readPending(scope)) === null, "upgrade_not_observed");
            const options = {
              async createCatalogIndex() {
                const db = await T.createBrowserArchiveStore();
                return {
                  insert: (row) =>
                    db.insert(
                      "catalog/" + row.selectorSha256,
                      T.encodeArchiveMetadata(row, 1048576),
                    ),
                  async get(key) {
                    const bytes = await db.get("catalog/" + key);
                    return bytes ? T.decodeArchiveMetadata(bytes, 1048576) : null;
                  },
                  dispose: () => db.dispose(),
                };
              },
            };
            const recovered = await T.readImportMappingDraft(upgraded, scope, options);
            check(
              recovered?.draftId === id &&
                recovered.reference === reference &&
                equal(T.encodeImportMappingRoot(recovered.root), rootBytes),
              "upgrade_exact_draft_root_reference",
            );
            check(
              (await upgraded.readReference(scope)) === reference,
              "upgrade_reference_unchanged",
            );
            const header = await upgraded.readHeader(scope, id);
            check(
              header?.revision === 4 && equal(header.rootBytes, rootBytes),
              "upgrade_seal_unchanged",
            );
            let pages = 0;
            for (const stream of ["catalog", "rules"]) {
              let index = 0;
              for await (const bytes of upgraded.pages(scope, id, stream)) {
                check(
                  index < f[stream].length && equal(bytes, f[stream][index++]),
                  "upgrade_exact_page_bytes",
                );
                pages++;
              }
              check(index === f[stream].length, "upgrade_complete_stream");
            }
            let fenced = false;
            try {
              await upgraded.begin(scope, retiredId, f.source);
            } catch (error) {
              fenced = error.code === "conflict";
            }
            check(fenced, "upgrade_retired_identity_retained");
            return { versionchange: true, draft: true, pages, reference: true, retiredFence: true };
          } finally {
            await upgraded.close();
          }
        }, upgradeFixture),
        { versionchange: true, draft: true, pages: 4, reference: true, retiredFence: true },
      );
      await upgradeContext.close();

      const quotaContext = await browser.newContext(),
        quotaPage = await quotaContext.newPage();
      await install(quotaPage);
      const session = await quotaContext.newCDPSession(quotaPage);
      await session.send("Storage.overrideQuotaForOrigin", { origin, quotaSize: 1024 * 1024 });
      const quota = await quotaPage.evaluate(async () => {
        const T = MappingDraftTest,
          f = await fixture();
        await storage.begin(scope, ids[6], f.source);
        let stored = 0,
          refusedQuota = false,
          previousSha256 = "0".repeat(64);
        for (let index = 0; index < 16; index++) {
          // Incompressible bounded catalog pages. Staging only: no sealed claim.
          const symbols = new Uint16Array(60000);
          crypto.getRandomValues(symbols.subarray(0, 30000));
          crypto.getRandomValues(symbols.subarray(30000));
          let text = "";
          for (let offset = 0; offset < symbols.length; offset += 4096)
            text += String.fromCharCode(...symbols.subarray(offset, offset + 4096));
          const selector = {
            kind: "proton-label-id",
            labelsSha256: "b".repeat(64),
            labelIdSha256: T.archiveSha256(T.utf16Bytes(text)),
          };
          const record = {
            ordinal: index,
            selector,
            selectorSha256: T.importMappingSelectorHash(f.source, selector),
            witness: { labelId: text, name: text, parentId: text, path: text },
          };
          const page = T.encodeImportMappingPage({
            format: "senlo-import-mapping-page-v1",
            stream: "catalog",
            index,
            firstOrdinal: index,
            previousSha256,
            records: [record],
          });
          try {
            await storage.insertPage(scope, ids[6], "catalog", index, page);
            stored++;
            previousSha256 = T.hashImportMappingPage(page);
          } catch (error) {
            assert(error.code === "quota", "actual_quota_reason");
            refusedQuota = true;
            break;
          }
        }
        assert(refusedQuota, "actual_quota_refused");
        assert(
          (await storage.readHeader(scope, ids[6])).revision === stored,
          "quota_revision_rollback",
        );
        assert(
          (await collect(storage.pages(scope, ids[6], "catalog"))).length === stored,
          "quota_page_rollback",
        );
        assert((await storage.readReference(scope)) === null, "quota_no_reference");
        await storage.close();
        return { refusedQuota, atomic: true };
      });
      assert.deepEqual(quota, { refusedQuota: true, atomic: true });
      await session.send("Storage.overrideQuotaForOrigin", { origin });
      await quotaContext.close();
      t.diagnostic(
        JSON.stringify({
          durablePages: 4,
          rules: 130,
          tabs: 2,
          crossTabCas: true,
          exclusivePageRace: true,
          reload: true,
          lostReceipt: true,
          retiredFence: true,
          pendingCancellation: true,
          missingPageBlocked: true,
          abortRollback: true,
          quotaRollback: true,
          durablePendingIntent: true,
          pendingCasAcrossTabs: true,
          atomicPendingAbandon: true,
          versionOneUpgrade: true,
        }),
      );
    } finally {
      await browser?.close();
      await new Promise((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    }
  },
);
