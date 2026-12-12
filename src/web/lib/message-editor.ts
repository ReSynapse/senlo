/*
 * The message editor (ADR 0263): ProseMirror over the composed text format in
 * `src/core/mail-compose.ts`. The draft body stays text; this module converts
 * between that text and the editor's document, so every edit writes the same
 * light Markdown the sender turns into HTML.
 */
import { Fragment, Schema, type Mark, type Node, type NodeType } from "prosemirror-model";
import {
  EditorState,
  Plugin,
  Selection,
  TextSelection,
  type Command,
  type Transaction,
} from "prosemirror-state";
import { Decoration, DecorationSet } from "prosemirror-view";
import { baseKeymap, lift, toggleMark, wrapIn } from "prosemirror-commands";
import { keymap } from "prosemirror-keymap";
import { history, redo, undo } from "prosemirror-history";
import { InputRule, inputRules, undoInputRule, wrappingInputRule } from "prosemirror-inputrules";
import { liftListItem, splitListItem, wrapInList } from "prosemirror-schema-list";
import {
  composedBlocks,
  composedText,
  normalRuns,
  runsText,
  type ComposedBlock,
  type ComposedRun,
} from "../../core/mail-compose.ts";
import { mailWebUrl } from "../../core/mail-html-policy.ts";

export const messageSchema = new Schema({
  nodes: {
    doc: { content: "block+" },
    paragraph: {
      content: "inline*",
      group: "block",
      parseDOM: [{ tag: "p" }, { tag: "div", priority: 0 }, { tag: "h1" }, { tag: "h2" }],
      toDOM: () => ["p", 0],
    },
    blockquote: {
      content: "block+",
      group: "block",
      defining: true,
      parseDOM: [{ tag: "blockquote" }],
      toDOM: () => ["blockquote", 0],
    },
    bullet_list: {
      content: "list_item+",
      group: "block",
      attrs: { marker: { default: "-" } },
      parseDOM: [{ tag: "ul" }],
      toDOM: () => ["ul", 0],
    },
    ordered_list: {
      content: "list_item+",
      group: "block",
      attrs: { start: { default: 1 }, delimiter: { default: "." } },
      parseDOM: [
        {
          tag: "ol",
          getAttrs: (dom) => ({ start: Number((dom as HTMLElement).getAttribute("start")) || 1 }),
        },
      ],
      toDOM: (node) => ["ol", node.attrs.start === 1 ? {} : { start: node.attrs.start }, 0],
    },
    list_item: {
      content: "paragraph",
      defining: true,
      parseDOM: [{ tag: "li" }],
      toDOM: () => ["li", 0],
    },
    text: { group: "inline" },
    hard_break: {
      inline: true,
      group: "inline",
      selectable: false,
      parseDOM: [{ tag: "br" }],
      toDOM: () => ["br"],
    },
  },
  marks: {
    link: {
      attrs: { href: {} },
      inclusive: false,
      parseDOM: [
        {
          tag: "a[href]",
          getAttrs: (dom) => {
            const href = linkTarget((dom as HTMLElement).getAttribute("href") ?? "");
            return href ? { href } : false;
          },
        },
      ],
      toDOM: (mark) => [
        "a",
        { href: mark.attrs.href, rel: "noopener noreferrer", target: "_blank" },
        0,
      ],
    },
    strong: {
      parseDOM: [
        { tag: "strong" },
        { tag: "b", getAttrs: (dom) => (dom as HTMLElement).style.fontWeight !== "normal" && null },
        { style: "font-weight=bold" },
        { style: "font-weight=700" },
      ],
      toDOM: () => ["strong", 0],
    },
    em: {
      parseDOM: [{ tag: "em" }, { tag: "i" }, { style: "font-style=italic" }],
      toDOM: () => ["em", 0],
    },
  },
});

const { nodes, marks } = messageSchema;

/** An http(s) or mailto address a link may open, normalised; `null` otherwise. */
export function linkTarget(value: string): string | null {
  const text = value.trim();
  if (/^mailto:/i.test(text)) {
    try {
      return new URL(text).href;
    } catch {
      return null;
    }
  }
  const web = mailWebUrl(/^[a-z][a-z0-9+.-]*:/i.test(text) ? text : `https://${text}`);
  return web && /^https?:$/.test(web.protocol) ? web.href : null;
}

// Text → document

