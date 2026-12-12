import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";
import { test } from "node:test";
import {
  THEME_CANVAS,
  THEME_KEY,
  parseThemeChoice,
  resolveTheme,
} from "../../src/web/lib/theme.ts";

test("an unknown or missing theme choice is the ReSynapse dark default", () => {
  assert.equal(parseThemeChoice(null), "dark");
  assert.equal(parseThemeChoice("sepia"), "dark");
  assert.equal(parseThemeChoice("light"), "light");
  assert.equal(parseThemeChoice("system"), "system");
});

test("system follows the device; dark and light ignore it", () => {
  assert.equal(resolveTheme("system", true), "light");
  assert.equal(resolveTheme("system", false), "dark");
  assert.equal(resolveTheme("dark", true), "dark");
  assert.equal(resolveTheme("light", false), "light");
});

// public/theme.js runs before the app; it must resolve every stored value the same way.
test("the pre-paint script resolves the stored choice like the theme model", async () => {
  const source = await readFile(new URL("../../public/theme.js", import.meta.url), "utf8");
  for (const stored of [null, "dark", "light", "system", "nonsense"])
    for (const systemLight of [true, false]) {
      const meta = {
        content: "",
        setAttribute: (_: string, value: string) => (meta.content = value),
      };
      const documentElement = { dataset: {} as Record<string, string> };
      runInNewContext(source, {
        localStorage: { getItem: (key: string) => (key === THEME_KEY ? stored : null) },
        window: { matchMedia: () => ({ matches: systemLight }) },
        document: { documentElement, querySelector: () => meta },
      });
      const expected = resolveTheme(parseThemeChoice(stored), systemLight);
      assert.equal(documentElement.dataset.theme, expected, `${stored} / ${systemLight}`);
      assert.equal(meta.content, THEME_CANVAS[expected]);
    }
});
