/** Publication choices are separate from immutable original-source evidence. */
import { z } from "zod";
import { sourceFolderSchema } from "./contracts/mail.ts";
import { archiveSha256 } from "./archive-hash.ts";
import { encodeArchiveMetadata } from "./archive-metadata.ts";
import type { SourcePlanRecord } from "./mail-source-record.ts";

const origin = z.enum(["inbox", "sent", "drafts"]);
export const SOURCE_FOLDER_GROUPS = [
  { originFolder: "inbox", from: "inbox", targets: ["inbox", "archive", "trash"] },
  { originFolder: "inbox", from: "archive", targets: ["inbox", "archive", "trash"] },
  { originFolder: "inbox", from: "spam", targets: ["spam", "trash"] },
  // Trash can also carry historical Spam. Clearing that classification is a
  // separate reviewed mailbox operation, never an import mapping side effect.
  { originFolder: "inbox", from: "trash", targets: ["trash"] },
  { originFolder: "sent", from: "sent", targets: ["sent", "archive", "trash"] },
  { originFolder: "sent", from: "archive", targets: ["sent", "archive", "trash"] },
  { originFolder: "sent", from: "trash", targets: ["sent", "archive", "trash"] },
  { originFolder: "drafts", from: "drafts", targets: ["drafts", "archive", "trash"] },
  { originFolder: "drafts", from: "archive", targets: ["drafts", "archive", "trash"] },
  { originFolder: "drafts", from: "trash", targets: ["drafts", "archive", "trash"] },
] as const;
/**
 * Destinations offered for a group. Archive is retired (ADR 0250): saved
 * mappings that name it stay valid and land in the original folder, marked
 * read, but it is only offered as a group's "keep source" choice.
 */
export function offeredTargets(group: (typeof SOURCE_FOLDER_GROUPS)[number]) {
  return group.targets.filter((target) => target !== "archive" || target === group.from);
}
const rule = z
  .object({ originFolder: origin, from: sourceFolderSchema, to: sourceFolderSchema })
  .strict();
export const sourceFolderMapping = z
  .object({ format: z.literal("senlo-source-folder-mapping-v1"), rules: z.array(rule).max(10) })
  .strict()
  .superRefine((value, context) => {
    const seen = new Set<string>();
    for (const item of value.rules) {
      const group = SOURCE_FOLDER_GROUPS.find(
        (group) => group.originFolder === item.originFolder && group.from === item.from,
      );
      const key = item.originFolder + "/" + item.from;
      if (
        seen.has(key) ||
        !group ||
        !(group.targets as readonly string[]).includes(item.to) ||
        item.from === item.to
      )
        context.addIssue({
          code: "custom",
          message: "Use one supported folder change per source group.",
        });
      seen.add(key);
    }
  })
  .transform((value) => ({
    ...value,
    rules: [...value.rules].sort((a, b) => {
      const left = a.originFolder + "/" + a.from,
        right = b.originFolder + "/" + b.from;
      return left < right ? -1 : left > right ? 1 : 0;
    }),
  }));
export type SourceFolderMapping = z.output<typeof sourceFolderMapping>;
export function sourceFolderMappingHash(mapping: SourceFolderMapping | undefined) {
  return mapping === undefined
    ? null
    : archiveSha256(encodeArchiveMetadata(sourceFolderMapping.parse(mapping), 4096));
}
export function mappedSourceFolder(
  record: Pick<SourcePlanRecord, "folder" | "originFolder">,
  mapping?: SourceFolderMapping,
) {
  const checked = mapping === undefined ? undefined : sourceFolderMapping.parse(mapping);
  return (
    checked?.rules.find(
      (rule) => rule.originFolder === record.originFolder && rule.from === record.folder,
    )?.to ?? record.folder
  );
}
