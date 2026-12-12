import { useRef } from "react";
import { useComputed, useModel, useSignal, useSignalEffect } from "@preact/signals-react";
import { useSignals } from "@preact/signals-react/runtime";
import { Text, View } from "react-native";
import { uuid } from "expo-modules-core";
import type { MailFilter } from "../../../../src/core/contracts/mail-filters.ts";
import type { ForwardRule } from "../../../../src/core/contracts/mail-forwarding.ts";
import { SERVICE_POLICY } from "../../../../src/core/contracts/service-policy.ts";
import { MailFiltersModel } from "../../../../src/core/models/mail-filters.ts";
import type { MobileMailboxModel } from "../../../../src/core/models/mobile-mailbox.ts";
import { api, organizations, session } from "../services";
import { Button, ErrorMessage, Loading, Sheet } from "../components";
import { ConfirmDialog, Pill } from "../calm";
import { useTheme } from "../styles";
import { MailForwardingSheet } from "../screens/MailForwarding";
import { Disclosure, useRefreshOnForeground } from "./filters/controls";
import { FilterEditor } from "./filters/FilterEditor";
import { FilterRow, ForwardRow } from "./filters/FilterRow";

/**
 * Automations (ADR 0233, 0251, docs/automations.md): what the app does with new
 * mail as it arrives. Every member reads them; owners and admins change them.
 * Forwarding rules are in the same list and open the Forwarding sheet; an
 * endpoint is added or changed on the web. `likeMailId` opens the editor preset
 * from that message, as web's `filterLikeHref` ("Automate messages like this") does.
 */
