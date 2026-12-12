import { build } from "rolldown";
import { resolve } from "node:path";

/** Compile a synthetic browser entry without writing generated files. */
export async function buildBrowserHarness({ contents, sourcefile, globalName }) {
  const entry = resolve(sourcefile);
  const result = await build({
    input: entry,
    platform: "browser",
    transform: { target: "es2024" },
    plugins: [
      {
        name: "browser-harness-entry",
        resolveId(id) {
          if (id === entry) return entry;
        },
        load(id) {
          if (id === entry) return contents;
        },
      },
    ],
    // Classic harness documents have no encoding declaration. Match esbuild's
    // ASCII output so Unicode/BOM fixtures survive browser script decoding.
    output: { format: "iife", name: globalName, codeSplitting: false, charset: "ascii" },
    write: false,
  });
  const [chunk] = result.output;
  if (result.output.length !== 1 || chunk?.type !== "chunk")
    throw new Error("browser_harness_output");
  return chunk.code;
}
