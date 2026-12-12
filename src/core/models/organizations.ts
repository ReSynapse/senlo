import { computed, createModel, effect, signal, type ReadonlySignal } from "@preact/signals-core";
import { ApiError, errorMessage } from "../api/client.ts";
import type { OrganizationPort } from "../auth/organization-port.ts";
import {
  createOrganizationInput,
  hasRole,
  inviteInput,
  type FullOrganization,
  type OrganizationSummary,
  type Role,
} from "../contracts/organizations.ts";
import { createForm } from "./form.ts";
import type { LoadStatus } from "./load-status.ts";

/**
 * The organizations the user belongs to and the active one (with members and
 * invitations). App-wide like SessionModel; feature models reload when
 * `activeId` changes.
 */
export const OrganizationsModel = createModel(
  (port: OrganizationPort, currentUserId: ReadonlySignal<string | undefined>) => {
    const organizations = signal<OrganizationSummary[]>([]);
    const active = signal<FullOrganization | null>(null);
    const status = signal<LoadStatus>("idle");
    const error = signal<string | null>(null);
    const busy = signal(false);
    const switching = signal(false);
    const notice = signal<string | null>(null);

    let context = 0,
      loading = 0;
    async function refresh() {
      if (!currentUserId.peek()) return;
      const version = context,
        request = ++loading;
      const valid = () => version === context && request === loading;
      status.value = "loading";
      let readPhase = true;
      try {
        // Both reads only need the session, so they share one round trip.
        // The active organization can vanish under the session (removed,
        // left, deleted). Fall back to one the user still belongs to.
        const [list, initial] = await Promise.all([
          port.list(),
          port.active().catch((caught: unknown) => {
            // Only "you are not in that organization" means fall back; a network
            // blip must not move the session to another organization.
            if (caught instanceof ApiError && (caught.status === 403 || caught.status === 404))
              return null;
            throw caught;
          }),
        ]);
        let current = initial;
        if (version !== context || request !== loading) return;
        if (!current && list[0]) {
          // Fallback also changes server context; old membership is no longer usable.
          active.value = null;
          readPhase = false;
          await port.setActive(list[0].id);
          if (!valid()) return;
          readPhase = true;
          current = await port.active();
        }
        if (!valid()) return;
        organizations.value = list;
        active.value = current;
        status.value = "ready";
        error.value = null;
      } catch (caught) {
        if (valid()) {
          // A superseded read can restart in the current page context. A
          // cancelled selection write has an unknown outcome and stays manual.
          if (readPhase && caught instanceof Error && caught.name === "AbortError") {
            error.value = null;
            status.value = "idle";
          } else {
            error.value = errorMessage(caught);
            status.value = "error";
          }
        }
      }
    }

    async function load() {
      if (!busy.peek()) await refresh();
    }

    async function run(
      task: (current: () => boolean) => Promise<void>,
      options: { workspace?: boolean; committed?: string } = {},
    ): Promise<boolean> {
      if (busy.peek() || !currentUserId.peek()) return false;
      if (
        options.committed &&
        !options.workspace &&
        (status.peek() !== "ready" || !canManage.peek())
      )
        return false;
      const version = context;
      const current = () => version === context;
      busy.value = true;
      switching.value = Boolean(options.workspace);
      error.value = null;
      notice.value = null;
      if (options.workspace) {
        loading++;
        active.value = null;
        status.value = "loading";
      }
      try {
        await task(current);
        if (!current()) return false;
        if (options.committed) notice.value = options.committed;
        await refresh();
        return current() && (Boolean(options.committed) || status.peek() === "ready");
      } catch (caught) {
        if (current()) {
          error.value = errorMessage(caught);
          if (options.workspace) status.value = "error";
        }
        return false;
      } finally {
        if (current()) {
          busy.value = false;
          switching.value = false;
        }
      }
    }

    const myRole = computed(
      () => active.value?.members.find((member) => member.userId === currentUserId.value)?.role,
    );
    const activeId = computed(() => active.value?.id ?? null);
    const canManage = computed(() => hasRole(myRole.value, "owner", "admin"));

    function manageMember(
      memberId: string,
      task: (organizationId: string) => Promise<void>,
      committed: string,
    ) {
      const organization = active.peek();
      const member = organization?.members.find((item) => item.id === memberId);
      if (!member || member.userId === currentUserId.peek() || hasRole(member.role, "owner"))
        return Promise.resolve(false);
      return run(() => task(organization!.id), { committed });
    }

    const createOrganization = createForm(createOrganizationInput, { name: "" }, (value) =>
      run(
        async (current) => {
          const created = await port.create(value.name);
          if (!current()) return;
          createOrganization.reset();
          notice.value = "Organization created. Try again if it didn't open.";
          await port.setActive(created.id);
        },
        { workspace: true },
      ),
    );

    const invite = createForm(inviteInput, { email: "", role: "member" }, (value) =>
      run(
        async (current) => {
          await port.invite(value.email, value.role, active.peek()!.id);
          if (current()) invite.reset();
        },
        { committed: "Invitation sent. It appears below after the team refreshes." },
      ),
    );

    effect(() => {
      void currentUserId.value;
      context++;
      loading++;
      organizations.value = [];
      active.value = null;
      status.value = "idle";
      error.value = null;
      busy.value = false;
      switching.value = false;
      notice.value = null;
      createOrganization.reset({ cancelPending: true });
      invite.reset({ cancelPending: true });
      return () => {
        context++;
        loading++;
      };
    });
    effect(() => {
      void activeId.value;
      invite.reset({ cancelPending: true });
      notice.value = null;
    });

    return {
      organizations,
      active,
      status,
      error,
      busy,
      switching,
      notice,
      activeId,
      myRole,
      canManage,
      isOwner: computed(() => hasRole(myRole.value, "owner")),
      createOrganization,
      invite,
      load,
      switchTo: (organizationId: string) =>
        run(() => port.setActive(organizationId), { workspace: true }),
      removeMember: (memberId: string) =>
        manageMember(
          memberId,
          (organizationId) => port.removeMember(memberId, organizationId),
          "Member removed.",
        ),
      changeRole: (memberId: string, role: Role) =>
        role === "owner"
          ? Promise.resolve(false)
          : manageMember(
              memberId,
              (organizationId) => port.updateRole(memberId, role, organizationId),
              "Member role updated.",
            ),
      cancelInvitation: (invitationId: string) => {
        if (
          !active
            .peek()
            ?.invitations.some((item) => item.id === invitationId && item.status === "pending")
        )
          return Promise.resolve(false);
        return run(() => port.cancelInvitation(invitationId), {
          committed: "Invitation cancelled.",
        });
      },
      leave: (organizationId: string) => run(() => port.leave(organizationId), { workspace: true }),
      joinInvitation: (invitationId: string, organizationId: string, confirmed: () => boolean) =>
        run(
          async (current) => {
            await port.acceptInvitation(invitationId);
            // The provider changes active workspace during acceptance. Clear authority
            // before the write and never activate after an obsolete account/link result.
            if (!current() || !confirmed()) return;
            await port.setActive(organizationId).catch(() => undefined);
          },
          { workspace: true, committed: "Joined workspace." },
        ),
    };
  },
);

export type OrganizationsModel = InstanceType<typeof OrganizationsModel>;
