import type { SourceImportRecoveryStore } from "../../core/source-import-recovery.ts";

const prefix = "senlo:source-import-recovery:v1:";
/** Tab-scoped request references. Source files and review indexes stay separate. */
export const sourceImportRecovery: SourceImportRecoveryStore = {
  read: (key) => sessionStorage.getItem(prefix + key),
  write: (key, value) => sessionStorage.setItem(prefix + key, value),
  remove(key, expected) {
    const current = sessionStorage.getItem(prefix + key);
    if (current !== null && current !== expected)
      throw new Error("A different import recovery reference must be preserved.");
    sessionStorage.removeItem(prefix + key);
  },
};
