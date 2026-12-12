import { useComputed, useSignal } from "@preact/signals-react";
import { useSignals } from "@preact/signals-react/runtime";
import { Text, View } from "react-native";
import {
  sourceMappingSelectorLabel,
  sourceMappingRuleActions,
  type SourceMappingJourneyModel,
} from "../../../../src/core/models/source-mapping-journey.ts";
import type { SourceTransferModel } from "../../../../src/core/models/source-transfer.ts";
import { bindImportMappingSourceRoot } from "../../../../src/core/import-mapping-source.ts";
import { hashImportMappingRoot } from "../../../../src/core/import-mapping-manifest.ts";
import { encodeArchiveMetadata } from "../../../../src/core/archive-metadata.ts";
import { Button, ErrorMessage } from "../components";
import { useTheme } from "../styles";

function Choices<T extends string>({
  label,
  value,
  options,
  disabled,
  change,
}: {
  label: string;
  value: T;
  options: readonly { value: T; label: string }[];
  disabled: boolean;
  change(value: T): void;
}) {
  const { ui } = useTheme();
  return (
    <View style={ui.card}>
      <Text style={ui.label}>{label}</Text>
      {options.map((option) => (
        <Button
          key={option.value}
          kind="quiet"
          label={`${label}: ${option.label}`}
          selected={value === option.value}
          disabled={disabled}
          onPress={() => change(option.value)}
        />
      ))}
    </View>
  );
}
const origins = ["", "inbox", "sent", "drafts"] as const;
// Source evidence may say `archive`; such mail lands in its original folder, read (ADR 0250).
const folders = ["", "inbox", "sent", "drafts", "archive", "trash", "spam"] as const;

/** Native rendering of the shared journey. No selection, rule resolution,
 * request identity, admission, retry or abandonment policy lives in this view. */
