import { z } from "zod";
import { importJobInput } from "./contracts/mail-transfer.ts";
import { portableV2JobMetadata } from "./contracts/mail-import-v2.ts";
import { PORTABLE_V2_LIMITS, type ArchiveV2Root } from "./contracts/mail-archive-v2.ts";
import { encodeArchiveJson } from "./archive-json.ts";

export interface PortableImportRecoveryStore {
  read(key: string): string | null;
  write(key: string, value: string): void;
  remove(key: string): void;
}
export function portableImportRoot(request: z.output<typeof importJobInput>) {
  if (
    request.source !== "portable" ||
    request.metadata.length > PORTABLE_V2_LIMITS.jobMetadataBytes ||
    new TextEncoder().encode(request.metadata).length > PORTABLE_V2_LIMITS.jobMetadataBytes
  )
    throw new Error("Invalid portable import identity.");
  const { root } = portableV2JobMetadata.parse(JSON.parse(request.metadata));
  if (request.expectedCount !== root.totalCount)
    throw new Error("Inconsistent portable import count.");
  return root;
}
export function portableImportRequest(
  root: ArchiveV2Root,
  id: string,
  mailboxId: string,
  name: string,
) {
  return importJobInput.parse({
    id,
    mailboxId,
    name,
    source: "portable",
    expectedCount: root.totalCount,
    metadata: new TextDecoder().decode(
      encodeArchiveJson(
        { format: "senlo-portable-import-v2", root },
        PORTABLE_V2_LIMITS.jobMetadataBytes,
      ),
    ),
  });
}
const reference = z
    .object({
      version: z.literal(1),
      scope: z.string().min(1).max(512),
      request: importJobInput.strict(),
    })
    .strict(),
  maximum = 24 * 1024;
export function encodePortableImportRecovery(
  scope: string,
  request: z.output<typeof importJobInput>,
) {
  portableImportRoot(request);
  const value = JSON.stringify(reference.parse({ version: 1, scope, request }));
  if (value.length > maximum) throw new Error("Oversized portable import reference.");
  return value;
}
export function readPortableImportRecovery(value: string, scope: string) {
  if (value.length > maximum) throw new Error("Oversized portable import reference.");
  const parsed = reference.parse(JSON.parse(value));
  if (parsed.scope !== scope) throw new Error("Foreign portable import reference.");
  portableImportRoot(parsed.request);
  return parsed.request;
}
