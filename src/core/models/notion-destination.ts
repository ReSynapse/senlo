import { computed, createModel, effect, signal, type ReadonlySignal } from "@preact/signals-core";
import type { z } from "zod";
import { ApiError, type ApiClient } from "../api/client.ts";
import * as c from "../contracts/notion.ts";
import {
  notionFieldMappingSchema,
  notionId,
  type NotionFieldMapping,
  type NotionMapping,
} from "../contracts/notion-types.ts";
import { createForm } from "./form.ts";
import type { NotionConnectionContext } from "./notion-connection.ts";

type Settings = z.output<typeof c.getNotionSettings.response>;
type Source = z.output<typeof c.inspectNotionDataSource.response>;
type Choice = z.output<typeof c.searchNotionDataSources.response>["choices"][number];
const blank: NotionFieldMapping = {
  title: "",
  project: null,
  assignees: null,
  due: null,
  source: "",
  reference: "",
};
export const notionFieldRoles = [
  { key: "title", label: "Task title", type: "title", required: true },
  { key: "project", label: "Project", type: "relation", required: false },
  { key: "assignees", label: "Assignees", type: "people", required: false },
  { key: "due", label: "Due date", type: "date", required: false },
  { key: "source", label: "Email source link", type: "url", required: true },
  { key: "reference", label: "Recovery reference", type: "rich_text", required: true },
] as const;
type Review = {
  body: z.output<typeof c.saveNotionMappingInput>;
  source: Source;
  connectionKey: string;
};
const connectionKey = (settings: Settings | null) =>
  JSON.stringify([
    settings?.connection?.id,
    settings?.connection?.workspaceId,
    settings?.connection?.revision,
    settings?.connection?.state,
  ]);
const publicError = (error: unknown) =>
  error instanceof ApiError
    ? error.message
    : "Notion destination could not be confirmed. Refresh status before continuing.";

