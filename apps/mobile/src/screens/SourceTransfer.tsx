import { useRef } from "react";
import { useComputed, useModel, useSignal, useSignalEffect } from "@preact/signals-react";
import { useSignals } from "@preact/signals-react/runtime";
import { effect } from "@preact/signals-core";
import { AppState, Pressable, Text, View } from "react-native";
import { uuid } from "expo-modules-core";
import { ArchiveReviewCleanupModel } from "../../../../src/core/models/archive-review-cleanup.ts";
import {
  SOURCE_FOLDER_GROUPS,
  mappedSourceFolder,
  offeredTargets,
} from "../../../../src/core/source-folder-mapping.ts";
import { SourceTransferModel } from "../../../../src/core/models/source-transfer.ts";
import { SourceMappingJourneyModel } from "../../../../src/core/models/source-mapping-journey.ts";
import type { ImportMappingDestinationAuthority } from "../../../../src/core/import-mapping-destinations.ts";
import { ApiError, errorMessage } from "../../../../src/core/api/client.ts";
import { SOURCE_PLAN_LIMITS } from "../../../../src/core/mail-source-record.ts";
import { Button, ErrorMessage, Field, Loading, Sheet } from "../components";
import {
  api,
  session,
  organizations,
  nativeSourceArchiveScope,
  nativeSourceArchiveContext,
} from "../services";
import { SOURCE_ARCHIVE_PREVIEW } from "../config";
import { useTheme } from "../styles";
import { createNativeArchiveSession } from "../native-archive-store";
import { createNativeMboxFiles, shareNativeArchiveRecord } from "../native-archive-files";
import { createNativeProtonDirectory } from "../native-archive-directory";
import { createNativeImportMappingDraftStorage } from "../native-import-mapping-drafts";
import { SourceMappingControls } from "./SourceMappingControls";
import {
  admitNativeArchiveSelection,
  type NativeArchiveSelection,
} from "../native-archive-selection";

import {
  createNativeArchiveAdmissionFence,
  createNativeArchiveLifetime,
  invalidateNativeArchiveSelection,
  watchNativeArchiveAuthority,
} from "../native-archive-authority";

type ArchiveSession = ReturnType<typeof createNativeArchiveSession>;
type MappingSession = ReturnType<typeof createNativeImportMappingDraftStorage>;
type ReviewMode = "standard" | "mapping";
export function SourceTransferSheet({ close }: { close: (completedScope?: string) => void }) {
  useSignals();
  const { ui } = useTheme();
  const scope = nativeSourceArchiveScope.value,
    mode = useSignal<ReviewMode | null>(null),
    resource = useSignal<{
      session: ArchiveSession;
      mappings: MappingSession;
      mode: ReviewMode;
      id: string;
    } | null>(null),
    error = useSignal<string | null>(null);
  useSignalEffect(() => {
    void nativeSourceArchiveScope.value;
    mode.value = null;
  });
  useSignalEffect(() => {
    const scope = nativeSourceArchiveScope.value,
      chosen = mode.value;
    if (!scope || !chosen || !SOURCE_ARCHIVE_PREVIEW) return;
    let session: ArchiveSession | undefined, mappings: MappingSession | undefined;
    const lifetime = new AbortController();
    try {
      error.value = null;
      session = createNativeArchiveSession(scope, chosen);
      mappings = createNativeImportMappingDraftStorage(scope, {
        signal: lifetime.signal,
        isCurrent: () => nativeSourceArchiveScope.peek() === scope,
      });
      resource.value = { session, mappings, mode: chosen, id: uuid.v4() };
    } catch (caught) {
      error.value = errorMessage(caught);
    }
    return () => {
      lifetime.abort();
      resource.value = null;
      void mappings?.close().catch(() => undefined);
      void session?.dispose().catch(() => undefined);
    };
  });
  if (!SOURCE_ARCHIVE_PREVIEW || !scope)
    return (
      <Sheet title="Mail import preview" close={close}>
        <ErrorMessage message="Select a signed-in workspace with the development archive preview enabled." />
      </Sheet>
    );
  if (!mode.value)
    return (
      <Sheet title="Mail import preview" close={close}>
        <Text style={ui.muted}>
          Choose how to review this import. Choose the same workflow when recovering an interrupted
          request.
        </Text>
        <Button label="Standard folder import" onPress={() => (mode.value = "standard")} />
        <Button label="Custom folders and categories" onPress={() => (mode.value = "mapping")} />
      </Sheet>
    );
  if (!resource.value)
    return (
      <Sheet title="Mail import preview" close={close}>
        {error.value ? (
          <ErrorMessage message={error.value} />
        ) : (
          <Loading label="Opening private archive storage…" />
        )}
      </Sheet>
    );
  return (
    <SourceTransferReview
      key={resource.value.id}
      scope={scope}
      storage={resource.value.session}
      mappings={resource.value.mappings}
      mode={resource.value.mode}
      close={close}
    />
  );
}

