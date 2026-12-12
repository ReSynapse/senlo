import { EMAIL_ATTACHMENT_LIMIT } from "../../../src/core/contracts/attachments.ts";
import { useSignal } from "@preact/signals-react";
import { useSignals } from "@preact/signals-react/runtime";
import { Text, View } from "react-native";
import type { AttachmentsModel } from "../../../src/core/models/attachments.ts";
import { displayFileName } from "../../../src/core/mail-file-metadata.ts";
import type { NativeFilesModel } from "../../../src/core/models/native-files.ts";
import { Button, ErrorMessage } from "./components";
import { LoadingLine } from "./calm";
import { useTheme } from "./styles";
import { usePressed } from "./pressed";
import { fileSize } from "./mail/reader/format";

export function MailFiles({
  files,
  actions,
  editable = false,
  disabled = false,
  original = false,
  truncated = false,
}: {
  files: AttachmentsModel;
  actions: NativeFilesModel;
  editable?: boolean;
  disabled?: boolean;
  original?: boolean;
  truncated?: boolean;
}) {
  useSignals();
  const { ui, colors } = useTheme(),
    shown = useSignal(20),
    pressed = usePressed();
  // The files sit in the sheet under a hairline; each file is a plain row.
  return (
    <View style={{ gap: 10, paddingTop: 14, borderTopWidth: 1, borderColor: colors.line }}>
      <Text accessibilityRole="header" style={ui.label}>
        Files
      </Text>
      {truncated ? (
        <Text style={ui.muted}>
          This reading view is shortened. Save the preserved original for the full message.
        </Text>
      ) : null}
      {original ? (
        <Button
          label="Save the full message"
          kind="quiet"
          disabled={actions.busy.value}
          busy={pressed.busy("original", actions.busy.value)}
          onPress={() => void pressed.press("original", () => actions.shareOriginal())}
        />
      ) : null}
      {files.status.value === "loading" ? <LoadingLine label="Loading files…" /> : null}
      {files.files.value.slice(0, shown.value).map((file) => (
        <View key={file.id} style={{ gap: 6, paddingVertical: 6 }}>
          <Text selectable style={ui.body} numberOfLines={1}>
            {displayFileName(file.filename)}
          </Text>
          <Text style={ui.muted}>
            {fileSize(file.size)}
            {file.disposition === "inline" ? " · embedded file" : ""}
          </Text>
          <View style={ui.wrap}>
            <Button
              label="Save or share"
              accessibilityLabel={`Save or share ${displayFileName(file.filename)}`}
              kind="quiet"
              disabled={actions.busy.value}
              busy={pressed.busy(`share:${file.id}`, actions.busy.value)}
              onPress={() => void pressed.press(`share:${file.id}`, () => actions.share(file.id))}
            />
            {editable ? (
              <Button
                label="Remove"
                accessibilityLabel={`Remove ${file.filename}`}
                kind="danger"
                disabled={disabled || actions.busy.value || files.status.value !== "ready"}
                busy={pressed.busy(`remove:${file.id}`, files.status.value !== "ready")}
                onPress={() => void pressed.press(`remove:${file.id}`, () => files.remove(file.id))}
              />
            ) : null}
          </View>
        </View>
      ))}
      {shown.value < files.files.value.length ? (
        <Button label="Show more files" kind="quiet" onPress={() => (shown.value += 20)} />
      ) : null}
      {editable ? (
        <>
          <Button
            label="Attach a file"
            kind="quiet"
            disabled={disabled || actions.busy.value || files.status.value !== "ready"}
            busy={pressed.busy("pick", actions.busy.value)}
            onPress={() => void pressed.press("pick", () => actions.pick())}
          />
          <Text style={ui.muted}>{EMAIL_ATTACHMENT_LIMIT}</Text>
        </>
      ) : null}
      <ErrorMessage message={actions.error.value || files.error.value} />
      {actions.notice.value || files.notice.value ? (
        <Text accessibilityRole="text" style={ui.muted}>
          {actions.notice.value || files.notice.value}
        </Text>
      ) : null}
      {files.canRetryUpload.value ? (
        <Button
          label="Retry upload"
          kind="quiet"
          disabled={disabled || actions.busy.value}
          busy={pressed.busy("retry", actions.busy.value)}
          onPress={() => void pressed.press("retry", () => files.retryUpload())}
        />
      ) : null}
      {files.status.value === "error" ? (
        <Button
          label="Refresh files"
          kind="quiet"
          disabled={actions.busy.value}
          onPress={() => void files.reload()}
        />
      ) : null}
    </View>
  );
}
