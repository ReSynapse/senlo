import { useModel } from "@preact/signals-react";
import { useSignals } from "@preact/signals-react/runtime";
import type { ReadonlySignal } from "@preact/signals-core";
import { Text, View } from "react-native";
import type { Domain } from "../../../src/core/contracts/domains.ts";
import { MailRoutingModel } from "../../../src/core/models/mail-routing.ts";
import { api } from "./services";
import { Button, ErrorMessage } from "./components";
import { LoadingLine, Pill } from "./calm";
import { usePressed } from "./pressed";
import { useTheme } from "./styles";

export function MailRouting({
  domain,
  context,
  disabled,
}: {
  domain: Domain;
  context: ReadonlySignal<string | null>;
  disabled: boolean;
}) {
  useSignals();
  const { ui } = useTheme();
  const pressed = usePressed();
  const model = useModel(() => new MailRoutingModel(api, context, domain.id));
  const locked = disabled || model.busy.value || model.status.value !== "ready";
  return (
    // A plain section of the domain: no card inside the domain's section.
    <View style={{ gap: 10 }}>
      <Text accessibilityRole="header" style={ui.heading}>
        Catch-all delivery
      </Text>
      <Text style={ui.muted}>
        Choose an inbox for addresses you have not created on {domain.name}. Existing mailboxes keep
        their own mail.
      </Text>
      <ErrorMessage message={model.error.value} />
      {model.notice.value ? (
        <Text accessibilityLiveRegion="polite" style={ui.muted}>
          {model.notice.value}
        </Text>
      ) : null}
      {model.status.value === "loading" ? <LoadingLine label="Loading routing" /> : null}
      {model.settings.value && !model.settings.value.canRoute ? (
        <Text style={ui.muted}>
          Verify domain ownership and finish mail setup before enabling catch-all.
        </Text>
      ) : null}
      {/* One choice, as pills (web's radio list). */}
      <View accessibilityRole="radiogroup" accessibilityLabel="Catch-all inbox" style={ui.wrap}>
        <Pill
          label="Off — reject unknown addresses"
          selected={model.selectedMailboxId.value === ""}
          disabled={locked}
          onPress={() => {
            model.selectedMailboxId.value = "";
          }}
        />
        {model.settings.value?.mailboxes.map((box) => (
          <Pill
            key={box.id}
            label={`${box.name} · ${box.address}`}
            selected={model.selectedMailboxId.value === box.id}
            disabled={locked || !model.settings.value?.canRoute}
            onPress={() => {
              model.selectedMailboxId.value = box.id;
            }}
          />
        ))}
      </View>
      <View style={ui.wrap}>
        <Button
          label="Save catch-all"
          accessibilityLabel={`Save catch-all for ${domain.name}`}
          busy={pressed.busy("save", model.busy.value)}
          disabled={disabled || !model.canSave.value}
          onPress={() => void pressed.press("save", () => model.save())}
        />
        <Button
          label="Refresh routing"
          accessibilityLabel={`Refresh routing for ${domain.name}`}
          kind="quiet"
          busy={pressed.busy("load", model.busy.value)}
          disabled={model.status.value === "loading"}
          onPress={() => void pressed.press("load", () => model.load())}
        />
      </View>
    </View>
  );
}
