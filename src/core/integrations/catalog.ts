import type { ApiClient } from "../api/client.ts";
import type { IntegrationId } from "../contracts/integration-layout.ts";
import { getNotionSettings } from "../contracts/notion.ts";
import type { Surface, Surfaces } from "../product-surfaces.ts";

export const WORK_VIEWS = {
  tasks: {
    id: "tasks",
    label: "Tasks",
    href: "/app/tasks",
    description: "View task requests prepared from email.",
  },
  calendar: {
    id: "calendar",
    label: "Calendar",
    href: "/app?view=calendar",
    description: "View events saved in your calendar.",
  },
} as const;
export type IntegrationIcon = "link" | "calendar";
export type IntegrationAction =
  | { kind: "notion-task"; label: string }
  | { kind: "link"; label: string; href: string };
export interface IntegrationState {
  connected: boolean;
  ready: boolean;
  canSuggest: boolean;
  label: string;
  setupHint: string | null;
  error: string | null;
  captured: boolean;
  taskDueDate: boolean;
}
interface IntegrationDefinition {
  name: string;
  /** The product surface that shows or hides this app (ADR 0164). */
  surface: Surface;
  href: string;
  icon: IntegrationIcon;
  description: string;
  action: IntegrationAction;
  workView: keyof typeof WORK_VIEWS;
  suggestion: "task" | "calendar";
  history: { label: string; href: string } | null;
  read(api: ApiClient, signal: AbortSignal): Promise<IntegrationState>;
}
/** Shipped definitions supply UI and registered review flows. Provider/mail text never does. */
const catalog: Record<IntegrationId, IntegrationDefinition> = {
  notion: {
    name: "Notion",
    surface: "notion",
    href: "/app/notion",
    icon: "link",
    description: "Turn conversations into reviewed tasks in your chosen database.",
    action: { kind: "notion-task", label: "Notion task" },
    workView: "tasks",
    suggestion: "task",
    history: { label: "Task history", href: WORK_VIEWS.tasks.href },
    async read(api, signal) {
      const result = await api.call(getNotionSettings, { signal });
      const connected = result.available && result.connection?.state === "active";
      const mapping = result.mapping;
      const ready =
        connected && Boolean(mapping?.enabled && mapping.connectionId === result.connection?.id);
      return {
        connected,
        ready,
        canSuggest: ready && result.canManage,
        label: connected
          ? "Connected"
          : result.connection?.state === "reconnect_required"
            ? "Reconnect required"
            : result.available
              ? "Not connected"
              : "Unavailable on this installation",
        setupHint: !connected
          ? null
          : !mapping
            ? result.canManage
              ? "Choose a task destination to enable task actions."
              : "A workspace admin needs to choose a task destination."
            : mapping.connectionId !== result.connection?.id
              ? result.canManage
                ? "Review your task destination to enable task actions."
                : "A workspace admin needs to review the task destination."
              : !mapping.enabled
                ? result.canManage
                  ? "Task creation is paused. Resume it in Notion settings."
                  : "Task creation is paused. Ask a workspace admin to resume it."
                : !result.canManage
                  ? "Email suggestions need a workspace admin."
                  : null,
        error: null,
        captured: result.mode === "captured",
        taskDueDate: ready && Boolean(mapping?.fields.due),
      };
    },
  },
};
export const INTEGRATIONS = Object.entries(catalog).map(([id, definition]) => ({
  id: id as IntegrationId,
  ...definition,
}));
export type IntegrationEntry = (typeof INTEGRATIONS)[number];
/** Apps whose surface is shown. Hidden apps supply no navigation, tabs, actions or suggestions. */
export const visibleIntegrations = (surfaces: Surfaces) =>
  INTEGRATIONS.filter((entry) => surfaces[entry.surface]);
export const unknownIntegration = (): IntegrationState => ({
  connected: false,
  ready: false,
  canSuggest: false,
  label: "Checking connection…",
  setupHint: null,
  error: null,
  captured: false,
  taskDueDate: false,
});
export const initialIntegrationStates = () =>
  Object.fromEntries(INTEGRATIONS.map(({ id }) => [id, unknownIntegration()])) as Record<
    IntegrationId,
    IntegrationState
  >;
