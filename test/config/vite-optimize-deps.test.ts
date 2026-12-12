import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

// Import and export statements (static, side-effect and dynamic) at the start
// of a line; `import type` is erased and loads nothing.
const STATIC = /^\s*(import|export)\s+(?!type\s)(?:[^;'"]*?\sfrom\s*)?["']([^"']+)["']/gm;
const DYNAMIC = /\bimport\(\s*["']([^"']+)["']\s*\)/g;

/** Bare packages the browser can load, following relative imports from main.tsx. */
function clientPackages(): Set<string> {
  const packages = new Set<string>();
  const seen = new Set<string>();
  const queue = [resolve(root, "src/web/main.tsx")];
  while (queue.length > 0) {
    const file = queue.pop() as string;
    if (seen.has(file)) continue;
    seen.add(file);
    const source = readFileSync(file, "utf8");
    const specifiers = [
      ...[...source.matchAll(STATIC)].map((match) => match[2] ?? ""),
      ...[...source.matchAll(DYNAMIC)].map((match) => match[1] ?? ""),
    ];
    for (const specifier of specifiers) {
      if (specifier.startsWith(".")) {
        if (/\.tsx?$/.test(specifier)) queue.push(resolve(dirname(file), specifier));
      } else if (!specifier.startsWith("node:")) packages.add(specifier);
    }
  }
  return packages;
}

test("the dev server pre-optimizes every package the web app imports", async () => {
  const { default: config } = await import("../../vite.config.ts");
  const resolved = (
    config as (env: { mode: string; command: "serve" }) => {
      environments: { client: { optimizeDeps?: { include?: string[] } } };
    }
  )({ mode: "development", command: "serve" });
  const include = new Set(resolved.environments.client.optimizeDeps?.include);
  const imported = clientPackages();
  const missing = [...imported].filter((name) => !include.has(name)).sort();
  const unused = [...include].filter((name) => !imported.has(name)).sort();
  assert.deepEqual(missing, [], "add these to CLIENT_DEPS in vite.config.ts");
  assert.deepEqual(unused, [], "remove these from CLIENT_DEPS in vite.config.ts");
});
