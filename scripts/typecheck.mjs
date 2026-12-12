import { spawn } from "node:child_process";

function run(command, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: "inherit" });
    child.once("error", reject);
    child.once("exit", (code, signal) => resolve(signal ? 1 : (code ?? 1)));
  });
}

// Incremental state lives beside the dependencies, so `npm ci` clears it and tsc
// discards it on a compiler upgrade. A run with no changes, or changes only in
// files nothing imports (most tests), skips the full check and its ~2.5 GB peak.
const incremental = (project) => [
  "-p",
  `tsconfig${project === "root" ? "" : `.${project}`}.json`,
  "--incremental",
  "--tsBuildInfoFile",
  `node_modules/.cache/senlo-tsc/${project}.tsbuildinfo`,
];

// The web project does not consume generated Worker types and can start now.
const results = await Promise.all([
  run("tsc", incremental("web")),
  (async () => {
    const generated = await run("cf", ["workers", "types"]);
    return generated || run("tsc", incremental("root"));
  })(),
]);
process.exitCode = results.some((status) => status !== 0) ? 1 : 0;
