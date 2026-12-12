/** Source snapshot semantics shared by the explicit client and server verifier. */
import { sourceMimeMetadata, type SourceMimeMetadata } from "./mail-source-mime.ts";
import type { SourcePlanRecord } from "./mail-source-record.ts";
import { protonSourceFields } from "./source-json.ts";
import { mappedSourceFolder, type SourceFolderMapping } from "./source-folder-mapping.ts";
import { archiveV2Descriptor } from "./contracts/mail-archive-v2.ts";
export function sourceSpam(
  record: Pick<SourcePlanRecord, "folder" | "originFolder">,
  kind: "proton" | "eml" | "mbox",
  metadata: string,
) {
  if (record.originFolder !== "inbox" || !["spam", "trash"].includes(record.folder)) return false;
  if (kind !== "proton") return record.folder === "spam";
  const parsed = protonSourceFields(metadata),
    p = parsed.payload;
  return (
    parsed.version === 1 &&
    p?.WriterType === 0 &&
    typeof p.ID === "string" &&
    !!p.ID &&
    !!p.LabelIDs?.includes("4") &&
    !p.LabelIDs.some((id) => ["1", "2", "7", "8", "9", "12"].includes(id))
  );
}
export function sourceSnapshotInput(
  record: SourcePlanRecord,
  normalized: SourceMimeMetadata,
  mailboxId: string,
  kind: "proton" | "eml" | "mbox",
  fingerprint: string,
  spam: boolean,
  folderMapping?: SourceFolderMapping,
) {
  if (record.issue || !record.mime || !record.normalized || !record.receivedAt)
    throw new Error("Source item is not ready for publication.");
  const saved = sourceMimeMetadata.parse(normalized),
    { attachments, ...body } = saved;
  return {
    fingerprint,
    message: archiveV2Descriptor.shape.message.parse({
      ...body,
      id: record.mime.sha256,
      mailboxId,
      source: "import",
      envelopeTo: null,
      providerMessageId: null,
      folder: mappedSourceFolder(record, folderMapping),
      originFolder: record.originFolder,
      receivedAt: record.receivedAt,
      unread: record.unread,
      starred: record.starred,
      categoryId: null,
      confidence: null,
      classificationModel: null,
      replyToId: null,
      isDemo: false,
      hasOriginal: true,
      deliveryState: record.originFolder === "sent" ? "sent" : "idle",
      sendRevision: 0,
      attachmentRevision: 0,
      activeSendAttemptId: null,
      spamVerdict: spam ? "spam" : "unknown",
      spamSource: spam ? (kind === "proton" ? "proton_import" : "archive_import") : "none",
      spamRevision: 0,
      spamClassifiedAt: null,
    }),
    category: null,
    eml: { kind: "original" as const, size: record.mime.size, sha256: record.mime.sha256 },
    attachments: attachments.map(({ chunks: _chunks, ...file }) => file),
  };
}
