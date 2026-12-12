import { computed, createModel, effect, signal, type ReadonlySignal } from "@preact/signals-core";
import { errorMessage, type ApiClient } from "../api/client.ts";
import { createArchiveApi } from "../api/archive-rate-limit.ts";
import * as c from "../contracts/mail-source-import.ts";
import { openRetainedSourceFiles } from "../retained-source-files.ts";
import { createSourceEvidenceWriter } from "../source-evidence-writer.ts";
import { SOURCE_EVIDENCE_MANIFEST, type SourceEvidenceRoot } from "../source-evidence-format.ts";
import type { z } from "zod";

export const sourceArchiveOperations = {
  async export(
    api: ApiClient,
    options: { jobId: string; exportId: string; createdAt: string; signal: AbortSignal },
  ) {
    const input = await openRetainedSourceFiles(api, options);
    return createSourceEvidenceWriter({ ...options, input });
  },
};
type Journal = z.output<typeof c.sourceImportJob>;
/** One pending volume, one owned exporter and exclusive export/review views.
 * Reimport delegates to SourceTransferModel, retaining its approval/recovery.
 * The restore busy port fences view switches while that child owns an action. */
export const SourceArchiveModel = createModel(
  (
    api: ApiClient,
    context: ReadonlySignal<string | null>,
    restoreBusy: ReadonlySignal<boolean>,
    newId: () => string,
    now: () => string,
    operations: typeof sourceArchiveOperations = sourceArchiveOperations,
  ) => {
    const mode = signal<"export" | "restore">("export"),
      journals = signal<Journal[]>([]),
      nextCursor = signal<string | null>(null),
      /** The current journal page came from the server, so an empty list is real. */
      listed = signal(false),
      selectedId = signal<string | null>(null),
      busy = signal(false),
      started = signal(false),
      error = signal<string | null>(null),
      progress = signal(""),
      notice = signal(""),
      offered = signal(false),
      saved = signal(false),
      volume = signal<{
        index: number;
        filename: string;
        size: number;
        finalVolume: boolean;
      } | null>(null),
      complete = signal<SourceEvidenceRoot | null>(null),
      cleanupBlocked = signal(false);
    let generation = 0,
      closed = false,
      controller = new AbortController(),
      writer: Awaited<ReturnType<typeof operations.export>> | null = null,
      bytes: Uint8Array | null = null,
      finalBytes: Uint8Array | null = null;
    const current = (version: number) =>
      !closed && version === generation && !!context.peek() && !controller.signal.aborted;
    function clear() {
      generation++;
      controller.abort();
      if (!closed) controller = new AbortController();
      const old = writer;
      const stopped = generation;
      writer = null;
      bytes = null;
      finalBytes = null;
      busy.value = false;
      started.value = false;
      selectedId.value = null;
      volume.value = null;
      complete.value = null;
      offered.value = false;
      saved.value = false;
      error.value = null;
      progress.value = "";
      if (old)
        void old.dispose().catch(() => {
          if (current(stopped)) {
            cleanupBlocked.value = true;
            notice.value =
              "The old local export could not fully close. Keep original files and close this page before another export.";
          }
        });
    }
    async function action<T>(work: (version: number, signal: AbortSignal) => Promise<T>) {
      if (!context.peek() || busy.peek()) return null;
      const version = generation,
        signal = controller.signal;
      busy.value = true;
      error.value = null;
      try {
        const result = await work(version, signal);
        return current(version) ? result : null;
      } catch (caught) {
        if (current(version)) error.value = errorMessage(caught);
        return null;
      } finally {
        if (current(version)) busy.value = false;
      }
    }
    async function load(cursor?: string) {
      if (mode.peek() !== "export" || started.peek()) return false;
      return action(async (version, signal) => {
        const apiPort = createArchiveApi(api, {
            signal,
            progress: (message) => {
              if (current(version)) progress.value = message;
            },
          }),
          result = await apiPort.call(c.listSourceImports, { query: { cursor }, signal });
        if (!current(version)) return false;
        journals.value = result.jobs;
        nextCursor.value = result.nextCursor;
        listed.value = true;
        progress.value = "";
        return true;
      });
    }
    async function prepareNext(version: number) {
      const exporter = writer!;
      const next = await exporter.nextVolume();
      if (!current(version)) return false;
      if (next) {
        bytes = next.bytes;
        volume.value = {
          index: next.index,
          filename: next.filename,
          size: next.bytes.length,
          finalVolume: next.finalVolume,
        };
        offered.value = false;
        saved.value = false;
        progress.value = "Download this volume, then confirm it is saved before continuing.";
      } else {
        const result = await exporter.finalManifest();
        if (!current(version)) return false;
        finalBytes = result.bytes;
        complete.value = result.root;
        progress.value =
          "Every original file and the retained journal inventory have been verified. Save the final manifest with all volumes.";
      }
      return true;
    }
    const canSwitch = computed(
      () =>
        !!context.value &&
        !busy.value &&
        !restoreBusy.value &&
        !cleanupBlocked.value &&
        (!started.value || !!complete.value),
    );
    effect(() => {
      const key = context.value;
      clear();
      mode.value = "export";
      journals.value = [];
      nextCursor.value = null;
      listed.value = false;
      notice.value = "";
      if (key) void load();
      return clear;
    });
    effect(() => () => {
      closed = true;
      clear();
    });
    return {
      mode,
      journals,
      nextCursor,
      listed,
      selectedId,
      busy,
      started,
      error,
      progress,
      notice,
      offered,
      saved,
      volume,
      complete,
      cleanupBlocked,
      canSwitch,
      canAdvance: computed(
        () =>
          !!context.value &&
          !busy.value &&
          !restoreBusy.value &&
          !cleanupBlocked.value &&
          mode.value === "export" &&
          !!volume.value &&
          offered.value &&
          saved.value,
      ),
      async refresh(next = false) {
        const cursor = next ? nextCursor.peek() : undefined;
        if (next && !cursor) return false;
        return load(cursor ?? undefined);
      },
      switchMode(next: "export" | "restore") {
        if (!canSwitch.peek()) return false;
        clear();
        mode.value = next;
        notice.value = "";
        if (next === "export") void load();
        return true;
      },
      stop() {
        if (mode.peek() !== "export") return false;
        clear();
        notice.value =
          "Local export cleared. Saved partial volumes need a complete final manifest; keep your original files.";
        return true;
      },
      async start(id: string) {
        if (
          mode.peek() !== "export" ||
          restoreBusy.peek() ||
          cleanupBlocked.peek() ||
          started.peek() ||
          !journals.peek().some((job) => job.id === id && job.state === "source_verified")
        )
          return false;
        return action(async (version, signal) => {
          started.value = true;
          selectedId.value = id;
          notice.value = "";
          const port = createArchiveApi(api, {
              signal,
              progress: (message) => {
                if (current(version)) progress.value = message;
              },
            }),
            exporter = await operations.export(port, {
              jobId: id,
              exportId: newId(),
              createdAt: now(),
              signal,
            });
          if (!current(version)) {
            await exporter.dispose();
            return false;
          }
          writer = exporter;
          try {
            return await prepareNext(version);
          } catch (error) {
            if (writer === exporter) writer = null;
            await exporter.dispose();
            throw error;
          }
        });
      },
      downloadVolume() {
        if (!context.peek() || busy.peek() || mode.peek() !== "export" || !volume.peek() || !bytes)
          return null;
        offered.value = true;
        return { filename: volume.peek()!.filename, bytes: new Uint8Array(bytes) };
      },
      downloadManifest() {
        if (
          !context.peek() ||
          busy.peek() ||
          mode.peek() !== "export" ||
          !complete.peek() ||
          !finalBytes
        )
          return null;
        return { filename: SOURCE_EVIDENCE_MANIFEST, bytes: new Uint8Array(finalBytes) };
      },
      async advance() {
        if (
          !context.peek() ||
          mode.peek() !== "export" ||
          restoreBusy.peek() ||
          cleanupBlocked.peek() ||
          !writer ||
          !volume.peek() ||
          !offered.peek() ||
          !saved.peek()
        )
          return false;
        return action(async (version) => {
          const exporter = writer!;
          bytes = null;
          volume.value = null;
          offered.value = false;
          saved.value = false;
          try {
            return await prepareNext(version);
          } catch (error) {
            if (writer === exporter) writer = null;
            await exporter.dispose();
            throw error;
          }
        });
      },
    };
  },
);
export type SourceArchiveModel = InstanceType<typeof SourceArchiveModel>;
