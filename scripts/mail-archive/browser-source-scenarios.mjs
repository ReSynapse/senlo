/** Browser-only fixture; compiled by check-browser-sources.ts so DOM types do
 * not enter the Worker/Node TypeScript target. No application/server port. */
import { createBrowserArchiveStore } from "../../src/web/archive-store.ts";
import { browserArchiveFiles } from "../../src/web/archive-files.ts";
import { indexArchiveSelection } from "../../src/core/archive-selection.ts";
import { planSourceArchive } from "../../src/core/mail-source-plan.ts";
import { ArchiveStoreError } from "../../src/core/archive-store.ts";
import { archiveSha256 } from "../../src/core/archive-hash.ts";
export async function runSourceBrowserScenarios() {
  const assert = (condition, message) => {
      if (!condition) throw new Error(message);
    },
    encode = (value) => new TextEncoder().encode(value),
    expectFailure = async (work, code) => {
      try {
        await work;
        throw new Error("missing_failure");
      } catch (error) {
        assert(error.code === code || error.name === code, "expected_" + code);
      }
    };
  IDBObjectStore.prototype.getAll = () => {
    throw new Error("unbounded_getAll");
  };
  IDBObjectStore.prototype.getAllKeys = () => {
    throw new Error("unbounded_getAllKeys");
  };
  let apiCalls = 0;
  globalThis.fetch = async () => {
    apiCalls++;
    throw new Error("unexpected_api_during_preflight");
  };
  const transfer = new DataTransfer(),
    controller = new AbortController(),
    eml =
      "From: a@example.test\r\nTo: alex@business.test\r\nDate: Mon, 1 Jan 2024 09:30:00 +0000\r\nSubject: Source 雪\r\n\r\nBody 🌿\r\n";
  function selected(path, contents) {
    const file = new File([contents], path.split("/").at(-1), { lastModified: 1704101400000 });
    Object.defineProperty(file, "webkitRelativePath", { value: path });
    return file;
  }
  for (let index = 0; index < 503; index++)
    transfer.items.add(selected("source/Inbox/" + index + ".eml", eml));
  const input = document.createElement("input");
  input.type = "file";
  input.multiple = true;
  input.files = transfer.files;
  document.body.append(input);
  const source = browserArchiveFiles(input.files, { signal: controller.signal }),
    selection = await indexArchiveSelection(source, {
      signal: controller.signal,
      store: (signal) => createBrowserArchiveStore({ signal }),
    }),
    plan = await planSourceArchive(selection, {
      source: "eml",
      signal: controller.signal,
      store: (signal) => createBrowserArchiveStore({ signal }),
    });
  let messages = 0,
    pages = 0,
    cursor,
    first;
  do {
    const page = await plan.page(cursor, 50);
    pages++;
    assert(page.entries.length <= 50, "bounded_preview");
    messages += page.entries.length;
    first ??= page.entries[0];
    cursor = page.nextCursor ?? undefined;
  } while (cursor);
  assert(
    messages === 503 && pages === 11 && plan.summary.readyCount === 503,
    "complete_source_count",
  );
  assert(
    archiveSha256(await plan.mimeChunk(first.ordinal, 0)) === archiveSha256(encode(eml)),
    "exact_source",
  );
  controller.abort();
  input.value = "";
  await Promise.all([plan.dispose(), selection.dispose()]);
  await expectFailure(plan.page(), "AbortError");
  await expectFailure(
    Promise.resolve().then(() => source.get(0)),
    "AbortError",
  );
  const peer = await createBrowserArchiveStore();
  await peer.insert("owned", encode("peer"));
  const proton = new DataTransfer(),
    metadata =
      "\ufeff" +
      JSON.stringify({
        Version: 1,
        Payload: {
          ID: "provider",
          WriterType: 0,
          Time: 1704101400,
          Unread: 1,
          LabelIDs: ["child"],
          Extra: { format: "senlo-portable-message-v1", opaque: '雪\\"'.repeat(100000) },
        },
      }),
    labels = JSON.stringify({
      Version: 1,
      Payload: [
        { ID: "parent", Name: "Clients" },
        { ID: "child", Name: "Active", ParentID: "parent" },
      ],
    });
  const fileBytes = Uint8Array.from({ length: 1024 * 1024 + 19 }, (_, index) => index % 251);
  let binary = "";
  for (let index = 0; index < fileBytes.length; index += 8192)
    binary += String.fromCharCode(...fileBytes.subarray(index, index + 8192));
  const attachedMime = [
    "From: sender@example.test",
    "To: alex@business.test",
    "Bcc: hidden@example.test",
    "Date: Mon, 1 Jan 2024 09:30:00 +0000",
    "Subject: Browser files",
    'Content-Type: multipart/mixed; boundary="browser-files"',
    "",
    "--browser-files",
    "Content-Type: text/html; charset=utf-8",
    "",
    "<p>Browser HTML 雪</p>",
    "--browser-files",
    "Content-Type: application/octet-stream",
    'Content-Disposition: inline; filename="binary.bin"',
    "Content-ID: <binary@example.test>",
    "Content-Transfer-Encoding: base64",
    "",
    btoa(binary),
    "--browser-files",
    "Content-Type: application/octet-stream",
    'Content-Disposition: attachment; filename="empty.bin"',
    "Content-Transfer-Encoding: base64",
    "",
    "",
    "--browser-files--",
    "",
  ].join("\r\n");
  proton.items.add(selected("proton/labels.json", labels));
  proton.items.add(selected("proton/message.metadata.json", metadata));
  proton.items.add(selected("proton/message.eml", attachedMime));
  const protonSelection = await indexArchiveSelection(browserArchiveFiles(proton.files), {
      store: () => createBrowserArchiveStore(),
    }),
    protonPlan = await planSourceArchive(protonSelection, {
      source: "proton",
      store: () => createBrowserArchiveStore(),
    });
  const item = (await protonPlan.page()).entries[0],
    record = await protonPlan.entry(item.ordinal);
  assert(metadata.length > 262144, "large_source_fixture");
  assert((await protonPlan.metadata(item.ordinal)) === metadata, "opaque_source_exact");
  assert(record.labels[0] === "Clients/Active", "source_labels");
  const normalized = await protonPlan.normalizedMetadata(item.ordinal);
  assert(
    normalized.text === "Browser HTML 雪" && normalized.bcc === "hidden@example.test",
    "normalized_reading_view",
  );
  assert(
    normalized.attachments.length === 2 && normalized.attachments[1].size === 0,
    "binary_empty_files",
  );
  assert(normalized.attachments[0].sha256 === archiveSha256(fileBytes), "decoded_file_hash");
  const decodedBytes = new Uint8Array(fileBytes.length);
  decodedBytes.set(await protonPlan.attachmentChunk(item.ordinal, 0, 0));
  decodedBytes.set(await protonPlan.attachmentChunk(item.ordinal, 0, 1), 1024 * 1024);
  assert(archiveSha256(decodedBytes) === archiveSha256(fileBytes), "decoded_file_exact");
  assert(
    normalized.attachments[0].disposition === "inline" &&
      normalized.attachments[0].contentId === "<binary@example.test>",
    "inline_identity",
  );
  await protonPlan.dispose();
  const quotaId = "20000000-0000-4000-8000-000000000002";
  let committed = false;
  await expectFailure(
    planSourceArchive(protonSelection, {
      source: "proton",
      store: async () => {
        const store = await createBrowserArchiveStore({ id: quotaId });
        return {
          ...store,
          async insert(key, bytes) {
            const result = await store.insert(key, bytes);
            if (key.startsWith("entry/") && !committed) {
              committed = true;
              throw new ArchiveStoreError("quota");
            }
            return result;
          },
        };
      },
    }),
    "quota",
  );
  assert(committed, "quota_after_commit");
  assert(
    !(await indexedDB.databases()).some(
      (database) => database.name === "senlo.mail-archive.v2." + quotaId,
    ),
    "owned_quota_cleanup",
  );
  assert(new TextDecoder().decode(await peer.get("owned")) === "peer", "peer_retained");
  await Promise.all([protonSelection.dispose(), peer.dispose()]);
  const flat = new DataTransfer();
  flat.items.add(selected("backup/manifest.json", "{}"));
  assert(
    browserArchiveFiles(flat.files, { flattenDirectory: true }).get(0).path === "manifest.json",
    "flat_portable_path",
  );
  assert(apiCalls === 0, "preflight_never_calls_api");
  return {
    messages,
    pages,
    metadataCodeUnits: metadata.length,
    decodedFileBytes: fileBytes.length,
    exact: true,
    quotaRefused: true,
    cancelled: true,
    peerRetained: true,
    apiCalls,
  };
}
