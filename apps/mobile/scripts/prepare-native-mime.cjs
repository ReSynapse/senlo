/** Reproducible native-only compatibility, never a node_modules source patch.
 * Refuse an upstream/package change until exact source hashes and semantics
 * have been reviewed. Core, browser and Worker imports remain unmodified. */
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const manifest = require("./native-mime-sources.json");
const hash = (bytes) => crypto.createHash("sha256").update(bytes).digest("hex");
function replaceOnce(source, before, after, filename) {
  if (source.split(before).length !== 2)
    throw new Error(`Native MIME replacement count changed: ${filename}.`);
  return source.replace(before, after);
}
function prepareNativeMime(options = {}) {
  const appRoot = options.appRoot ?? path.resolve(__dirname, ".."),
    sourceRoot = options.sourceRoot ?? path.join(appRoot, "node_modules/postal-mime"),
    destination =
      options.destination ?? path.join(appRoot, "node_modules/.cache/senlo-postal-mime");
  const decoderRoot = path.join(appRoot, "node_modules/@kayahr/text-encoding");
  const packageInfo = JSON.parse(fs.readFileSync(path.join(sourceRoot, "package.json"), "utf8")),
    decoderInfo = JSON.parse(fs.readFileSync(path.join(decoderRoot, "package.json"), "utf8"));
  if (
    packageInfo.version !== manifest.postalMimeVersion ||
    decoderInfo.version !== manifest.textEncodingVersion
  )
    throw new Error(
      "Native MIME dependency versions changed. Review the pinned compatibility recipe.",
    );
  const expected = Object.keys(manifest.files)
      .filter((file) => file.startsWith("dist/esm/") && file.endsWith(".js"))
      .map((file) => path.basename(file))
      .sort(),
    actual = fs
      .readdirSync(path.join(sourceRoot, "dist/esm"))
      .filter((file) => file.endsWith(".js"))
      .sort();
  if (JSON.stringify(actual) !== JSON.stringify(expected))
    throw new Error("Native MIME source module inventory changed.");
  const verified = new Map();
  for (const [relative, sha256] of Object.entries(manifest.files)) {
    const bytes = fs.readFileSync(path.join(sourceRoot, relative));
    if (hash(bytes) !== sha256) throw new Error(`Native MIME source hash changed: ${relative}.`);
    verified.set(relative, bytes);
  }
  const output = new Map();
  for (const filename of actual) {
    let source = verified.get("dist/esm/" + filename).toString("utf8");
    source = replaceOnce(
      source,
      `//# sourceMappingURL=${filename}.map`,
      "// Native compatibility output; source map intentionally omitted.",
      filename,
    );
    if (filename === "decode-strings.js")
      source = 'import { TextDecoder } from "@kayahr/text-encoding";\n' + source;
    // Upstream 4.0.8 routes base64 and quoted-printable through ChunkWriter.
    // Keep its buffering/decoding intact and replace only the two Blob exits.
    if (["chunk-writer.js", "pass-through-decoder.js"].includes(filename)) {
      source = replaceOnce(
        source,
        "return blobToArrayBuffer(new Blob(this.chunks, { type: 'application/octet-stream' }));",
        "return assembleNativeMimeBytes(this.chunks);",
        filename,
      );
      source = replaceOnce(
        source,
        "import { blobToArrayBuffer } from './decode-strings.js';",
        "",
        filename,
      );
      source = 'import { assembleNativeMimeBytes } from "./assemble-bytes.js";\n' + source;
      source = source.replace(
        "// convert an array of arraybuffers into a blob and then back into a single arraybuffer",
        "// Assemble exact byte views without a native Blob roundtrip.",
      );
    }
    output.set(filename, source);
  }
  const helper = fs.readFileSync(path.join(__dirname, "native-mime-bytes.mjs"));
  output.set("assemble-bytes.js", helper);
  output.set("package.json", JSON.stringify({ type: "module", private: true }, null, 2) + "\n");
  output.set("LICENSE.txt", verified.get("LICENSE.txt"));
  const recipe = {
    version: 1,
    postalMime: manifest.postalMimeVersion,
    textEncoding: manifest.textEncodingVersion,
    scriptSha256: hash(fs.readFileSync(__filename)),
    helperSha256: hash(helper),
    sourceSha256: manifest.files,
  };
  output.set("native-mime-recipe.json", JSON.stringify(recipe, null, 2) + "\n");
  // Validate every source and build every replacement before touching output.
  fs.mkdirSync(destination, { recursive: true });
  for (const [filename, content] of output) {
    const target = path.join(destination, filename),
      bytes = Buffer.from(content);
    if (!fs.existsSync(target) || !fs.readFileSync(target).equals(bytes))
      fs.writeFileSync(target, bytes);
  }
  for (const filename of fs.readdirSync(destination))
    if (!output.has(filename))
      throw new Error(
        "Unexpected native MIME generated file; remove only the generated output and rebuild.",
      );
  return { entry: path.join(destination, "postal-mime.js"), directory: destination, recipe };
}
module.exports = { prepareNativeMime };
if (require.main === module) {
  const result = prepareNativeMime();
  process.stdout.write(
    `Native MIME prepared: postal-mime ${result.recipe.postalMime}, decoder ${result.recipe.textEncoding}.\n`,
  );
}
