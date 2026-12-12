import type { IntegrationPreferenceStore } from "../../core/models/integrations.ts";
const prefix = "senlo:integration-layout:v1:";
export const integrationPreferences: IntegrationPreferenceStore = {
  read: (key) => localStorage.getItem(prefix + key),
};
