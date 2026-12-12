export const ARCHIVE_REVIEW_CLEANUP_PAGE = 20;
export interface ArchiveReviewCleanupPage {
  removed: number;
  inUse: number;
  kept: number;
  failed: number;
  nextCursor: string | null;
}
/** Platform maintenance of derived local indexes, never source files or server
 * journals. One bounded registry page; live reviews must remain protected. */
export interface ArchiveReviewCleanupPort {
  supported(): boolean;
  cleanup(
    scope: string,
    options: { after?: string; signal?: AbortSignal },
  ): Promise<ArchiveReviewCleanupPage>;
}
