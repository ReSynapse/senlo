import assert from "node:assert/strict";
import { test } from "node:test";
import { signatureBlock } from "../../src/core/contracts/mailbox-settings.ts";
import { plainTextOf, splitSignature, textBlocks, textRuns } from "../../src/core/mail-text.ts";

test("a newsletter's Markdown text part reads as bold text and links", () => {
  const text = [
    "A small team can build a garden. **Who will keep it watered in summer?**",
    "",
    "Our latest conversation with [**Sam Rivera**]",
    "(https://example.com/sam), Coordinator at [**Greenhouse**](https://www.example.org/), explores it.",
  ].join("\n");
  assert.deepEqual(textRuns(text), [
    { text: "A small team can build a garden. ", strong: false },
    { text: "Who will keep it watered in summer?", strong: true },
    { text: "\n\nOur latest conversation with ", strong: false },
    {
      text: "Sam Rivera",
      strong: true,
      href: "https://example.com/sam",
    },
    { text: ", Coordinator at ", strong: false },
    { text: "Greenhouse", strong: true, href: "https://www.example.org/" },
    { text: ", explores it.", strong: false },
  ]);
});

test("bold may wrap onto the next line but never across a paragraph", () => {
  assert.deepEqual(textRuns("**That visibility\nhelped.**"), [
    { text: "That visibility\nhelped.", strong: true },
  ]);
  assert.equal(textRuns("**one\n\ntwo**").length, 1);
  assert.equal(plainTextOf("**one\n\ntwo**"), "**one\n\ntwo**");
});

test("bare and angle-bracketed URLs become links without their sentence punctuation", () => {
  assert.deepEqual(textRuns("See https://example.com/a. Or <https://example.org/b>!"), [
    { text: "See ", strong: false },
    {
      text: "https://example.com/a",
      strong: false,
      href: "https://example.com/a",
    },
    { text: ". Or ", strong: false },
    {
      text: "https://example.org/b",
      strong: false,
      href: "https://example.org/b",
    },
    { text: "!", strong: false },
  ]);
  assert.equal(
    textRuns("(https://en.wikipedia.org/wiki/Foo_(bar))")[1]?.href,
    "https://en.wikipedia.org/wiki/Foo_(bar)",
  );
  assert.equal(textRuns("(see https://a.example/x)")[1]?.text, "https://a.example/x");
});

test("a label naming another site is marked for the link check", () => {
  const [run] = textRuns("[paypal.com](https://evil.example/login)");
  assert.deepEqual(run, {
    text: "paypal.com",
    strong: false,
    href: "https://evil.example/login",
    shown: "paypal.com",
  });
  assert.equal(textRuns("[www.example.org](https://example.org/)")[0]?.shown, undefined);
});

test("only web and mail links are linked; other markup stays as sent", () => {
  assert.equal(textRuns("[x](javascript:alert(1))")[0]?.href, undefined);
  assert.equal(plainTextOf("[x](javascript:alert(1))"), "[x](javascript:alert(1))");
  assert.equal(textRuns("[Write us](mailto:hi@example.com)")[0]?.href, "mailto:hi@example.com");
  for (const text of ["5 * 3 ** 2", "a ** b ** c", "*single*", "2 ** 8", "[1] note"]) {
    assert.equal(plainTextOf(text), text);
    assert.ok(
      textRuns(text).every((run) => !run.href && !run.strong),
      text,
    );
  }
});

test("a URL inside bold text is still a link", () => {
  assert.deepEqual(textRuns("**Read https://example.com now**"), [
    { text: "Read ", strong: true },
    { text: "https://example.com", strong: true, href: "https://example.com/" },
    { text: " now", strong: true },
  ]);
});

test("a Markdown newsletter's headings and dividers become blocks", () => {
  const text = [
    "----------",
    "Hey Alex,",
    "",
    "Read [**the talk**](https://example.com/talk).",
    "",
    "## Elsewhere in this edition ##",
    "",
    "First story.",
    "",
    "Second story.",
    "* * *",
    "Funding",
    "=======",
    "Seed rounds.",
  ].join("\r\n");
  assert.deepEqual(
    textBlocks(text).map((block) =>
      block.kind === "rule"
        ? "---"
        : `${block.kind === "heading" ? `h${block.level} ` : ""}${block.runs.map((run) => run.text).join("")}`,
    ),
    [
      "Hey Alex,\n\nRead the talk.",
      "h2 Elsewhere in this edition",
      "First story.\n\nSecond story.",
      "---",
      "h1 Funding",
      "Seed rounds.",
    ],
  );
  assert.equal(
    plainTextOf(text),
    "Hey Alex,\n\nRead the talk.\n\nElsewhere in this edition\n\nFirst story.\n\nSecond story.\n\nFunding\n\nSeed rounds.",
  );
});

test("# lines stay as typed in mail without other Markdown", () => {
  const text = "# 1 thing to check\n#hashtag\n-- \nNina";
  assert.deepEqual(textBlocks(text), [{ kind: "text", runs: [{ text, strong: false }] }]);
  assert.equal(textBlocks("**Hi**\n# Agenda")[1]?.kind, "heading");
  assert.equal(textBlocks("#hashtag **x**")[0]?.kind, "text");
});

test("dividers at either end or in a row collapse", () => {
  assert.deepEqual(
    textBlocks("---\nOne\n---\n\n***\nTwo\n___").map((block) => block.kind),
    ["text", "rule", "text"],
  );
});

test("a reply's signature splits from the message without its delimiter", () => {
  const signature = "Alex Example\nFounder · ReSynapse\nhttps://example.org/";
  const text = `Hey,\n\nSee you Saturday.\n\nAlex${signatureBlock(signature)}`;
  assert.deepEqual(splitSignature(text), {
    body: "Hey,\n\nSee you Saturday.\n\nAlex",
    signature,
  });
  // Editors that trim trailing spaces leave a bare `--`; the last delimiter wins.
  assert.deepEqual(splitSignature("a\n--\nold\n-- \r\nnew\n"), {
    body: "a\n--\nold",
    signature: "new",
  });
  assert.deepEqual(splitSignature("-- \nOnly a signature"), {
    body: "",
    signature: "Only a signature",
  });
  // A no-break or doubled space after the dashes, and lone CR line ends, still count.
  assert.deepEqual(splitSignature("Hey\n\n--\u00a0\nAlex"), {
    body: "Hey",
    signature: "Alex",
  });
  assert.deepEqual(splitSignature("Hey\n\n--  \t\nAlex"), {
    body: "Hey",
    signature: "Alex",
  });
  assert.deepEqual(splitSignature("Hey\r\r-- \rAlex\rFounder"), {
    body: "Hey",
    signature: "Alex\rFounder",
  });
});

test("text without a signature, or with an empty one, is not split", () => {
  assert.equal(splitSignature("Hello\n\nThanks"), null);
  assert.equal(splitSignature("Hello\n-- \n  \n"), null);
  assert.equal(splitSignature("Hello -- \nnot a delimiter"), null);
  assert.equal(splitSignature("Hello\n---\nrule"), null);
  assert.equal(splitSignature("Hello\n-- x\nnot a delimiter"), null);
});
