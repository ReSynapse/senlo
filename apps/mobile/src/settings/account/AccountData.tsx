import { useEffect, useRef, type ReactNode } from "react";
import { computed, signal, useModel, useSignal, useSignalEffect } from "@preact/signals-react";
import { useSignals } from "@preact/signals-react/runtime";
import { Text, View } from "react-native";
import { errorMessage } from "../../../../../src/core/api/client.ts";
import type { DataExport } from "../../../../../src/core/contracts/data-export.ts";
import {
  AccountDeletionModel,
  accountDeletionOutcome,
} from "../../../../../src/core/models/account-deletion.ts";
import { AccountNameModel } from "../../../../../src/core/models/account-name.ts";
import { DataExportModel, dataExportFileName } from "../../../../../src/core/models/data-export.ts";
import { BETA_SURFACES } from "../../../../../src/core/product-surfaces.ts";
import { api, session } from "../../services";
import { nativeFilesPort } from "../../native-files";
import { Button, ErrorMessage, Field } from "../../components";
import { useTheme } from "../../styles";

const exporting = signal(false),
  deleting = signal(false);
/** An export or deletion is in flight: its sheet must stay open so the request settles. */
export const accountDataBusy = computed(() => exporting.value || deleting.value);

/** Name, data export and deletion: the account sections below security on web. */
export function AccountData({ disabled }: { disabled: boolean }) {
  return (
    <>
      <AccountName disabled={disabled} />
      {/* Hidden for a single owner, as on web (ADR 0254). */}
      {BETA_SURFACES.accountSelfService ? (
        <>
          <DownloadData disabled={disabled} />
          <DeleteAccount disabled={disabled} />
        </>
      ) : null}
    </>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  const { ui, colors } = useTheme();
  return (
    <View
      style={{ gap: 12, borderTopWidth: 1, borderTopColor: colors.line, paddingTop: 20 }}
      accessibilityLabel={title}
    >
      <Text accessibilityRole="header" style={ui.heading}>
        {title}
      </Text>
      {children}
    </View>
  );
}

function AccountName({ disabled }: { disabled: boolean }) {
  useSignals();
  const { ui } = useTheme();
  const model = useModel(() => new AccountNameModel(api, session));
  const busy = model.busy.value;
  return (
    <Section title="Your name">
      <Field
        label="Name"
        value={model.name.value}
        onChangeText={(value) => (model.name.value = value)}
        autoComplete="name"
        textContentType="name"
        editable={!disabled && !busy}
        error={model.error.value ?? undefined}
        onSubmitEditing={() => void model.save()}
      />
      <Button
        label="Save name"
        kind="quiet"
        busy={busy}
        disabled={disabled || !model.changed.value}
        onPress={() => void model.save()}
      />
      {model.saved.value ? (
        <Text accessibilityLiveRegion="polite" style={ui.muted}>
          Saved.
        </Text>
      ) : null}
    </Section>
  );
}

/** The export is one JSON document; the phone hands it to the share sheet to save. */
function DownloadData({ disabled }: { disabled: boolean }) {
  useSignals();
  const { ui } = useTheme();
  const model = useModel(() => new DataExportModel(api, session));
  const sharing = useSignal(false),
    shareError = useSignal<string | null>(null),
    shared = useSignal(false);
  useSignalEffect(() => {
    // A different account never sees the previous account's share state.
    void session.user.value?.id;
    shareError.value = null;
    shared.value = false;
  });
  const mounted = useRef(true);
  useEffect(
    () => () => {
      mounted.current = false;
    },
    [],
  );
  const busy = model.busy.value || sharing.value;
  useSignalEffect(() => {
    exporting.value = model.busy.value || sharing.value;
    return () => (exporting.value = false);
  });
  async function download() {
    const account = session.user.peek()?.id;
    const received: { document?: DataExport } = {};
    shareError.value = null;
    shared.value = false;
    if (!(await model.download((value) => (received.document = value)))) return;
    const document = received.document;
    if (!document) return;
    const current = () => mounted.current && session.user.peek()?.id === account;
    if (!current()) return;
    sharing.value = true;
    try {
      const file = await nativeFilesPort.stage(
        dataExportFileName(document),
        new TextEncoder().encode(JSON.stringify(document, null, 2) + "\n"),
      );
      try {
        await file.share(current);
        if (current()) shared.value = true;
      } finally {
        await file.dispose();
      }
    } catch (caught) {
      if (current()) shareError.value = errorMessage(caught);
    } finally {
      if (mounted.current) sharing.value = false;
    }
  }
  return (
    <Section title="Your data">
      <Text style={ui.muted}>
        Save your account, sessions, calendar, tasks, categories and settings as one file. Export
        mail from Import / export on the web.
      </Text>
      <Button
        label="Download your data"
        kind="quiet"
        busy={busy}
        disabled={disabled}
        onPress={() => void download()}
      />
      {shared.value ? (
        <Text accessibilityLiveRegion="polite" style={ui.muted}>
          Ready. Save the file somewhere safe.
        </Text>
      ) : null}
      <ErrorMessage message={model.error.value || shareError.value} />
    </Section>
  );
}

function DeleteAccount({ disabled }: { disabled: boolean }) {
  useSignals();
  const { ui, colors } = useTheme();
  const model = useModel(() => new AccountDeletionModel(api, session));
  const preview = model.preview.value,
    busy = model.busy.value;
  useSignalEffect(() => {
    deleting.value = model.busy.value;
    return () => (deleting.value = false);
  });
  return (
    <Section title="Delete account">
      {!preview ? (
        <>
          <Text style={ui.muted}>
            Permanently delete your account, its sign-in methods, agent access and mail.
          </Text>
          <Button
            label="Review account deletion"
            kind="quiet"
            busy={busy}
            disabled={disabled}
            onPress={() => void model.load()}
          />
        </>
      ) : (
        <>
          <View accessibilityLabel="Workspaces" style={{ gap: 10 }}>
            {preview.workspaces.map((item) => (
              <View key={item.id}>
                <Text style={[ui.body, { fontWeight: "600" }]}>{item.name}</Text>
                <Text style={[ui.muted, item.outcome === "blocked" && { color: colors.danger }]}>
                  {accountDeletionOutcome(item)}
                </Text>
              </View>
            ))}
          </View>
          <Text style={ui.muted}>
            This cannot be undone. Export anything you want to keep first. Service backups keep
            deleted data until they rotate out.
          </Text>
          {preview.passwordAvailable ? (
            <Field
              label="Current password"
              value={model.password.value}
              onChangeText={(value) => (model.password.value = value)}
              secureTextEntry
              autoComplete="current-password"
              textContentType="password"
              autoCapitalize="none"
              editable={!disabled && !busy}
            />
          ) : (
            <Text style={ui.muted}>
              Your account signs in with SSO. Sign out, sign in again, then delete within 10
              minutes.
            </Text>
          )}
          <Field
            label={`Type ${session.user.value?.email ?? "your email"} to confirm`}
            value={model.confirmation.value}
            onChangeText={(value) => (model.confirmation.value = value)}
            autoCapitalize="none"
            autoCorrect={false}
            autoComplete="off"
            keyboardType="email-address"
            editable={!disabled && !busy}
          />
          <ErrorMessage message={model.error.value} />
          <View style={ui.wrap}>
            <Button
              label="Delete account forever"
              kind="destructive"
              busy={busy}
              disabled={disabled || !model.canDelete.value}
              onPress={() => void model.submit()}
            />
            <Button
              label="Keep account"
              kind="quiet"
              disabled={busy}
              onPress={() => model.reset()}
            />
          </View>
        </>
      )}
      {!preview ? <ErrorMessage message={model.error.value} /> : null}
    </Section>
  );
}
