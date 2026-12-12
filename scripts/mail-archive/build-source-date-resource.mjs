/** Compiler finishes before any measured operation child is launched. */
import { build, RUNTIME_MODULE_ID } from "rolldown";
import { mkdir, realpath, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
const root = await realpath(fileURLToPath(new URL("../..", import.meta.url))),
  directory = join(root, ".cloudflare/source-date-resource");
await mkdir(directory, { recursive: true, mode: 0o700 });
const inputs = [];
await build({
  input: join(root, "scripts/mail-archive/source-date-resource.ts"),
  platform: "node",
  external: (id) => !id.startsWith(".") && !isAbsolute(id),
  transform: {
    target: "node22.22",
    define: { SOURCE_DATE_RESOURCE_REPOSITORY_ROOT: JSON.stringify(root) },
  },
  plugins: [
    {
      name: "source-resource-boundary",
      moduleParsed({ id }) {
        if (id === RUNTIME_MODULE_ID) return;
        if (/src\/worker|apps\/mobile|src\/web/.test(id))
          throw new Error("source_resource_runtime_boundary");
        inputs.push(id);
      },
    },
  ],
  output: { file: join(directory, "resource-check.mjs"), format: "esm", codeSplitting: false },
});
await writeFile(
  join(directory, "build-inputs.json"),
  JSON.stringify(inputs.sort(), null, 2) + "\n",
);
process.stdout.write("Built standalone source-date resource child. No operation was measured.\n");
