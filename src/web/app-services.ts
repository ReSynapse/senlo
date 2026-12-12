import { computed, effect } from "@preact/signals";
import { EventCreationModel } from "../core/models/event-creation.ts";
import { eventCreationContext } from "../core/models/event-creation-context.ts";
import { IntegrationsModel } from "../core/models/integrations.ts";
import { ChatModel } from "../core/models/chat.ts";
import { PushNotificationsModel } from "../core/models/push-notifications.ts";
import { pushDevice } from "./lib/push-device.ts";
import { EventRemindersModel } from "../core/models/event-reminders.ts";
import { CalendarsModel } from "../core/models/calendars.ts";
import { visibleIntegrations } from "../core/integrations/catalog.ts";
import { createQueryClient } from "../core/query/client.ts";
import { browserEventCreationStore } from "./lib/event-creation-store.ts";
import { surfaces } from "./lib/surfaces.ts";
import { integrationPreferences } from "./lib/integration-preferences.ts";
import type { AppServices, CoreServices } from "./services.ts";

/** The models only `/app` pages use. Loaded with those pages (`loadAppServices`),
 * so public pages do not download the query cache, event recovery or chat. */
export function createAppServices({ api, session, organizations }: CoreServices): AppServices {
  const queries = createQueryClient();
  const account = computed(() => session.user.value?.id ?? null);
  // Keys carry the account too; clearing also drops private rows from memory on sign-out.
  const notifications = new PushNotificationsModel(api, pushDevice);
  effect(() => {
    void account.value;
    queries.clear();
    // Whether this browser is on is per account.
    notifications.reset();
  });
  const eventCreations = new EventCreationModel(
    api,
    eventCreationContext(session, organizations),
    browserEventCreationStore,
    () => crypto.randomUUID(),
  );
  const integrationScope = eventCreationContext(session, organizations);
  const integrations = new IntegrationsModel(
    api,
    computed(() => {
      const scope = integrationScope.value,
        user = session.user.value,
        organizationId = organizations.activeId.value;
      return scope && user && organizationId
        ? {
            ...scope,
            userId: user.id,
            verified: user.emailVerified,
            organizationId,
          }
        : null;
    }),
    integrationPreferences,
    visibleIntegrations(surfaces),
  );
  const chat = new ChatModel(
    api,
    computed(() => {
      const user = session.user.value?.id,
        organizationId = organizations.activeId.value;
      return user && organizationId ? `${user}:${organizationId}` : null;
    }),
    () => crypto.randomUUID(),
  );
  const reminders = new EventRemindersModel(
    api,
    computed(() => integrationScope.value?.storageKey ?? null),
  );
  const calendars = new CalendarsModel(
    api,
    computed(() => integrationScope.value?.storageKey ?? null),
  );
  return { queries, eventCreations, integrations, chat, notifications, reminders, calendars };
}
