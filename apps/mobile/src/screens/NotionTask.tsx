import { useComputed, useModel, useSignalEffect } from "@preact/signals-react";
import { useSignals } from "@preact/signals-react/runtime";
import { Linking, Text, View } from "react-native";
import { uuid } from "expo-modules-core";
import {
  NotionTaskModel,
  notionTaskLabel,
  invoiceTaskAmount,
  invoiceTaskReason,
} from "../../../../src/core/models/notion-task.ts";
import { api, organizations, session } from "../services";
import { notionTaskStore } from "../notion-authorization";
import { Button, Field, Sheet, ErrorMessage } from "../components";
import { useTheme } from "../styles";

export function NotionTaskSheet({
  message,
  close,
  onSettings,
}: {
  message: { id: string; subject: string };
  close: () => void;
  onSettings: () => void;
}) {
  useSignals();
  const { ui } = useTheme(),
    boundOwner = session.user.peek()?.id,
    boundOrg = organizations.activeId.peek();
  const context = useComputed(() => {
    const user = session.user.value,
      org = organizations.activeId.value,
      role = organizations.myRole.value,
      status = session.status.value,
      pending = session.pending.value,
      ready = organizations.status.value,
      switching = organizations.switching.value,
      revision = session.revision.value;
    return user?.id === boundOwner &&
      org === boundOrg &&
      user?.emailVerified &&
      org &&
      role &&
      status === "signed-in" &&
      !pending &&
      ready === "ready" &&
      !switching
      ? {
          storageKey: `${user.id}:${org}:${message.id}`,
          authorityKey: `${user.id}:${org}:${message.id}:${role}:${revision}`,
          mailId: message.id,
          subject: message.subject,
          canAnalyzeInvoices: role
            .split(",")
            .some((value) => value.trim() === "owner" || value.trim() === "admin"),
        }
      : null;
  });
  const model = useModel(() => new NotionTaskModel(api, context, notionTaskStore, uuid.v4));
  useSignalEffect(() => {
    if (!context.value) close();
  });
  const review = model.review.value,
    receipt = model.receipt.value,
    invoice = model.invoiceFacts.value;
  const footer = review ? (
    <>
      <Button
        label={review.retry ? "Create another attempt" : "Create Notion task"}
        disabled={!model.canCommit.value}
        onPress={() => void model.commit()}
      />
      <Button
        label="Change task fields"
        kind="quiet"
        disabled={model.busy.value}
        onPress={model.editReview}
      />
    </>
  ) : model.showForm.value ? (
    <Button
      label="Review task"
      disabled={!model.canReview.value}
      onPress={() => void model.form.submit()}
    />
  ) : null;
  return (
    <Sheet fullHeight title="Notion task" close={close} footer={footer}>
      <ErrorMessage message={model.error.value} />
      {model.notice.value ? (
        <Text accessibilityLiveRegion="polite" style={ui.body}>
          {model.notice.value}
        </Text>
      ) : null}
      {model.status.value === "loading" ? (
        <Text accessibilityLiveRegion="polite" style={ui.muted}>
          Loading Notion task status…
        </Text>
      ) : null}
      {model.settings.value?.mode === "captured" ? (
        <Text style={ui.muted}>Local captured preview. No real Notion account is contacted.</Text>
      ) : null}
      <Button
        label="Refresh task status"
        kind="quiet"
        disabled={model.busy.value || model.status.value === "loading"}
        onPress={() => void model.refresh()}
      />
      {model.status.value === "ready" &&
      (!model.settings.value?.available ||
        model.settings.value?.connection?.state !== "active" ||
        !model.settings.value?.mapping?.enabled) &&
      !model.busy.value &&
      !receipt ? (
        <View style={{ gap: 8 }}>
          <Text style={ui.muted}>
            Connect Notion and choose a task database in Notion settings.
          </Text>
          <Button label="Open Notion settings" kind="quiet" onPress={onSettings} />
        </View>
      ) : null}
      {receipt ? (
        <View style={ui.card}>
          <Text accessibilityRole="header" accessibilityLiveRegion="polite" style={ui.heading}>
            {notionTaskLabel(receipt)}
          </Text>
          <Text style={ui.body}>{receipt.attempt.snapshot.title}</Text>
          {receipt.attempt.snapshot.notes ? (
            <Text style={ui.body}>{receipt.attempt.snapshot.notes}</Text>
          ) : null}
          <Text style={ui.muted}>
            {receipt.attempt.snapshot.projectId ? "Project selected · " : ""}
            {receipt.attempt.snapshot.assigneeIds.length} assignee(s)
            {receipt.attempt.snapshot.dueDate ? ` · Due ${receipt.attempt.snapshot.dueDate}` : ""}
          </Text>
          {receipt.attempt.state === "unknown" ? (
            <Text style={ui.muted}>
              The response could not be confirmed. Checking Notion may find the task. An empty
              search does not make retry safe.
            </Text>
          ) : null}
          {receipt.taskState === "conflict" ? (
            <Text style={ui.muted}>
              Conflicting page evidence was found. Review this task in Notion before making changes.
            </Text>
          ) : null}
          {receipt.attempt.state === "unknown" || receipt.taskState === "conflict" ? (
            <Text selectable style={ui.muted}>
              Saved recovery reference: {receipt.attempt.snapshot.reference}
            </Text>
          ) : null}
          {receipt.attempt.pageUrl && model.settings.value?.mode !== "captured" ? (
            <Button
              label="Open task in Notion"
              kind="quiet"
              onPress={() => void Linking.openURL(receipt.attempt.pageUrl!)}
            />
          ) : null}
          {receipt.attempt.canReconcile ? (
            <Button
              label="Check Notion for task"
              kind="quiet"
              disabled={!model.ready.value}
              onPress={() => void model.reconcile()}
            />
          ) : null}
          {receipt.attempt.canRetry && receipt.taskState === "open" && !model.retry.value ? (
            <Button
              label="Review another attempt"
              kind="quiet"
              disabled={!model.destinationReady.value}
              onPress={model.prepareRetry}
            />
          ) : null}
        </View>
      ) : null}
      {model.unrecorded.value ? (
        <View style={{ gap: 8 }}>
          <Text style={ui.muted}>
            The earlier request may still be in progress. Any existing task will be returned.
          </Text>
          <Button
            label="Start another review"
            kind="quiet"
            disabled={!model.ready.value}
            onPress={model.acknowledgeUnrecorded}
          />
        </View>
      ) : null}
      {model.showForm.value ? (
        <View style={{ gap: 14 }}>
          <Text style={ui.muted}>Destination: {model.settings.value?.mapping?.dataSourceName}</Text>
          {context.value?.canAnalyzeInvoices ? (
            <View accessibilityLabel="Invoice facts" style={ui.card}>
              <Text accessibilityRole="header" style={ui.heading}>
                Invoice facts
              </Text>
              <Text style={ui.muted}>
                Check the source quotes, then choose what to add. Loading facts leaves your task
                fields unchanged.
              </Text>
              <ErrorMessage message={model.invoiceError.value} />
              <Button
                label="Load invoice facts"
                kind="quiet"
                disabled={!model.canLoadInvoiceFacts.value}
                onPress={() => void model.loadInvoiceFacts()}
              />
              {model.invoiceAttempt.value ? (
                <Button
                  label="Check invoice facts"
                  kind="quiet"
                  disabled={!model.canCheckInvoiceFacts.value}
                  onPress={() => void model.checkInvoiceFacts()}
                />
              ) : null}
              {model.invoiceUnconfirmed.value || model.canResumeInvoiceFacts.value ? (
                <Button
                  label="Resume invoice analysis"
                  kind="quiet"
                  disabled={!model.canResumeInvoiceFacts.value}
                  onPress={() => void model.resumeInvoiceFacts()}
                />
              ) : null}
              {model.invoiceStatus.value === "loading" ? (
                <Text accessibilityLiveRegion="polite" style={ui.muted}>
                  Checking invoice facts…
                </Text>
              ) : null}
              {model.invoiceUnconfirmed.value ? (
                <Text style={ui.muted}>
                  The analysis request was not confirmed. Check its result before resuming.
                </Text>
              ) : null}
              {invoice ? (
                <>
                  <Text accessibilityLiveRegion="polite" style={ui.body}>
                    {invoice.state === "pending" || invoice.state === "processing"
                      ? "Invoice analysis pending"
                      : invoice.state === "ready"
                        ? "Invoice facts ready"
                        : "No reliable invoice facts"}
                  </Text>
                  {invoice.reason ? (
                    <Text style={ui.muted}>{invoiceTaskReason(invoice.reason)}</Text>
                  ) : null}
                  {invoice.evidence ? (
                    <>
                      <Text style={ui.body}>
                        Invoice total: {invoice.evidence.facts.currency}{" "}
                        {invoiceTaskAmount(invoice.evidence.facts.amountMinor)}
                      </Text>
                      <Text selectable style={ui.body}>
                        {invoice.evidence.facts.context.text}
                      </Text>
                      <Text selectable style={ui.muted}>
                        Amount quote: {invoice.evidence.facts.amountLiteral.text}
                      </Text>
                      <Text selectable style={ui.muted}>
                        Currency quote: {invoice.evidence.facts.currencyLiteral.text}
                      </Text>
                      <Button
                        label="Use suggested title"
                        kind="quiet"
                        disabled={!model.canApplyInvoiceFacts.value}
                        onPress={() => void model.useInvoiceTitle()}
                      />
                      <Button
                        label="Append invoice notes"
                        kind="quiet"
                        disabled={!model.canApplyInvoiceFacts.value}
                        onPress={() => void model.appendInvoiceNotes()}
                      />
                    </>
                  ) : null}
                </>
              ) : null}
            </View>
          ) : null}
          <Field
            label="Task title"
            value={model.form.fields.title.value}
            onChangeText={(value) => {
              model.form.fields.title.value = value;
            }}
            editable={model.canReview.value}
            error={model.form.errors.value.title}
          />
          <Field
            label="Notes to share"
            value={model.form.fields.notes.value}
            onChangeText={(value) => {
              model.form.fields.notes.value = value;
            }}
            editable={model.canReview.value}
            error={model.form.errors.value.notes}
            multiline
          />
          {model.settings.value?.mapping?.fields.project ? (
            <View style={{ gap: 8 }}>
              <Text style={ui.label}>Project</Text>
              <Button
                label="No project"
                kind="quiet"
                selected={!model.form.fields.projectId.value}
                disabled={!model.canReview.value}
                onPress={() => {
                  model.form.fields.projectId.value = null;
                }}
              />
              {model.projects.value.map((project) => (
                <Button
                  key={project.id}
                  label={project.name}
                  kind="quiet"
                  selected={model.form.fields.projectId.value === project.id}
                  disabled={!model.canReview.value}
                  onPress={() => {
                    model.form.fields.projectId.value = project.id;
                  }}
                />
              ))}
              <Button
                label="Load projects"
                kind="quiet"
                disabled={!model.canReview.value}
                onPress={() => void model.choices("projects")}
              />
              {model.projectCursor.value ? (
                <Button
                  label="Load more projects"
                  kind="quiet"
                  disabled={!model.canReview.value}
                  onPress={() => void model.choices("projects", true)}
                />
              ) : null}
              {model.projects.value.length &&
              !model.projectsComplete.value &&
              !model.projectCursor.value ? (
                <Text style={ui.muted}>This project list is incomplete.</Text>
              ) : null}
            </View>
          ) : null}
          {model.settings.value?.mapping?.fields.assignees ? (
            <View style={{ gap: 8 }}>
              <Text style={ui.label}>Assignees (up to 20)</Text>
              {model.people.value.map((person) => (
                <Button
                  key={person.id}
                  label={person.name}
                  kind="quiet"
                  selected={model.form.fields.assigneeIds.value.includes(person.id)}
                  disabled={!model.canReview.value}
                  onPress={() => model.toggleAssignee(person.id)}
                />
              ))}
              <Text style={ui.muted}>{model.form.fields.assigneeIds.value.length} selected</Text>
              <Button
                label="Load people"
                kind="quiet"
                disabled={!model.canReview.value}
                onPress={() => void model.choices("assignees")}
              />
              {model.peopleCursor.value ? (
                <Button
                  label="Load more people"
                  kind="quiet"
                  disabled={!model.canReview.value}
                  onPress={() => void model.choices("assignees", true)}
                />
              ) : null}
              {model.people.value.length &&
              !model.peopleComplete.value &&
              !model.peopleCursor.value ? (
                <Text style={ui.muted}>
                  This people list is incomplete. Existing selections are retained.
                </Text>
              ) : null}
            </View>
          ) : null}
          {model.settings.value?.mapping?.fields.due ? (
            <Field
              label="Due date (YYYY-MM-DD)"
              value={model.form.fields.dueDate.value ?? ""}
              onChangeText={(value) => {
                model.form.fields.dueDate.value = value || null;
              }}
              editable={model.canReview.value}
              error={model.form.errors.value.dueDate}
              autoCapitalize="none"
            />
          ) : null}
        </View>
      ) : null}
      {review ? (
        <View style={ui.card}>
          <Text accessibilityRole="header" style={ui.heading}>
            Review task for {review.destination}
          </Text>
          <Text style={ui.body}>{review.values.title}</Text>
          <Text style={ui.body}>{review.values.notes || "No notes"}</Text>
          <Text style={ui.body}>
            Project:{" "}
            {review.values.projectId
              ? (model.projects.value.find((project) => project.id === review.values.projectId)
                  ?.name ?? "Previously selected project")
              : "No project"}
          </Text>
          <Text style={ui.body}>
            Assignees:{" "}
            {review.values.assigneeIds.length
              ? review.values.assigneeIds
                  .map(
                    (id) =>
                      model.people.value.find((person) => person.id === id)?.name ??
                      "Previously selected person",
                  )
                  .join(", ")
              : "None"}
          </Text>
          <Text style={ui.body}>Due date: {review.values.dueDate ?? "Not set"}</Text>
          <Text style={ui.muted}>
            Only these fields and the email’s private link are shared. Your database’s automations
            may still run.
          </Text>
        </View>
      ) : null}
    </Sheet>
  );
}
