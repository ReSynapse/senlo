import { useComputed, useModel, useSignal, useSignalEffect } from "@preact/signals-react";
import { useSignals } from "@preact/signals-react/runtime";
import { BackHandler, Text, View } from "react-native";
import { uuid } from "expo-modules-core";
import { MobileMailboxModel } from "../../../src/core/models/mobile-mailbox.ts";
import { BETA_SURFACES } from "../../../src/core/product-surfaces.ts";
import {
  api,
  auth,
  organizations,
  session,
  eventCreations,
  nativeSourceArchiveScope,
  nativeSourceArchiveContext,
} from "./services";
import { VERIFIED_CALLBACK_URL } from "./config";
import { SourceTransferSheet } from "./screens/SourceTransfer";
import { draftRecovery } from "./draft-recovery";
import { Button, ErrorMessage, Sheet } from "./components";
import { usePressed } from "./pressed";
import { useTheme } from "./styles";
import { ComposerSheet } from "./mail/Composer";
import { HeldSendToast } from "./mail/composer/HeldSend";
import { MailSection } from "./mail/MailList";
import { EventSheet } from "./calendar/EventSheet";
import { Agenda } from "./calendar/Agenda";
import { SettingsScreen } from "./settings/SettingsScreen";
import { NotionSheet } from "./screens/Notion";
import { nativeNotionReturn } from "./notion-authorization";
import { nativeFilesPort } from "./native-files";
import { sendIntentRecovery } from "./send-intent-recovery";
import { PendingSendRequests } from "./SendRecovery";
import { EventSaveRecovery } from "./EventSaveRecovery";
import { ReminderNotices } from "./calendar/ReminderNotices";

const SECTIONS = [
  { id: "mail", label: "Mail" },
  { id: "calendar", label: "Calendar" },
  { id: "settings", label: "Settings" },
] as const;

/**
 * The signed-in shell: Mail, Calendar and Settings sections (the web rail's
 * folders, apps and Settings cog), plus the composer and event editor sheets.
 */
