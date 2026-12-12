import { computed, createModel, effect, signal } from "@preact/signals-core";
import { errorMessage, type ApiClient } from "../api/client.ts";
import {
  acceptAddressGrant,
  addressGrantInput,
  createAddressGrant,
  declineAddressGrant,
  listAddressGrants,
  reviewAddressGrant,
  revokeAddressGrant,
  type AddressGrant,
  type AddressGrantReview,
} from "../contracts/address-grants.ts";
import type { AuthPort } from "../auth/port.ts";
import type { SessionModel } from "./session.ts";

type Listing = {
  organizationId: string;
  canManage: boolean;
  domains: { id: string; name: string }[];
  grants: AddressGrant[];
  limit: number;
};
type Field = "domainId" | "localPart" | "name" | "email";

/**
 * Addresses this workspace gives people on its domains (ADR 0190). Each load is
 * bound to one workspace; replies for an earlier workspace are discarded, and
 * every write names the workspace the admin reviewed.
 */
export const AddressGrantsModel = createModel((api: ApiClient) => {
  const listing = signal<Listing | null>(null);
  const busy = signal(false);
  const error = signal<string | null>(null);
  const notice = signal<string | null>(null);
  const fields = {
    domainId: signal(""),
    localPart: signal(""),
    name: signal(""),
    email: signal(""),
  };
  const errors = signal<Partial<Record<Field, string>>>({});
  let workspace: string | null = null;
  let inflight: AbortController | null = null;
  effect(() => () => inflight?.abort());

  const active = computed(() =>
    (listing.value?.grants ?? []).filter((g) => g.state === "pending" || g.state === "active"),
  );
  const atLimit = computed(() => active.value.length >= (listing.value?.limit ?? 0));

  function resetForm() {
    fields.localPart.value = "";
    fields.name.value = "";
    fields.email.value = "";
    errors.value = {};
  }

  async function load(organizationId: string | null) {
    inflight?.abort();
    if (workspace !== organizationId) {
      resetForm();
      notice.value = null;
    }
    workspace = organizationId;
    listing.value = null;
    error.value = null;
    if (!organizationId) return;
    const controller = new AbortController();
    inflight = controller;
    try {
      const result = await api.call(listAddressGrants, { signal: controller.signal });
      if (controller.signal.aborted || workspace !== organizationId) return;
      if (result.organizationId !== organizationId) return;
      listing.value = result;
      if (!result.domains.some((d) => d.id === fields.domainId.peek()))
        fields.domainId.value = result.domains[0]?.id ?? "";
    } catch (caught) {
      if (!controller.signal.aborted) error.value = errorMessage(caught);
    }
  }

  async function give() {
    const reviewed = listing.peek();
    if (!reviewed || busy.peek()) return false;
    const parsed = addressGrantInput.safeParse({
      organizationId: reviewed.organizationId,
      domainId: fields.domainId.peek(),
      localPart: fields.localPart.peek(),
      name: fields.name.peek(),
      email: fields.email.peek(),
    });
    if (!parsed.success) {
      const next: Partial<Record<Field, string>> = {};
      for (const issue of parsed.error.issues) {
        const key = issue.path[0] as Field;
        next[key] ??= issue.message;
      }
      errors.value = next;
      return false;
    }
    errors.value = {};
    busy.value = true;
    error.value = null;
    notice.value = null;
    try {
      const { grant } = await api.call(createAddressGrant, { body: parsed.data });
      if (workspace !== reviewed.organizationId) return false;
      resetForm();
      notice.value = `Invitation sent to ${grant.email} for ${grant.address}.`;
      await load(reviewed.organizationId);
      return true;
    } catch (caught) {
      if (workspace === reviewed.organizationId) error.value = errorMessage(caught);
      return false;
    } finally {
      busy.value = false;
    }
  }

  async function revoke(id: string) {
    const reviewed = listing.peek();
    if (!reviewed || busy.peek()) return false;
    busy.value = true;
    error.value = null;
    notice.value = null;
    try {
      const { grant } = await api.call(revokeAddressGrant, {
        params: { id },
        body: { organizationId: reviewed.organizationId },
      });
      if (workspace !== reviewed.organizationId) return false;
      notice.value = `${grant.address} no longer belongs to ${grant.name}.`;
      await load(reviewed.organizationId);
      return true;
    } catch (caught) {
      if (workspace === reviewed.organizationId) error.value = errorMessage(caught);
      return false;
    } finally {
      busy.value = false;
    }
  }

  return { listing, active, atLimit, busy, error, notice, fields, errors, load, give, revoke };
});
export type AddressGrantsModel = InstanceType<typeof AddressGrantsModel>;

