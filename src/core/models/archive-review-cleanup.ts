import { createModel, effect, signal, type ReadonlySignal } from "@preact/signals-core";
import type {
  ArchiveReviewCleanupPage,
  ArchiveReviewCleanupPort,
} from "../archive-review-cleanup.ts";

export const ArchiveReviewCleanupModel = createModel(
  (
    port: ArchiveReviewCleanupPort,
    context: ReadonlySignal<string | null>,
    scope: ReadonlySignal<string | null>,
  ) => {
    const supported = signal(false),
      busy = signal(false),
      page = signal<ArchiveReviewCleanupPage | null>(null),
      summary = signal<ArchiveReviewCleanupPage | null>(null),
      error = signal<string | null>(null);
    let generation = 0,
      controller = new AbortController();
    const current = (version: number) => version === generation && !controller.signal.aborted;
    async function cleanup(more = false) {
      const key = scope.peek(),
        after = more ? page.peek()?.nextCursor : undefined;
      if (!context.peek() || !key || !supported.peek() || busy.peek() || (more && !after))
        return false;
      const version = generation;
      busy.value = true;
      error.value = null;
      try {
        const result = await port.cleanup(key, {
          after: after ?? undefined,
          signal: controller.signal,
        });
        if (!current(version)) return false;
        page.value = result;
        const before = more ? summary.peek() : null;
        summary.value = {
          removed: (before?.removed ?? 0) + result.removed,
          inUse: (before?.inUse ?? 0) + result.inUse,
          kept: (before?.kept ?? 0) + result.kept,
          failed: (before?.failed ?? 0) + result.failed,
          nextCursor: result.nextCursor,
        };
        return true;
      } catch {
        if (current(version))
          error.value =
            "Local review cleanup could not finish. Retained indexes can be checked again when browser storage is available.";
        return false;
      } finally {
        if (current(version)) busy.value = false;
      }
    }
    effect(() => {
      const live = context.value,
        key = scope.value;
      generation++;
      controller.abort();
      controller = new AbortController();
      page.value = null;
      summary.value = null;
      error.value = null;
      busy.value = false;
      supported.value = !!live && !!key && port.supported();
      if (supported.peek()) void cleanup();
      return () => {
        generation++;
        controller.abort();
      };
    });
    return { supported, busy, page, summary, error, cleanup };
  },
);
export type ArchiveReviewCleanupModel = InstanceType<typeof ArchiveReviewCleanupModel>;