export function SourceMappingControls({
  journey,
  source,
  disabled,
  onImported,
}: {
  journey: SourceMappingJourneyModel;
  source: SourceTransferModel;
  disabled: boolean;
  onImported(): void;
}) {
  useSignals();
  const { ui } = useTheme(),
    review = journey.review,
    publication = journey.publication,
    blocked = disabled || journey.busy.value,
    editing = blocked || !review.editable.value,
    binding = publication.durable.value?.binding,
    complete = publication.publication.value,
    report = journey.report.value,
    requestDetails = useSignal(false);
  const frozen = useComputed(() => {
    const durableReference = publication.durable.value?.reference,
      request = publication.durable.value?.binding,
      job = source.job.value,
      mailboxes = source.mailboxes.value,
      saved = review.saved.value,
      historical = journey.frozenReview.value,
      dirty = review.dirty.value,
      pending = review.pending.value,
      rows = journey.ruleRows.value,
      offset = review.rulesOffset.value;
    if (!request) return null;
    const matchesSource =
      job?.id === request.sourceJournalId &&
      bindImportMappingSourceRoot("source-v2", encodeArchiveMetadata(job.root, 16384))
        .rootSha256 === request.sourceRootSha256;
    const matchesReview =
      saved?.draftId === request.mappingReviewId &&
      hashImportMappingRoot(saved.root) === request.mappingRootSha256;
    const selectedHistory =
      historical && historical.publicationReference === durableReference ? historical : null;
    return {
      mailbox: mailboxes.find((box) => box.id === request.mailboxId) ?? null,
      source: matchesSource ? job : null,
      ruleCount: selectedHistory
        ? selectedHistory.root.rules.records
        : matchesReview
          ? saved.root.rules.records
          : null,
      rows: selectedHistory
        ? selectedHistory.rows
        : matchesReview && !dirty && !pending
          ? rows
          : null,
      offset: selectedHistory ? selectedHistory.offset : offset,
      historical: !!selectedHistory,
      nextOffset: selectedHistory ? selectedHistory.nextOffset : null,
    };
  });
  const categoryName = (category: (typeof review.destinations.value)[number]) =>
    `${category.name} · ${category.color}${review.destinations.value.filter((other) => other.name === category.name).length > 1 ? ` (${category.id})` : ""}`;
  return (
    <>
      <ErrorMessage
        message={journey.error.value || review.error.value || publication.error.value}
      />
      {journey.progress.value ? (
        <Text accessibilityLiveRegion="polite" style={ui.muted}>
          {journey.progress.value}
        </Text>
      ) : null}
      <View style={ui.card}>
        <Text accessibilityRole="header" style={ui.heading}>
          3. Review custom mappings
        </Text>
        <Text style={ui.muted}>
          Build the complete original selector catalog after retaining originals. Rules use original
          folders, paths and exact Proton label IDs. The first matching rule wins separately for
          each field; leaving a field without an action permits later rules.
        </Text>
        <Button
          label="Build complete source catalog"
          disabled={blocked || !journey.canBuildCatalog.value}
          onPress={() => void journey.buildCatalog()}
        />
        {review.notice.value ? (
          <Text accessibilityLiveRegion="polite" style={ui.body}>
            {review.notice.value}
          </Text>
        ) : null}
        {review.opened.value ? (
          <>
            <Text style={ui.label}>Source selectors</Text>
            {review.catalogPage.value.map((record) => (
              <View key={record.selectorSha256} style={ui.card}>
                <Text selectable style={ui.body}>
                  {record.ordinal + 1}. {sourceMappingSelectorLabel(record)}
                </Text>
                <Button
                  label={`Use selector ${record.ordinal + 1}`}
                  kind="quiet"
                  disabled={editing}
                  selected={
                    journey.selectedSelector.value?.selectorSha256 === record.selectorSha256
                  }
                  onPress={() => journey.select(record)}
                />
              </View>
            ))}
            <Button
              label="First source selectors"
              kind="quiet"
              disabled={blocked}
              onPress={() => void journey.catalog()}
            />
            {review.catalogCursor.value ? (
              <Button
                label="Next source selectors"
                kind="quiet"
                disabled={blocked}
                onPress={() => void journey.catalog(review.catalogCursor.peek())}
              />
            ) : null}
            <Text style={ui.label}>Current workspace categories</Text>
            {review.destinations.value.map((category) => (
              <View key={category.id} style={ui.card}>
                <Text selectable style={ui.body}>
                  {categoryName(category)}
                </Text>
                <Text selectable style={ui.muted}>
                  {category.description || "No description"}
                </Text>
              </View>
            ))}
            <Button
              label="Refresh first categories"
              kind="quiet"
              disabled={blocked}
              onPress={() => void journey.categories()}
            />
            {review.destinationCursor.value ? (
              <Button
                label="Next categories"
                kind="quiet"
                disabled={blocked}
                onPress={() => void journey.categories(review.destinationCursor.peek())}
              />
            ) : null}
            {journey.selectedSelector.value ? (
              <View style={ui.card}>
                <Text accessibilityRole="header" style={ui.heading}>
                  New ordered rule
                </Text>
                <Text selectable style={ui.body}>
                  {sourceMappingSelectorLabel(journey.selectedSelector.value)}
                </Text>
                <Choices<typeof journey.originCondition.value>
                  label="Original role condition"
                  value={journey.originCondition.value}
                  options={origins.map((value) => ({ value, label: value || "Any role" }))}
                  disabled={editing}
                  change={(value) => (journey.originCondition.value = value)}
                />
                <Choices<typeof journey.folderCondition.value>
                  label="Original folder condition"
                  value={journey.folderCondition.value}
                  options={folders.map((value) => ({
                    value,
                    label: value === "archive" ? "archived at source" : value || "Any folder",
                  }))}
                  disabled={editing}
                  change={(value) => (journey.folderCondition.value = value)}
                />
                <Choices<typeof journey.folderAction.value>
                  label="Folder action"
                  value={journey.folderAction.value}
                  options={[
                    { value: "", label: "No folder action" },
                    { value: "preserve", label: "Keep original folder" },
                    ...journey.folderTargets.value.map((value) => ({ value, label: value })),
                  ]}
                  disabled={editing}
                  change={(value) => (journey.folderAction.value = value)}
                />
                <Text style={ui.muted}>
                  Choose a specific original role and folder to select a permitted destination.
                  Original Spam and role boundaries remain enforced.
                </Text>
                <Choices<typeof journey.categoryAction.value>
                  label="Category action"
                  value={journey.categoryAction.value}
                  options={[
                    { value: "", label: "No category action" },
                    { value: "preserve", label: "Keep original category" },
                    { value: "clear", label: "Clear category" },
                    ...review.destinations.value.map((category) => ({
                      value: `id:${category.id}`,
                      label: categoryName(category),
                    })),
                  ]}
                  disabled={editing}
                  change={(value) => (journey.categoryAction.value = value)}
                />
                <Choices<typeof journey.unreadAction.value>
                  label="Read action"
                  value={journey.unreadAction.value}
                  options={[
                    { value: "", label: "No read action" },
                    { value: "preserve", label: "Keep original read state" },
                    { value: "read", label: "Mark read" },
                    { value: "unread", label: "Mark unread" },
                  ]}
                  disabled={editing}
                  change={(value) => (journey.unreadAction.value = value)}
                />
                <Choices<typeof journey.starredAction.value>
                  label="Star action"
                  value={journey.starredAction.value}
                  options={[
                    { value: "", label: "No star action" },
                    { value: "preserve", label: "Keep original star state" },
                    { value: "starred", label: "Star" },
                    { value: "unstarred", label: "Remove star" },
                  ]}
                  disabled={editing}
                  change={(value) => (journey.starredAction.value = value)}
                />
                <Button
                  label="Append this rule"
                  disabled={
                    editing ||
                    !(
                      journey.folderAction.value ||
                      journey.categoryAction.value ||
                      journey.unreadAction.value ||
                      journey.starredAction.value
                    )
                  }
                  onPress={() => void journey.addRule()}
                />
              </View>
            ) : null}
            <Text style={ui.label}>{review.ruleCount.value} ordered rules</Text>
            {journey.ruleRows.value.map(({ rule, label }) => (
              <View key={rule.ordinal} style={ui.card}>
                <Text selectable style={ui.body}>
                  {rule.ordinal + 1}. {label}
                </Text>
                <Text style={ui.body}>
                  When original role is {rule.when.originFolder ?? "any"} and original folder is{" "}
                  {rule.when.folder ?? "any"}.
                </Text>
                <Text style={ui.body}>{sourceMappingRuleActions(rule)}</Text>
                {rule.action.category?.kind === "set" ? (
                  <Text selectable style={ui.muted}>
                    Reviewed category: {rule.action.category.target.name} ·{" "}
                    {rule.action.category.target.color}.{" "}
                    {rule.action.category.target.description || "No description"}
                  </Text>
                ) : null}
                <Button
                  label={`Move rule ${rule.ordinal + 1} earlier`}
                  kind="quiet"
                  disabled={editing || rule.ordinal === 0}
                  onPress={() => void journey.moveRule(rule.ordinal, rule.ordinal - 1)}
                />
                <Button
                  label={`Move rule ${rule.ordinal + 1} later`}
                  kind="quiet"
                  disabled={editing || rule.ordinal + 1 >= review.ruleCount.value}
                  onPress={() => void journey.moveRule(rule.ordinal, rule.ordinal + 1)}
                />
                <Button
                  label={`Remove rule ${rule.ordinal + 1}`}
                  kind="danger"
                  disabled={editing}
                  onPress={() => void journey.removeRule(rule.ordinal)}
                />
              </View>
            ))}
            <Button
              label="First rules"
              kind="quiet"
              disabled={blocked}
              onPress={() => void journey.rulePage()}
            />
            {review.rulesOffset.value > 0 ? (
              <Button
                label="Previous rules"
                kind="quiet"
                disabled={blocked}
                onPress={() => void journey.rulePage(Math.max(0, review.rulesOffset.peek() - 20))}
              />
            ) : null}
            {review.rulesOffset.value + review.rules.value.length < review.ruleCount.value ? (
              <Button
                label="Next rules"
                kind="quiet"
                disabled={blocked}
                onPress={() =>
                  void journey.rulePage(review.rulesOffset.peek() + review.rules.peek().length)
                }
              />
            ) : null}
            <Text style={ui.muted}>
              With no matching rule, original state is preserved. Saving choices does not retain
              them on the server or publish messages. Changed choices require new approval.
            </Text>
            <Button
              label="Save these mapping choices"
              disabled={blocked || !review.canSave.value}
              onPress={() => void journey.save()}
            />
            <Button
              label="Read saved mapping retention"
              kind="quiet"
              disabled={
                blocked || !review.saved.value || review.dirty.value || !!review.pending.value
              }
              onPress={() => void journey.inspectRetention()}
            />
            {review.pending.value ? (
              <View style={ui.card}>
                <Text style={ui.body}>
                  A mapping save is unresolved. Recover this same save before making another.
                </Text>
                <Button
                  label="Recover pending mapping save"
                  disabled={blocked}
                  onPress={() => void journey.recoverPending()}
                />
                <Button
                  label="Retry same pending save"
                  disabled={blocked || !review.canRetryPending.value}
                  onPress={() => void journey.retryPending()}
                />
                <Button
                  label="Finalize confirmed mapping save"
                  disabled={blocked || !review.pendingComplete.value}
                  onPress={() => void journey.finalizePending()}
                />
                <Button
                  label="Abandon unconfirmed mapping save"
                  kind="danger"
                  disabled={blocked || review.pendingComplete.value}
                  onPress={() => void journey.discardUnconfirmedSave()}
                />
              </View>
            ) : null}
            <Button
              label={
                review.approved.value
                  ? "Mapping retention approved"
                  : "Approve retaining these exact choices"
              }
              selected={review.approved.value}
              disabled={editing || review.dirty.value || !review.saved.value}
              onPress={() => review.approve()}
            />
            <Button
              label="Retain approved mapping choices"
              disabled={blocked || !review.canRetain.value}
              onPress={() => void journey.retain()}
            />
            <Text style={ui.muted}>
              Retention preserves declaration bytes. Independently verify source selectors and
              current category definitions before preparing a publication.
            </Text>
            <Button
              label="Read mapping verification"
              kind="quiet"
              disabled={blocked || !review.canVerify.value}
              onPress={() => void journey.inspectVerification()}
            />
            <Button
              label="Verify source and category mappings"
              disabled={blocked || !review.canVerify.value}
              onPress={() => void journey.verify()}
            />
            {review.verification.value ? (
              <Text selectable style={ui.body}>
                Verification: {review.verification.value.state}, revision{" "}
                {review.verification.value.revision}
              </Text>
            ) : null}
          </>
        ) : null}
      </View>
      <View style={ui.card}>
        <Text accessibilityRole="header" style={ui.heading}>
          4. Review publication and recovery
        </Text>
        <Text style={ui.muted}>
          Open or refresh the same source journal first. Saved request recovery and permanent
          abandonment work without selected files. Resuming publication requires the unchanged
          originals, verified saved choices and renewed approval.
        </Text>
        <Button
          label="Restore saved publication request"
          kind="quiet"
          disabled={blocked || !journey.hasSource.value}
          onPress={() => void journey.restore()}
        />
        <Button
          label="Read this publication status"
          kind="quiet"
          disabled={blocked || !publication.loaded.value}
          onPress={() => void journey.inspect()}
        />
        <Button
          label="Confirm exact admission receipt"
          kind="quiet"
          disabled={blocked || !binding}
          onPress={() => void journey.confirmReceipt()}
        />
        {publication.notice.value ? (
          <Text accessibilityLiveRegion="polite" style={ui.body}>
            {publication.notice.value}
          </Text>
        ) : null}
        {publication.progress.value ? (
          <Text accessibilityLiveRegion="polite" style={ui.muted}>
            {publication.progress.value}
          </Text>
        ) : null}
        {binding ? (
          <>
            <Button
              label="Review saved choices for this request"
              kind="quiet"
              disabled={blocked}
              onPress={() => void journey.reviewSavedChoices()}
            />
            {journey.frozenReview.value ? (
              <>
                <Text style={ui.muted}>
                  Read-only saved choices for this exact request are selected. Current edits and
                  pending saves are kept separately.
                </Text>
                <Button
                  label="Return to current mapping choices"
                  kind="quiet"
                  disabled={blocked}
                  onPress={() => journey.useCurrentChoices()}
                />
              </>
            ) : null}
            <Text accessibilityRole="header" style={ui.heading}>
              Frozen import review
            </Text>
            {frozen.value?.mailbox ? (
              <Text selectable style={ui.body}>
                Destination: {frozen.value.mailbox.name} ({frozen.value.mailbox.address})
              </Text>
            ) : (
              <Text style={ui.muted}>
                Destination inbox details are unavailable. Refresh the source journal and inbox list
                before importing.
              </Text>
            )}
            {frozen.value?.source ? (
              <>
                <Text style={ui.body}>
                  {frozen.value.source.name} · {frozen.value.source.root.source}
                </Text>
                <Text style={ui.body}>
                  {frozen.value.source.root.totalCount} source items ·{" "}
                  {frozen.value.source.root.readyCount} ready ·{" "}
                  {frozen.value.source.root.rejectedCount} rejected
                </Text>
              </>
            ) : (
              <Text style={ui.muted}>
                Open or refresh the original source journal to review its item and rejection counts.
              </Text>
            )}
            {frozen.value?.ruleCount !== null && frozen.value?.ruleCount !== undefined ? (
              <Text style={ui.body}>
                {frozen.value.ruleCount} saved ordered rules. The first matching rule wins
                separately for each field. Original Spam and role boundaries remain enforced;
                existing copies keep their current edits.
              </Text>
            ) : null}
            {frozen.value?.rows &&
            (frozen.value.ruleCount === 0 || frozen.value.rows.length > 0) ? (
              <>
                {frozen.value.rows.map(({ rule, label }) => (
                  <View key={rule.ordinal} style={ui.card}>
                    <Text selectable style={ui.body}>
                      {rule.ordinal + 1}. {label}
                    </Text>
                    <Text style={ui.muted}>
                      Original role: {rule.when.originFolder ?? "any"}; original folder:{" "}
                      {rule.when.folder ?? "any"}.
                    </Text>
                    <Text style={ui.body}>{sourceMappingRuleActions(rule)}</Text>
                  </View>
                ))}
                {frozen.value.ruleCount === 0 ? (
                  <Text style={ui.body}>
                    Keep original folders, categories, read state and stars.
                  </Text>
                ) : (
                  <>
                    <Text style={ui.muted}>
                      Showing saved rules {frozen.value.offset + 1}–
                      {frozen.value.offset + frozen.value.rows.length} of {frozen.value.ruleCount}.
                    </Text>
                    <Button
                      label="Review first saved rules"
                      kind="quiet"
                      disabled={blocked}
                      onPress={() =>
                        void (frozen.value?.historical
                          ? journey.frozenRulePage()
                          : journey.rulePage())
                      }
                    />
                    {frozen.value.offset + frozen.value.rows.length <
                    (frozen.value.ruleCount ?? 0) ? (
                      <Button
                        label="Review next saved rules"
                        kind="quiet"
                        disabled={blocked}
                        onPress={() =>
                          void (frozen.value!.historical
                            ? journey.frozenRulePage(frozen.value!.nextOffset ?? 0)
                            : journey.rulePage(frozen.value!.offset + frozen.value!.rows!.length))
                        }
                      />
                    ) : null}
                  </>
                )}
              </>
            ) : (
              <Text style={ui.muted}>
                Reselect the unchanged originals and restore this request's saved mapping choices
                before approving publication. Current edits are not this frozen request.
              </Text>
            )}
            <Button
              label={requestDetails.value ? "Hide request details" : "Show request details"}
              kind="quiet"
              selected={requestDetails.value}
              onPress={() => (requestDetails.value = !requestDetails.value)}
            />
            {requestDetails.value ? (
              <View style={ui.card}>
                <Text selectable style={ui.muted}>
                  Publication: {binding.publicationId}
                </Text>
                <Text selectable style={ui.muted}>
                  Source: {binding.sourceJournalId}; inbox: {binding.mailboxId}; mapping review:{" "}
                  {binding.mappingReviewId}; verified revision: {binding.verifiedIndexRevision};
                  predecessor: {binding.predecessorPublicationId ?? "none"}
                </Text>
                <Text selectable style={ui.muted}>
                  Original root: {binding.sourceRootSha256}; mapping root:{" "}
                  {binding.mappingRootSha256}
                </Text>
              </View>
            ) : null}
            <Button
              label="Permanently abandon this pending request"
              kind="danger"
              disabled={blocked || !publication.loaded.value}
              onPress={() => void journey.abandon()}
            />
            <Text style={ui.muted}>
              Abandonment permanently fences only an unadmitted request. If admission won, its
              history and any imported messages remain.
            </Text>
          </>
        ) : null}
        <Button
          label="Prepare a new reviewed publication"
          disabled={
            blocked ||
            !!binding ||
            review.verification.value?.state !== "verified" ||
            review.dirty.value ||
            !!review.pending.value
          }
          onPress={() => void journey.prepare()}
        />
        <Button
          label="Prepare an explicit successor"
          disabled={blocked || !publication.canPrepareSuccessor.value}
          onPress={() => void journey.prepareSuccessor()}
        />
        <Button
          label={
            publication.approved.value
              ? "Exact publication approved"
              : "Approve this exact publication request"
          }
          selected={publication.approved.value}
          disabled={blocked || !publication.canApprove.value}
          onPress={() => publication.approve()}
        />
        <Button
          label="Import with these approved mappings"
          disabled={blocked || !publication.canPublish.value}
          onPress={() => {
            void journey.publish().then((ok) => {
              if (ok) onImported();
            });
          }}
        />
        {complete ? (
          <Text style={ui.body}>
            {complete.importedCount} imported · {complete.duplicateCount} duplicate ·{" "}
            {complete.rejectedCount} rejected · {complete.unavailableCount} unavailable. Review
            every rejection; keep the originals.
          </Text>
        ) : null}
        <Button
          label="Read mapped import report"
          kind="quiet"
          disabled={blocked || !binding}
          onPress={() => void journey.reportPage()}
        />
        {report ? (
          <>
            <Text style={ui.body}>
              {report.publication.importedCount} imported · {report.publication.duplicateCount}{" "}
              duplicate · {report.publication.rejectedCount} rejected ·{" "}
              {report.publication.failedCount} failed · {report.publication.pendingCount} pending ·{" "}
              {report.publication.unavailableCount} unavailable
            </Text>
            {report.items.map((item) => (
              <Text key={item.sourceItemId} selectable style={ui.body}>
                {item.ordinal + 1}. {JSON.stringify(item.preview.filename)} ·{" "}
                {item.issue ?? item.entry?.state ?? "Not published"}
                {item.entry?.reason ? ` · ${item.entry.reason}` : ""}
              </Text>
            ))}
            {report.nextOrdinal !== null ? (
              <Button
                label="Next mapped report items"
                kind="quiet"
                disabled={blocked}
                onPress={() => void journey.reportPage(true)}
              />
            ) : null}
          </>
        ) : null}
      </View>
    </>
  );
}