export function MailboxScreen({ openInvitation }: { openInvitation?: () => void }) {
  useSignals();
  const { ui } = useTheme();
  const pressed = usePressed();
  const context = useComputed(() => {
    const user = session.user.value?.id,
      workspace = organizations.activeId.value;
    return user && workspace ? `${user}:${workspace}` : null;
  });
  const sendContext = useComputed(() =>
    session.status.value === "signed-in" &&
    !session.pending.value &&
    organizations.status.value === "ready" &&
    !organizations.switching.value &&
    organizations.myRole.value
      ? context.value
      : null,
  );
  const sendReviewContext = useComputed(() => {
    const key = sendContext.value,
      role = organizations.myRole.value;
    return key && role ? `${key}:${role}` : null;
  });
  const model = useModel(
    () =>
      new MobileMailboxModel(
        api,
        session,
        context,
        draftRecovery,
        Intl.DateTimeFormat().resolvedOptions().timeZone,
        auth,
        VERIFIED_CALLBACK_URL,
        nativeFilesPort,
        {
          recovery: sendIntentRecovery,
          newId: () => uuid.v4(),
          context: sendContext,
          role: organizations.myRole,
          canManage: organizations.canManage,
        },
        eventCreations,
      ),
  );
  const { mail, composer } = model;
  const sourceTransferOpen = useSignal(false),
    sourceTransferReturn = useSignal<((completed: boolean) => Promise<boolean>) | null>(null),
    notionOpen = useSignal(false);
  useSignalEffect(() => {
    const returned = nativeNotionReturn.value,
      owner = context.value;
    if (BETA_SURFACES.notion && returned && owner && (!returned.owner || returned.owner === owner))
      notionOpen.value = true;
  });
  useSignalEffect(() => {
    const back = BackHandler.addEventListener("hardwareBackPress", () => model.back());
    return () => back.remove();
  });
  const section = model.section.value;
  return (
    // Each section leads with its own title (Inbox, the week, Settings), so the shell
    // has no top bar of its own (DESIGN.md "One frame of chrome").
    <View style={ui.screen}>
      <PendingSendRequests model={model} scope={sendReviewContext} />
      {!model.eventEditor.value && <EventSaveRecovery model={eventCreations} compact />}
      <ReminderNotices openCalendar={() => model.showCalendar()} />
      {section === "mail" ? (
        <MailSection model={model} />
      ) : section === "calendar" ? (
        <Agenda model={model} />
      ) : (
        <SettingsScreen
          model={model}
          openInvitation={openInvitation}
          openImport={() => {
            sourceTransferReturn.value = model.captureImportReturn();
            sourceTransferOpen.value = true;
          }}
          openMail={(id) => {
            model.section.value = "mail";
            void mail.openById(id);
          }}
        />
      )}
      <HeldSendToast model={model} context={context} />
      <View accessibilityRole="tablist" style={[ui.footer, ui.row]}>
        {SECTIONS.map((item) => (
          <View key={item.id} style={ui.grow}>
            <Button
              label={item.label}
              kind="quiet"
              wide
              selected={section === item.id}
              onPress={() =>
                item.id === "calendar" ? model.showCalendar() : (model.section.value = item.id)
              }
            />
          </View>
        ))}
      </View>
      {sourceTransferOpen.value ? (
        <SourceTransferSheet
          close={(completedScope) => {
            if (!sourceTransferOpen.peek()) return;
            const returned = sourceTransferReturn.peek();
            sourceTransferReturn.value = null;
            sourceTransferOpen.value = false;
            void returned?.(
              Boolean(
                completedScope &&
                completedScope === nativeSourceArchiveScope.peek() &&
                nativeSourceArchiveContext.peek(),
              ),
            );
          }}
        />
      ) : null}
      {composer.opened.value ? (
        // A replaced composition starts fresh panels and prompts, as web remounts per reply.
        <ComposerSheet key={composer.replyId.value ?? "new"} model={model} />
      ) : null}
      {notionOpen.value ? <NotionSheet close={() => (notionOpen.value = false)} /> : null}
      {model.eventEditor.value ? (
        <EventSheet
          key={model.eventEditor.value.existing?.id || model.eventEditor.value.source?.id || "new"}
          model={model}
          details={model.eventEditor.value}
        />
      ) : null}
      {model.replacement.value ? (
        <Sheet title="Keep your current draft?" close={() => (model.replacement.value = null)}>
          <Text style={ui.muted}>Your current message has changes that aren’t saved.</Text>
          <View style={[ui.row, { flexWrap: "wrap", justifyContent: "flex-end" }]}>
            <Button
              label="Discard unsaved changes"
              kind="danger"
              onPress={() => model.replaceComposition()}
            />
            <Button
              label="Resume draft"
              onPress={() => {
                model.replacement.value = null;
                composer.resume();
              }}
            />
          </View>
        </Sheet>
      ) : null}
      {model.signOutRequested.value ? (
        <Sheet
          title="Save your draft before signing out?"
          close={() => (model.signOutRequested.value = false)}
          closeDisabled={composer.saving.value || session.pending.value}
        >
          <Text style={ui.muted}>Signing out clears unsaved text from this phone.</Text>
          <ErrorMessage message={composer.error.value || session.error.value} />
          <View style={[ui.row, { flexWrap: "wrap", justifyContent: "flex-end" }]}>
            <Button
              label="Discard and sign out"
              kind="danger"
              busy={pressed.busy("discard", session.pending.value)}
              disabled={composer.saving.value || session.pending.value}
              onPress={() => void pressed.press("discard", () => model.signOut("discard"))}
            />
            <Button
              label="Save draft and sign out"
              busy={pressed.busy(
                "save",
                composer.saving.value || model.draftFileActions.busy.value || session.pending.value,
              )}
              disabled={
                !composer.canSave.value ||
                model.draftFileActions.busy.value ||
                session.pending.value
              }
              onPress={() => void pressed.press("save", () => model.signOut("save"))}
            />
          </View>
        </Sheet>
      ) : null}
    </View>
  );
}
