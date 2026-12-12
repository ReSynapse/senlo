import { useComputed, useModel, useSignal, useSignalEffect } from "@preact/signals";
import { For, Show } from "@preact/signals/utils";
import type { ReadonlySignal } from "@preact/signals";
import { Plus, Search } from "lucide-preact";
import { DomainsModel } from "../../core/models/domains.ts";
import type { MailSetup } from "../../core/contracts/domains.ts";
import type { ListedMailbox } from "../../core/contracts/mail.ts";
import { useServices } from "../services.ts";
import { PublicMailbox } from "../components/PublicMailbox.tsx";
import { MailRouting } from "../components/MailRouting.tsx";
import { surfaces } from "../lib/surfaces.ts";
import { Loading } from "../components/Loading.tsx";
import { Button } from "../components/Button.tsx";
import { PageHeader } from "../components/PageHeader.tsx";
import { FeedbackToast } from "../components/FeedbackToast.tsx";
import { Alert } from "../components/Alert.tsx";
import { usePressed } from "../lib/pressed.ts";
import { useRefreshOnReturn } from "../lib/use-refresh-on-return.ts";
/** Domain and order states in plain words; unknown states keep their own name. */
const STATE_LABELS: Record<string, string> = {
  pending: "Not verified yet",
  verified: "Verified",
  nameservers_pending: "Waiting for nameservers",
  active: "Ready",
  purchase_pending: "Waiting for payment",
  refund_required: "Refund needed",
  action_required: "Action needed",
};
const stateLabel = (state: string) => {
  const words = state.replaceAll("_", " ");
  return STATE_LABELS[state] ?? words.charAt(0).toUpperCase() + words.slice(1);
};

/** A DNS value with a small Copy action beside it. */
function CopyValue({ value, label }: { value: string; label: string }) {
  const copied = useSignal<"idle" | "copied" | "failed">("idle");
  return (
    <span class="dns-value">
      <code>{value}</code>
      <button
        type="button"
        class="quiet-button"
        aria-label={`Copy ${label}`}
        onClick={async () => {
          try {
            await navigator.clipboard.writeText(value);
            copied.value = "copied";
          } catch {
            copied.value = "failed";
          }
        }}
      >
        {copied.value === "copied"
          ? "Copied"
          : copied.value === "failed"
            ? "Select to copy"
            : "Copy"}
      </button>
    </span>
  );
}

