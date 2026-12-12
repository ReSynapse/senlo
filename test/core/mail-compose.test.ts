import assert from "node:assert/strict";
import { test } from "node:test";
import {
  composedBlocks,
  composedFormatting,
  composedText,
  runsText,
} from "../../src/core/mail-compose.ts";

const roundTrips = [
  "",
  "a\n",
  "\n\n\n",
  "Hello\n\n-- \nSig Walker\nsenlo walkthrough",
  "  indented line\n\ttabbed",
  "Hi **bold** and _it_ and snake_case_name\n- one\n- two\n1. a\n2. b\n> quoted\n> > deeper\n>\nend",
  "* star\n* bullets\n4) four\n5) five",
  "See [the plan](https://example.test/plan) or https://x.test/y.",
  "go https://x.test now, mail me@x.test",
  "[**Bold link**](https://a.test/)",
  "**a _b_ c**",
  "-- \n--not a list\n-5 degrees\n1.5 litres",
];

test("composed text reads back to exactly the same text", () => {
  for (const text of roundTrips) assert.equal(composedText(composedBlocks(text)), text);
});

test("lines, lists and quotes are read as blocks", () => {
  assert.deepEqual(composedBlocks("Hi **you**\n- one\n3) three\n> _q_"), [
    {
      kind: "line",
      runs: [
        { text: "Hi ", strong: false },
        { text: "you", strong: true },
      ],
    },
    { kind: "bullets", marker: "-", items: [[{ text: "one", strong: false }]] },
    { kind: "numbers", start: 3, delimiter: ")", items: [[{ text: "three", strong: false }]] },
    { kind: "quote", blocks: [{ kind: "line", runs: [{ text: "q", strong: false, em: true }] }] },
  ]);
});

test("a link label that wrapped onto two lines becomes one line", () => {
  assert.equal(
    composedText(composedBlocks("Read [the long\nlabel](https://a.test/x) now")),
    "Read [the long label](https://a.test/x) now",
  );
});

test("runs are written with links outermost, then bold, then italic", () => {
  assert.equal(
    runsText([
      { text: "a ", strong: true },
      { text: "b", strong: true, em: true },
      { text: " " },
      { text: "label", href: "https://a.test/", em: true },
      { text: " " },
      { text: "https://b.test", href: "https://b.test/" },
    ]),
    "**a _b_** [_label_](https://a.test/) https://b.test",
  );
});

test("only text with formatting needs an HTML part", () => {
  assert.equal(composedFormatting(composedBlocks("Plain\nlines -- here")), false);
  for (const text of ["**b**", "_i_", "https://a.test", "- item", "1. item", "> quote"])
    assert.equal(composedFormatting(composedBlocks(text)), true, text);
});
