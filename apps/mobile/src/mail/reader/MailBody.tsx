import { useEffect, useState } from "react";
import {
  Linking,
  StyleSheet,
  Text,
  View,
  useWindowDimensions,
  type StyleProp,
  type TextStyle,
} from "react-native";
import { WebView } from "react-native-webview";
import type { Mail } from "../../../../../src/core/contracts/mail.ts";
import { mailHtmlDocument } from "../../../../../src/core/contracts/mail.ts";
import { splitQuotedReply } from "../../../../../src/core/mail-quote.ts";
import { splitSignature, textBlocks, type TextRun } from "../../../../../src/core/mail-text.ts";
import {
  LINK_CHECK_URL,
  readerDocument,
  readerLink,
  type ReaderDocument,
  type ReaderLink,
} from "../../../../../src/core/mail-reader-document.ts";
import { streamAuthor, type ReaderView } from "../../../../../src/core/mail-stream.ts";
import { api } from "../../services";
import { ConfirmDialog, LoadingLine, Pill } from "../../calm";
import { useTheme } from "../../styles";

const LOAD_TIMEOUT_MS = 8000;

/** Opens a mail link outside the app; deceptive links are checked first. */
export function useLinkOpener() {
  const [check, setCheck] = useState<Extract<ReaderLink, { kind: "check" }> | null>(null);
  const open = (url: string) => {
    const link = readerLink(url);
    if (!link) return;
    if (link.kind === "check") setCheck(link);
    else void Linking.openURL(link.url).catch(() => undefined);
  };
  const dialog = check ? (
    <ConfirmDialog
      title="Check this link"
      body={`The message showed ${check.shown || "another site"}, but this link opens ${check.host}.\n\n${check.url}`}
      confirmLabel={`Open ${check.host}`}
      cancelLabel="Close"
      onCancel={() => setCheck(null)}
      onConfirm={() => {
        setCheck(null);
        void Linking.openURL(check.url).catch(() => undefined);
      }}
    />
  ) : null;
  return { open, dialog };
}

function Runs({ runs, open }: { runs: TextRun[]; open: (url: string) => void }) {
  return runs.map((run, index) => (
    <Text
      key={index}
      style={[run.strong && { fontWeight: "600" }, run.href && { textDecorationLine: "underline" }]}
      onPress={
        run.href
          ? () =>
              open(
                run.shown
                  ? `${LINK_CHECK_URL}#${new URLSearchParams({ url: run.href!, shown: run.shown })}`
                  : run.href!,
              )
          : undefined
      }
    >
      {run.text}
    </Text>
  ));
}

const HEADING_SIZE = { 1: 1.3, 2: 1.15, 3: 1 } as const;

/** Plain mail text with its light Markdown as bold text, links, headings and dividers
 * (core/mail-text.ts); a link whose text names another site is checked first, like in
 * HTML mail. */
function MailText({
  text,
  style,
  open,
}: {
  text: string;
  style: StyleProp<TextStyle>;
  open: (url: string) => void;
}) {
  const { colors } = useTheme();
  const base = StyleSheet.flatten(style);
  const size = base.fontSize ?? 16;
  return (
    <View style={{ gap: 10 }}>
      {textBlocks(text).map((block, index) => {
        if (block.kind === "rule")
          return (
            <View
              key={index}
              style={{ height: StyleSheet.hairlineWidth, backgroundColor: colors.line }}
            />
          );
        if (block.kind === "text")
          return (
            <Text key={index} selectable style={style}>
              <Runs runs={block.runs} open={open} />
            </Text>
          );
        const fontSize = Math.round(size * HEADING_SIZE[block.level]);
        return (
          <Text
            key={index}
            selectable
            accessibilityRole="header"
            style={[
              style,
              { fontSize, lineHeight: Math.round(fontSize * 1.35), fontWeight: "700" },
            ]}
          >
            <Runs runs={block.runs} open={open} />
          </Text>
        );
      })}
    </View>
  );
}

/** Plain mail text with its signature set apart like the web reader: no `--` line, a
 * quiet rule above and smaller, softer type (core/mail-text.ts splitSignature). */
function SignedText({
  text,
  style,
  open,
}: {
  text: string;
  style: StyleProp<TextStyle>;
  open: (url: string) => void;
}) {
  const signed = splitSignature(text);
  if (!signed) return <MailText text={text} style={style} open={open} />;
  const base = StyleSheet.flatten(style);
  const size = base.fontSize ?? 16;
  const ink = base.color;
  const fontSize = Math.round(size * 0.9);
  return (
    <View style={{ gap: 12 }}>
      {signed.body ? <MailText text={signed.body} style={style} open={open} /> : null}
      <View accessibilityLabel="Signature" style={{ gap: 10 }}>
        {signed.body ? (
          <View style={{ height: StyleSheet.hairlineWidth, backgroundColor: ink, opacity: 0.3 }} />
        ) : null}
        <View style={{ opacity: 0.78 }}>
          <MailText
            text={signed.signature}
            style={[style, { fontSize, lineHeight: Math.round(fontSize * 1.5) }]}
            open={open}
          />
        </View>
      </View>
    </View>
  );
}

