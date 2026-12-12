import { computed, createModel, effect, signal, type ReadonlySignal } from "@preact/signals-core";
import { errorMessage, type ApiClient } from "../api/client.ts";
import {
  INTEGRATIONS,
  type IntegrationEntry,
  WORK_VIEWS,
  initialIntegrationStates,
  unknownIntegration,
} from "../integrations/catalog.ts";
import {
  IntegrationLayoutModel,
  type IntegrationContext as LayoutContext,
  type IntegrationPreferenceStore,
} from "./integration-layout.ts";
import type { IntegrationPlacement } from "../contracts/integration-layout.ts";
export type { IntegrationPreferenceStore } from "./integration-layout.ts";
export interface IntegrationContext extends LayoutContext {
  verified: boolean;
}

/** Presentation choices never grant provider permissions. Existing endpoints remain authority. */
export const IntegrationsModel = createModel(
  (
    api: ApiClient,
    context: ReadonlySignal<IntegrationContext | null>,
    store: IntegrationPreferenceStore,
    /** Shown apps; defaults to the whole catalog. */
    definitions: readonly IntegrationEntry[] = INTEGRATIONS,
  ) => {
    const states = signal(initialIntegrationStates());
    const layout = new IntegrationLayoutModel(api, context, store),
      loading = signal(false);
    let controller: AbortController | null = null;
    const entries = computed(() =>
      definitions.map((entry) => {
        const state = states.value[entry.id],
          effective = layout.effective.value[entry.id],
          choices = layout.preferences.value[entry.id],
          verified = context.value?.verified === true;
        const available = {
          navigation: state.connected,
          workTab: state.connected && verified,
          mailActions: state.ready && verified,
          suggestions: state.canSuggest && verified,
        };
        const view = WORK_VIEWS[entry.workView];
        const labels = {
          navigation: "Show in Settings",
          workTab: `Show ${view.label} in the sidebar`,
          suggestions: "Suggest next steps from email",
          mailActions: `Show “${entry.action.label}” in More actions`,
        };
        // Calendar always sits in the sidebar, so only Tasks offers a sidebar choice.
        const placements = (
          ["navigation", "workTab", "suggestions", "mailActions"] as IntegrationPlacement[]
        )
          .filter((field) => field !== "workTab" || view.id !== "calendar")
          .map((field) => ({
            field,
            label: labels[field],
            checked: choices[field],
            available: available[field],
          }));
        return {
          ...entry,
          ...state,
          ...effective,
          choices,
          available,
          placements,
          setupHint:
            state.connected && !verified
              ? "Verify your email to use connected work and actions."
              : state.setupHint,
          view,
        };
      }),
    );
    const navigation = computed(() =>
      entries.value.filter((entry) => entry.available.navigation && entry.navigation),
    );
    const mailActions = computed(() =>
      entries.value.filter((entry) => entry.available.mailActions && entry.mailActions),
    );
    const workTabs = computed(() =>
      Object.values(WORK_VIEWS).filter((view) =>
        entries.value.some(
          (entry) => entry.view.id === view.id && entry.available.workTab && entry.workTab,
        ),
      ),
    );
    const suggestionCapabilities = computed(() => {
      const enabled = entries.value.filter(
        (entry) => entry.available.suggestions && entry.suggestions,
      );
      const task = enabled.find((entry) => entry.suggestion === "task");
      return {
        task: Boolean(task),
        taskDueDate: task?.taskDueDate ?? false,
        calendar: enabled.some((entry) => entry.suggestion === "calendar"),
      };
    });
    async function refresh() {
      const key = context.peek()?.authorityKey;
      if (!key) return;
      controller?.abort();
      const request = new AbortController();
      controller = request;
      loading.value = true;
      states.value = initialIntegrationStates();
      const current = () => !request.signal.aborted && context.peek()?.authorityKey === key;
      await Promise.all(
        definitions.map(async ({ id, read }) => {
          try {
            const state = await read(api, request.signal);
            if (current()) states.value = { ...states.peek(), [id]: state };
          } catch (caught) {
            if (current())
              states.value = {
                ...states.peek(),
                [id]: {
                  ...unknownIntegration(),
                  label: "Could not check connection",
                  error: errorMessage(caught),
                },
              };
          }
        }),
      );
      if (current()) loading.value = false;
    }
    effect(() => {
      const scope = context.value;
      controller?.abort();
      states.value = initialIntegrationStates();
      loading.value = false;
      if (scope) {
        void refresh();
      }
      return () => controller?.abort();
    });
    return {
      entries,
      navigation,
      mailActions,
      workTabs,
      suggestionCapabilities,
      loading,
      layout,
      storageError: layout.error,
      refresh: async () => {
        await Promise.all([refresh(), layout.check()]);
      },
      setPlacement: layout.setPlacement,
    };
  },
);
export type IntegrationsModel = InstanceType<typeof IntegrationsModel>;
