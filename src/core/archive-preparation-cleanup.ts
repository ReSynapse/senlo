/** A failed private-store cleanup blocks further preparation in this review,
 * even when the operation never returned a plan or lost its current context. */
export class ArchivePreparationCleanupError extends Error {
  constructor(
    readonly cleanupBarrier: Promise<void>,
    cause: unknown,
  ) {
    super(
      "Temporary archive storage could not be removed. Close this review before starting another.",
      { cause },
    );
    this.name = "ArchivePreparationCleanupError";
  }
}
export async function disposeArchivePreparation(cleanups: (() => Promise<void>)[]) {
  const barrier = Promise.allSettled(cleanups.map(async (dispose) => dispose())).then((results) => {
    const failed = results.find((result) => result.status === "rejected");
    if (failed?.status === "rejected") throw failed.reason;
  });
  try {
    await barrier;
  } catch (cause) {
    throw new ArchivePreparationCleanupError(barrier, cause);
  }
}
export async function failArchivePreparation(
  error: unknown,
  cleanups: (() => Promise<void>)[],
): Promise<never> {
  await disposeArchivePreparation(cleanups);
  throw error;
}