function inline(runs: readonly ComposedRun[]) {
  return runs
    .filter((run) => run.text)
    .map((run) => {
      const applied: Mark[] = [];
      if (run.href) applied.push(marks.link.create({ href: run.href }));
      if (run.strong) applied.push(marks.strong.create());
      if (run.em) applied.push(marks.em.create());
      return messageSchema.text(run.text, applied);
    });
}

function blockNodes(blocks: readonly ComposedBlock[]): Node[] {
  return blocks.map((block) => {
    switch (block.kind) {
      case "line":
        return nodes.paragraph.create(null, inline(block.runs));
      case "bullets":
      case "numbers": {
        const items = block.items.map((item) =>
          nodes.list_item.create(null, nodes.paragraph.create(null, inline(item))),
        );
        return block.kind === "bullets"
          ? nodes.bullet_list.create({ marker: block.marker }, items)
          : nodes.ordered_list.create({ start: block.start, delimiter: block.delimiter }, items);
      }
      case "quote":
        return nodes.blockquote.create(null, blockNodes(block.blocks));
    }
  });
}

export function messageDoc(text: string): Node {
  return nodes.doc.create(null, blockNodes(composedBlocks(text)));
}

// Document → text

/** A paragraph's runs, split into lines at hard breaks. */
function paragraphLines(paragraph: Node): ComposedRun[][] {
  const lines: ComposedRun[][] = [[]];
  paragraph.forEach((child) => {
    if (child.type === nodes.hard_break) {
      lines.push([]);
      return;
    }
    const run: ComposedRun = { text: child.text ?? "" };
    for (const mark of child.marks) {
      if (mark.type === marks.link) run.href = mark.attrs.href as string;
      if (mark.type === marks.strong) run.strong = true;
      if (mark.type === marks.em) run.em = true;
    }
    lines.at(-1)!.push(run);
  });
  return lines.map(normalRuns);
}

function docBlocks(parent: Node): ComposedBlock[] {
  const blocks: ComposedBlock[] = [];
  parent.forEach((node) => {
    if (node.type === nodes.paragraph) {
      for (const runs of paragraphLines(node)) blocks.push({ kind: "line", runs });
    } else if (node.type === nodes.blockquote) {
      blocks.push({ kind: "quote", blocks: docBlocks(node) });
    } else {
      const items: ComposedRun[][] = [];
      // A line break inside a list item would end the list; it reads as a space.
      node.forEach((item) =>
        items.push(
          normalRuns(
            paragraphLines(item.firstChild!).flatMap((line, at) =>
              at ? [{ text: " " }, ...line] : line,
            ),
          ),
        ),
      );
      blocks.push(
        node.type === nodes.bullet_list
          ? { kind: "bullets", marker: node.attrs.marker as "-" | "*", items }
          : {
              kind: "numbers",
              start: node.attrs.start as number,
              delimiter: node.attrs.delimiter as "." | ")",
              items,
            },
      );
    }
  });
  return blocks;
}

export function messageText(doc: Node): string {
  return composedText(docBlocks(doc));
}

/** The text offset where each line starts, for caret placement by offset. */
function lineStarts(doc: Node) {
  const starts: { pos: number; offset: number; size: number }[] = [];
  let offset = 0;
  const line = (paragraph: Node, pos: number, prefix: number) => {
    starts.push({ pos, offset: offset + prefix, size: paragraph.content.size });
    offset += prefix + runsText(paragraphLines(paragraph).flat()).length + 1;
  };
  // `content` is the position where `parent`'s content starts.
  const walk = (parent: Node, content: number, prefix: number) => {
    parent.forEach((node, at) => {
      const inside = content + at + 1;
      if (node.type === nodes.paragraph) line(node, inside, prefix);
      else if (node.type === nodes.blockquote) walk(node, inside, prefix + 2);
      else {
        let index = 0;
        node.forEach((item, itemAt) => {
          const marker =
            node.type === nodes.bullet_list
              ? `${node.attrs.marker} `
              : `${(node.attrs.start as number) + index}${node.attrs.delimiter} `;
          line(item.firstChild!, inside + itemAt + 2, prefix + marker.length);
          index++;
        });
      }
    });
  };
  walk(doc, 0, 0);
  return starts;
}

/** The document position nearest to a text offset (start of text, a line start). */
export function positionAt(doc: Node, offset: number): number {
  const starts = lineStarts(doc);
  let line = starts[0];
  for (const start of starts) if (start.offset <= offset) line = start;
  if (!line) return Selection.atStart(doc).from;
  return line.pos + Math.min(Math.max(offset - line.offset, 0), line.size);
}

// Commands