export function AutomationsSheet({
  close,
  likeMailId,
  openMail,
}: {
  model: MobileMailboxModel;
  close: () => void;
  likeMailId?: string | null;
  openMail?: (id: string) => void;
}) {
  useSignals();
  const { ui } = useTheme();
  const context = useComputed(() => {
    const user = session.user.value,
      org = organizations.activeId.value,
      role = organizations.myRole.value,
      signedIn = session.status.value === "signed-in",
      pending = session.pending.value,
      ready = organizations.status.value === "ready",
      switching = organizations.switching.value;
    return user && org && signedIn && !pending && ready && !switching
      ? `${user.id}:${org}:${role}`
      : null;
  });
  const model = useModel(() => new MailFiltersModel(api, context, uuid.v4));
  const removing = useSignal<
      { kind: "automation"; row: MailFilter } | { kind: "forward"; row: ForwardRule } | null
    >(null),
    editorOpen = useSignal(false),
    forwardingOpen = useSignal(false);
  useSignalEffect(() => {
    void context.value;
    removing.value = null;
    editorOpen.value = false;
    forwardingOpen.value = false;
  });
  const fields = model.fields;
  const untouched = () =>
    !model.editing.peek() &&
    !fields.name.peek() &&
    !fields.from.peek() &&
    !fields.recipientContains.peek() &&
    !fields.subjectContains.peek() &&
    !fields.bodyContains.peek();
  // A return reloads only an untouched page; a reload never resets the editor.
  useRefreshOnForeground(
    () => model.load({ quiet: true }),
    () =>
      !model.busy.peek() &&
      model.status.peek() === "ready" &&
      !removing.peek() &&
      !editorOpen.peek() &&
      !forwardingOpen.peek() &&
      untouched(),
  );
  // The editor starts from the message once, and only while it is empty.
  const like = useRef(likeMailId ?? null);
  useSignalEffect(() => {
    if (model.status.value !== "ready" || !model.canManage.value) return;
    const id = like.current;
    if (!id || !untouched()) return;
    like.current = null;
    const key = context.peek();
    void model.loadLike(id).then(() => {
      if (key === context.peek()) editorOpen.value = true;
    });
  });
  function openEditor(filter: MailFilter | null) {
    if (filter) model.edit(filter);
    else if (model.editing.peek()) model.reset();
    model.error.value = null;
    editorOpen.value = true;
  }
  async function confirmRemove() {
    const target = removing.peek(),
      key = context.peek();
    if (!target) return;
    const ok =
      target.kind === "automation"
        ? await model.remove(target.row)
        : await model.removeForward(target.row);
    if (ok && key === context.peek() && removing.peek() === target) removing.value = null;
  }
  const status = model.status.value;
  return (
    <Sheet fullHeight title="Automations" close={close} closeDisabled={model.busy.value}>
      <Text style={ui.muted}>
        When new mail matches, ReSynapse Mail files, stars, forwards or sends it to your endpoint.
      </Text>
      <Disclosure label="How automations work">
        <Text style={ui.muted}>
          An automation matches when every condition you fill in matches, ignoring case. Text is
          matched as written: there are no wildcards. Every matching automation runs; the first
          category wins.
        </Text>
        <Text style={ui.muted}>
          Automations run after the spam check, so mail moved to Spam is never touched. They act on
          new mail only: existing mail and imports stay where they are. Anything you change yourself
          afterwards is kept.
        </Text>
        <Text style={ui.muted}>
          A sender’s address can be forged. Mail in Trash is deleted after{" "}
          {SERVICE_POLICY.trashRetentionDays} days. Calling an endpoint is set up on the web.
        </Text>
      </Disclosure>
      {/* A failed load keeps its message beside Try again. */}
      {(!editorOpen.value && !removing.value) || status === "error" ? (
        <ErrorMessage
          message={
            model.error.value || (status === "error" ? "Couldn't load your automations." : null)
          }
        />
      ) : null}
      {model.notice.value ? (
        <Text accessibilityLiveRegion="polite" style={ui.muted}>
          {model.notice.value}
        </Text>
      ) : null}
      {status === "loading" ? <Loading label="Loading automations…" /> : null}
      {status === "error" ? (
        <View style={{ alignItems: "flex-start" }}>
          <Pill label="Try again" busy={model.busy.value} onPress={() => void model.load()} />
        </View>
      ) : null}
      {status === "ready" ? (
        <>
          {/* The list sits on the sheet: hairline rows, no card around them. */}
          <View style={{ gap: 8 }}>
            <Text accessibilityRole="header" style={ui.heading}>
              Your automations
            </Text>
            {!model.filters.value.length && !model.forwardRules.value.length ? (
              <Text style={ui.muted}>No automations yet.</Text>
            ) : null}
            <View accessibilityLabel="Automations in order">
              {model.filters.value.map((filter, index) => (
                <FilterRow
                  key={filter.id}
                  model={model}
                  filter={filter}
                  index={index}
                  edit={() => openEditor(filter)}
                  remove={() => {
                    model.error.value = null;
                    removing.value = { kind: "automation", row: filter };
                  }}
                />
              ))}
              {model.forwardRules.value.map((rule) => (
                <ForwardRow
                  key={rule.id}
                  model={model}
                  rule={rule}
                  edit={() => (forwardingOpen.value = true)}
                  remove={() => {
                    model.error.value = null;
                    removing.value = { kind: "forward", row: rule };
                  }}
                />
              ))}
            </View>
          </View>
          {model.canManage.value ? (
            <View style={[ui.wrap, { alignItems: "flex-start" }]}>
              <Button
                label="Add an automation"
                disabled={model.busy.value}
                onPress={() => openEditor(null)}
              />
              <Pill label="Forwarding" onPress={() => (forwardingOpen.value = true)} />
            </View>
          ) : (
            <Text style={ui.muted}>Automations can't be changed from this account.</Text>
          )}
        </>
      ) : null}
      {editorOpen.value && model.canManage.value ? (
        <FilterEditor model={model} close={() => (editorOpen.value = false)} />
      ) : null}
      {forwardingOpen.value ? (
        <MailForwardingSheet
          close={() => {
            forwardingOpen.value = false;
            void model.load({ quiet: true });
          }}
          openMail={openMail ?? (() => close())}
        />
      ) : null}
      {removing.value ? (
        <ConfirmDialog
          title={`Remove ${removing.value.row.name}?`}
          body={
            removing.value.kind === "forward"
              ? "New mail stops being forwarded this way. Copies already sent stay sent."
              : "New mail stops being handled this way. Mail it already handled stays where it is."
          }
          confirmLabel="Remove automation"
          danger
          busy={model.busy.value}
          error={model.error.value}
          onConfirm={() => void confirmRemove()}
          onCancel={() => (removing.value = null)}
        />
      ) : null}
    </Sheet>
  );
}
