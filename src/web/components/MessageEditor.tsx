import { useSignal, useSignalEffect } from "@preact/signals";
import { Show } from "@preact/signals/utils";
import type { ReadonlySignal } from "@preact/signals-core";
import type { Ref } from "preact";
import { useEffect, useImperativeHandle, useRef } from "preact/hooks";
import { Bold, Italic, Link, List, ListOrdered, TextQuote } from "lucide-preact";
import { Slice } from "prosemirror-model";
import { Selection, TextSelection, type Command } from "prosemirror-state";
import { EditorView } from "prosemirror-view";
import {
  isBlockActive,
  isMarkActive,
  linkAt,
  linkTarget,
  messageDoc,
  messageEditorState,
  messageText,
  positionAt,
  replaceText,
  setLink,
  toggleBullets,
  toggleEm,
  toggleNumbers,
  toggleQuote,
  toggleStrong,
} from "../lib/message-editor.ts";

/** What the composer needs from its message field: the subset of a textarea it used. */
export type MessageEditorHandle = {
  readonly value: string;
  focus(): void;
  setSelectionRange(start: number, end: number): void;
};

type Tool = {
  name: string;
  keys: string;
  icon: typeof Bold;
  command: Command;
  active: (view: EditorView) => boolean;
};

const mod =
  typeof navigator !== "undefined" && /Mac|iP(hone|ad)/.test(navigator.platform) ? "⌘" : "Ctrl+";

const TOOLS: Tool[] = [
  {
    name: "Bold",
    keys: `${mod}B`,
    icon: Bold,
    command: toggleStrong,
    active: (v) => isMarkActive(v.state, "strong"),
  },
  {
    name: "Italic",
    keys: `${mod}I`,
    icon: Italic,
    command: toggleEm,
    active: (v) => isMarkActive(v.state, "em"),
  },
  {
    name: "Bulleted list",
    keys: `${mod}⇧8`,
    icon: List,
    command: toggleBullets,
    active: (v) => isBlockActive(v.state, "bullet_list"),
  },
  {
    name: "Numbered list",
    keys: `${mod}⇧7`,
    icon: ListOrdered,
    command: toggleNumbers,
    active: (v) => isBlockActive(v.state, "ordered_list"),
  },
  {
    name: "Quote",
    keys: "",
    icon: TextQuote,
    command: toggleQuote,
    active: (v) => isBlockActive(v.state, "blockquote"),
  },
];

/**
 * The message field: a formatting editor whose value is the composed text
 * (`src/core/mail-compose.ts`). Text set from outside replaces the document;
 * every edit reports the new text through `onInput`.
 */
