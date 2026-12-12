/** Durable user/workspace mapping drafts, separate from every cache lease.
 * The returned pending and publication ports share the same scoped atomic database. Close on
 * sign-out/context replacement; only explicit retire/abandon deletes choices. */
import { Directory, Paths } from "expo-file-system";
import { openDatabaseSync } from "expo-sqlite";
import { ImportMappingDraftError } from "../../../src/core/import-mapping-draft.ts";
import {
  createSqlImportMappingDraftStorage,
  nativeImportMappingScope,
  type NativeImportMappingDraftOptions,
} from "./native-import-mapping-sql.ts";

export function createNativeImportMappingDraftStorage(
  scope: string,
  options: NativeImportMappingDraftOptions = {},
) {
  nativeImportMappingScope(scope);
  const lifetime = { signal: options.signal, isCurrent: options.isCurrent };
  if (lifetime.signal?.aborted || lifetime.isCurrent?.() === false)
    throw new ImportMappingDraftError("aborted");
  const directory = new Directory(Paths.document, "senlo-import-mapping-v1");
  directory.create({ intermediates: true, idempotent: true });
  const db = openDatabaseSync("drafts.sqlite", { useNewConnection: true }, directory.uri);
  return createSqlImportMappingDraftStorage(
    {
      exec: (sql) => db.execSync(sql),
      run: (sql, params) => db.runSync(sql, [...params]),
      all: (sql, params) => db.getAllSync<Record<string, unknown>>(sql, [...params]),
      close: () => db.closeSync(),
    },
    scope,
    lifetime,
  );
}