export const NotionDestinationModel = createModel(
  (
    api: ApiClient,
    context: ReadonlySignal<NotionConnectionContext | null>,
    settings: ReadonlySignal<Settings | null>,
    refreshSettings: () => Promise<boolean>,
    newId: () => string,
    externalBusy: ReadonlySignal<boolean>,
  ) => {
    const query = signal(""),
      dataSourceId = signal(""),
      sources = signal<Choice[]>([]),
      nextCursor = signal<string | null>(null),
      complete = signal(false),
      inspected = signal<Source | null>(null),
      review = signal<Review | null>(null),
      saved = signal<NotionMapping | null>(null),
      busy = signal(false),
      stale = signal(false),
      error = signal<string | null>(null),
      notice = signal("");
    let epoch = 0,
      controller = new AbortController(),
      lastQuery = "",
      inspectedConnection = "";
    const cursors = new Set<string>();
    const current = (version: number) =>
      version === epoch && !controller.signal.aborted && Boolean(context.peek());
    const canAdmin = computed(
      () =>
        Boolean(context.value) &&
        Boolean(settings.value?.canManage) &&
        !busy.value &&
        !externalBusy.value &&
        !stale.value,
    );
    const canManage = computed(
      () =>
        Boolean(context.value) &&
        Boolean(settings.value?.canManage) &&
        Boolean(settings.value?.available) &&
        settings.value?.connection?.state === "active" &&
        !busy.value &&
        !externalBusy.value &&
        !stale.value,
    );
    const canSave = computed(
      () =>
        canManage.value &&
        Boolean(review.value) &&
        review.value?.connectionKey === connectionKey(settings.value) &&
        review.value?.body.revision === (settings.value?.mapping?.revision ?? null),
    );
    const form = createForm(notionFieldMappingSchema, { ...blank }, async (fields) => {
      if (!canManage.peek()) return false;
      const source = inspected.peek(),
        state = settings.peek(),
        connection = state?.connection;
      if (!source || !connection || inspectedConnection !== connectionKey(state)) {
        error.value = "Inspect the current database before reviewing its fields.";
        return false;
      }
      for (const role of notionFieldRoles) {
        const selected = fields[role.key];
        if (
          selected &&
          !source.properties.some(
            (property) => property.id === selected && property.type === role.type,
          )
        ) {
          error.value = "Choose an available property of the right type for each field.";
          return false;
        }
      }
      review.value = {
        source,
        connectionKey: connectionKey(state),
        body: {
          id: state!.mapping?.id ?? newId(),
          connectionId: connection.id,
          connectionRevision: connection.revision,
          dataSourceId: source.id,
          fields: { ...fields },
          enabled: true,
          revision: state!.mapping?.revision ?? null,
        },
      };
      error.value = null;
      return true;
    });
    effect(() => {
      const active = context.value;
      controller.abort();
      controller = new AbortController();
      epoch++;
      query.value = "";
      dataSourceId.value = "";
      sources.value = [];
      nextCursor.value = null;
      complete.value = false;
      inspected.value = null;
      review.value = null;
      saved.value = null;
      busy.value = false;
      stale.value = false;
      error.value = null;
      notice.value = active ? "" : "Choose a workspace to manage Notion.";
      lastQuery = "";
      inspectedConnection = "";
      cursors.clear();
      form.reset({ cancelPending: true });
      return () => controller.abort();
    });
    async function search(more = false) {
      if (!canManage.peek()) return false;
      const q = query.peek().trim(),
        cursor = more ? nextCursor.peek() : null,
        version = epoch;
      if (more && (!cursor || q !== lastQuery)) return false;
      busy.value = true;
      error.value = null;
      review.value = null;
      if (!more) {
        sources.value = [];
        cursors.clear();
        nextCursor.value = null;
        complete.value = false;
      }
      try {
        const page = await api.call(c.searchNotionDataSources, {
          query: { q, ...(cursor ? { cursor } : {}) },
          signal: controller.signal,
        });
        if (!current(version) || q !== query.peek().trim()) return false;
        if (page.nextCursor && cursors.has(page.nextCursor)) throw new Error("Repeated cursor.");
        if (page.nextCursor) cursors.add(page.nextCursor);
        const entries = new Map((more ? sources.peek() : []).map((source) => [source.id, source]));
        for (const source of page.choices) entries.set(source.id, source);
        const capped = entries.size > 1000;
        sources.value = [...entries.values()].slice(0, 1000);
        nextCursor.value = capped ? null : page.nextCursor;
        complete.value = !capped && page.complete;
        lastQuery = q;
        notice.value = capped ? "Refine the database name to see more results." : "";
        return true;
      } catch (caught) {
        if (current(version)) error.value = publicError(caught);
        return false;
      } finally {
        if (current(version)) busy.value = false;
      }
    }
    async function inspect(id = dataSourceId.peek()) {
      if (!canManage.peek()) return false;
      const parsed = notionId.safeParse(id),
        version = epoch,
        key = connectionKey(settings.peek());
      if (!parsed.success) {
        error.value = "Choose a database or enter a valid data source ID.";
        return false;
      }
      busy.value = true;
      error.value = null;
      review.value = null;
      try {
        const source = await api.call(c.inspectNotionDataSource, {
          params: { id: parsed.data },
          signal: controller.signal,
        });
        if (!current(version)) return false;
        if (source.id !== parsed.data || key !== connectionKey(settings.peek()))
          throw new Error("Changed destination.");
        inspected.value = source;
        inspectedConnection = key;
        dataSourceId.value = source.id;
        const existing = settings.peek()?.mapping;
        form.reset({ cancelPending: true });
        const initial =
          existing?.dataSourceId === source.id
            ? existing.fields
            : {
                ...blank,
                title: source.properties.find((property) => property.type === "title")?.id ?? "",
                source:
                  source.properties.find(
                    (property) =>
                      property.type === "url" &&
                      /^(source|email source|source link)$/i.test(property.name),
                  )?.id ?? "",
                reference:
                  source.properties.find(
                    (property) =>
                      property.type === "rich_text" &&
                      /^(reference|recovery reference|resynapse reference)$/i.test(property.name),
                  )?.id ?? "",
              };
        for (const role of notionFieldRoles) form.fields[role.key].value = initial[role.key];
        return true;
      } catch (caught) {
        if (current(version)) error.value = publicError(caught);
        return false;
      } finally {
        if (current(version)) busy.value = false;
      }
    }
    async function write(body: z.output<typeof c.saveNotionMappingInput>) {
      const version = epoch;
      if (!(body.enabled ? canManage.peek() : canAdmin.peek())) return false;
      busy.value = true;
      error.value = null;
      notice.value = "";
      let positive: NotionMapping | null = null;
      try {
        const result = await api.call(c.saveNotionMapping, { body, signal: controller.signal });
        if (!current(version)) return false;
        if (
          result.mapping.id !== body.id ||
          result.mapping.connectionId !== body.connectionId ||
          result.mapping.dataSourceId !== body.dataSourceId ||
          result.mapping.revision !== (body.revision === null ? 0 : body.revision + 1) ||
          result.mapping.enabled !== body.enabled ||
          JSON.stringify(result.mapping.fields) !== JSON.stringify(body.fields)
        )
          throw new Error("Destination receipt did not match.");
        positive = result.mapping;
        saved.value = positive;
        review.value = null;
      } catch (caught) {
        if (!current(version)) return false;
        const refreshed = await refreshSettings().catch(() => false);
        if (!current(version)) return false;
        const mapping = settings.peek()?.mapping;
        if (
          refreshed &&
          mapping?.id === body.id &&
          mapping.dataSourceId === body.dataSourceId &&
          mapping.revision === (body.revision === null ? 0 : body.revision + 1) &&
          mapping.enabled === body.enabled &&
          JSON.stringify(mapping.fields) === JSON.stringify(body.fields)
        ) {
          positive = mapping;
          saved.value = mapping;
          review.value = null;
        } else {
          error.value = publicError(caught);
          stale.value = true;
          busy.value = false;
          return false;
        }
      }
      try {
        if (!(await refreshSettings())) throw new Error("Status refresh failed.");
        if (!current(version)) return false;
        saved.value = settings.peek()?.mapping ?? null;
        notice.value = positive?.enabled ? "Task destination saved." : "Task creation paused.";
        return true;
      } catch {
        if (current(version)) {
          stale.value = true;
          error.value =
            "Destination saved, but status refresh failed. Refresh before another change.";
        }
        return Boolean(positive) && current(version);
      } finally {
        if (current(version)) busy.value = false;
      }
    }
    async function save() {
      const pending = review.peek();
      if (!pending || !canSave.peek()) return false;
      return write(pending.body);
    }
    async function pause() {
      if (!canAdmin.peek()) return false;
      const state = settings.peek(),
        mapping = state?.mapping,
        connection = state?.connection;
      if (!mapping || !connection) return false;
      return write({
        id: mapping.id,
        connectionId: connection.id,
        connectionRevision: connection.revision,
        dataSourceId: mapping.dataSourceId,
        fields: mapping.fields,
        enabled: false,
        revision: mapping.revision,
      });
    }
    async function refresh() {
      if (!context.peek() || busy.peek() || externalBusy.peek()) return false;
      const version = epoch;
      busy.value = true;
      try {
        const ok = await refreshSettings();
        if (!current(version)) return false;
        stale.value = !ok;
        if (ok) {
          error.value = null;
          saved.value = settings.peek()?.mapping ?? null;
          inspected.value = null;
          review.value = null;
        }
        return ok;
      } finally {
        if (current(version)) busy.value = false;
      }
    }
    return {
      query,
      dataSourceId,
      sources,
      nextCursor,
      complete,
      inspected,
      review,
      saved,
      busy,
      stale,
      error,
      notice,
      form,
      canManage,
      canConfigure: computed(
        () =>
          Boolean(context.value) &&
          Boolean(settings.value?.canManage) &&
          Boolean(settings.value?.available) &&
          settings.value?.connection?.state === "active",
      ),
      canPause: computed(
        () =>
          canAdmin.value &&
          Boolean(settings.value?.connection) &&
          Boolean(settings.value?.mapping?.enabled),
      ),
      canSave,
      search,
      inspect,
      save,
      pause,
      refresh,
      editReview: () => {
        if (!busy.peek()) review.value = null;
      },
      canLoadMore: computed(
        () => canManage.value && Boolean(nextCursor.value) && query.value.trim() === lastQuery,
      ),
    };
  },
);
export type NotionDestinationModel = InstanceType<typeof NotionDestinationModel>;
