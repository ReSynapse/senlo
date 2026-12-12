import { computed, createModel, effect, signal, type ReadonlySignal } from "@preact/signals-core";
import type { ApiClient } from "../api/client.ts";
import { listMailboxes, type Mailbox } from "../contracts/mail.ts";
import type { PortableManifest } from "../contracts/mail-export.ts";
import type { ArchiveDigest } from "../mail-archive.ts";
import { createPortableExport, type ExportVolume } from "../portable-mail-export.ts";
import { createMboxExport, type MboxVolume } from "../mbox-export.ts";

/** "senlo": restorable backup with manifest. "mbox": one file per folder for other apps. */
export type MailExportFormat = "senlo" | "mbox";

export const MailExportModel = createModel(
  (
    api: ApiClient,
    workspace: ReadonlySignal<string | null>,
    hash: ArchiveDigest,
    newId: () => string,
    now: () => string,
  ) => {
    const mailboxes = signal<Mailbox[]>([]),
      mailboxId = signal(""),
      format = signal<MailExportFormat>("senlo");
    const busy = signal(false),
      started = signal(false),
      downloaded = signal(false);
    const error = signal<string | null>(null),
      progress = signal("");
    const volume = signal<{
      index: number;
      filename: string;
      size: number;
      finalVolume: boolean;
    } | null>(null);
    const complete = signal<PortableManifest | null>(null),
      mboxComplete = signal<{ totalCount: number; volumes: number } | null>(null);
    let generation = 0,
      controller = new AbortController();
    let exporter: Awaited<ReturnType<typeof createPortableExport>> | null = null,
      mboxExporter: Awaited<ReturnType<typeof createMboxExport>> | null = null;
    let pending: ExportVolume | MboxVolume | null = null;
    const current = (version: number) => version === generation && !controller.signal.aborted;
    const canStart = computed(() =>
      Boolean(workspace.value && mailboxId.value && !busy.value && !started.value),
    );
    function reset() {
      generation++;
      controller.abort();
      controller = new AbortController();
      pending = null;
      exporter = null;
      mboxExporter = null;
      volume.value = null;
      complete.value = null;
      mboxComplete.value = null;
      busy.value = false;
      started.value = false;
      downloaded.value = false;
      error.value = null;
      progress.value = "";
    }
    async function loadMailboxes() {
      if (!workspace.peek() || busy.peek() || started.peek()) return;
      const version = generation;
      busy.value = true;
      error.value = null;
      try {
        const result = await api.call(listMailboxes, { signal: controller.signal });
        if (current(version)) {
          mailboxes.value = result.mailboxes;
          if (!result.mailboxes.some((box) => box.id === mailboxId.peek()))
            mailboxId.value = result.mailboxes[0]?.id ?? "";
        }
      } catch (caught) {
        if (current(version))
          error.value = caught instanceof Error ? caught.message : "Could not load mailboxes.";
      } finally {
        if (current(version)) busy.value = false;
      }
    }
    effect(() => {
      const key = workspace.value;
      reset();
      mailboxes.value = [];
      mailboxId.value = "";
      if (key) void loadMailboxes();
      return () => {
        generation++;
        controller.abort();
        pending = null;
        exporter = null;
        mboxExporter = null;
      };
    });
    async function prepareMbox(version: number) {
      const result = await mboxExporter!.nextVolume();
      if (!current(version)) return false;
      pending = result;
      downloaded.value = false;
      volume.value = result
        ? {
            index: result.index,
            filename: result.filename,
            size: result.bytes.length,
            finalVolume: result.finalVolume,
          }
        : null;
      if (!result) {
        const done = await mboxExporter!.verify();
        if (!current(version)) return false;
        mboxComplete.value = { totalCount: done.totalCount, volumes: done.volumes };
        progress.value = "";
      } else progress.value = `File ${result.index} is ready. Save it before continuing.`;
      return true;
    }
    async function prepare(version: number) {
      if (mboxExporter) return prepareMbox(version);
      const result = await exporter!.nextVolume();
      if (!current(version)) return false;
      pending = result;
      downloaded.value = false;
      volume.value = result
        ? {
            index: result.index,
            filename: result.filename,
            size: result.bytes.length,
            finalVolume: result.finalVolume,
          }
        : null;
      if (!result) {
        const manifest = await exporter!.finalManifest();
        if (!current(version)) return false;
        complete.value = manifest;
        progress.value = `Verified ${manifest.totalCount} messages across ${manifest.volumes.length} volumes. Download the final manifest and keep it with every volume.`;
      } else
        progress.value = `Volume ${result.index} is ready (${result.bytes.length.toLocaleString()} bytes). Download it before continuing.`;
      return true;
    }
    return {
      mailboxes,
      mailboxId,
      format,
      mboxComplete,
      busy,
      started,
      downloaded,
      error,
      progress,
      volume,
      complete,
      canStart,
      loadMailboxes,
      reset,
      async start() {
        if (!canStart.peek()) return false;
        const version = generation,
          id = mailboxId.peek();
        busy.value = true;
        started.value = true;
        error.value = null;
        progress.value = "Reading the full mailbox inventory…";
        try {
          if (format.peek() === "mbox") {
            const result = await createMboxExport(api, {
              mailboxId: id,
              hash,
              signal: controller.signal,
              progress: (message) => {
                if (current(version)) progress.value = message;
              },
            });
            if (!current(version)) return false;
            mboxExporter = result;
            return await prepare(version);
          }
          const result = await createPortableExport(api, {
            mailboxId: id,
            exportId: newId(),
            createdAt: now(),
            hash,
            signal: controller.signal,
            progress: (message) => {
              if (current(version)) progress.value = message;
            },
          });
          if (!current(version)) return false;
          exporter = result;
          return await prepare(version);
        } catch (caught) {
          if (current(version))
            error.value =
              caught instanceof Error ? caught.message : "Export failed. Start a fresh export.";
          return false;
        } finally {
          if (current(version)) busy.value = false;
        }
      },
      downloadVolume() {
        if (!workspace.peek() || busy.peek() || !pending || error.peek()) return null;
        downloaded.value = true;
        return { filename: pending.filename, bytes: pending.bytes };
      },
      async next() {
        if (
          !workspace.peek() ||
          busy.peek() ||
          !(exporter || mboxExporter) ||
          !downloaded.peek() ||
          error.peek()
        )
          return false;
        const version = generation;
        // Release the previous volume before reading the next one.
        pending = null;
        volume.value = null;
        downloaded.value = false;
        busy.value = true;
        error.value = null;
        try {
          return await prepare(version);
        } catch (caught) {
          if (current(version))
            error.value =
              caught instanceof Error ? caught.message : "Export failed. Start a fresh export.";
          return false;
        } finally {
          if (current(version)) busy.value = false;
        }
      },
    };
  },
);
