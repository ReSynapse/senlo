import { useModel, useSignalEffect } from "@preact/signals-react";
import { useSignals } from "@preact/signals-react/runtime";
import { Text, View } from "react-native";
import { WorkspaceAiModel } from "../../../../../src/core/models/workspace-ai.ts";
import { api, organizations } from "../../services";
import { ErrorMessage } from "../../components";
import { Pill } from "../../calm";
import { useTheme } from "../../styles";

/** The switch for sending mail to AI (ADR 0176). */
export function WorkspaceAi() {
  useSignals();
  const { ui } = useTheme();
  const model = useModel(() => new WorkspaceAiModel(api));
  useSignalEffect(() => {
    void model.load(organizations.activeId.value ?? null);
  });
  const setting = model.setting.value;
  if (!setting) return model.error.value ? <ErrorMessage message={model.error.value} /> : null;
  return (
    <View accessibilityLabel="AI for mail" style={{ gap: 10 }}>
      <View style={[ui.row, { flexWrap: "wrap" }]}>
        <Text accessibilityRole="header" style={[ui.heading, ui.grow]}>
          AI for mail {setting.mailAi ? "is on" : "is off"}
        </Text>
        {setting.canChange ? (
          <Pill
            label={setting.mailAi ? "Turn off" : "Turn on"}
            accessibilityLabel={setting.mailAi ? "Turn off AI for mail" : "Turn on AI for mail"}
            busy={model.busy.value}
            onPress={() => void model.set(!setting.mailAi)}
          />
        ) : null}
      </View>
      <Text style={ui.muted}>
        {setting.mailAi
          ? "New mail is sorted into categories and checked for spam, and you can pull out details and next steps. Message text goes to Cloudflare Workers AI; attachments never do."
          : "No message text goes to AI. New mail stays uncategorised, only blocked senders and floods go to Spam, and forwarding rules that need a category or details send no copy. You can still pick categories yourself."}
      </Text>
      {setting.canChange ? null : (
        <Text style={ui.muted}>This can't be changed from this account.</Text>
      )}
      <ErrorMessage message={model.error.value} />
    </View>
  );
}
