import { useSignals } from "@preact/signals-react/runtime";
import { Text, View } from "react-native";
import { protection, session } from "./services";
import { Button, ErrorMessage, Sheet } from "./components";
import { useTheme } from "./styles";
import { AccountProtectionContent } from "./AccountProtection";
import { AccountData, accountDataBusy } from "./settings/account/AccountData";

/** Web's Account security page: protection, sessions, name, data and deletion. */
export function AccountSheet({ close }: { close: () => void }) {
  useSignals();
  const { ui } = useTheme();
  const disabled = protection.busy.value || session.pending.value || protection.needsRefresh.value;
  return (
    <Sheet
      fullHeight
      title="Account security"
      closeDisabled={accountDataBusy.value}
      close={() => {
        protection.clearSecretMaterial();
        close();
      }}
    >
      <View style={{ gap: 4 }}>
        <Text style={ui.body}>{session.user.value?.name}</Text>
        <Text style={ui.muted}>
          {session.user.value?.emailVerified
            ? "Email address confirmed"
            : "Email address not confirmed yet"}
        </Text>
        <ErrorMessage message={session.error.value} />
        {!session.user.value?.emailVerified ? (
          <Button
            label="I've confirmed it"
            kind="quiet"
            busy={session.pending.value}
            onPress={() => void session.refresh({ fresh: true })}
          />
        ) : null}
      </View>
      <AccountProtectionContent preserveForHandoff inSettings>
        <AccountData disabled={disabled} />
      </AccountProtectionContent>
    </Sheet>
  );
}