export const isMarkActive = (state: EditorState, type: keyof typeof marks) => {
  const mark = marks[type]!;
  const { from, $from, to, empty } = state.selection;
  return empty
    ? Boolean(mark.isInSet(state.storedMarks ?? $from.marks()))
    : state.doc.rangeHasMark(from, to, mark);
};

function parentOfType(state: EditorState, type: NodeType) {
  const { $from } = state.selection;
  for (let depth = $from.depth; depth > 0; depth--)
    if ($from.node(depth).type === type) return true;
  return false;
}

export const isBlockActive = (
  state: EditorState,
  type: "bullet_list" | "ordered_list" | "blockquote",
) => parentOfType(state, nodes[type]!);

export const toggleStrong = toggleMark(marks.strong);
export const toggleEm = toggleMark(marks.em);

function toggleList(type: NodeType): Command {
  return (state, dispatch) => {
    const other = type === nodes.bullet_list ? nodes.ordered_list : nodes.bullet_list;
    if (parentOfType(state, type)) return liftListItem(nodes.list_item)(state, dispatch);
    if (parentOfType(state, other)) {
      // Switch the list's kind in place.
      const { $from } = state.selection;
      for (let depth = $from.depth; depth > 0; depth--) {
        if ($from.node(depth).type === other) {
          dispatch?.(state.tr.setNodeMarkup($from.before(depth), type));
          return true;
        }
      }
    }
    return wrapInList(type)(state, dispatch);
  };
}

export const toggleBullets = toggleList(nodes.bullet_list);
export const toggleNumbers = toggleList(nodes.ordered_list);
export const toggleQuote: Command = (state, dispatch) =>
  parentOfType(state, nodes.blockquote)
    ? lift(state, dispatch)
    : wrapIn(nodes.blockquote)(state, dispatch);

/** The link under the selection: its range and address. */
export function linkAt(state: EditorState): { from: number; to: number; href: string } | null {
  const { $from, from, to } = state.selection;
  const mark =
    marks.link.isInSet($from.marks()) ?? marks.link.isInSet($from.nodeAfter?.marks ?? []);
  if (!mark) return null;
  const parent = $from.parent,
    offset = $from.parentOffset,
    start = $from.start();
  let begin = offset,
    end = offset;
  parent.forEach((child, at) => {
    if (at <= offset && offset <= at + child.nodeSize && mark.isInSet(child.marks)) {
      begin = at;
      end = at + child.nodeSize;
    }
  });
  // Extend over neighbouring pieces of the same link (part of it bold).
  parent.forEach((child, at) => {
    if (!mark.isInSet(child.marks)) return;
    if (at + child.nodeSize === begin) begin = at;
    if (at === end) end = at + child.nodeSize;
  });
  return from === to || (start + begin <= from && to <= start + end)
    ? { from: start + begin, to: start + end, href: mark.attrs.href as string }
    : null;
}

/** Links the selection (or the link under the caret) to `href`; with nothing selected,
 * inserts the label (or the address itself) as a link. `null` removes the link. */
export function setLink(href: string | null, label?: string): Command {
  return (state, dispatch) => {
    const existing = linkAt(state);
    let { from, to } = existing ?? state.selection;
    if (existing && state.selection.from !== state.selection.to && !state.selection.empty) {
      from = state.selection.from;
      to = state.selection.to;
    }
    const tr = state.tr;
    if (href === null) {
      if (!existing && from === to) return false;
      dispatch?.(tr.removeMark(from, to, marks.link).scrollIntoView());
      return true;
    }
    const mark = marks.link.create({ href });
    if (from === to) {
      const text = label?.trim() || href.replace(/^mailto:/, "");
      tr.insert(
        from,
        messageSchema.text(text, [
          ...state.selection.$from.marks().filter((m) => m.type !== marks.link),
          mark,
        ]),
      );
      to = from + text.length;
      tr.setSelection(TextSelection.create(tr.doc, to));
      tr.removeStoredMark(marks.link);
    } else {
      if (label?.trim() && label !== state.doc.textBetween(from, to)) {
        tr.replaceWith(
          from,
          to,
          messageSchema.text(
            label.trim(),
            state.doc.resolve(from).marksAcross(state.doc.resolve(to)) ?? [],
          ),
        );
        to = from + label.trim().length;
      }
      tr.removeMark(from, to, marks.link).addMark(from, to, mark);
      // Typing after the link continues as plain text.
      tr.setSelection(TextSelection.create(tr.doc, to)).removeStoredMark(marks.link);
    }
    dispatch?.(tr.scrollIntoView());
    return true;
  };
}

