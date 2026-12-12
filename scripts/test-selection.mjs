import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, extname, join, normalize, relative, resolve } from "node:path";

/** Changes that can alter any test's behavior without being imported or named by
 * one. Any of them runs the whole tier (ADR 0187). */
export const SELECT_ALL_FILES = Object.freeze([
  ".node-version",
  "package-lock.json",
  "package.json",
  "tsconfig.base.json",
  "tsconfig.json",
  "tsconfig.web.json",
]);

const CODE = new Set([".ts", ".tsx", ".mts", ".cts", ".mjs", ".js", ".cjs"]);
const SUFFIXES = ["", ".ts", ".tsx", ".mts", ".mjs", ".js", ".json", "/index.ts", "/index.mjs"];

function git(root, args) {
  const result = spawnSync("git", args, { cwd: root, encoding: "utf8" });
  return result.status === 0 ? result.stdout : null;
}

/** Files changed since the merge base with `origin/main` (else `main`): commits,
 * staged and unstaged edits, deletions and untracked files. Null when there is no
 * base to compare with. */
export function changedFiles(root = process.cwd()) {
  const base = ["origin/main", "main"]
    .map((ref) => git(root, ["merge-base", "HEAD", ref])?.trim())
    .find(Boolean);
  if (!base) return null;
  const diff = git(root, ["diff", "--name-only", "--no-renames", base]);
  const untracked = git(root, ["ls-files", "--others", "--exclude-standard"]);
  if (diff === null || untracked === null) return null;
  return { base, files: [...new Set(`${diff}\n${untracked}`.split("\n").filter(Boolean))].sort() };
}

/** Everything a file can depend on: import specifiers and string literals that
 * name a repository path (`"../../drizzle"`, `"scripts/hooks/x.mjs"`, the static
 * head of `` `../../drizzle/${tag}.sql` ``). A bare word such as `"drizzle"` only
 * counts as an argument of a path call, where adjacent words join:
 * `join(root, "src", "worker", name)` names `src/worker`. Over-matching only
 * selects more tests. */
function references(source) {
  const found = new Set();
  for (const match of source.matchAll(/(["'])((?:(?!\1)[^\\\n])*)\1/g))
    if (/[./]/.test(match[2])) found.add(match[2]);
  for (const match of source.matchAll(/`([^`$\\]*)(\$\{)?/g))
    if (!match[2] || match[1].endsWith("/")) found.add(match[1]);
  for (const call of source.matchAll(
    /\b(?:join|resolve|readdirSync|readdir|readFileSync|readFile|existsSync|statSync|cpSync|copyFileSync|globSync)\(([^()]*)\)/g,
  ))
    for (const run of call[1].matchAll(/(["'])[\w.-]+\1(?:\s*,\s*(["'])[\w.-]+\2)*/g))
      found.add([...run[0].matchAll(/["']([\w.-]+)["']/g)].map((word) => word[1]).join("/"));
  return [...found].filter((text) => text && text.length < 300 && !/\s/.test(text));
}

/** Test files whose code, or the repository paths it names, reach a changed file.
 * `universe` holds every tracked or untracked file, repository-relative. */
export function selectTests(tests, changed, universe, read, root = process.cwd()) {
  const known = new Set(universe);
  const directories = new Set();
  for (const file of universe)
    for (let index = file.indexOf("/"); index > 0; index = file.indexOf("/", index + 1))
      directories.add(file.slice(0, index));
  const local = (path) => {
    const file = relative(root, path).replaceAll("\\", "/");
    return file && !file.startsWith("..") ? normalize(file).replaceAll("\\", "/") : null;
  };
  /** A literal names a file (followed), or a directory (every file below it). */
  function target(from, text) {
    const clean = text.split("?")[0].replace(/\/+$/, "");
    if (!clean || clean === "." || /^[a-z]+:/i.test(clean)) return null;
    const relativeToFile = clean.startsWith(".");
    const path = local(resolve(relativeToFile ? dirname(join(root, from)) : root, clean));
    if (!path) return null;
    // Only import-style specifiers omit extensions or name `.js` for a `.ts` file.
    for (const suffix of relativeToFile ? SUFFIXES : [""])
      if (known.has(path + suffix)) return { file: path + suffix };
    if (relativeToFile && known.has(path.replace(/\.js$/, ".ts")))
      return { file: path.replace(/\.js$/, ".ts") };
    // `".."` in path-checking code names a folder holding this file, not a dependency.
    return directories.has(path) && !from.startsWith(`${path}/`) ? { directory: `${path}/` } : null;
  }
  const edges = new Map();
  function dependencies(file) {
    let entry = edges.get(file);
    if (entry) return entry;
    entry = { files: [], directories: [] };
    edges.set(file, entry);
    if (!CODE.has(extname(file))) return entry;
    let source;
    try {
      source = read(file);
    } catch {
      return entry;
    }
    for (const text of references(source)) {
      const found = target(file, text);
      if (found?.file && found.file !== file) entry.files.push(found.file);
      if (found?.directory) entry.directories.push(found.directory);
    }
    return entry;
  }
  const changes = [...changed];
  return tests.filter((test) => {
    const seen = new Set([test]);
    const queue = [test];
    while (queue.length) {
      const file = queue.pop();
      if (changes.includes(file)) return true;
      const { files, directories: below } = dependencies(file);
      if (below.some((prefix) => changes.some((change) => change.startsWith(prefix)))) return true;
      for (const next of files)
        if (!seen.has(next)) {
          seen.add(next);
          queue.push(next);
        }
    }
    return false;
  });
}

/** The tier's tests that a change can affect, or the whole tier with the reason. */
export function selectChangedTests(tests, root = process.cwd(), environment = process.env) {
  const ci = ["CI", "WORKERS_CI"].some(
    (name) => environment[name] && !["0", "false"].includes(environment[name]),
  );
  if (ci) return { files: tests, reason: "CI runs every file" };
  const changes = changedFiles(root);
  if (!changes) return { files: tests, reason: "no origin/main or main to compare with" };
  if (!changes.files.length) return { files: tests, reason: "no changes since the base" };
  const global = changes.files.filter((file) => SELECT_ALL_FILES.includes(file));
  if (global.length) return { files: tests, reason: `${global.join(", ")} changed` };
  const universe = git(root, ["ls-files", "--cached", "--others", "--exclude-standard"]);
  if (universe === null) return { files: tests, reason: "git could not list files" };
  const files = selectTests(
    tests,
    changes.files,
    universe.split("\n").filter(Boolean),
    (file) => readFileSync(join(root, file), "utf8"),
    root,
  );
  return { files, changed: changes.files.length, base: changes.base };
}
