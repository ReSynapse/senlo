import { createModel, effect, signal } from "@preact/signals-core";
import { errorMessage } from "../api/client.ts";
import { appLinkInput } from "../contracts/agents.ts";
import type { CalendarEvent } from "../contracts/mail.ts";
import type { OrganizationsModel } from "./organizations.ts";
import type { MailModel } from "./mail.ts";
import type { CalendarModel } from "./calendar.ts";

/** Resolves a link after sign-in; the owned APIs remain authority. No platform navigation. */
export const AppLinkModel = createModel(
  (organizations: OrganizationsModel, mail: MailModel, calendar: CalendarModel) => {
    const busy = signal(false),
      error = signal<string | null>(null),
      event = signal<CalendarEvent | null>(null),
      targetWorkspace = signal<string | null>(null);
    let generation = 0;
    let switchingForLink: { version: number; workspace: string } | null = null;
    function cancel() {
      generation++;
      busy.value = false;
      event.value = null;
      error.value = null;
      switchingForLink = null;
    }
    effect(() => cancel);
    let observedWorkspace: string | null = null;
    effect(() => {
      const workspace = organizations.activeId.value;
      const ownTransition =
        !workspace &&
        organizations.switching.peek() &&
        switchingForLink?.version === generation &&
        switchingForLink.workspace === targetWorkspace.peek();
      if (
        observedWorkspace &&
        observedWorkspace !== workspace &&
        busy.peek() &&
        targetWorkspace.peek() !== workspace &&
        !ownTransition
      )
        cancel();
      observedWorkspace = workspace;
    });
    return {
      busy,
      error,
      event,
      targetWorkspace,
      cancel,
      async open(input: unknown) {
        const version = ++generation;
        busy.value = false;
        error.value = null;
        event.value = null;
        const parsed = appLinkInput.safeParse(input);
        if (!parsed.success) {
          error.value = "This link is invalid.";
          return false;
        }
        const target = parsed.data;
        const workspace = target.workspace || organizations.activeId.peek();
        targetWorkspace.value = workspace;
        if (
          !workspace ||
          !organizations.organizations.peek().some((item) => item.id === workspace)
        ) {
          error.value = "This workspace is unavailable or you no longer have access.";
          return false;
        }
        const current = () => generation === version && organizations.activeId.peek() === workspace;
        busy.value = true;
        try {
          if (organizations.activeId.peek() !== workspace) {
            switchingForLink = { version, workspace };
            if (!(await organizations.switchTo(workspace))) {
              if (version === generation)
                error.value = organizations.error.peek() || "Could not open this workspace.";
              return false;
            }
          }
          if (switchingForLink?.version === version) switchingForLink = null;
          if (!current()) return false;
          await mail.load();
          if (!current()) return false;
          if (mail.status.peek() !== "ready") {
            error.value =
              mail.error.peek() || "Could not load the workspace. Open the link again to retry.";
            return false;
          }
          if (target.mail) {
            const opened = await mail.openById(target.mail);
            if (!current()) return false;
            if (!opened) {
              error.value = mail.error.peek() || "Could not open this message.";
              mail.error.value = null;
            }
            return opened;
          }
          if (target.event) {
            const found = await calendar.read(target.event);
            if (!current()) return false;
            if (!found) {
              error.value = calendar.error.peek() || "Could not open this event.";
              return false;
            }
            calendar.focus(found.start);
            mail.view.value = "calendar";
            event.value = found;
          }
          return true;
        } catch (caught) {
          if (current()) error.value = errorMessage(caught);
          return false;
        } finally {
          if (switchingForLink?.version === version) switchingForLink = null;
          if (version === generation) busy.value = false;
        }
      },
    };
  },
);
