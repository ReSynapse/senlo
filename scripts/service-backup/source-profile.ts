/** Independent bounded source-profile proof for the offline operator.
 * No application/core imports: conformance is tested outside the runtime. */
import { createHash } from "node:crypto";
import { z } from "zod";
import { sourceFixtureMetadata } from "./source-fixture.ts";

const targets = new Map<string, readonly string[]>([
  ["inbox/inbox", ["archive", "trash"]],
  ["inbox/archive", ["inbox", "trash"]],
  ["inbox/spam", ["trash"]],
  ["inbox/trash", []],
  ["sent/sent", ["archive", "trash"]],
  ["sent/archive", ["sent", "trash"]],
  ["sent/trash", ["sent", "archive"]],
  ["drafts/drafts", ["archive", "trash"]],
  ["drafts/archive", ["drafts", "trash"]],
  ["drafts/trash", ["drafts", "archive"]],
]);
const folder = z.enum(["inbox", "sent", "drafts", "archive", "trash", "spam"]);
export const offlineSourceFolderMapping = z
  .object({
    format: z.literal("senlo-source-folder-mapping-v1"),
    rules: z
      .array(
        z
          .object({
            originFolder: z.enum(["inbox", "sent", "drafts"]),
            from: folder,
            to: folder,
          })
          .strict(),
      )
      .max(10),
  })
  .strict()
  .superRefine((mapping, context) => {
    const seen = new Set<string>();
    for (const rule of mapping.rules) {
      const key = rule.originFolder + "/" + rule.from;
      if (seen.has(key) || !targets.get(key)?.includes(rule.to))
        context.addIssue({ code: "custom", message: "Invalid source folder mapping." });
      seen.add(key);
    }
  })
  .transform((mapping) => ({
    format: mapping.format,
    rules: [...mapping.rules].sort((a, b) => {
      const left = a.originFolder + "/" + a.from,
        right = b.originFolder + "/" + b.from;
      return left < right ? -1 : left > right ? 1 : 0;
    }),
  }));
const digest = (value: unknown, maximum: number) =>
  createHash("sha256").update(sourceFixtureMetadata(value, maximum)).digest("hex");

/** NULL is the legacy absent profile, distinct from an explicit empty ruleset. */
export function offlineStoredFolderMappingHash(stored: string | null) {
  if (stored === null) return null;
  if (typeof stored !== "string" || Buffer.byteLength(stored) > 4096)
    throw new Error("invalid_source_profile");
  const profile = offlineSourceFolderMapping.parse(JSON.parse(stored));
  if (JSON.stringify(profile) !== stored) throw new Error("invalid_source_profile");
  return digest(profile, 4096);
}

export function offlineSourceRootHash(stored: string) {
  if (typeof stored !== "string" || Buffer.byteLength(stored) > 65536)
    throw new Error("invalid_source_root");
  return digest(JSON.parse(stored), 16384);
}

const legacyPublication = z
  .object({
    format: z.literal("senlo-source-publication-v2"),
    sourceJournalId: z.uuid(),
    rootSha256: z.string().regex(/^[a-f0-9]{64}$/),
    folderMappingSha256: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
  })
  .strict();
/** Legacy publication has one exact source/job identity. A new generation must
 * receive its own explicit format and audit; unknown metadata is not an implicit
 * upgrade or a substitute for the existing application's strict contract. */
export function verifyOfflineLegacySourcePublication(input: {
  sourceId: string;
  publicationId: string;
  root: string;
  folderMapping: string | null;
  metadata: string;
}) {
  if (typeof input.metadata !== "string" || Buffer.byteLength(input.metadata) > 16384)
    throw new Error("invalid_source_publication");
  const metadata = legacyPublication.parse(JSON.parse(input.metadata));
  if (
    input.publicationId !== input.sourceId ||
    metadata.sourceJournalId !== input.sourceId ||
    metadata.rootSha256 !== offlineSourceRootHash(input.root) ||
    (metadata.folderMappingSha256 ?? null) !== offlineStoredFolderMappingHash(input.folderMapping)
  )
    throw new Error("invalid_source_publication");
}
