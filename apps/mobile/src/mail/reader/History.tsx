import { useEffect, useState } from "react";
import { useModel } from "@preact/signals-react";
import { useSignals } from "@preact/signals-react/runtime";
import { Pressable, Text, View } from "react-native";
import type { Mail } from "../../../../../src/core/contracts/mail.ts";
import { AttachmentsModel } from "../../../../../src/core/models/attachments.ts";
import { NativeFilesModel } from "../../../../../src/core/models/native-files.ts";
import { splitQuotedReply } from "../../../../../src/core/mail-quote.ts";
import { streamAuthor } from "../../../../../src/core/mail-stream.ts";
import { api } from "../../services";
import { nativeFilesPort } from "../../native-files";
import { useTheme } from "../../styles";
import { MailBody } from "./MailBody";
import { MailAttachments, MailOriginal } from "./Files";
import { MailHeaders } from "./Notices";
import { authorLabel, sentLabel } from "./format";

/** Earlier or later messages of the conversation as collapsed bubbles; a tap expands one. */
export function ConversationHistory({
  messages,
  context,
}: {
  messages: readonly Mail[];
  context: string | null;
}) {
  if (!messages.length) return null;
  return (
    <View style={{ gap: 12 }}>
      {messages.map((message) => (
        <HistoryMessage key={message.id} message={message} context={context} />
      ))}
    </View>
  );
}

function HistoryMessage({ message, context }: { message: Mail; context: string | null }) {
  useSignals();
  const { colors } = useTheme();
  const [open, setOpen] = useState(false);
  const files = useModel(() => new AttachmentsModel(api));
  const actions = useModel(() => new NativeFilesModel(files, nativeFilesPort));
  // Files load only while the message is expanded.
  useEffect(() => {
    files.setContext(open ? context : null, open ? message.id : null);
  }, [files, open, context, message.id]);
  const author = streamAuthor(message);
  const theirs = author === "theirs";
  const preview = splitQuotedReply(message.text).reply.replace(/\s+/g, " ").slice(0, 140);
  return (
    <View style={{ gap: 10 }}>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        accessibilityLabel={`${authorLabel(message)}, ${sentLabel(message.receivedAt)}${open ? "" : `. ${preview}`}`}
        onPress={() => setOpen(!open)}
        style={[
          {
            alignSelf: theirs ? "flex-start" : "flex-end",
            maxWidth: "88%",
            minHeight: 44,
            paddingHorizontal: open ? 0 : 14,
            paddingVertical: 10,
            borderRadius: 18,
            gap: 4,
          },
          !open && {
            backgroundColor:
              author === "mine" ? colors.mine : author === "draft" ? colors.draft : colors.bubble,
            ...(theirs ? { borderBottomLeftRadius: 4 } : { borderBottomRightRadius: 4 }),
          },
          !open &&
            author === "draft" && {
              borderWidth: 2,
              borderStyle: "dashed",
              borderColor: colors.draftEdge,
            },
        ]}
      >
        <Text
          style={{
            fontSize: 12,
            color: author === "mine" && !open ? colors.mineInk : colors.muted,
          }}
        >
          <Text
            style={{
              fontSize: 13,
              fontWeight: "600",
              color: author === "mine" && !open ? colors.mineInk : colors.ink,
            }}
          >
            {authorLabel(message)}
          </Text>
          {"   "}
          {sentLabel(message.receivedAt)}
        </Text>
        {open ? null : (
          <Text
            numberOfLines={1}
            style={{ fontSize: 14, color: author === "mine" ? colors.mineInk : colors.ink }}
          >
            {preview}
          </Text>
        )}
      </Pressable>
      {open ? (
        <View style={{ gap: 10 }}>
          <MailHeaders message={message} />
          {/* Earlier and later turns stay bubbles in either reader view, as on web. */}
          <MailBody message={message} view="chat" />
          {message.hasOriginal && message.contentTruncated ? (
            <MailOriginal actions={actions} />
          ) : null}
          <MailAttachments files={files} actions={actions} />
        </View>
      ) : null}
    </View>
  );
}
