import type { DraftRecoveryStore } from "../../core/models/composer.ts";
const prefix = "senlo:send-intents:v1:";
/** Only scoped intent identities and revisions; no message contents. */
export const sendIntentRecovery: DraftRecoveryStore = {
  read: (key) => sessionStorage.getItem(prefix + key),
  write: (key, value) => sessionStorage.setItem(prefix + key, value),
  remove: (key) => sessionStorage.removeItem(prefix + key),
  clear() {
    for (let i = sessionStorage.length - 1; i >= 0; i--) {
      const key = sessionStorage.key(i);
      if (key?.startsWith(prefix)) sessionStorage.removeItem(key);
    }
  },
};