export function Domains({
  reloadMail,
  mailboxes,
}: {
  reloadMail: () => Promise<void>;
  /** The mailbox list the mail page already holds, to show each domain's addresses. */
  mailboxes?: ReadonlySignal<ListedMailbox[]>;
}) {
  const { api, organizations, session } = useServices();
  const context = useComputed(() => {
    const account = session.user.value?.id,
      workspace = organizations.activeId.value,
      pending = session.pending.value,
      switching = organizations.busy.value;
    return account && workspace && !pending && !switching ? `${account}:${workspace}` : null;
  });
  const model = useModel(() => new DomainsModel(api, context));
  const pressed = usePressed(),
    running = (key: string) => pressed.busy(key, model.busy.value);
  const name = useSignal(""),
    search = useSignal(""),
    alias = useSignal("hello"),
    accepted = useSignal(false),
    addressRevision = useSignal(0),
    previousContext = useSignal(context.peek());
  const routingRevision = useComputed(() => model.revision.value + addressRevision.value);
  useSignalEffect(() => {
    const current = context.value;
    if (current === previousContext.peek()) return;
    previousContext.value = current;
    name.value = "";
    search.value = "";
    alias.value = "hello";
    accepted.value = false;
  });
  // A checked external setup stays on screen until its review is acted on.
  useRefreshOnReturn(
    () => model.load(),
    () =>
      !model.busy.peek() &&
      model.status.peek() !== "loading" &&
      !Object.keys(model.mailSetup.peek()).length,
  );
  const money = (amount: number | null, currency: string) =>
    amount === null
      ? "Unavailable"
      : new Intl.NumberFormat(undefined, { style: "currency", currency }).format(amount / 100);
  async function purchase(e: SubmitEvent) {
    e.preventDefault();
    const q = model.quote.peek();
    const amount = q?.registrationAmount;
    if (!q || amount === null || amount === undefined) return;
    const f = new FormData(e.currentTarget as HTMLFormElement);
    const registrant = {
      email: String(f.get("email")),
      phone: String(f.get("phone")),
      name: String(f.get("name")),
      address: String(f.get("address")),
      city: String(f.get("city")),
      region: String(f.get("region")),
      postalCode: String(f.get("postalCode")),
      country: String(f.get("country")),
    };
    const url = await pressed.press("checkout", () =>
      model.checkout({
        name: q.name,
        registrationAmount: amount,
        registrant,
        acceptTerms: true,
      }),
    );
    if (url) window.location.assign(url);
  }
  return (
    <section class="settings-page domain-page">
      <PageHeader
        title="Domains"
        description="Connect your business domain and manage its mailboxes and delivery."
      />
      <Show when={model.error}>{(error) => <Alert>{error}</Alert>}</Show>
      <Show when={() => model.status.value === "error"}>
        <div>
          <Button variant="secondary" disabled={model.busy.value} onClick={() => void model.load()}>
            Try again
          </Button>
        </div>
      </Show>
      <FeedbackToast message={model.notice} empty="" />
      <Show when={() => model.status.value === "loading"}>
        <Loading label="Loading domains…" />
      </Show>
      <PublicMailbox
        inline
        reloadMail={async () => {
          await reloadMail();
          addressRevision.value++;
        }}
      />
      <h2>Bring your domain</h2>
      <form
        class="domain-search"
        onSubmit={async (e) => {
          e.preventDefault();
          if (await pressed.press("connect", () => model.connect(name.peek()))) name.value = "";
        }}
      >
        <label>
          Domain you own
          <input
            required
            value={name.value}
            onInput={(e) => (name.value = e.currentTarget.value)}
            placeholder="yourname.com"
          />
        </label>
        <button
          class="primary-button"
          aria-busy={running("connect") || undefined}
          disabled={
            model.busy.value || model.status.value !== "ready" || !organizations.canManage.value
          }
        >
          <Plus size={16} />
          Connect domain
        </button>
      </form>
      <For each={model.domains}>
        {(d) => (
          <article class="domain-card">
            <div class="domain-heading">
              <h3>{d.name}</h3>
              <span class={`domain-state ${d.state}`}>{stateLabel(d.state)}</span>
            </div>
            <Show when={() => d.state === "pending"}>
              <p>Add this TXT record at your current DNS provider to prove ownership.</p>
              <dl class="dns-record">
                <dt>Type</dt>
                <dd>TXT</dd>
                <dt>Name</dt>
                <dd>
                  <CopyValue value={d.verificationName} label="record name" />
                </dd>
                <dt>Value</dt>
                <dd>
                  <CopyValue value={d.verificationValue} label="record value" />
                </dd>
              </dl>
              {/* The server checks ownership only through the registrar or for a domain set up
                  for external mail; offering the button elsewhere would always fail. */}
              <Show
                when={() =>
                  model.registrarAvailable.value || model.mailSetupDomains.value.includes(d.name)
                }
                fallback={
                  <p class="form-help">
                    This domain can't be checked yet.{" "}
                    {model.mailSetupDomains.value.length
                      ? `Right now it can connect ${model.mailSetupDomains.value.join(", ")}.`
                      : "Checking your own domains isn't set up here."}
                  </p>
                }
              >
                <button
                  class="secondary-button"
                  aria-busy={running(`verify:${d.id}`) || undefined}
                  disabled={
                    model.busy.value ||
                    model.status.value !== "ready" ||
                    !organizations.canManage.value
                  }
                  onClick={() => void pressed.press(`verify:${d.id}`, () => model.verify(d.id))}
                >
                  Verify ownership
                </button>
              </Show>
            </Show>
            <Show
              when={() =>
                model.mailSetupDomains.value.includes(d.name) &&
                ["verified", "nameservers_pending", "active"].includes(d.state)
              }
            >
              <div class="settings-form">
                <h4>Mail set up elsewhere</h4>
                <p>
                  Your DNS and the listed addresses are read without changes. Catch-all has not been
                  checked.
                </p>
                <button
                  class="secondary-button"
                  aria-busy={running(`check:${d.id}`) || undefined}
                  disabled={
                    model.busy.value ||
                    model.status.value !== "ready" ||
                    !organizations.canManage.value
                  }
                  onClick={() =>
                    void pressed.press(`check:${d.id}`, () => model.checkExternalSetup(d.id))
                  }
                >
                  Check setup
                </button>
                <Show<MailSetup | undefined> when={() => model.mailSetup.value[d.id]}>
                  {(inspection) => (
                    <div role="status">
                      <p>
                        {inspection.ownershipVerified
                          ? "Ownership verified"
                          : "Ownership not verified"}{" "}
                        · {inspection.senderReady ? "Sending ready" : "Sending not ready"} ·{" "}
                        {inspection.mxReady ? "Receiving ready" : "Receiving not ready"}
                      </p>
                      <p>
                        Addresses found:{" "}
                        {inspection.addresses.length ? inspection.addresses.join(", ") : "none yet"}
                      </p>
                      <Show when={() => inspection.canAdopt && d.state !== "active"}>
                        <button
                          class="primary-button"
                          aria-busy={running(`adopt:${d.id}`) || undefined}
                          disabled={
                            model.busy.value ||
                            model.status.value !== "ready" ||
                            !organizations.canManage.value
                          }
                          onClick={() =>
                            void pressed.press(`adopt:${d.id}`, () =>
                              model.adoptExternalSetup(d.id, inspection),
                            )
                          }
                        >
                          Use this setup
                        </button>
                      </Show>
                      <Show when={() => !inspection.canAdopt}>
                        <p>Fix what isn't ready at your DNS provider, then check again.</p>
                      </Show>
                      <Show when={() => d.state === "active"}>
                        <p>
                          Create a mailbox below for each address found. Other addresses won't
                          arrive here.
                        </p>
                      </Show>
                    </div>
                  )}
                </Show>
              </div>
            </Show>
            <Show
              when={() =>
                ["verified", "nameservers_pending"].includes(d.state) &&
                !model.mailSetupDomains.value.includes(d.name)
              }
            >
              <p>
                To receive mail here, move this domain's DNS to Cloudflare. Copy your website and
                other DNS records over first.
              </p>
              <Show when={() => d.nameservers.length > 0}>
                <ul>
                  {d.nameservers.map((ns) => (
                    <li key={ns}>
                      <code>{ns}</code>
                    </li>
                  ))}
                </ul>
              </Show>
              <button
                class="secondary-button"
                aria-busy={running(`setup:${d.id}`) || undefined}
                disabled={
                  model.busy.value ||
                  !model.registrarAvailable.value ||
                  model.status.value !== "ready" ||
                  !organizations.canManage.value
                }
                onClick={() => void pressed.press(`setup:${d.id}`, () => model.setup(d.id))}
              >
                {d.nameservers.length ? "Check mail setup" : "Set up Cloudflare mail"}
              </button>
            </Show>
            <Show when={() => d.state === "active" && Boolean(mailboxes)}>
              <ul class="domain-addresses" aria-label={`Addresses on ${d.name}`}>
                <For
                  each={() =>
                    (mailboxes?.value ?? []).filter((box) =>
                      box.address.toLowerCase().endsWith(`@${d.name.toLowerCase()}`),
                    )
                  }
                >
                  {(box) => <li>{box.address}</li>}
                </For>
              </ul>
            </Show>
            <Show when={() => d.state === "active"}>
              <form
                class="domain-search"
                onSubmit={async (e) => {
                  e.preventDefault();
                  const current = context.peek();
                  if (
                    (await pressed.press(`mailbox:${d.id}`, () =>
                      model.mailbox(d.id, alias.peek(), alias.peek()),
                    )) &&
                    current &&
                    current === context.peek()
                  ) {
                    alias.value = "";
                    await reloadMail();
                  }
                }}
              >
                <label>
                  New mailbox
                  <input
                    required
                    value={alias.value}
                    onInput={(e) => (alias.value = e.currentTarget.value)}
                  />
                  <small>@{d.name}</small>
                </label>
                <button
                  class="secondary-button"
                  aria-busy={running(`mailbox:${d.id}`) || undefined}
                  disabled={
                    model.busy.value ||
                    model.status.value !== "ready" ||
                    !organizations.canManage.value
                  }
                >
                  Create mailbox
                </button>
              </form>
            </Show>
            <Show
              when={() => d.state === "active" && !model.mailSetupDomains.value.includes(d.name)}
            >
              <MailRouting
                domain={d}
                context={context}
                revision={routingRevision}
                disabled={model.busy.value || !organizations.canManage.value}
              />
            </Show>
            <For each={() => model.orders.value.filter((order) => order.domainId === d.id)}>
              {(order) => (
                <div>
                  <p role="status">
                    Order: {stateLabel(order.state)} · {money(order.amount, order.currency)}
                    {order.state === "refund_required"
                      ? " — Registration did not complete. Contact support for your refund."
                      : order.state === "action_required"
                        ? " — Contact support to complete the registrar’s required action. Your purchase will not be repeated."
                        : ""}
                  </p>
                  <button
                    class="quiet-button"
                    aria-busy={running(`order:${order.id}`) || undefined}
                    disabled={
                      model.busy.value ||
                      model.status.value !== "ready" ||
                      !organizations.canManage.value
                    }
                    onClick={() =>
                      void pressed.press(`order:${order.id}`, () => model.refreshOrder(order.id))
                    }
                  >
                    Check order status
                  </button>
                </div>
              )}
            </For>
            <Show when={() => d.state === "purchase_pending"}>
              <p>Waiting for payment or registration. Refresh after checkout.</p>
              <button class="quiet-button" onClick={() => void model.load()}>
                Refresh status
              </button>
            </Show>
          </article>
        )}
      </For>
      {/* With a domain listed, its card already says what can be checked. */}
      <Show
        when={() =>
          !model.registrarAvailable.value &&
          model.status.value === "ready" &&
          model.domains.value.length === 0
        }
      >
        <p class="form-help">
          {model.mailSetupDomains.value.length
            ? `You can connect ${model.mailSetupDomains.value.join(", ")}.`
            : "Connecting your own domain isn't set up here yet."}
        </p>
      </Show>
      {surfaces.domainPurchase && (
        <>
          <div class="nav-divider" />
          <h2>Find a new domain</h2>
          <p>Live availability and registration prices come from Cloudflare Registrar.</p>
          <form
            class="domain-search"
            onSubmit={(e) => {
              e.preventDefault();
              accepted.value = false;
              void pressed.press("search", () => model.search(search.peek()));
            }}
          >
            <label>
              Search domains
              <input
                required
                value={search.value}
                onInput={(e) => (search.value = e.currentTarget.value)}
                placeholder="your-next-idea.com"
              />
            </label>
            <button
              class="secondary-button"
              aria-busy={running("search") || undefined}
              disabled={
                model.busy.value ||
                !model.registrarAvailable.value ||
                model.status.value !== "ready" ||
                !organizations.canManage.value
              }
            >
              <Search size={16} />
              Check availability
            </button>
          </form>
          <Show when={model.quote}>
            {(q) => (
              <div class="domain-card">
                <h3>{q.name}</h3>
                <p>
                  {q.registrable
                    ? `${money(q.registrationAmount, q.currency)} for the first year · ${money(q.renewalAmount, q.currency)} renewal estimate`
                    : "This domain is unavailable."}
                </p>
                <Show when={() => q.registrable && model.purchaseAvailable.value}>
                  <form class="settings-form" onSubmit={(e) => void purchase(e)}>
                    <h3>Registrant details</h3>
                    <p class="form-help">
                      Cloudflare requires these details to register your domain. Auto-renew is off.
                      Contact support before expiry to renew or transfer your domain. Successful
                      registrations are non-refundable.
                    </p>
                    {[
                      { key: "name", label: "Legal name" },
                      { key: "email", label: "Contact email", type: "email" },
                      { key: "phone", label: "Phone (+32.123456789)" },
                      { key: "address", label: "Street address" },
                      { key: "city", label: "City" },
                      { key: "region", label: "State or region" },
                      { key: "postalCode", label: "Postal code" },
                      { key: "country", label: "Country (two-letter code)" },
                    ].map((f) => (
                      <label key={f.key}>
                        {f.label}
                        {f.type === "email" ? (
                          <input name={f.key} type="email" required maxLength={200} />
                        ) : (
                          <input
                            name={f.key}
                            type="text"
                            required={f.key !== "region"}
                            maxLength={f.key === "country" ? 2 : 200}
                          />
                        )}
                      </label>
                    ))}
                    <label class="checkbox-label">
                      <input
                        type="checkbox"
                        required
                        checked={accepted.value}
                        onChange={(e) => (accepted.value = e.currentTarget.checked)}
                      />
                      I accept the{" "}
                      <a
                        href="https://www.cloudflare.com/domain-registration-agreement/"
                        target="_blank"
                        rel="noreferrer"
                      >
                        Cloudflare registration agreement
                      </a>{" "}
                      and authorize a one-year domain purchase.
                    </label>
                    <button
                      class="primary-button"
                      aria-busy={running("checkout") || undefined}
                      disabled={
                        model.busy.value ||
                        !accepted.value ||
                        model.status.value !== "ready" ||
                        !organizations.canManage.value
                      }
                    >
                      Continue to payment · {money(q.registrationAmount, q.currency)}
                    </button>
                  </form>
                </Show>
                <Show when={() => q.registrable && !model.purchaseAvailable.value}>
                  <p class="form-help">
                    Purchases are not enabled yet. Payment setup is required before you can buy
                    here.
                  </p>
                </Show>
              </div>
            )}
          </Show>
        </>
      )}
    </section>
  );
}
