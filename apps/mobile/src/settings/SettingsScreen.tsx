import { useSignal } from "@preact/signals-react";
import { useSignals } from "@preact/signals-react/runtime";
import { Pressable, ScrollView, Text, View } from "react-native";
import type { MobileMailboxModel } from "../../../../src/core/models/mobile-mailbox.ts";
import { BETA_SURFACES } from "../../../../src/core/product-surfaces.ts";
import { organizations, session } from "../services";
import { Button, ErrorMessage, Field } from "../components";
import { Pill } from "../calm";
import { setThemeChoice, THEME_CHOICES, themeChoice } from "../theme-choice";
import { useTheme } from "../styles";
import { usePressed } from "../pressed";
import { importPreviewVisible, SETTINGS_PAGES, type SettingsPage } from "./pages";

const GROUPS = ["Mail", "Account"] as const;

/**
 * The settings section: web's Settings cog pages as rows, then workspaces and
 * sign-out. A row opens its page as a sheet over this list.
 */
export function SettingsScreen({
  model,
  openInvitation,
  openImport,
  openMail,
}: {
  model: MobileMailboxModel;
  openInvitation?: () => void;
  openImport: () => void;
  openMail: (id: string) => void;
}) {
  useSignals();
  const { ui, colors } = useTheme();
  const { composer } = model;
  const pressed = usePressed();
  const page = useSignal<SettingsPage | null>(null);
  const close = () => (page.value = null);
  return (
    <ScrollView style={ui.screen} contentContainerStyle={[ui.content, { paddingBottom: 48 }]}>
      <Text accessibilityRole="header" style={ui.title}>
        Settings
      </Text>
      <Text style={ui.muted}>{session.user.value?.name}</Text>
      {!session.user.value?.emailVerified ? (
        // The web verification banner's words, on its own soft tint.
        <View style={{ gap: 10, padding: 14, borderRadius: 12, backgroundColor: colors.selection }}>
          <Text style={ui.body}>
            Confirm your email address: we sent a link to {session.user.value?.email}.
          </Text>
          <ErrorMessage message={model.verificationError.value} />
          {model.verificationNotice.value ? (
            <Text style={ui.muted}>{model.verificationNotice.value}</Text>
          ) : null}
          <View style={ui.wrap}>
            <Button
              label="Send it again"
              kind="quiet"
              busy={model.verificationPending.value}
              onPress={() => void model.sendVerification()}
            />
            <Button
              label="I've confirmed it"
              kind="quiet"
              busy={pressed.busy("refresh", session.pending.value)}
              disabled={session.pending.value}
              onPress={() => void pressed.press("refresh", () => session.refresh({ fresh: true }))}
            />
          </View>
        </View>
      ) : null}
      {GROUPS.map((group) => {
        const pages = SETTINGS_PAGES.filter((item) => item.group === group && item.visible());
        if (!pages.length) return null;
        return (
          <View key={group} style={{ gap: 4 }}>
            <Text accessibilityRole="header" style={ui.label}>
              {group}
            </Text>
            <View style={[ui.card, { gap: 0, paddingVertical: 4 }]}>
              {pages.map((item, index) => (
                <SettingsRow
                  key={item.id}
                  label={item.label}
                  first={index === 0}
                  onPress={() => (page.value = item)}
                />
              ))}
              {group === "Account" && openInvitation ? (
                <SettingsRow label="Open an invitation" onPress={openInvitation} />
              ) : null}
              {group === "Mail" && importPreviewVisible() ? (
                <SettingsRow label="Mail import preview" onPress={openImport} />
              ) : null}
            </View>
          </View>
        );
      })}
      <ThemeRow />
      {/* One owner, one workspace (ADR 0254): the list appears only if there are several. */}
      {BETA_SURFACES.workspaces || organizations.organizations.value.length > 1 ? (
        <>
          <Text accessibilityRole="header" style={ui.label}>
            Workspaces
          </Text>
          {organizations.notice.value ? (
            <Text accessibilityLiveRegion="polite" style={ui.muted}>
              {organizations.notice.value}
            </Text>
          ) : null}
          <View style={{ gap: 8 }}>
            {organizations.organizations.value.map((workspace) => (
              <Button
                key={workspace.id}
                label={workspace.name}
                kind="quiet"
                selected={workspace.id === organizations.activeId.value}
                disabled={
                  organizations.busy.value || composer.saving.value || session.pending.value
                }
                onPress={() => void organizations.switchTo(workspace.id)}
              />
            ))}
            {BETA_SURFACES.workspaces ? (
              <>
                <Field
                  label="New workspace name"
                  value={organizations.createOrganization.fields.name.value}
                  onChangeText={(value) =>
                    (organizations.createOrganization.fields.name.value = value)
                  }
                  maxLength={60}
                  editable={!organizations.busy.value && !session.pending.value}
                  error={organizations.createOrganization.errors.value.name}
                />
                <ErrorMessage message={organizations.createOrganization.error.value} />
                <Button
                  label="Create workspace"
                  kind="quiet"
                  disabled={
                    organizations.busy.value || session.pending.value || composer.saving.value
                  }
                  onPress={() => void organizations.createOrganization.submit()}
                />
              </>
            ) : null}
          </View>
        </>
      ) : null}
      <ErrorMessage message={session.error.value || organizations.error.value} />
      <Button
        label="Sign out"
        kind="danger"
        disabled={composer.saving.value}
        onPress={() => void model.signOut()}
      />
      {page.value
        ? page.value.render({
            model,
            close,
            openMail: (id) => {
              close();
              openMail(id);
            },
          })
        : null}
    </ScrollView>
  );
}

const THEME_LABELS = { dark: "Dark", light: "Light", system: "System" } as const;

/** This device's look: dark by default, light, or following the system. */
function ThemeRow() {
  useSignals();
  const { ui } = useTheme();
  return (
    <View style={{ gap: 4 }}>
      <Text accessibilityRole="header" style={ui.label}>
        Theme
      </Text>
      <View style={ui.wrap}>
        {THEME_CHOICES.map((choice) => (
          <Pill
            key={choice}
            label={THEME_LABELS[choice]}
            accessibilityLabel={`${THEME_LABELS[choice]} theme`}
            selected={themeChoice.value === choice}
            onPress={() => setThemeChoice(choice)}
          />
        ))}
      </View>
    </View>
  );
}

function SettingsRow({
  label,
  first,
  onPress,
}: {
  label: string;
  first?: boolean;
  onPress: () => void;
}) {
  const { ui, colors } = useTheme();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      onPress={onPress}
      style={({ pressed }) => [
        { minHeight: 48, paddingVertical: 12, flexDirection: "row", alignItems: "center" },
        !first && { borderTopWidth: 1, borderColor: colors.line },
        pressed && { opacity: 0.6 },
      ]}
    >
      <Text style={[ui.body, ui.grow]}>{label}</Text>
      <Text style={ui.muted}>›</Text>
    </Pressable>
  );
}
