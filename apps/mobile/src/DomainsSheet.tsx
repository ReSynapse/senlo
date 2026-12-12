import { useComputed, useModel, useSignal, useSignalEffect } from "@preact/signals-react";
import { useSignals } from "@preact/signals-react/runtime";
import { Text, View, Linking } from "react-native";
import * as WebBrowser from "expo-web-browser";
import { z } from "zod";
import * as c from "../../../src/core/contracts/domains.ts";
import { DomainsModel } from "../../../src/core/models/domains.ts";
import { createForm } from "../../../src/core/models/form.ts";
import { BETA_SURFACES } from "../../../src/core/product-surfaces.ts";
import type { ReadonlySignal, Signal } from "@preact/signals-core";
import { api, organizations, session } from "./services";
import { ShieldCheck } from "lucide-react-native";
import { Button, ErrorMessage, Field, Loading, Sheet } from "./components";
import { Pill } from "./calm";
import { usePressed } from "./pressed";
import { useTheme } from "./styles";
import { MailRouting } from "./MailRouting";
import { PublicMailbox } from "./settings/workspace/PublicMailbox";

type DomainModel = InstanceType<typeof DomainsModel>;
const money = (amount: number | null, currency: string) =>
  amount === null
    ? "Unavailable"
    : new Intl.NumberFormat(undefined, { style: "currency", currency }).format(amount / 100);

export function DomainsSheet({
  close,
  reloadMail,
}: {
  close: () => void;
  reloadMail: () => Promise<void>;
}) {
  useSignals();
  const { ui, colors } = useTheme();
  const context = useComputed(() => {
    const account = session.user.value?.id,
      workspace = organizations.activeId.value,
      pending = session.pending.value,
      switching = organizations.busy.value;
    return account && workspace && !pending && !switching ? `${account}:${workspace}` : null;
  });
  const model = useModel(() => new DomainsModel(api, context));
  const openingPayment = useSignal(false),
    // Address and mailbox writes change which inboxes can receive catch-all mail.
    addressRevision = useSignal(0);
  return (
    <Sheet
      fullHeight
      title="Domains"
      close={close}
      closeDisabled={model.busy.value || openingPayment.value}
    >
      <Text style={ui.muted}>
        Connect your business domain and manage its mailboxes and delivery.
      </Text>
      <ErrorMessage message={model.error.value} />
      {model.status.value === "error" ? (
        <Pill
          label="Try again"
          busy={model.busy.value}
          disabled={openingPayment.value}
          onPress={() => void model.load()}
        />
      ) : null}
      {model.notice.value ? (
        <Text accessibilityLiveRegion="polite" style={ui.muted}>
          {model.notice.value}
        </Text>
      ) : null}
      {/* Web's icon-and-text line, not a card inside the sheet. */}
      <View style={[ui.row, { alignItems: "flex-start" }]}>
        <ShieldCheck size={20} color={colors.accent} strokeWidth={1.8} />
        <View style={[ui.grow, { gap: 2 }]}>
          <Text accessibilityRole="header" style={ui.heading}>
            Your domains
          </Text>
          <Text style={ui.muted}>Verify a domain you own, then create its addresses below.</Text>
          {model.defaultDomain.value ? (
            <Text style={ui.muted}>Configured domain: {model.defaultDomain.value}</Text>
          ) : null}
        </View>
      </View>
      {model.status.value === "loading" ? <Loading label="Loading domains…" /> : null}
      <PublicMailbox
        reloadMail={async () => {
          await reloadMail();
          addressRevision.value++;
        }}
      />
      {context.value ? (
        <DomainForms
          key={context.value}
          model={model}
          context={context}
          openingPayment={openingPayment}
          reloadMail={reloadMail}
          routingRevision={model.revision.value + addressRevision.value}
        />
      ) : null}
    </Sheet>
  );
}

