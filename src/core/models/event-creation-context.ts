import { computed } from "@preact/signals-core";
import type { OrganizationsModel } from "./organizations.ts";
import type { SessionModel } from "./session.ts";
import type { EventCreationContext } from "./event-creation.ts";

export function eventCreationContext(session: SessionModel, organizations: OrganizationsModel) {
  return computed<EventCreationContext | null>(() => {
    const user = session.user.value,
      org = organizations.activeId.value,
      role = organizations.myRole.value,
      revision = session.revision.value,
      sessionStatus = session.status.value,
      pending = session.pending.value,
      organizationStatus = organizations.status.value,
      organizationBusy = organizations.busy.value,
      switching = organizations.switching.value;
    return user &&
      org &&
      role &&
      sessionStatus === "signed-in" &&
      !pending &&
      organizationStatus === "ready" &&
      !organizationBusy &&
      !switching
      ? {
          storageKey: JSON.stringify([user.id, org]),
          authorityKey: JSON.stringify([user.id, org, role, revision, user.emailVerified]),
        }
      : null;
  });
}
