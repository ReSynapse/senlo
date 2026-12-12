import {
  batch,
  computed,
  createModel,
  effect,
  signal,
  type ReadonlySignal,
} from "@preact/signals-core";
import { ApiError, errorMessage, type ApiClient } from "../api/client.ts";
import {
  defaultIntegrationPreferences,
  getIntegrationLayout,
  putIntegrationLayout,
  integrationPreferencesSchema,
  savedIntegrationPreferencesSchema,
  type IntegrationLayout,
  type IntegrationId,
  type IntegrationPlacement,
  type IntegrationPreferences,
  type SaveIntegrationLayout,
} from "../contracts/integration-layout.ts";

export interface IntegrationContext {
  storageKey: string;
  authorityKey: string;
  userId: string;
  organizationId: string;
}
export interface IntegrationPreferenceStore {
  read(key: string): string | null;
}
const same = (left: IntegrationPreferences, right: IntegrationPreferences) =>
  JSON.stringify(left) === JSON.stringify(right);
const fields: IntegrationPlacement[] = ["navigation", "mailActions", "workTab", "suggestions"];
/** Personal layout sync. Reads never write; unknown saves require a check before exact retry. */
export const IntegrationLayoutModel = createModel(
  (
    api: ApiClient,
    context: ReadonlySignal<IntegrationContext | null>,
    legacyStore: IntegrationPreferenceStore,
  ) => {
    const preferences = signal(defaultIntegrationPreferences()),
      confirmed = signal<IntegrationPreferences | null>(null),
      saved = signal<IntegrationLayout | null>(null),
      ready = signal(false),
      busy = signal(false),
      error = signal<string | null>(null),
      notice = signal<string | null>(null),
      needsMigration = signal(false),
      pending = signal<SaveIntegrationLayout | null>(null),
      checked = signal(false);
    let controller = new AbortController(),
      epoch = 0,
      legacy: IntegrationPreferences | null = null,
      legacyNotice: string | null = null;
    const current = (version: number, key: string) =>
      version === epoch && !controller.signal.aborted && context.peek()?.authorityKey === key;
    const effective = computed(() => {
      const base = confirmed.value,
        desired = preferences.value,
        result = defaultIntegrationPreferences();
      for (const id of ["notion"] as const)
        for (const field of fields)
          result[id][field] = Boolean(ready.value && base?.[id][field] && desired[id][field]);
      return result;
    });
    function adopt(layout: IntegrationLayout | null) {
      saved.value = layout;
      preferences.value = layout?.preferences ?? legacy ?? defaultIntegrationPreferences();
      confirmed.value = preferences.peek();
      pending.value = null;
      checked.value = false;
      needsMigration.value = layout === null && legacy !== null;
      ready.value = true;
    }
    async function check() {
      const scope = context.peek();
      if (!scope || busy.peek()) return false;
      const version = epoch;
      busy.value = true;
      error.value = null;
      try {
        const { layout } = await api.call(getIntegrationLayout, {
          query: { userId: scope.userId, organizationId: scope.organizationId },
          signal: controller.signal,
        });
        if (!current(version, scope.authorityKey)) return false;
        const request = pending.peek();
        if (request && (layout?.revision ?? null) === request.revision) {
          // The original request may still arrive. Only an exact CAS retry is safe.
          saved.value = layout;
          checked.value = true;
          ready.value = true;
          notice.value = "This change is not confirmed. Retry the same save.";
        } else {
          const accepted =
            request &&
            layout &&
            layout.revision === (request.revision ?? 0) + 1 &&
            same(layout.preferences, request.preferences);
          adopt(layout);
          notice.value = request
            ? accepted
              ? "Layout saved across devices."
              : "The saved layout changed. Review your choices again."
            : layout === null
              ? legacyNotice
              : null;
        }
        return true;
      } catch (caught) {
        if (current(version, scope.authorityKey)) error.value = errorMessage(caught);
        return false;
      } finally {
        if (current(version, scope.authorityKey)) busy.value = false;
      }
    }
    async function save(request: SaveIntegrationLayout, retry = false) {
      const scope = context.peek();
      if (!scope || busy.peek() || !ready.peek() || (pending.peek() && (!retry || !checked.peek())))
        return false;
      const version = epoch;
      batch(() => {
        preferences.value = request.preferences;
        pending.value = request;
        checked.value = false;
        busy.value = true;
        error.value = null;
        notice.value = null;
      });
      try {
        const { layout } = await api.call(putIntegrationLayout, {
          query: { userId: scope.userId, organizationId: scope.organizationId },
          body: request,
          signal: controller.signal,
        });
        if (!current(version, scope.authorityKey)) return false;
        if (
          layout.revision !== (request.revision ?? 0) + 1 ||
          !same(layout.preferences, request.preferences)
        )
          throw Error("Changed layout receipt.");
        adopt(layout);
        notice.value = "Layout saved across devices.";
        return true;
      } catch (caught) {
        if (current(version, scope.authorityKey))
          error.value =
            caught instanceof ApiError && caught.status === 409
              ? "Your layout changed on another device. Check the saved layout before continuing."
              : "Your layout save could not be confirmed. Check the saved layout before continuing.";
        return false;
      } finally {
        if (current(version, scope.authorityKey)) busy.value = false;
      }
    }
    effect(() => {
      const scope = context.value;
      epoch++;
      controller.abort();
      controller = new AbortController();
      batch(() => {
        preferences.value = defaultIntegrationPreferences();
        confirmed.value = null;
        saved.value = null;
        ready.value = false;
        busy.value = false;
        error.value = null;
        notice.value = null;
        pending.value = null;
        checked.value = false;
        needsMigration.value = false;
      });
      legacy = null;
      legacyNotice = null;
      if (scope) {
        try {
          const raw = legacyStore.read(scope.storageKey);
          if (raw) {
            if (raw.length > 4096) throw Error("Invalid legacy layout.");
            legacy = savedIntegrationPreferencesSchema.parse(JSON.parse(raw));
          }
        } catch {
          legacyNotice = "This browser’s previous layout could not be read. Review your choices.";
          notice.value = legacyNotice;
        }
        void check();
      }
      return () => {
        epoch++;
        controller.abort();
      };
    });
    return {
      preferences,
      effective,
      ready,
      busy,
      error,
      notice,
      needsMigration,
      hasPending: computed(() => pending.value !== null),
      canEdit: computed(() => ready.value && !busy.value && !pending.value),
      canRetry: computed(() => !!pending.value && checked.value && !busy.value),
      check,
      setPlacement(id: IntegrationId, field: IntegrationPlacement, value: boolean) {
        if (!ready.peek() || busy.peek() || pending.peek()) return Promise.resolve(false);
        const before = preferences.peek();
        return save({
          revision: saved.peek()?.revision ?? null,
          preferences: { ...before, [id]: { ...before[id], [field]: value } },
        });
      },
      saveBrowserLayout() {
        if (!needsMigration.peek()) return Promise.resolve(false);
        return save({
          revision: null,
          preferences: integrationPreferencesSchema.parse(preferences.peek()),
        });
      },
      retry() {
        const request = pending.peek();
        return request && checked.peek() ? save(request, true) : Promise.resolve(false);
      },
    };
  },
);
export type IntegrationLayoutModel = InstanceType<typeof IntegrationLayoutModel>;
