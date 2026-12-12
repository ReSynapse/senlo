import { computed } from "@preact/signals-core";
import { uuid } from "expo-modules-core";
import { CalendarsModel } from "../../../../src/core/models/calendars.ts";
import { EventRemindersModel } from "../../../../src/core/models/event-reminders.ts";
import { api, organizations, session } from "../services";

/** One account-and-workspace scope, like the web app's integration scope. */
const scope = computed(() => {
  const user = session.user.value?.id,
    workspace = organizations.activeId.value;
  return session.status.value === "signed-in" && user && workspace ? `${user}:${workspace}` : null;
});

/** The workspace's calendars and which ones this person shows (ADR 0237). */
export const calendars = new CalendarsModel(api, scope, () => uuid.v4());
/** Reminder choices and the reminders due now (ADR 0239). */
export const reminders = new EventRemindersModel(api, scope);
