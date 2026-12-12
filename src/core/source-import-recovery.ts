import { z } from "zod";
import { sourceImportInput } from "./contracts/mail-source-import.ts";

/** Private platform storage, separate from source files and review indexes. */
export interface SourceImportRecoveryStore {
  read(key: string): string | null;
  write(key: string, value: string): void;
  /** Atomically retire only this exact canonical reference. An absent value is
   * already retired; a different peer request must be preserved and rejected. */
  remove(key: string, expected: string): void;
}

const reference = z
  .object({
    version: z.literal(1),
    scope: z.string().min(1).max(512),
    request: sourceImportInput,
  })
  .strict();
const MAX_REFERENCE_UNITS = 8192;

/** Only the bounded request identity, aggregate source fingerprints and reviewed
 * configuration. No source paths, bodies, files, approval or credentials. */
export function encodeSourceImportRecovery(
  scope: string,
  request: z.output<typeof sourceImportInput>,
) {
  const value = JSON.stringify(reference.parse({ version: 1, scope, request }));
  if (value.length > MAX_REFERENCE_UNITS) throw new Error("Oversized import recovery reference.");
  return value;
}
export function readSourceImportRecovery(value: string, scope: string) {
  if (value.length > MAX_REFERENCE_UNITS) throw new Error("Oversized import recovery reference.");
  const stored = reference.parse(JSON.parse(value));
  if (stored.scope !== scope) throw new Error("Import recovery scope does not match.");
  return stored.request;
}
