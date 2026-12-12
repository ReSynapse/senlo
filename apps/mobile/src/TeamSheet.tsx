import { useComputed, useSignal, useSignalEffect } from "@preact/signals-react";
import { useSignals } from "@preact/signals-react/runtime";
import { Text, View } from "react-native";
import { hasRole, INVITE_ROLES } from "../../../src/core/contracts/organizations.ts";
import { BETA_SURFACES } from "../../../src/core/product-surfaces.ts";
import type { MobileMailboxModel } from "../../../src/core/models/mobile-mailbox.ts";
import { organizations, session } from "./services";
import { Button, ErrorMessage, Field, Loading, Sheet } from "./components";
import { useTheme } from "./styles";

type Confirmation =
  | { kind: "remove"; id: string; email: string }
  | { kind: "cancel"; id: string; email: string };

export function TeamSheet({ close, model }: { close: () => void; model: MobileMailboxModel }) {
  useSignals();
  const { ui } = useTheme();
  const confirmation = useSignal<Confirmation | null>(null);
  const context = useComputed(
    () => `${session.user.value?.id ?? ""}:${organizations.activeId.value ?? ""}`,
  );
  useSignalEffect(() => {
    void context.value;
    confirmation.value = null;
  });
  const org = organizations.active.value;
  const disabled =
    organizations.busy.value || organizations.status.value !== "ready" || session.pending.value;
  const invite = organizations.invite;
  async function confirm() {
    const pending = confirmation.peek(),
      key = context.peek();
    if (!pending) return;
    const ok =
      pending.kind === "remove"
        ? await organizations.removeMember(pending.id)
        : await organizations.cancelInvitation(pending.id);
    if (ok && context.peek() === key && confirmation.peek() === pending) confirmation.value = null;
  }
  const pending = confirmation.value;
  return (
    <Sheet
      title="Team"
      close={close}
      fullHeight
      closeDisabled={organizations.busy.value}
      error={organizations.error.value}
    >
      <View style={ui.card}>
        <Text accessibilityRole="header" style={ui.heading}>
          {org?.name}
        </Text>
        <Text style={ui.muted}>
          Your role: {organizations.myRole.value ?? "Checking membership…"}
        </Text>
        <Text style={ui.body}>
          Members share this workspace’s mail and calendar. Your personal workspace stays separate.
        </Text>
      </View>
      {organizations.notice.value ? (
        <Text accessibilityLiveRegion="polite" style={ui.body}>
          {organizations.notice.value}
        </Text>
      ) : null}
      {pending ? (
        <View style={ui.card}>
          <Text accessibilityRole="header" style={ui.heading}>
            {pending.kind === "remove" ? "Remove this member?" : "Cancel this invitation?"}
          </Text>
          <Text selectable style={ui.body}>
            {pending.email}
          </Text>
          <Text style={ui.muted}>
            {pending.kind === "remove"
              ? "They will lose access to this workspace’s mail and calendar. Existing messages and events stay in the workspace."
              : "This invitation link will no longer let them join. You can send a new invitation later."}
          </Text>
          <Button
            label={pending.kind === "remove" ? "Confirm removal" : "Confirm cancellation"}
            kind="danger"
            disabled={disabled}
            onPress={() => void confirm()}
          />
          <Button
            label="Keep unchanged"
            kind="quiet"
            disabled={organizations.busy.value}
            onPress={() => (confirmation.value = null)}
          />
        </View>
      ) : (
        <>
          <Button
            label="Refresh team"
            kind="quiet"
            disabled={
              organizations.busy.value ||
              organizations.status.value === "loading" ||
              session.pending.value
            }
            onPress={() => void organizations.load()}
          />
          {organizations.status.value === "loading" ? <Loading label="Refreshing team…" /> : null}
          {!BETA_SURFACES.invitations ? null : organizations.canManage.value ? (
            <View style={ui.card}>
              <Text accessibilityRole="header" style={ui.heading}>
                Invite a teammate
              </Text>
              {!session.user.value?.emailVerified ? (
                <>
                  <Text style={ui.muted}>
                    Verify your recovery email before sending invitations.
                  </Text>
                  <ErrorMessage message={model.verificationError.value} />
                  {model.verificationNotice.value ? (
                    <Text style={ui.muted}>{model.verificationNotice.value}</Text>
                  ) : null}
                  <Button
                    label="Send verification email"
                    disabled={
                      model.verificationPending.value ||
                      session.pending.value ||
                      organizations.busy.value
                    }
                    onPress={() => void model.sendVerification()}
                  />
                  <Button
                    label="Refresh verification"
                    kind="quiet"
                    disabled={session.pending.value || organizations.busy.value}
                    onPress={() => void session.refresh({ fresh: true })}
                  />
                </>
              ) : null}
              <Field
                label="Invite by email"
                value={invite.fields.email.value}
                onChangeText={(value) => (invite.fields.email.value = value)}
                keyboardType="email-address"
                autoCapitalize="none"
                autoCorrect={false}
                maxLength={254}
                editable={!disabled}
                error={invite.errors.value.email}
              />
              <Text style={ui.label}>Invitation role</Text>
              <View style={ui.row}>
                {INVITE_ROLES.map((role) => (
                  <Button
                    key={role}
                    label={role === "admin" ? "Admin" : "Member"}
                    kind="quiet"
                    selected={invite.fields.role.value === role}
                    disabled={disabled}
                    onPress={() => (invite.fields.role.value = role)}
                  />
                ))}
              </View>
              <Text style={ui.muted}>
                {invite.fields.role.value === "admin"
                  ? "Admins can manage members, invitations and workspace settings."
                  : "Members can use shared mail and calendar."}
              </Text>
              <ErrorMessage message={invite.error.value} />
              <Button
                label="Send invitation"
                busy={invite.submitting.value}
                disabled={disabled || !session.user.value?.emailVerified}
                onPress={() => void invite.submit()}
              />
            </View>
          ) : (
            <Text style={ui.muted}>An owner or admin manages members and invitations.</Text>
          )}
          <Text accessibilityRole="header" style={ui.heading}>
            Members
          </Text>
          {org?.members.map((member) => {
            const isMe = member.userId === session.user.value?.id;
            const manageable =
              organizations.canManage.value && !isMe && !hasRole(member.role, "owner");
            return (
              <View key={member.id} style={ui.card}>
                <Text style={ui.heading}>
                  {member.user.name}
                  {isMe ? " (you)" : ""}
                </Text>
                <Text selectable style={ui.body}>
                  {member.user.email}
                </Text>
                <Text style={ui.muted}>Role: {member.role}</Text>
                {manageable ? (
                  <>
                    <View style={ui.wrap}>
                      {INVITE_ROLES.map((role) => (
                        <Button
                          key={role}
                          label={`Make ${member.user.name} ${role}`}
                          kind="quiet"
                          selected={hasRole(member.role, role)}
                          disabled={disabled || hasRole(member.role, role)}
                          onPress={() => void organizations.changeRole(member.id, role)}
                        />
                      ))}
                    </View>
                    <Button
                      label={`Remove ${member.user.name}`}
                      kind="danger"
                      disabled={disabled}
                      onPress={() =>
                        (confirmation.value = {
                          kind: "remove",
                          id: member.id,
                          email: member.user.email,
                        })
                      }
                    />
                  </>
                ) : null}
              </View>
            );
          })}
          {org?.invitations.some((item) => item.status === "pending") ? (
            <Text accessibilityRole="header" style={ui.heading}>
              Pending invitations
            </Text>
          ) : null}
          {org?.invitations
            .filter((item) => item.status === "pending")
            .map((item) => (
              <View key={item.id} style={ui.card}>
                <Text selectable style={ui.body}>
                  {item.email}
                </Text>
                <Text style={ui.muted}>
                  Invited as {item.role} · expires {new Date(item.expiresAt).toLocaleDateString()}
                </Text>
                {organizations.canManage.value ? (
                  <Button
                    label={`Cancel invitation for ${item.email}`}
                    kind="quiet"
                    disabled={disabled}
                    onPress={() =>
                      (confirmation.value = { kind: "cancel", id: item.id, email: item.email })
                    }
                  />
                ) : null}
              </View>
            ))}
        </>
      )}
    </Sheet>
  );
}