function DomainForms({
  model,
  context,
  openingPayment,
  reloadMail,
  routingRevision,
}: {
  model: DomainModel;
  context: ReadonlySignal<string | null>;
  openingPayment: Signal<boolean>;
  reloadMail: () => Promise<void>;
  routingRevision: number;
}) {
  useSignals();
  const { ui } = useTheme();
  const connect = useModel(() =>
    createForm(c.connectDomain.body, { name: "" }, async (value) => {
      const ok = await model.connect(value.name);
      if (ok) connect.reset();
      return ok;
    }),
  );
  const disabled =
    model.busy.value ||
    model.status.value !== "ready" ||
    openingPayment.value ||
    !organizations.canManage.value;
  return (
    <>
      <Text accessibilityRole="header" style={ui.heading}>
        Bring your domain
      </Text>
      <Field
        label="Domain you own"
        value={connect.fields.name.value}
        onChangeText={(text) => (connect.fields.name.value = text)}
        error={connect.errors.value.name}
        placeholder="yourname.com"
        autoCapitalize="none"
        autoCorrect={false}
        maxLength={253}
        editable={!disabled}
        keyboardType="url"
      />
      <ErrorMessage message={connect.error.value} />
      <Button
        label="Connect domain"
        busy={connect.submitting.value}
        disabled={disabled}
        onPress={() => void connect.submit()}
      />
      {model.status.value === "ready" && model.domains.value.length === 0 ? (
        <Text style={ui.muted}>No custom domains yet.</Text>
      ) : null}
      {model.domains.value.map((domain) => (
        <DomainCard
          key={domain.id}
          domain={domain}
          model={model}
          disabled={disabled}
          context={context}
          reloadMail={reloadMail}
          routingRevision={routingRevision}
        />
      ))}
      {!model.registrarAvailable.value ? (
        <Text style={ui.muted}>Automatic domain setup is not available yet.</Text>
      ) : null}
      {BETA_SURFACES.domainPurchase ? (
        <DomainPurchase
          model={model}
          context={context}
          openingPayment={openingPayment}
          disabled={disabled}
        />
      ) : null}
    </>
  );
}

/** "Find a new domain": hidden while the domainPurchase surface is off (ADR 0164). */
function DomainPurchase({
  model,
  context,
  openingPayment,
  disabled,
}: {
  model: DomainModel;
  context: ReadonlySignal<string | null>;
  openingPayment: Signal<boolean>;
  disabled: boolean;
}) {
  useSignals();
  const { ui } = useTheme();
  const search = useModel(() =>
    createForm(c.quoteDomain.body, { name: "" }, (value) => model.search(value.name)),
  );
  return (
    <>
      <Text accessibilityRole="header" style={ui.heading}>
        Find a new domain
      </Text>
      <Text style={ui.body}>
        Live availability and registration prices come from Cloudflare Registrar.
      </Text>
      <Field
        label="Search domains"
        value={search.fields.name.value}
        onChangeText={(text) => (search.fields.name.value = text)}
        error={search.errors.value.name}
        placeholder="your-next-idea.com"
        autoCapitalize="none"
        autoCorrect={false}
        maxLength={253}
        editable={!disabled}
        keyboardType="url"
      />
      <ErrorMessage message={search.error.value} />
      <Button
        label="Check availability"
        kind="quiet"
        busy={search.submitting.value}
        disabled={disabled || !model.registrarAvailable.value}
        onPress={() => void search.submit()}
      />
      {model.quote.value ? (
        <View style={ui.card}>
          <Text accessibilityRole="header" style={ui.heading}>
            {model.quote.value.name}
          </Text>
          <Text style={ui.body}>
            {model.quote.value.registrable
              ? `${money(model.quote.value.registrationAmount, model.quote.value.currency)} for the first year · ${money(model.quote.value.renewalAmount, model.quote.value.currency)} renewal estimate`
              : "This domain is unavailable."}
          </Text>
          {model.quote.value.reason ? (
            <Text style={ui.muted}>{model.quote.value.reason}</Text>
          ) : null}
          {model.quote.value.registrable &&
          model.purchaseAvailable.value &&
          model.quote.value.registrationAmount !== null ? (
            <PurchaseForm
              key={`${model.quote.value.name}:${model.quote.value.registrationAmount}`}
              quote={model.quote.value}
              model={model}
              context={context}
              openingPayment={openingPayment}
            />
          ) : model.quote.value.registrable ? (
            <Text style={ui.muted}>
              Purchases are not enabled yet. Payment setup is required before you can buy here.
            </Text>
          ) : null}
        </View>
      ) : null}
    </>
  );
}

