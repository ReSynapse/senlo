import { useState } from "react";
import { useSignals } from "@preact/signals-react/runtime";
import { Pressable, Text, View } from "react-native";
import { ChevronDown, ChevronRight, Download, Paperclip } from "lucide-react-native";
import type { AttachmentsModel } from "../../../../../src/core/models/attachments.ts";
import type { NativeFilesModel } from "../../../../../src/core/models/native-files.ts";
import { displayFileName } from "../../../../../src/core/mail-file-metadata.ts";
import { ErrorMessage } from "../../components";
import { Pill } from "../../calm";
import { useTheme } from "../../styles";
import { fileSize } from "./format";

/** Only shortened messages offer the preserved original: it is the one way to read the rest. */
export function MailOriginal({ actions }: { actions: NativeFilesModel }) {
  useSignals();
  const { ui } = useTheme();
  return (
    <View style={{ gap: 6 }}>
      <Text style={ui.muted}>This message is shortened here.</Text>
      <Pill
        label="Download full message"
        icon={Download}
        busy={actions.busy.value}
        onPress={() => void actions.shareOriginal()}
      />
    </View>
  );
}

/** A received message's files, folded under one Attachments line until asked for.
 * Key it by message so the fold resets when another message opens. */
export function MailAttachments({
  files,
  actions,
}: {
  files: AttachmentsModel;
  actions: NativeFilesModel;
}) {
  useSignals();
  const { colors, ui } = useTheme();
  const [open, setOpen] = useState(false);
  const [shown, setShown] = useState(20);
  const list = files.files.value;
  const Chevron = open ? ChevronDown : ChevronRight;
  return (
    <View style={{ gap: 8 }}>
      {list.length ? (
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded: open }}
          accessibilityLabel={`Attachments, ${list.length} ${list.length === 1 ? "file" : "files"}`}
          onPress={() => setOpen(!open)}
          style={[ui.row, { minHeight: 44 }]}
        >
          <Paperclip size={16} color={colors.ink} strokeWidth={1.8} />
          <Text style={[ui.body, { fontWeight: "600" }]}>Attachments</Text>
          <Text style={[ui.muted, ui.grow]}>
            {list.length} {list.length === 1 ? "file" : "files"}
          </Text>
          <Chevron size={16} color={colors.muted} strokeWidth={1.8} />
        </Pressable>
      ) : null}
      {open
        ? list.slice(0, shown).map((file) => (
            <Pressable
              key={file.id}
              accessibilityRole="button"
              accessibilityLabel={`Save or share ${displayFileName(file.filename)}`}
              disabled={actions.busy.value}
              onPress={() => void actions.share(file.id)}
              style={({ pressed }) => [
                ui.row,
                {
                  minHeight: 48,
                  paddingHorizontal: 12,
                  borderRadius: 12,
                  borderWidth: 1,
                  borderColor: colors.line,
                  backgroundColor: pressed ? colors.selection : colors.surface,
                  opacity: actions.busy.value ? 0.5 : 1,
                },
              ]}
            >
              <Download size={16} color={colors.ink} strokeWidth={1.8} />
              <View style={[ui.grow, { paddingVertical: 8 }]}>
                <Text style={ui.body} numberOfLines={1}>
                  {displayFileName(file.filename)}
                </Text>
                <Text style={ui.muted}>
                  {fileSize(file.size)}
                  {file.disposition === "inline" ? " · embedded file" : ""}
                </Text>
              </View>
            </Pressable>
          ))
        : null}
      {open && shown < list.length ? (
        <Pill label="Show more files" onPress={() => setShown(shown + 20)} />
      ) : null}
      {actions.notice.value || files.notice.value ? (
        <Text accessibilityLiveRegion="polite" style={ui.muted}>
          {actions.notice.value || files.notice.value}
        </Text>
      ) : null}
      <ErrorMessage message={actions.error.value || files.error.value} />
      {files.status.value === "error" ? (
        <Pill
          label="Refresh files"
          disabled={actions.busy.value}
          onPress={() => void files.reload()}
        />
      ) : null}
    </View>
  );
}