/**
 * The message's own HTML in a sandboxed web view (JavaScript off, the reader
 * policy inside the document, remote images only after "Show images"), or its
 * text. Earlier mail quoted at the end is hidden: the conversation shows it.
 */
export function MailBody({ message, view }: { message: Mail; view: ReaderView }) {
  const { colors, ui } = useTheme();
  const { height } = useWindowDimensions();
  const author = streamAuthor(message);
  const page = view === "page" && author === "theirs";
  const split = splitQuotedReply(message.text);
  const [imagesShown, setImagesShown] = useState(false);
  const [doc, setDoc] = useState<ReaderDocument | "pending">(
    message.hasOriginal ? "pending" : { body: "text" },
  );
  const links = useLinkOpener();
  useEffect(() => {
    if (!message.hasOriginal) return;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), LOAD_TIMEOUT_MS);
    void api
      .call(mailHtmlDocument, {
        params: { id: message.id },
        query: imagesShown ? { images: "show" } : {},
        signal: controller.signal,
      })
      .then((source) => {
        if (controller.signal.aborted) return;
        setDoc(readerDocument(source, { imagesShown, hideQuote: Boolean(split.quote) }));
      })
      .catch(() => {
        // A refused, slow or failed document reads as text, like the web frame.
        setDoc((current) => (current === "pending" ? { body: "text" } : current));
      })
      .finally(() => clearTimeout(timer));
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [message.id, message.hasOriginal, imagesShown, split.quote]);

  const side = author === "theirs" ? "flex-start" : "flex-end";
  const tail =
    author === "theirs"
      ? { borderBottomLeftRadius: 4, borderBottomRightRadius: 18 }
      : { borderBottomLeftRadius: 18, borderBottomRightRadius: 4 };

  if (doc === "pending") return <LoadingLine label="Opening message…" />;
  if (doc.body === "text")
    return (
      <>
        {page ? (
          split.reply ? (
            <View style={{ maxWidth: 680 }}>
              <SignedText text={split.reply} style={ui.body} open={links.open} />
            </View>
          ) : (
            <Text selectable style={[ui.body, { maxWidth: 680 }]}>
              No message text yet.
            </Text>
          )
        ) : (
          <View
            style={[
              ui.bubble,
              author === "mine" && ui.bubbleMine,
              author === "draft" && ui.bubbleDraft,
            ]}
          >
            {split.reply ? (
              <SignedText
                text={split.reply}
                style={[ui.body, author === "mine" && ui.bubbleMineText]}
                open={links.open}
              />
            ) : (
              <Text selectable style={[ui.body, author === "mine" && ui.bubbleMineText]}>
                No message text yet.
              </Text>
            )}
          </View>
        )}
        {links.dialog}
      </>
    );
  return (
    <View style={{ gap: 8 }}>
      {doc.remote === "blocked" && !imagesShown ? (
        <View style={[ui.row, { flexWrap: "wrap", justifyContent: side }]}>
          <Text style={[ui.muted, { flexShrink: 1 }]}>
            Images are hidden. Showing them tells the sender you opened this.
          </Text>
          <Pill label="Show images" onPress={() => setImagesShown(true)} />
        </View>
      ) : null}
      <View
        style={{
          alignSelf: page ? "stretch" : side,
          width: page ? "100%" : "88%",
          // JavaScript stays off, so the view cannot report its content height;
          // it scrolls inside a fixed, generous frame instead.
          height: Math.round(height * 0.62),
          borderRadius: page ? 16 : 18,
          ...(page ? {} : tail),
          overflow: "hidden",
          borderWidth: page ? 0 : 1,
          borderColor: colors.line,
          backgroundColor: "#ffffff",
        }}
      >
        <WebView
          accessibilityLabel={`Message: ${message.subject || "(No subject)"}`}
          source={{ html: doc.html }}
          originWhitelist={["*"]}
          javaScriptEnabled={false}
          javaScriptCanOpenWindowsAutomatically={false}
          domStorageEnabled={false}
          allowFileAccess={false}
          allowFileAccessFromFileURLs={false}
          allowUniversalAccessFromFileURLs={false}
          allowsLinkPreview={false}
          allowsInlineMediaPlayback={false}
          mediaPlaybackRequiresUserAction
          cacheEnabled={false}
          incognito
          thirdPartyCookiesEnabled={false}
          sharedCookiesEnabled={false}
          mixedContentMode="never"
          dataDetectorTypes="none"
          textZoom={100}
          nestedScrollEnabled
          // The document loads once as about:blank; every other navigation leaves the app.
          onShouldStartLoadWithRequest={(request) => {
            if (request.url === "about:blank" || request.url.startsWith("about:blank#"))
              return true;
            links.open(request.url);
            return false;
          }}
          onOpenWindow={(event) => links.open(event.nativeEvent.targetUrl)}
          onError={() => setDoc({ body: "text" })}
          style={{ flex: 1, backgroundColor: "#ffffff" }}
        />
      </View>
      {links.dialog}
    </View>
  );
}