function DomainCard({
  domain,
  model,
  disabled,
  context,
  reloadMail,
  routingRevision,
}: {
  domain: c.Domain;
  model: DomainModel;
  disabled: boolean;
  context: ReadonlySignal<string | null>;
  reloadMail: () => Promise<void>;
  routingRevision: number;
}) {
  useSignals();
  const { ui, colors } = useTheme();
  const pressed = usePressed();
  const working = model.busy.value;
  const created = useSignal<string | null>(null);
  const address = useModel(() =>
    createForm(
      c.createMailbox.body,
      { domainId: domain.id, localPart: "hello", name: "" },
      async (value) => {
        const current = context.peek();
        const ok = await model.mailbox(value.domainId, value.localPart, value.name);
        if (!ok || !current || current !== context.peek()) return false;
        created.value = `${value.localPart}@${domain.name}`;
        address.reset();
        await reloadMail();
        return current === context.peek();
      },
    ),
  );
  const external = model.mailSetupDomains.value.includes(domain.name),
    inspection = model.mailSetup.value[domain.id];
  return (
    // One section per domain, divided by a hairline: no card inside the sheet.
    <View style={{ gap: 10, paddingTop: 16, borderTopWidth: 1, borderColor: colors.line }}>
      <Text accessibilityRole="header" style={ui.heading}>
        {domain.name}
      </Text>
      <Text style={ui.muted}>{domain.state.replaceAll("_", " ")}</Text>
      {domain.state === "pending" ? (
        <>
          <Text style={ui.body}>
            Add this TXT record at your current DNS provider to prove ownership.
          </Text>
          <Text style={ui.label}>Type</Text>
          <Text selectable style={ui.body}>
            TXT
          </Text>
          <Text style={ui.label}>Name</Text>
          <Text
            selectable
            accessibilityLabel={`DNS record name for ${domain.name}`}
            style={ui.body}
          >
            {domain.verificationName}
          </Text>
          <Text style={ui.label}>Value</Text>
          <Text
            selectable
            accessibilityLabel={`DNS record value for ${domain.name}`}
            style={ui.body}
          >
            {domain.verificationValue}
          </Text>
          <Button
            label="Verify ownership"
            accessibilityLabel={`Verify ownership of ${domain.name}`}
            kind="quiet"
            busy={pressed.busy("verify", working)}
            disabled={disabled || (!model.registrarAvailable.value && !external)}
            onPress={() => void pressed.press("verify", () => model.verify(domain.id))}
          />
        </>
      ) : null}
      {external && ["verified", "nameservers_pending", "active"].includes(domain.state) ? (
        <>
          <Text style={[ui.body, { fontWeight: "600" }]}>Externally managed mail</Text>
          <Text style={ui.muted}>
            Check the existing setup without changing DNS or routing. Only the listed addresses are
            checked. Catch-all has not been checked.
          </Text>
          <Button
            label="Check setup"
            accessibilityLabel={`Check external setup for ${domain.name}`}
            kind="quiet"
            busy={pressed.busy("inspect", working)}
            disabled={disabled}
            onPress={() => void pressed.press("inspect", () => model.checkExternalSetup(domain.id))}
          />
          {inspection ? (
            <View accessibilityLiveRegion="polite" style={{ gap: 6 }}>
              <Text style={ui.body}>
                Ownership: {inspection.ownershipVerified ? "verified" : "not verified"} · Sender:{" "}
                {inspection.senderReady ? "ready" : "not ready"} · Incoming DNS:{" "}
                {inspection.mxReady ? "ready" : "not ready"}
              </Text>
              <Text selectable style={ui.body}>
                Addresses routed here:{" "}
                {inspection.addresses.length ? inspection.addresses.join(", ") : "none confirmed"}
              </Text>
              {inspection.canAdopt && domain.state !== "active" ? (
                <Button
                  label="Adopt checked setup"
                  busy={pressed.busy("adopt", working)}
                  disabled={disabled}
                  onPress={() =>
                    void pressed.press("adopt", () =>
                      model.adoptExternalSetup(domain.id, inspection),
                    )
                  }
                />
              ) : null}
              {!inspection.canAdopt ? (
                <Text style={ui.muted}>
                  Finish the missing items with your mail provider, then check again.
                </Text>
              ) : null}
              {domain.state === "active" ? (
                <Text style={ui.muted}>
                  Create mailboxes matching the confirmed addresses below. Other addresses need
                  their own external routing.
                </Text>
              ) : null}
            </View>
          ) : null}
        </>
      ) : null}
      {["verified", "nameservers_pending"].includes(domain.state) && !external ? (
        <>
          <Text style={ui.body}>
            Use Cloudflare DNS for email delivery. Copy your existing website and DNS records before
            switching nameservers. This changes where DNS is managed.
          </Text>
          {domain.nameservers.map((nameserver) => (
            <Text key={nameserver} selectable style={ui.body}>
              {nameserver}
            </Text>
          ))}
          <Button
            label={domain.nameservers.length ? "Check mail setup" : "Set up Cloudflare mail"}
            accessibilityLabel={
              domain.nameservers.length
                ? `Check mail setup for ${domain.name}`
                : `Set up Cloudflare mail for ${domain.name}`
            }
            kind="quiet"
            busy={pressed.busy("setup", working)}
            disabled={disabled || !model.registrarAvailable.value}
            onPress={() => void pressed.press("setup", () => model.setup(domain.id))}
          />
        </>
      ) : null}
      {domain.state === "active" ? (
        <>
          <Text style={ui.body}>Mail is ready on this domain. Create an address on it.</Text>
          <Field
            label={`New mailbox on ${domain.name}`}
            value={address.fields.localPart.value}
            onChangeText={(text) => (address.fields.localPart.value = text)}
            error={address.errors.value.localPart}
            editable={!disabled}
            autoCapitalize="none"
            autoCorrect={false}
            maxLength={64}
          />
          <Text style={ui.muted}>@{domain.name}</Text>
          <Field
            label={`Mailbox name on ${domain.name}`}
            value={address.fields.name.value}
            onChangeText={(text) => (address.fields.name.value = text)}
            error={address.errors.value.name}
            editable={!disabled}
            maxLength={100}
            placeholder="Your name"
          />
          <ErrorMessage message={address.error.value} />
          {created.value ? (
            <Text accessibilityLiveRegion="polite" style={ui.muted}>
              Created {created.value}. This address is available when composing mail.
            </Text>
          ) : null}
          <Button
            label="Create mailbox"
            accessibilityLabel={`Create mailbox on ${domain.name}`}
            busy={address.submitting.value}
            disabled={disabled}
            onPress={() => void address.submit()}
          />
        </>
      ) : null}
      {external ? null : (
        // Remounting reloads routing after domain or mailbox writes (web's revision).
        <MailRouting key={routingRevision} domain={domain} context={context} disabled={disabled} />
      )}
      {model.orders.value
        .filter((order) => order.domainId === domain.id)
        .map((order) => (
          <View key={order.id} style={{ gap: 4 }}>
            <Text accessibilityLiveRegion="polite" style={ui.body}>
              Order: {order.state.replaceAll("_", " ")} · {money(order.amount, order.currency)}
              {order.state === "refund_required"
                ? " — Registration did not complete. Contact support for your refund."
                : order.state === "action_required"
                  ? " — Contact support to complete the registrar’s required action. Your purchase will not be repeated."
                  : ""}
            </Text>
            <Button
              label="Check order status"
              kind="quiet"
              busy={pressed.busy(`order:${order.id}`, working)}
              disabled={disabled}
              onPress={() =>
                void pressed.press(`order:${order.id}`, () => model.refreshOrder(order.id))
              }
            />
          </View>
        ))}
      {domain.state === "purchase_pending" ? (
        <>
          <Text style={ui.body}>
            Your purchase is awaiting payment or registration. Refresh after checkout. Payment
            confirmation is verified on the server.
          </Text>
          <Button label="Refresh status" kind="quiet" onPress={() => void model.load()} />
        </>
      ) : null}
    </View>
  );
}