// Plugins

const rules = inputRules({
  rules: [
    wrappingInputRule(/^\s*([-*])\s$/, nodes.bullet_list, (match) => ({ marker: match[1] })),
    wrappingInputRule(
      /^(\d{1,9})([.)])\s$/,
      nodes.ordered_list,
      (match) => ({ start: Number(match[1]), delimiter: match[2] }),
      (match, node) => node.childCount + (node.attrs.start as number) === Number(match[1]),
    ),
    wrappingInputRule(/^\s*>\s$/, nodes.blockquote),
    new InputRule(/(?:^|[^*])\*\*([^*\s](?:[^*]*[^*\s])?)\*\*$/, (state, match, start, end) => {
      const text = match[1]!;
      const from = end - text.length - 4 + 1;
      return state.tr
        .replaceWith(from, end, messageSchema.text(text, [marks.strong.create()]))
        .removeStoredMark(marks.strong);
    }),
    new InputRule(
      /(?:^|[^\p{L}\p{N}_])_([^_\s](?:[^_]*[^_\s])?)_$/u,
      (state, match, start, end) => {
        const text = match[1]!;
        const from = end - text.length - 2 + 1;
        return state.tr
          .replaceWith(from, end, messageSchema.text(text, [marks.em.create()]))
          .removeStoredMark(marks.em);
      },
    ),
    new InputRule(/\[([^\]]+)\]\(([^()\s]+)\)$/, (state, match, start, end) => {
      const href = linkTarget(match[2]!);
      if (!href) return null;
      return state.tr.replaceWith(
        start,
        end,
        messageSchema.text(match[1]!, [marks.link.create({ href })]),
      );
    }),
  ],
});

/** Shows the placeholder while the message is one empty line. */
function placeholder(text: () => string) {
  return new Plugin({
    props: {
      decorations(state) {
        const doc = state.doc;
        const empty =
          doc.childCount === 1 &&
          doc.firstChild!.type === nodes.paragraph &&
          !doc.firstChild!.content.size;
        return empty
          ? DecorationSet.create(doc, [
              Decoration.node(0, doc.firstChild!.nodeSize, {
                class: "message-editor-empty",
                "data-placeholder": text(),
              }),
            ])
          : null;
      },
    },
  });
}

/** Refuses edits that would make the message longer than `limit()` characters. */
function lengthLimit(limit: () => number) {
  return new Plugin({
    filterTransaction(tr: Transaction, state) {
      if (!tr.docChanged || tr.getMeta("replaceAll")) return true;
      const next = messageText(tr.doc).length;
      return next <= limit() || next <= messageText(state.doc).length;
    },
  });
}

export type MessageEditorOptions = {
  placeholder: () => string;
  maxLength: () => number;
  onSubmit: () => void;
  onLink: () => void;
};

export function messageEditorState(text: string, options: MessageEditorOptions) {
  const listItem = nodes.list_item;
  return EditorState.create({
    doc: messageDoc(text),
    plugins: [
      rules,
      keymap({
        "Mod-Enter": () => {
          options.onSubmit();
          return true;
        },
        "Mod-b": toggleStrong,
        "Mod-i": toggleEm,
        "Mod-k": () => {
          options.onLink();
          return true;
        },
        "Mod-Shift-8": toggleBullets,
        "Mod-Shift-7": toggleNumbers,
        "Mod-z": undo,
        "Mod-Shift-z": redo,
        "Mod-y": redo,
        Backspace: undoInputRule,
        Enter: splitListItem(listItem),
        "Shift-Enter": (state, dispatch) => {
          dispatch?.(state.tr.replaceSelectionWith(nodes.hard_break.create()).scrollIntoView());
          return true;
        },
        "Shift-Tab": liftListItem(listItem),
      }),
      keymap(baseKeymap),
      history(),
      placeholder(options.placeholder),
      lengthLimit(options.maxLength),
    ],
  });
}

/** Replaces the whole document without an undo step (a draft loaded or reset). */
export function replaceText(state: EditorState, text: string): Transaction {
  const doc = messageDoc(text);
  return state.tr
    .replaceWith(0, state.doc.content.size, doc.content as Fragment)
    .setMeta("addToHistory", false)
    .setMeta("replaceAll", true);
}

/** Plain-text paste reads the composed format, so pasted Markdown keeps its shape. */
export function pastedText(text: string) {
  return messageDoc(text);
}