export function MessageEditor({
  value,
  onInput,
  onFocus,
  onSubmit,
  placeholder,
  maxLength,
  labelledBy,
  tools,
  disabled,
  handle,
}: {
  value: ReadonlySignal<string>;
  onInput: (text: string) => void;
  onFocus?: () => void;
  onSubmit: () => void;
  placeholder: string;
  maxLength: number;
  labelledBy: string;
  /** Show the formatting row (an engaged editor). */
  tools: ReadonlySignal<boolean>;
  /** Saving or uploading: the text cannot change, as a disabled textarea. */
  disabled: ReadonlySignal<boolean>;
  handle: Ref<MessageEditorHandle>;
}) {
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);
  /** Bumped on every transaction so the formatting row shows the selection's state. */
  const revision = useSignal(0);
  const linking = useSignal<{ address: string; label: string; existing: boolean } | null>(null);
  const linkError = useSignal("");
  const addressField = useRef<HTMLInputElement>(null);

  function openLink() {
    const current = view.current;
    if (!current) return;
    const link = linkAt(current.state);
    const { from, to } = current.state.selection;
    linkError.value = "";
    linking.value = {
      address: link?.href.replace(/^mailto:/, "") ?? "",
      label:
        from === to && !link
          ? ""
          : current.state.doc.textBetween(link?.from ?? from, link?.to ?? to),
      existing: Boolean(link),
    };
    requestAnimationFrame(() => addressField.current?.focus());
  }

  // The latest props, read by the long-lived editor.
  const bump = () => revision.value++;
  const props = useRef({
    value,
    disabled,
    labelledBy,
    onInput,
    onFocus,
    onSubmit,
    placeholder,
    maxLength,
    openLink,
    bump,
  });
  props.current = {
    value,
    disabled,
    labelledBy,
    onInput,
    onFocus,
    onSubmit,
    placeholder,
    maxLength,
    openLink,
    bump,
  };

  useEffect(() => {
    const element = host.current!;
    const editor = new EditorView(element, {
      state: messageEditorState(props.current.value.peek(), {
        placeholder: () => props.current.placeholder,
        maxLength: () => props.current.maxLength,
        onSubmit: () => props.current.onSubmit(),
        onLink: () => props.current.openLink(),
      }),
      attributes: () => ({
        class: "message-editor",
        role: "textbox",
        "aria-multiline": "true",
        "aria-labelledby": props.current.labelledBy,
        "aria-placeholder": props.current.placeholder,
        "aria-required": "true",
        ...(props.current.disabled.peek() ? { "aria-disabled": "true" } : {}),
        spellcheck: "true",
        autocapitalize: "sentences",
      }),
      editable: () => !props.current.disabled.peek(),
      clipboardTextParser: (text) => Slice.maxOpen(messageDoc(text).content),
      handleDOMEvents: {
        focus: () => {
          props.current.onFocus?.();
          return false;
        },
      },
      dispatchTransaction(tr) {
        const before = editor.state.doc;
        editor.updateState(editor.state.apply(tr));
        props.current.bump();
        if (!editor.state.doc.eq(before) && !tr.getMeta("replaceAll"))
          props.current.onInput(messageText(editor.state.doc));
      },
    });
    // Browser checks read the composed text the way they read a textarea's value.
    Object.defineProperty(editor.dom, "value", { get: () => messageText(editor.state.doc) });
    view.current = editor;
    return () => {
      editor.destroy();
      view.current = null;
    };
  }, []);

  // Disabling redraws the editor as read-only.
  useSignalEffect(() => {
    void disabled.value;
    const editor = view.current;
    if (editor) editor.dispatch(editor.state.tr);
  });

  // A new placeholder (the reply's person changed) redraws the empty line and its label.
  useEffect(() => {
    const editor = view.current;
    if (editor) editor.dispatch(editor.state.tr);
  }, [placeholder]);

  // Text set from outside (a draft loaded, a signature applied) replaces the document.
  useSignalEffect(() => {
    const text = value.value;
    const editor = view.current;
    if (editor && messageText(editor.state.doc) !== text)
      editor.dispatch(replaceText(editor.state, text));
  });

  useImperativeHandle(
    handle,
    () => ({
      get value() {
        return view.current ? messageText(view.current.state.doc) : props.current.value.peek();
      },
      focus() {
        view.current?.focus();
      },
      setSelectionRange(start: number) {
        const editor = view.current;
        if (!editor) return;
        const doc = editor.state.doc;
        const selection =
          start <= 0 ? Selection.atStart(doc) : TextSelection.create(doc, positionAt(doc, start));
        editor.dispatch(editor.state.tr.setSelection(selection).scrollIntoView());
      },
    }),
    [],
  );

  function run(command: Command) {
    const editor = view.current;
    if (!editor) return;
    command(editor.state, editor.dispatch);
    editor.focus();
  }

  function applyLink(event: Event) {
    event.preventDefault();
    const editor = view.current,
      state = linking.peek();
    if (!editor || !state) return;
    const address = state.address.trim();
    const href =
      /@/.test(address) && !/^[a-z]+:/i.test(address) && !address.includes("/")
        ? linkTarget(`mailto:${address}`)
        : linkTarget(address);
    if (!href) {
      linkError.value = "Use a web address (https://…) or an email address.";
      return;
    }
    setLink(href, state.label)(editor.state, editor.dispatch);
    linking.value = null;
    editor.focus();
  }

  return (
    <div class="message-editor-frame">
      <Show when={tools}>
        <div
          class="message-editor-tools"
          role="toolbar"
          aria-label="Formatting"
          // Keep the text selection while a button is pressed.
          onMouseDown={(event) => {
            if ((event.target as HTMLElement).closest("button")) event.preventDefault();
          }}
        >
          {TOOLS.map((tool) => (
            <button
              key={tool.name}
              type="button"
              class="message-editor-tool"
              aria-label={tool.name}
              disabled={disabled}
              title={tool.keys ? `${tool.name} (${tool.keys})` : tool.name}
              aria-pressed={(void revision.value, view.current ? tool.active(view.current) : false)}
              onClick={() => run(tool.command)}
            >
              <tool.icon size={16} aria-hidden="true" />
            </button>
          ))}
          <button
            type="button"
            class="message-editor-tool"
            aria-label="Link"
            disabled={disabled}
            title={`Link (${mod}K)`}
            aria-pressed={
              (void revision.value, view.current ? Boolean(linkAt(view.current.state)) : false)
            }
            aria-expanded={Boolean(linking.value)}
            onClick={() => (linking.peek() ? (linking.value = null) : openLink())}
          >
            <Link size={16} aria-hidden="true" />
          </button>
        </div>
      </Show>
      <Show when={linking}>
        {(state) => (
          <form class="message-editor-link" onSubmit={applyLink} aria-label="Link">
            <input
              ref={addressField}
              type="text"
              inputMode="url"
              aria-label="Link address"
              placeholder="https://… or name@example.com"
              value={state.address}
              onInput={(event) => {
                linkError.value = "";
                linking.value = { ...state, address: event.currentTarget.value };
              }}
              onKeyDown={(event) => {
                if (event.key === "Escape") {
                  // Close only the link form, not the composer around it.
                  event.preventDefault();
                  event.stopPropagation();
                  linking.value = null;
                  view.current?.focus();
                }
              }}
            />
            <input
              type="text"
              aria-label="Link text"
              placeholder="Text to show"
              value={state.label}
              onInput={(event) => (linking.value = { ...state, label: event.currentTarget.value })}
            />
            <button type="submit" class="quiet-button">
              {state.existing ? "Update" : "Add link"}
            </button>
            <Show when={() => state.existing}>
              <button
                type="button"
                class="quiet-button"
                onClick={() => {
                  run(setLink(null));
                  linking.value = null;
                }}
              >
                Remove link
              </button>
            </Show>
            <Show when={linkError}>
              {(message) => (
                <p class="form-error" role="alert">
                  {message}
                </p>
              )}
            </Show>
          </form>
        )}
      </Show>
      <div ref={host} class="message-editor-host" />
    </div>
  );
}
