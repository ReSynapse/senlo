import { afterEach } from "node:test";
import { backupFailureDiagnostic } from "../../scripts/service-backup/diagnostic.ts";

/** TAP omits nested transport causes. Emit only the same bounded metadata as
 * the offline operator; preserve the failed test and its original error. */
export function registerStorageFailureDiagnostics() {
  afterEach((context) => {
    if ("error" in context && context.error)
      context.diagnostic(JSON.stringify(backupFailureDiagnostic(context.error)));
  });
}
