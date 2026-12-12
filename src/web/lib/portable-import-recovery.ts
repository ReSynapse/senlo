import type { PortableImportRecoveryStore } from "../../core/portable-import-recovery.ts";
const prefix = "senlo:portable-import-recovery:v1:";
export const portableImportRecovery: PortableImportRecoveryStore = {
  read: (key) => sessionStorage.getItem(prefix + key),
  write: (key, value) => sessionStorage.setItem(prefix + key, value),
  remove: (key) => sessionStorage.removeItem(prefix + key),
};