function SourceTransferReview({
  scope,
  storage,
  mappings,
  mode,
  close,
}: {
  scope: string;
  storage: ArchiveSession;
  mappings: MappingSession;
  mode: ReviewMode;
  close: (completedScope?: string) => void;
}) {
  useSignals();
  const { ui } = useTheme(),
    foreground = useSignal(AppState.currentState !== "background"),
    picking = useSignal(false),
    sharing = useSignal(false),
    selectedName = useSignal<string | null>(null),
    completedContext = useSignal<string | null>(null),
    localError = useSignal<string | null>(null),
    sourceDetails = useSignal(false);
  const context = useComputed(() =>
    foreground.value && nativeSourceArchiveScope.value === scope
      ? nativeSourceArchiveContext.value
      : null,
  );
  useSignalEffect(() => {
    // A completion from a revoked/backgrounded review cannot refresh a later visit.
    const owner = context.value;
    if (completedContext.peek() !== owner) completedContext.value = null;
  });
  const recoveryKey = useComputed(() =>
    nativeSourceArchiveScope.value === scope ? storage.recoveryKey : null,
  );
  const ownerScope = useComputed(() => (nativeSourceArchiveScope.value === scope ? scope : null));
  const pickerScope = useComputed(() => {
    const user = session.user.value,
      role = organizations.myRole.value;
    return foreground.value &&
      nativeSourceArchiveScope.value === scope &&
      user?.emailVerified &&
      ["owner", "admin"].includes(role ?? "")
      ? `${scope}:${role}:${user.emailVerified}`
      : null;
  });
  const model = useModel(
    () =>
      new SourceTransferModel(
        api,
        context,
        storage.store,
        () => uuid.v4(),
        {
          store: storage.recovery,
          key: recoveryKey,
        },
        undefined,
        {
          async beforeLegacyPublish(sourceId, options) {
            try {
              if (options.signal.aborted || !options.isCurrent())
                throw Object.assign(new Error("Import access changed."), { name: "AbortError" });
              const reference = await mappings.publications.readReference(scope, sourceId);
              if (options.signal.aborted || !options.isCurrent())
                throw Object.assign(new Error("Import access changed."), { name: "AbortError" });
              if (reference !== null)
                throw new ApiError(
                  409,
                  "mapped_publication_recovery_required",
                  "This source has a saved custom publication request. Close and choose Custom folders and categories to recover it.",
                );
            } catch (caught) {
              if (
                caught instanceof ApiError ||
                (caught instanceof Error && caught.name === "AbortError")
              )
                throw caught;
              throw new ApiError(
                409,
                "mapping_recovery_unavailable",
                "Private custom import recovery could not be checked. Restore device storage before using standard folder import.",
              );
            }
          },
        },
      ),
  );
  const mappingAuthority = useComputed<ImportMappingDestinationAuthority | null>(() => {
    const key = context.value,
      organizationId = organizations.activeId.value,
      currentScope = ownerScope.value;
    return mode === "mapping" && key && organizationId && currentScope
      ? { scope, key, organizationId, canManage: true }
      : null;
  });
  const journey = useModel(
    () =>
      new SourceMappingJourneyModel(api, model, mappingAuthority, {
        drafts: mappings.storage,
        pending: mappings.pending,
        publications: mappings.publications,
        createStore: storage.store,
        newId: () => uuid.v4(),
        yield: async (signal) => {
          if (signal.aborted)
            throw Object.assign(new Error("Review stopped."), { name: "AbortError" });
          await new Promise<void>((resolve) => setTimeout(resolve, 0));
        },
      }),
  );
  const cleanup = useModel(
    () => new ArchiveReviewCleanupModel(storage.cleanup, context, ownerScope),
  );
  const nativeArchiveFiles = createNativeMboxFiles(storage.reserveCache);
  const nativeDirectory = createNativeProtonDirectory(storage);
  const lifetime = useRef(createNativeArchiveLifetime());
  const invalidation = {
    cleared: () => {
      selectedName.value = null;
    },
    failed: (caught: unknown) => {
      if (context.peek()) localError.value = errorMessage(caught);
    },
  };
  function stop() {
    invalidateNativeArchiveSelection(lifetime.current, invalidation);
    if (mode === "mapping") journey.stopLocally();
    else model.stop();
  }
  useSignalEffect(() =>
    watchNativeArchiveAuthority(
      lifetime.current,
      pickerScope,
      context,
      {
        ...invalidation,
        resetError: () => {
          localError.value = null;
        },
      },
      effect,
    ),
  );
  useSignalEffect(() => {
    const listener = AppState.addEventListener("change", (state) => {
      if (state === "background") foreground.value = false;
      else if (state === "active") foreground.value = true;
    });
    return () => {
      listener.remove();
      stop();
    };
  });
  function waitReady(current: () => boolean, signal: AbortSignal) {
    return new Promise<void>((resolve, reject) => {
      let finished = false,
        dispose = () => {};
      const finish = (ok: boolean) => {
        if (finished) return;
        finished = true;
        signal.removeEventListener("abort", abort);
        dispose();
        if (ok) resolve();
        else reject(new Error("Archive selection was stopped or account access changed."));
      };
      const abort = () => finish(false);
      signal.addEventListener("abort", abort, { once: true });
      dispose = effect(() => {
        const busy = journey.busy.value,
          live = context.value,
          pending = session.pending.value,
          orgStatus = organizations.status.value,
          organizationBusy = organizations.busy.value;
        if (!current() || signal.aborted) finish(false);
        else if (!pending && orgStatus !== "loading" && !organizationBusy && !busy) finish(!!live);
      });
      if (finished) dispose();
    });
  }
  async function choose(kind: "mbox" | "proton") {
    if (picking.peek() || journey.busy.peek() || !context.peek()) return;
    const frozenSource = model.intent.peek()?.root.source;
    if (frozenSource && frozenSource !== kind) {
      localError.value = "Reselect the same source format for this journal.";
      return;
    }
    if (kind === "proton" && !nativeDirectory) {
      localError.value = "Proton folders require the installed development app.";
      return;
    }
    stop();
    localError.value = null;
    picking.value = true;
    const state = lifetime.current,
      version = state.generation,
      owner = pickerScope.peek(),
      signal = state.controller.signal,
      expectedJournal = model.intent.peek()?.id ?? null,
      settings = {
        name: model.name.peek(),
        dialect: model.mboxDialect.peek(),
        mailboxId: model.mailboxId.peek(),
        folderMapping: model.folderMapping.peek(),
      };
    const admission = createNativeArchiveAdmissionFence(
      () =>
        version === state.generation && !!owner && owner === pickerScope.peek() && !signal.aborted,
      () => context.peek(),
    );
    const current = admission.current;
    let selection: NativeArchiveSelection | null = null;
    let prepare: (() => Promise<void>) | null = null;
    try {
      if (kind === "proton") {
        const directory = await nativeDirectory!.pick(current, signal);
        selection = directory;
        if (directory) prepare = () => directory.prepare();
      } else selection = await nativeArchiveFiles.pick(current, signal);
      if (!selection) return;
      state.provisional = selection;
      // System document selection can take arbitrarily long. Explicit fresh
      // session and membership reads precede admission, even on inactive return.
      const admitted = await admitNativeArchiveSelection(selection, {
        isCurrent: current,
        signal,
        refreshSession: async () => {
          const fresh = await session.refresh({ fresh: true, signal });
          if (!fresh && current())
            throw new Error(
              session.error.peek() ??
                "The fresh account check could not finish. Refresh your account and select the archive again.",
            );
          return fresh;
        },
        refreshOrganization: () => organizations.load(),
        ready: async () => {
          await waitReady(current, signal);
          if (!current()) return;
          // A fresh session resets private model state. Reopen only the same
          // owned journal before inspection; never turn resume into a new ID.
          if (expectedJournal) {
            const pending = model.pendingRecovery.peek();
            if (pending && pending.id !== expectedJournal)
              throw new Error("A different unconfirmed request must be refreshed first.");
            const reopened =
              model.intent.peek()?.id === expectedJournal
                ? mode === "mapping"
                  ? await journey.refreshSource()
                  : await model.refresh()
                : mode === "mapping"
                  ? await journey.openSource(expectedJournal)
                  : await model.open(expectedJournal);
            if (!reopened || !current() || model.intent.peek()?.id !== expectedJournal)
              throw new Error(
                "The same import journal could not be refreshed. Keep its request identity and try again.",
              );
          } else {
            if (model.intent.peek())
              throw new Error(
                "A retained request was recovered. Refresh that journal before selecting another file.",
              );
            if (!model.mailboxes.peek().some((box) => box.id === settings.mailboxId))
              throw new Error(
                "The selected destination is no longer available. Review your inbox choice.",
              );
            model.name.value = settings.name;
            model.mailboxId.value = settings.mailboxId;
            model.mboxDialect.value = settings.dialect;
            for (const group of SOURCE_FOLDER_GROUPS) {
              if (
                !model.setFolderMapping(
                  group.originFolder,
                  group.from,
                  mappedSourceFolder(
                    { folder: group.from, originFolder: group.originFolder },
                    settings.folderMapping,
                  ),
                )
              )
                throw new Error(
                  "Folder choices could not be restored after the fresh account check. Review them before selecting again.",
                );
            }
          }
          if (!admission.settle())
            throw new Error("Account access changed before preparation. Select the archive again.");
          state.preparedContext = context.peek();
          await prepare?.();
        },
        inspect: async (files) => {
          model.source.value = kind;
          return mode === "mapping" ? journey.inspectFiles(files) : model.inspect(files);
        },
      });
      if (!admitted || !current()) return;
      state.selected = selection;
      state.provisional = null;
      selectedName.value = selection.filename;
      selection = null;
    } catch (caught) {
      if (current()) localError.value = errorMessage(caught);
    } finally {
      if (selection) {
        if (state.provisional === selection) state.provisional = null;
        try {
          await selection.dispose();
        } catch (caught) {
          if (current()) localError.value = errorMessage(caught);
        }
      }
      picking.value = false;
    }
  }
  async function details(ordinal: number) {
    if (sharing.peek() || picking.peek() || journey.busy.peek()) return;
    sharing.value = true;
    const key = context.peek(),
      version = lifetime.current.generation,
      summary = model.summary.peek();
    const current = () =>
      !!key &&
      key === context.peek() &&
      version === lifetime.current.generation &&
      summary === model.summary.peek();
    try {
      const record = await (mode === "mapping" ? journey.record(ordinal) : model.record(ordinal));
      if (!record || !current()) return;
      const bytes = new TextEncoder().encode(JSON.stringify(record));
      if (bytes.length > SOURCE_PLAN_LIMITS.recordBytes * 2)
        throw new Error(
          "This detail export exceeds the supported bound. Keep the original archive.",
        );
      await shareNativeArchiveRecord(
        bytes,
        current,
        storage.reserveCache,
        lifetime.current.controller.signal,
      );
    } catch (caught) {
      if (current()) localError.value = errorMessage(caught);
    } finally {
      sharing.value = false;
    }
  }
  const disabled = picking.value || sharing.value || journey.busy.value,
    locked = !!model.intent.value,
    preview = model.preview.value,
    report = model.report.value;
  return (
    <Sheet
      fullHeight
      title={mode === "mapping" ? "Custom mail import preview" : "Mail import preview"}
      close={() => {
        const completed = completedContext.peek();
        const returnedScope = completed && completed === context.peek() ? scope : undefined;
        stop();
        close(returnedScope);
      }}
    >
      <Text style={ui.muted}>
        Development preview. Keep your original archive. This imports history into an owned inbox;
        it never sends mail or runs forwarding or Notion actions. Select a complete Proton export
        folder or one MBOX file. Paired portable restore is not available here yet.
      </Text>
      {!nativeDirectory ? (
        <Text style={ui.muted}>
          Proton folders require the installed development app. MBOX files also work in Expo Go.
        </Text>
      ) : null}
      {!context.value ? (
        <ErrorMessage message="Verify your email and use an owner/admin workspace. A fresh account check must finish before reviewing or importing." />
      ) : null}
      <ErrorMessage message={localError.value || model.error.value} />
      {model.notice.value ? (
        <Text accessibilityLiveRegion="polite" style={ui.body}>
          {model.notice.value}
        </Text>
      ) : null}
      {model.progress.value ? (
        <Text accessibilityLiveRegion="polite" style={ui.muted}>
          {model.progress.value}
        </Text>
      ) : null}
      <Button label="Stop and clear selected file" kind="quiet" onPress={stop} />
      <View style={ui.card}>
        <Text accessibilityRole="header" style={ui.heading}>
          1. Select and inspect
        </Text>
        <Text style={ui.body}>
          For MBOX files, choose the quoting dialect used by the exporter.
        </Text>
        <View style={ui.row}>
          {(["mboxrd", "mboxo"] as const).map((value) => (
            <Button
              key={value}
              label={value}
              kind="quiet"
              selected={model.mboxDialect.value === value}
              disabled={disabled || locked}
              onPress={() => {
                stop();
                model.mboxDialect.value = value;
              }}
            />
          ))}
        </View>
        <Field
          label="Import name"
          value={model.name.value}
          editable={!disabled && !locked}
          onChangeText={(value) => (model.name.value = value)}
        />
        <Text style={ui.label}>Destination inbox</Text>
        {model.mailboxes.value.map((box) => (
          <Button
            key={box.id}
            kind="quiet"
            label={`${box.name} (${box.address})`}
            selected={model.mailboxId.value === box.id}
            disabled={disabled || locked}
            onPress={() => (model.mailboxId.value = box.id)}
          />
        ))}
        {!model.mailboxes.value.length ? (
          <Text style={ui.muted}>
            No owned inboxes loaded. Refresh journals after account checks finish.
          </Text>
        ) : null}
        <Button
          label={picking.value ? "Selecting and checking MBOX…" : "Select MBOX file"}
          disabled={
            disabled ||
            !context.value ||
            model.needsRefresh.value ||
            (locked && model.intent.value?.root.source !== "mbox")
          }
          onPress={() => void choose("mbox")}
        />
        <Button
          label={picking.value ? "Selecting and checking folder…" : "Select Proton export folder"}
          disabled={
            disabled ||
            !nativeDirectory ||
            !context.value ||
            model.needsRefresh.value ||
            (locked && model.intent.value?.root.source !== "proton")
          }
          onPress={() => void choose("proton")}
        />
        {selectedName.value ? (
          <Text selectable style={ui.body}>
            {selectedName.value}
          </Text>
        ) : null}
        {locked ? (
          <Text style={ui.muted}>
            This journal fixes its destination, name and dialect. Refresh its status, then reselect
            the same unchanged archive. Opening a journal never resumes it.
          </Text>
        ) : null}
      </View>
      {model.summary.value && preview ? (
        <View style={ui.card}>
          <Text accessibilityRole="header" style={ui.heading}>
            2. Review proposed mappings
          </Text>
          <Text style={ui.body}>
            {model.summary.value.totalCount} items · {model.summary.value.readyCount} ready ·{" "}
            {model.summary.value.rejectedCount} rejected · {model.summary.value.unrecognizedCount}{" "}
            unrecognized files
          </Text>
          <Text style={ui.muted}>
            {mode === "mapping"
              ? "Review original folders, dates, labels and rejections. Retaining originals creates no mapped mail; review custom rules below before publication."
              : "Review original → import folders below. Read/star state, custom source labels, dates and message origins stay preserved. Folder choices lock when the request starts."}{" "}
            Historical Spam stays classified. Existing identical copies keep their current edits.
          </Text>
          {mode === "standard" ? (
            <>
              <Text accessibilityRole="header" style={ui.heading}>
                Folder group destinations
              </Text>
              <Text style={ui.muted}>
                Choices apply to every matching group, including later pages.
              </Text>
              {SOURCE_FOLDER_GROUPS.map((group) => (
                <View key={`${group.originFolder}/${group.from}`} style={ui.card}>
                  <Text style={ui.body}>
                    {group.originFolder} origin / {group.from}
                  </Text>
                  {offeredTargets(group).map((target) => {
                    const selected =
                      mappedSourceFolder(
                        { folder: group.from, originFolder: group.originFolder },
                        model.folderMapping.value,
                      ) === target;
                    return (
                      <Pressable
                        key={target}
                        accessibilityRole="radio"
                        accessibilityLabel={`${group.originFolder} origin / ${group.from} destination ${target}`}
                        accessibilityState={{
                          checked: selected,
                          disabled: !model.canEditFolderMapping.value || disabled,
                        }}
                        disabled={!model.canEditFolderMapping.value || disabled}
                        onPress={() =>
                          model.setFolderMapping(group.originFolder, group.from, target)
                        }
                        style={ui.row}
                      >
                        <Text style={ui.body}>
                          {selected ? "◉" : "○"}{" "}
                          {target === "archive" ? `${group.originFolder}, marked read` : target}
                          {target === group.from ? " (keep source)" : ""}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>
              ))}
              {model.intent.value ? (
                <Text style={ui.muted}>
                  Folder choices are frozen for this journal. Refresh and resume the same choices.
                </Text>
              ) : null}
            </>
          ) : (
            <Text style={ui.muted}>
              Original folders are shown below. Custom rules are reviewed separately after retaining
              originals.
            </Text>
          )}
          {preview.entries.map((item) => (
            <View key={item.sourceKey} style={ui.card}>
              <Text selectable style={ui.heading}>
                {item.ordinal + 1}. {item.filename}
              </Text>
              <Text style={ui.body}>
                {item.issue ? `Rejected: ${item.issue.replaceAll("_", " ")}` : "Ready"} ·{" "}
                {mode === "mapping"
                  ? `${item.folder} (original)`
                  : `${item.folder} → ${mappedSourceFolder(item, model.folderMapping.value)}`}{" "}
                · {item.receivedAt ?? "No usable date"}
              </Text>
              <Text style={ui.body}>
                {item.unread ? "Unread" : "Read"} · {item.starred ? "Starred" : "Not starred"} ·{" "}
                {item.attachmentCount == null
                  ? "File count unknown"
                  : `${item.attachmentCount} files`}{" "}
                · {item.labelCount} labels
              </Text>
              <Text style={ui.muted}>{item.labels.join(", ") || "No source labels"}</Text>
              {item.notes.map((note, index) => (
                <Text key={index} style={ui.muted}>
                  {note}
                </Text>
              ))}
              {item.filenameShortened || item.labelsShortened || item.notesShortened ? (
                <Text style={ui.muted}>
                  Shortened preview. Save the full source record before approval.
                </Text>
              ) : null}
              <Button
                label={`Save full source record ${item.ordinal + 1}`}
                kind="quiet"
                disabled={disabled}
                onPress={() => void details(item.ordinal)}
              />
            </View>
          ))}
          <Button
            label="First preview items"
            kind="quiet"
            disabled={disabled}
            onPress={() => void (mode === "mapping" ? journey.previewPage() : model.previewPage())}
          />
          {preview.nextCursor ? (
            <Button
              label="Next preview items"
              kind="quiet"
              disabled={disabled}
              onPress={() =>
                void (mode === "mapping" ? journey.previewPage(true) : model.previewPage(true))
              }
            />
          ) : null}
          {model.unknownFiles.value?.files.map((file) => (
            <Text key={file.path} selectable style={ui.muted}>
              Unrecognized: {file.path} ({file.size} bytes); retained as evidence.
            </Text>
          ))}
          <Button
            label="First unrecognized files"
            kind="quiet"
            disabled={disabled}
            onPress={() => void (mode === "mapping" ? journey.unknownPage() : model.unknownPage())}
          />
          {model.unknownFiles.value?.nextCursor ? (
            <Button
              label="Next unrecognized files"
              kind="quiet"
              disabled={disabled}
              onPress={() =>
                void (mode === "mapping" ? journey.unknownPage(true) : model.unknownPage(true))
              }
            />
          ) : null}
          {mode === "standard" ? (
            <>
              <Pressable
                accessibilityRole="checkbox"
                accessibilityState={{ checked: model.approved.value, disabled }}
                disabled={disabled || !context.value}
                style={ui.row}
                onPress={() => (model.approved.value = !model.approved.value)}
              >
                <Text style={ui.body}>
                  {model.approved.value ? "☑" : "☐"} I reviewed destination, dialect, original →
                  import folder choices and date mappings, rejections, source labels and shortened
                  records. Keep original files until reconciliation is complete.
                </Text>
              </Pressable>
              <Button
                label={locked ? "Resume this reviewed import" : "Start reviewed import"}
                disabled={!model.canRun.value || disabled}
                onPress={() => {
                  const owner = context.peek();
                  void model.run().then((ok) => {
                    if (
                      ok &&
                      owner &&
                      owner === context.peek() &&
                      (model.report.peek()?.publication.importedCount ?? 0) > 0
                    )
                      completedContext.value = owner;
                  });
                }}
              />
            </>
          ) : (
            <>
              <Pressable
                accessibilityRole="checkbox"
                accessibilityLabel="Approve retaining original source files and records"
                accessibilityState={{ checked: model.originalsApproved.value, disabled }}
                disabled={disabled || !context.value}
                style={ui.row}
                onPress={() => (model.originalsApproved.value = !model.originalsApproved.value)}
              >
                <Text style={ui.body}>
                  {model.originalsApproved.value ? "☑" : "☐"} Retain these original files and
                  records in this inbox. I will review mappings and approve message publication
                  separately.
                </Text>
              </Pressable>
              <Button
                label="Retain original files and records"
                disabled={disabled || !model.canRetainOriginals.value}
                onPress={() => void journey.retainOriginals()}
              />
            </>
          )}
        </View>
      ) : null}
      {mode === "mapping" ? (
        <SourceMappingControls
          journey={journey}
          source={model}
          disabled={picking.value || sharing.value || !context.value}
          onImported={() => {
            const owner = context.peek();
            if (owner && (journey.publication.publication.peek()?.importedCount ?? 0) > 0)
              completedContext.value = owner;
          }}
        />
      ) : null}
      {model.intent.value ? (
        <View style={ui.card}>
          <Text style={ui.body}>Source: {model.intent.value.name}</Text>
          {mode === "mapping" ? (
            <Button
              label={
                sourceDetails.value ? "Hide source journal details" : "Show source journal details"
              }
              kind="quiet"
              selected={sourceDetails.value}
              onPress={() => (sourceDetails.value = !sourceDetails.value)}
            />
          ) : null}
          {mode === "standard" || sourceDetails.value ? (
            <Text selectable style={ui.muted}>
              Journal: {model.intent.value.id}
            </Text>
          ) : null}
          <Button
            label="Refresh this journal"
            kind="quiet"
            disabled={disabled || !context.value}
            onPress={() => void (mode === "mapping" ? journey.refreshSource() : model.refresh())}
          />
        </View>
      ) : null}
      {report ? (
        <View style={ui.card}>
          <Text accessibilityRole="header" style={ui.heading}>
            Import report
          </Text>
          <Text style={ui.body}>
            {report.publication.importedCount} imported · {report.publication.duplicateCount}{" "}
            duplicate · {report.publication.rejectedCount} source rejected ·{" "}
            {report.publication.failedCount} failed · {report.publication.pendingCount} pending ·{" "}
            {report.publication.unavailableCount} unavailable
          </Text>
          <Text style={ui.muted}>
            {report.publication.reconciled
              ? "All source items accounted for. Rejections still require review; this alone does not establish migration readiness."
              : "Not fully reconciled. Refresh and resume the same journal after reviewing failures."}
          </Text>
          {report.items.map((item) => (
            <Text key={item.sourceItemId} selectable style={ui.body}>
              {item.ordinal + 1}. {item.preview.filename} ·{" "}
              {item.issue ?? item.entry?.state ?? "Not published"}
              {item.entry?.reason ? ` · ${item.entry.reason}` : ""}
            </Text>
          ))}
          <Button
            label="First report items"
            kind="quiet"
            disabled={disabled}
            onPress={() => void model.reportPage()}
          />
          {report.nextOrdinal !== null ? (
            <Button
              label="Next report items"
              kind="quiet"
              disabled={disabled}
              onPress={() => void model.reportPage(true)}
            />
          ) : null}
        </View>
      ) : null}
      <View style={ui.card}>
        <Text accessibilityRole="header" style={ui.heading}>
          Saved journals
        </Text>
        <Button
          label="Refresh journals"
          kind="quiet"
          disabled={disabled || !context.value}
          onPress={() => void model.loadJournals()}
        />
        {model.journals.value.map((job) => (
          <View key={job.id} style={ui.card}>
            <Text selectable style={ui.body}>
              {job.name} · {job.root.source} · {job.state}
            </Text>
            <Button
              label={`Open journal ${job.name}`}
              kind="quiet"
              disabled={disabled || !context.value}
              onPress={() => {
                stop();
                void (mode === "mapping" ? journey.openSource(job.id) : model.open(job.id));
              }}
            />
          </View>
        ))}
        {model.nextJournal.value ? (
          <Button
            label="Next journals"
            kind="quiet"
            disabled={disabled}
            onPress={() => void model.loadJournals(model.nextJournal.value!)}
          />
        ) : null}
        <Button
          label="New import review"
          kind="quiet"
          disabled={disabled || !!model.pendingRecovery.value}
          onPress={() => {
            stop();
            model.newImport();
            model.source.value = "mbox";
          }}
        />
      </View>
      <View style={ui.card}>
        <Text accessibilityRole="header" style={ui.heading}>
          Private cache cleanup
        </Text>
        <Text style={ui.muted}>
          Only registered abandoned archive cache files in this account/workspace are eligible.
          Active peer reviews and original documents stay protected. Recovery references and server
          journals are retained.
        </Text>
        <ErrorMessage
          message={
            cleanup.error.value
              ? "Private archive cleanup could not finish. Check device storage and retry."
              : null
          }
        />
        {cleanup.summary.value ? (
          <Text style={ui.body}>
            {cleanup.summary.value.removed} removed · {cleanup.summary.value.inUse} active ·{" "}
            {cleanup.summary.value.kept} kept · {cleanup.summary.value.failed} cleanup failures
          </Text>
        ) : null}
        <Button
          label="Check abandoned archive cache"
          kind="quiet"
          disabled={disabled || cleanup.busy.value || !cleanup.supported.value}
          onPress={() => void cleanup.cleanup()}
        />
        {cleanup.page.value?.nextCursor ? (
          <Button
            label="Continue archive cleanup"
            kind="quiet"
            disabled={disabled || cleanup.busy.value}
            onPress={() => void cleanup.cleanup(true)}
          />
        ) : null}
      </View>
      <Text style={ui.muted}>
        Stop, backgrounding, account/role/workspace changes and closing clear private selections. A
        server request already accepted may finish. Reload retains only the same bounded request
        reference; reselect, inspect and approve the unchanged file before resuming. Cancelled
        pickers upload nothing.
      </Text>
    </Sheet>
  );
}