export type AddressGrantStatus =
  | "idle"
  | "loading"
  | "ready"
  | "error"
  | "accepted"
  | "declined"
  | "unavailable";

/**
 * The invited person's review of one address (ADR 0190). Bound to the signed-in,
 * verified account and the link's grant: a changed account or link discards
 * late replies, and a decided grant stays decided for this page.
 */
export const AddressGrantReviewModel = createModel((api: ApiClient, session: SessionModel) => {
  const status = signal<AddressGrantStatus>("idle");
  const review = signal<AddressGrantReview | null>(null);
  const result = signal<{ organizationId: string; address: string } | null>(null);
  const busy = signal(false);
  const error = signal<string | null>(null);
  const notice = signal<string | null>(null);
  const verificationPending = signal(false);
  let target: string | null = null;
  let generation = 0;

  const key = () => `${session.user.peek()?.id ?? ""}:${target ?? ""}`;

  async function load(id: string | null = target) {
    target = id;
    const version = ++generation,
      user = session.user.peek();
    review.value = null;
    result.value = null;
    error.value = null;
    if (!id || !user || !user.emailVerified) {
      status.value = "idle";
      return;
    }
    status.value = "loading";
    try {
      const details = await api.call(reviewAddressGrant, { params: { id } });
      if (version !== generation) return;
      review.value = details;
      status.value = "ready";
    } catch (caught) {
      if (version !== generation) return;
      const message = errorMessage(caught);
      error.value = message;
      status.value = /no longer available/i.test(message) ? "unavailable" : "error";
    }
  }

  // Signing in, out or verifying in another tab re-reads the same link.
  let seen: string | null = null;
  effect(() => {
    const user = session.user.value;
    const now = `${user?.id ?? ""}:${user?.emailVerified ? 1 : 0}`;
    if (now === seen) return;
    seen = now;
    if (target) void load(target);
  });

  async function decide(kind: "accept" | "decline") {
    const reviewed = review.peek();
    if (!reviewed || busy.peek() || status.peek() !== "ready") return false;
    const version = generation,
      before = key();
    busy.value = true;
    error.value = null;
    try {
      if (kind === "accept") {
        const accepted = await api.call(acceptAddressGrant, {
          params: { id: reviewed.id },
          body: undefined,
        });
        if (version !== generation || before !== key()) return false;
        result.value = { organizationId: accepted.organizationId, address: accepted.address };
        status.value = "accepted";
      } else {
        await api.call(declineAddressGrant, { params: { id: reviewed.id }, body: undefined });
        if (version !== generation || before !== key()) return false;
        status.value = "declined";
      }
      return true;
    } catch (caught) {
      if (version === generation) {
        error.value = errorMessage(caught);
        // A failed write needs a fresh read before another decision.
        void load(reviewed.id);
      }
      return false;
    } finally {
      busy.value = false;
    }
  }

  async function sendVerification(auth: AuthPort, callbackURL: string) {
    const user = session.user.peek();
    if (!user || user.emailVerified || verificationPending.peek()) return false;
    verificationPending.value = true;
    error.value = null;
    notice.value = null;
    try {
      await auth.sendVerificationEmail(user.email, callbackURL);
      notice.value = "Verification email sent. Open the link, then refresh verification.";
      return true;
    } catch (caught) {
      error.value = errorMessage(caught);
      return false;
    } finally {
      verificationPending.value = false;
    }
  }

  return {
    status,
    review,
    result,
    busy,
    error,
    notice,
    verificationPending,
    load,
    accept: () => decide("accept"),
    decline: () => decide("decline"),
    sendVerification,
  };
});
export type AddressGrantReviewModel = InstanceType<typeof AddressGrantReviewModel>;
