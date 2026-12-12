import { computed, createModel, effect, signal, type ReadonlySignal } from "@preact/signals-core";
import { ApiError, errorMessage } from "../api/client.ts";
import type { OrganizationPort } from "../auth/organization-port.ts";
import type { AuthPort } from "../auth/port.ts";
import { validInvitationId } from "../auth/invitation-link.ts";
import type { InvitationDetails } from "../contracts/organizations.ts";
import type { SessionModel } from "./session.ts";
import type { LoadStatus } from "./load-status.ts";
import type { OrganizationsModel } from "./organizations.ts";

/** A reviewed invitation belongs to one current account and link. Server checks remain authority. */
export const InvitationModel = createModel(
  (
    port: OrganizationPort,
    target: ReadonlySignal<string | null>,
    session: SessionModel,
    organizations: OrganizationsModel,
  ) => {
    const invitation = signal<InvitationDetails | null>(null),
      status = signal<LoadStatus | "accepted" | "declined">("idle"),
      error = signal<string | null>(null),
      notice = signal<string | null>(null),
      busy = signal(false),
      verificationPending = signal(false);
    let generation = 0,
      request = 0;
    let receipt: { account: string; target: string; outcome: "accepted" | "declined" } | null =
      null;
    const eligible = computed(
      () =>
        session.status.value === "signed-in" &&
        !session.pending.value &&
        Boolean(session.user.value?.emailVerified),
    );
    const canAct = computed(
      () => eligible.value && status.value === "ready" && !busy.value && !organizations.busy.value,
    );
    const current = (version: number, id: string) =>
      generation === version && target.peek() === id && eligible.peek();
    async function load() {
      const id = target.peek();
      if (!id || !eligible.peek() || busy.peek() || receipt) return false;
      const version = generation,
        loading = ++request;
      invitation.value = null;
      error.value = null;
      status.value = "loading";
      if (!validInvitationId(id)) {
        status.value = "error";
        error.value = "This invitation link is invalid.";
        return false;
      }
      try {
        const details = await port.getInvitation(id);
        if (!current(version, id) || loading !== request) return false;
        if (
          details.id !== id ||
          details.email.toLowerCase() !== session.user.peek()?.email.toLowerCase() ||
          details.status !== "pending" ||
          !Number.isFinite(Date.parse(details.expiresAt)) ||
          Date.parse(details.expiresAt) <= Date.now()
        ) {
          status.value = "error";
          error.value = "This invitation is unavailable for your account or has expired.";
          return false;
        }
        invitation.value = details;
        status.value = "ready";
        return true;
      } catch (caught) {
        if (current(version, id) && loading === request) {
          status.value = "error";
          error.value =
            caught instanceof ApiError && caught.status === 400
              ? "This invitation is unavailable. It may have expired, been cancelled or already been used. Ask your teammate for a new link."
              : caught instanceof ApiError &&
                  caught.code === "you_are_not_the_recipient_of_the_invitation"
                ? "This invitation was sent to another recovery email. Use the account it was sent to."
                : errorMessage(caught);
        }
        return false;
      }
    }
    async function act(outcome: "accepted" | "declined") {
      const details = invitation.peek(),
        id = target.peek(),
        account = session.user.peek()?.id;
      if (!id || !details || !account || !canAct.peek()) return false;
      if (Date.parse(details.expiresAt) <= Date.now()) {
        invitation.value = null;
        status.value = "error";
        error.value = "This invitation has expired. Ask your teammate for a new one.";
        return false;
      }
      const version = generation;
      busy.value = true;
      request++;
      error.value = null;
      try {
        if (outcome === "accepted") {
          const ok = await organizations.joinInvitation(id, details.organizationId, () => {
            if (!current(version, id)) return false;
            receipt = { account, target: id, outcome };
            status.value = outcome;
            invitation.value = null;
            return true;
          });
          if (current(version, id) && !ok) {
            status.value = "error";
            invitation.value = null;
            error.value =
              organizations.error.peek() ||
              "Could not join. Refresh the invitation to check its status.";
          }
          if (
            current(version, id) &&
            receipt?.outcome === "accepted" &&
            organizations.activeId.peek() !== details.organizationId
          )
            notice.value = "You joined. Refresh workspaces after opening your inbox.";
          return current(version, id) && Boolean(receipt?.outcome === "accepted");
        }
        await port.rejectInvitation(id);
        if (!current(version, id)) return false;
        receipt = { account, target: id, outcome };
        status.value = outcome;
        invitation.value = null;
        return current(version, id);
      } catch (caught) {
        if (current(version, id)) {
          invitation.value = null;
          status.value = "error";
          error.value = errorMessage(caught);
        }
        return false;
      } finally {
        if (generation === version) busy.value = false;
      }
    }
    effect(() => {
      const id = target.value,
        account = session.user.value?.id;
      void session.revision.value;
      const ready = eligible.value;
      generation++;
      request++;
      busy.value = false;
      verificationPending.value = false;
      invitation.value = null;
      error.value = null;
      notice.value = null;
      if (receipt && (receipt.account !== account || receipt.target !== id)) receipt = null;
      status.value = receipt?.outcome ?? "idle";
      if (ready && id && !receipt) void load();
      return () => {
        generation++;
        request++;
        invitation.value = null;
        busy.value = false;
        verificationPending.value = false;
      };
    });
    return {
      invitation,
      status,
      error,
      notice,
      busy,
      canAct,
      verificationPending,
      load,
      accept: () => act("accepted"),
      decline: () => act("declined"),
      async sendVerification(auth: AuthPort, callbackURL: string) {
        const user = session.user.peek(),
          version = generation;
        if (!user || user.emailVerified || session.pending.peek() || verificationPending.peek())
          return false;
        verificationPending.value = true;
        error.value = null;
        notice.value = null;
        try {
          await auth.sendVerificationEmail(user.email, callbackURL);
          if (generation !== version) return false;
          notice.value = "Verification email sent. Open the link, then refresh verification.";
          return true;
        } catch (caught) {
          if (generation === version) error.value = errorMessage(caught);
          return false;
        } finally {
          if (generation === version) verificationPending.value = false;
        }
      },
    };
  },
);
export type InvitationModel = InstanceType<typeof InvitationModel>;
