import assert from "node:assert/strict";
import { test } from "node:test";
import { TextSelection, type Command, type EditorState } from "prosemirror-state";
import {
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
} from "../../src/web/lib/message-editor.ts";

const options = { placeholder: () => "", maxLength: () => 100_000, onSubmit() {}, onLink() {} };
const at = (text: string) => messageEditorState(text, options);
function run(state: EditorState, command: Command) {
  let next = state;
  command(state, (tr) => (next = state.apply(tr)));
  return next;
}
const select = (state: EditorState, from: number, to = from) =>
  state.apply(state.tr.setSelection(TextSelection.create(state.doc, from, to)));

test("text survives the editor document unchanged", () => {
  for (const text of [
    "",
    "Hello\n\n-- \nSig Walker\nsenlo walkthrough",
    "Hi **bold** _it_ [link](https://a.test/x)\n- one\n- two\n3) three\n> quote\n> > deeper\nend",
    "  indented\ttabs and snake_case_names",
  ])
    assert.equal(messageText(messageDoc(text)), text);
});

test("toolbar commands write the composed format", () => {
  let state = run(select(at("Hello world"), 7, 12), toggleStrong);
  assert.equal(messageText(state.doc), "Hello **world**");
  state = run(state, toggleEm);
  assert.equal(messageText(state.doc), "Hello **_world_**");
  state = run(select(at("one"), 1), toggleBullets);
  assert.equal(messageText(state.doc), "- one");
  state = run(state, toggleNumbers);
  assert.equal(messageText(state.doc), "1. one");
  state = run(state, toggleNumbers);
  assert.equal(messageText(state.doc), "one");
  state = run(select(at("said"), 1), toggleQuote);
  assert.equal(messageText(state.doc), "> said");
  state = run(state, toggleQuote);
  assert.equal(messageText(state.doc), "said");
});

test("links wrap the selection, insert at the caret and come off again", () => {
  let state = run(select(at("See the plan"), 5, 13), setLink("https://a.test/plan"));
  assert.equal(messageText(state.doc), "See [the plan](https://a.test/plan)");
  state = run(select(state, 8), setLink(null));
  assert.equal(messageText(state.doc), "See the plan");
  state = run(select(at("Go "), 4), setLink("https://a.test/", "here"));
  assert.equal(messageText(state.doc), "Go [here](https://a.test/)");
  state = run(select(at("Go "), 4), setLink("https://a.test/x"));
  assert.equal(messageText(state.doc), "Go https://a.test/x");
});

test("only web and mail addresses can be links", () => {
  assert.equal(linkTarget("example.test/a"), "https://example.test/a");
  assert.equal(linkTarget("mailto:me@example.test"), "mailto:me@example.test");
  assert.equal(linkTarget("javascript:alert(1)"), null);
  assert.equal(linkTarget("data:text/html,x"), null);
});

test("text offsets map to caret positions line by line", () => {
  const doc = messageDoc("Hello\n\n-- \nSig");
  const rest = (pos: number) => doc.textBetween(pos, doc.content.size, "\n");
  assert.equal(rest(positionAt(doc, 0)), "Hello\n\n-- \nSig");
  assert.equal(rest(positionAt(doc, "Hello\n\n-- \n".length)), "Sig");
  assert.equal(rest(positionAt(doc, 3)), "lo\n\n-- \nSig");
});

test("replacing the text keeps no undo step and ignores the length limit", () => {
  const limited = messageEditorState("", { ...options, maxLength: () => 3 });
  const next = limited.apply(replaceText(limited, "much longer"));
  assert.equal(messageText(next.doc), "much longer");
  const typed = next.apply(next.tr.insertText("!", 1));
  assert.equal(messageText(typed.doc), "much longer");
});