const purchaseSchema = c.domainCheckout.body.extend({
  acceptTerms: z
    .boolean()
    .refine((value) => value, "Accept the registration agreement to continue."),
});
function PurchaseForm({
  quote,
  model,
  context,
  openingPayment,
}: {
  quote: c.DomainQuote;
  model: DomainModel;
  context: ReadonlySignal<string | null>;
  openingPayment: Signal<boolean>;
}) {
  useSignals();
  const { ui } = useTheme();
  const linkError = useSignal<string | null>(null);
  let alive = true;
  useSignalEffect(() => () => {
    alive = false;
    openingPayment.value = false;
  });
  const form = useModel(() =>
    createForm(
      purchaseSchema,
      {
        name: quote.name,
        registrationAmount: quote.registrationAmount!,
        acceptTerms: false,
        registrant: {
          name: "",
          email: "",
          phone: "",
          address: "",
          city: "",
          region: "",
          postalCode: "",
          country: "",
        },
      },
      async (value) => {
        const current = context.peek();
        const url = await model.checkout(c.domainCheckout.body.parse(value));
        if (!alive || !url || !current || current !== context.peek()) return false;
        if (new URL(url).protocol !== "https:") {
          linkError.value =
            "Could not open a secure payment page. Refresh your quote and try again.";
          return false;
        }
        openingPayment.value = true;
        try {
          await WebBrowser.openBrowserAsync(url);
          if (!alive || current !== context.peek()) return false;
          await model.load();
          if (!alive || current !== context.peek()) return false;
          model.clearQuote();
          return true;
        } finally {
          if (alive && current === context.peek()) openingPayment.value = false;
        }
      },
    ),
  );
  const registrantErrors = useComputed(() => {
    if (!form.errors.value.registrant) return {} as Partial<Record<keyof c.Registrant, string>>;
    const parsed = c.registrantSchema.safeParse(form.fields.registrant.value);
    const errors: Partial<Record<keyof c.Registrant, string>> = {};
    if (!parsed.success)
      for (const issue of parsed.error.issues)
        errors[issue.path[0] as keyof c.Registrant] ??= issue.message;
    return errors;
  });
  const disabled =
    model.busy.value ||
    model.status.value !== "ready" ||
    form.submitting.value ||
    !organizations.canManage.value;
  return (
    <>
      <Text accessibilityRole="header" style={ui.heading}>
        Registrant details
      </Text>
      <Text style={ui.muted}>
        Cloudflare requires these details to register your domain. Auto-renew is off; renewals need
        your action. Payment opens in your browser. Refresh status when you return.
      </Text>
      {(
        [
          ["name", "Legal name"],
          ["email", "Contact email"],
          ["phone", "Phone (+32.123456789)"],
          ["address", "Street address"],
          ["city", "City"],
          ["region", "State or region"],
          ["postalCode", "Postal code"],
          ["country", "Country (two-letter code)"],
        ] as const
      ).map(([key, label]) => (
        <Field
          key={key}
          label={label}
          value={form.fields.registrant.value[key]}
          onChangeText={(text) =>
            (form.fields.registrant.value = { ...form.fields.registrant.peek(), [key]: text })
          }
          error={registrantErrors.value[key]}
          editable={!disabled}
          maxLength={key === "country" ? 2 : key === "email" ? 254 : 200}
          autoCapitalize={key === "email" ? "none" : key === "country" ? "characters" : "words"}
          autoCorrect={false}
          keyboardType={
            key === "email" ? "email-address" : key === "phone" ? "phone-pad" : "default"
          }
        />
      ))}
      <Button
        label="Read Cloudflare registration agreement"
        kind="quiet"
        onPress={() => {
          void Linking.openURL("https://www.cloudflare.com/domain-registration-agreement/").catch(
            () => (linkError.value = "Could not open the agreement. Try again."),
          );
        }}
      />
      <Button
        label={
          form.fields.acceptTerms.value
            ? "Registration agreement accepted"
            : "Accept agreement and authorize a one-year purchase"
        }
        kind="quiet"
        selected={form.fields.acceptTerms.value}
        disabled={disabled}
        onPress={() => (form.fields.acceptTerms.value = !form.fields.acceptTerms.peek())}
      />
      <ErrorMessage
        message={form.errors.value.acceptTerms || form.error.value || linkError.value}
      />
      <Button
        label={`Continue to payment · ${money(quote.registrationAmount, quote.currency)}`}
        busy={form.submitting.value}
        disabled={disabled}
        onPress={() => void form.submit()}
      />
    </>
  );
}
