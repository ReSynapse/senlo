import assert from "node:assert/strict";
import { test } from "node:test";
import { safeNext, withNext } from "../../src/web/lib/navigation.ts";

test("safeNext keeps same-origin continuation paths", () => {
  for (const path of [
    "/app",
    "/app/mail?folder=inbox",
    "/app/notion#state",
    "/accept-invitation/abc123",
    "/app/%2F%2Fevil.example",
  ])
    assert.equal(safeNext(path), path);
  assert.equal(safeNext("/app/../account"), "/account");
  assert.equal(
    safeNext(new URLSearchParams(withNext("/sign-in", "/app/team").slice(9)).get("next")),
    "/app/team",
  );
});

test("safeNext refuses every form browsers can turn into another origin", () => {
  for (const hostile of [
    null,
    undefined,
    "",
    "app",
    "https://evil.example",
    "//evil.example",
    "/\\evil.example",
    "\\\\evil.example",
    "/\t/evil.example",
    "/\n/evil.example",
    "/\r/evil.example",
    "\t//evil.example",
    "/ /evil.example",
    "/ /evil.example",
    "/ /evil.example",
    "/\u0000/evil.example",
    "/\u007f/evil.example",
    "/app\\..\\..\\evil",
    "javascript:alert(1)",
    "/\t\t/evil.example/path",
  ])
    assert.equal(safeNext(hostile), "/app", JSON.stringify(hostile));
  assert.equal(safeNext("//evil.example", "/fallback"), "/fallback");
});
