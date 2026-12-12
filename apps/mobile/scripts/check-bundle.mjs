// Bundles the app with Metro (iOS, dev mode so module names are kept) and
// checks the invariants that make sharing src/core safe:
//
// - exactly one @preact/signals-core module, imported by both
//   @preact/signals-react and src/core (two copies = components that never
//   re-render when models change);
// - zod bundled in one format only, and nothing resolved from the repository
//   root's node_modules;
// - the shared models really come from ../../src/core.
//
// No simulator or network needed. Run with `npm run check`.
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";

const outDir = ".expo/check-bundle";
rmSync(outDir, { recursive: true, force: true });
const result = spawnSync(
  "npx",
  [
    "--no-install",
    "expo",
    "export",
    "--platform",
    "ios",
    "--dev",
    "--no-bytecode",
    "--no-minify",
    "--clear",
    "--output-dir",
    outDir,
  ],
  { encoding: "utf8", env: { ...process.env, CI: "1", NPM_CONFIG_LOGLEVEL: "error" } },
);
if (result.status !== 0) {
  console.error(result.stdout, result.stderr);
  process.exit(1);
}

const bundleDir = join(outDir, "_expo/static/js/ios");
const bundle = readdirSync(bundleDir).find((file) => file.endsWith(".js"));
const source = readFileSync(join(bundleDir, bundle), "utf8");

// Dev bundles close every module definition with `},<id>,[<deps>],"<path>");`
const modules = new Map();
for (const match of source.matchAll(/\},(\d+),\[([^\]]*)\],"([^"]+)"\);/g)) {
  modules.set(Number(match[1]), {
    path: match[3],
    deps: match[2] ? match[2].split(",").map(Number) : [],
  });
}
const importersOf = (id) =>
  [...modules.values()].filter((mod) => mod.deps.includes(id)).map((mod) => mod.path);

const problems = [];
const signals = [...modules.entries()].filter(([, mod]) =>
  mod.path.includes("node_modules/@preact/signals-core/"),
);
if (signals.length !== 1) {
  problems.push(
    `expected 1 @preact/signals-core module, found ${signals.map(([, m]) => m.path).join(", ") || "none"}`,
  );
} else {
  const users = importersOf(signals[0][0]);
  if (!users.some((path) => path.includes("@preact/signals-react"))) {
    problems.push("@preact/signals-react does not import the shared signals-core module");
  }
  if (!users.some((path) => path.includes("src/core/models/"))) {
    problems.push("src/core models do not import the shared signals-core module");
  }
}

const zod = [...modules.values()]
  .map((mod) => mod.path)
  .filter((path) => path.includes("node_modules/zod/"));
const stems = zod.map((path) => path.replace(/\.(c?js|mjs)$/, ""));
if (stems.length !== new Set(stems).size) problems.push("zod is bundled in more than one format");

const fromRoot = [...modules.values()].filter((mod) => mod.path.startsWith("../../node_modules/"));
if (fromRoot.length) {
  problems.push(
    `${fromRoot.length} module(s) resolved from the repository root, e.g. ${fromRoot[0].path}`,
  );
}

const core = [...modules.values()].filter((mod) => mod.path.startsWith("../../src/core/"));
if (core.length === 0) problems.push("no modules from ../../src/core in the bundle");

rmSync(outDir, { recursive: true, force: true });
if (problems.length) {
  console.error(`Bundle check failed:\n${problems.map((p) => `  - ${p}`).join("\n")}`);
  process.exit(1);
}
console.log(
  `Bundle check passed: ${modules.size} modules, 1 signals-core, ${core.length} from src/core, none from the repository root.`,
);
