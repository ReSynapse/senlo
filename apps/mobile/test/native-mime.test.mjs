import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { test } from "node:test";
import OriginalPostalMime from "../node_modules/postal-mime/dist/esm/postal-mime.js";

const require = createRequire(import.meta.url);
const { prepareNativeMime } = require("../scripts/prepare-native-mime.cjs");
const encoder = new TextEncoder();
// The mobile job installs only mobile dependencies. Its untouched upstream ESM
// is the same exact version pinned by the root parser, not the generated adapter.
const rootPackage = JSON.parse(
    readFileSync(new URL("../../../package.json", import.meta.url), "utf8"),
  ),
  originalPackage = JSON.parse(
    readFileSync(new URL("../node_modules/postal-mime/package.json", import.meta.url), "utf8"),
  );
assert.equal(originalPackage.version, rootPackage.dependencies["postal-mime"]);
// Match the shared normalizeSourceMime/SOURCE_MIME_LIMITS parsing settings.
const options = {
  attachmentEncoding: "arraybuffer",
  forceRfc822Attachments: true,
  maxNestingDepth: 256,
  maxHeadersSize: 2 * 1024 * 1024,
  maxPartCount: 10000,
};
const bytes = (value) => encoder.encode(value);
const sha = (value) => createHash("sha256").update(value).digest("hex");
const content = (attachment) => {
  assert.notEqual(typeof attachment.content, "string");
  return ArrayBuffer.isView(attachment.content)
    ? new Uint8Array(
        attachment.content.buffer,
        attachment.content.byteOffset,
        attachment.content.byteLength,
      )
    : new Uint8Array(attachment.content);
};
function snapshot(value) {
  if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) {
    const view = ArrayBuffer.isView(value)
      ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
      : new Uint8Array(value);
    return { size: view.length, sha256: sha(view), hex: Buffer.from(view).toString("hex") };
  }
  if (Array.isArray(value)) return value.map(snapshot);
  if (value && typeof value === "object")
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, snapshot(item)]));
  return value;
}
function message(headers, body) {
  return Buffer.concat([
    bytes(
      "From: source@example.test\r\nTo: recipient@example.test\r\n" +
        "Date: Mon, 1 Jan 2024 10:00:00 +0000\r\n" +
        "Message-ID: <native-compatibility@example.test>\r\n" +
        "MIME-Version: 1.0\r\n" +
        headers +
        "\r\n\r\n",
    ),
    typeof body === "string" ? bytes(body) : body,
  ]);
}
function quotedPrintable(value) {
  return [...value].map((byte) => "=" + byte.toString(16).padStart(2, "0").toUpperCase()).join("");
}
function fixtures() {
  const binary = new Uint8Array([0, 255, 128, 13, 10, 61, 46, 13, 10, 7]),
    large = Uint8Array.from({ length: 180_007 }, (_, index) => index % 256),
    utf16le = Buffer.concat([Buffer.from([255, 254]), Buffer.from("Hello 雪 €", "utf16le")]),
    utf16be = Buffer.from(Buffer.from("Hello 雪 €", "utf16le")).swap16();
  return [
    {
      name: "UTF-8 headers and body with CRLF",
      raw: message(
        "Subject: =?UTF-8?B?5Zue5aSNIOmbqg==?=\r\nContent-Type: text/plain; charset=utf-8",
        "Hello 雪 café.\r\nSecond line.\r\n",
      ),
      check(parsed) {
        assert.equal(parsed.subject, "回复 雪");
        assert.match(parsed.text, /Hello 雪 café\.\nSecond line\./);
      },
    },
    {
      name: "windows-1252 quoted-printable body and encoded-word headers",
      raw: message(
        "Subject: =?windows-1252?Q?Caf=E9_=80?=\r\n" +
          "Reply-To: =?windows-1252?Q?Ren=E9e?= <reply@example.test>\r\n" +
          "Content-Type: text/plain; charset=windows-1252\r\nContent-Transfer-Encoding: quoted-printable",
        "Caf=E9 =80\r\n=93quoted=94\r\n",
      ),
      check(parsed) {
        assert.equal(parsed.subject, "Café €");
        assert.equal(parsed.replyTo[0].name, "Renée");
        assert.match(parsed.text, /Café €\n“quoted”/);
        assert.equal(parsed.text.includes("�"), false);
      },
    },
    {
      name: "UTF-16LE BOM body through base64",
      raw: message(
        "Subject: UTF16LE\r\nContent-Type: text/plain; charset=utf-16le\r\nContent-Transfer-Encoding: base64",
        utf16le.toString("base64"),
      ),
      check(parsed) {
        assert.match(parsed.text, /Hello 雪 €/);
      },
    },
    {
      name: "UTF-16BE body through quoted-printable",
      raw: message(
        "Subject: UTF16BE\r\nContent-Type: text/plain; charset=utf-16be\r\nContent-Transfer-Encoding: quoted-printable",
        quotedPrintable(utf16be),
      ),
      check(parsed) {
        assert.match(parsed.text, /Hello 雪 €/);
      },
    },
    {
      name: "Shift-JIS body with explicit legacy encoding",
      raw: message(
        "Subject: Shift-JIS\r\nContent-Type: text/plain; charset=shift_jis\r\nContent-Transfer-Encoding: base64",
        Buffer.from([0x93, 0xfa, 0x96, 0x7b]).toString("base64"),
      ),
      check(parsed) {
        assert.match(parsed.text, /日本/);
      },
    },
    {
      name: "unknown charset keeps the root parser's windows-1252 fallback",
      raw: message(
        "Subject: =?x-unrecognized-native-fixture?Q?Caf=E9_=80?=\r\nContent-Type: text/plain; charset=x-unrecognized-native-fixture\r\nContent-Transfer-Encoding: quoted-printable",
        "=80=E9\r\n",
      ),
      check(parsed) {
        assert.equal(parsed.subject, "Café €");
        assert.match(parsed.text, /€é/);
      },
    },
    {
      name: "individually padded base64 lines survive the shared upstream chunk writer",
      raw: message(
        "Subject: Padded lines\r\nContent-Type: application/octet-stream\r\n" +
          'Content-Disposition: attachment; filename="padded.bin"\r\nContent-Transfer-Encoding: base64',
        "QQ==\r\n".repeat(4097),
      ),
      check(parsed) {
        assert.equal(parsed.attachments.length, 1);
        assert.deepEqual(content(parsed.attachments[0]), new Uint8Array(4097).fill(65));
      },
    },
    {
      name: "multi-chunk quoted-printable preserves exact decoded bytes",
      raw: message(
        'Subject: Large QP\r\nContent-Type: multipart/mixed; boundary="qp-boundary"',
        "--qp-boundary\r\nContent-Type: application/octet-stream\r\n" +
          'Content-Disposition: attachment; filename="large-quoted.bin"\r\n' +
          "Content-Transfer-Encoding: quoted-printable\r\n\r\n" +
          quotedPrintable(large) +
          "\r\n--qp-boundary--\r\n",
      ),
      check(parsed) {
        assert.equal(parsed.attachments.length, 1);
        assert.equal(content(parsed.attachments[0]).length, large.length);
        assert.equal(sha(content(parsed.attachments[0])), sha(large));
      },
    },
    {
      name: "binary, multi-chunk base64, quoted-printable and empty attachments preserve exact bytes",
      raw: message(
        'Subject: Attachments\r\nContent-Type: multipart/mixed; boundary="native-boundary"',
        Buffer.concat([
          bytes(
            "--native-boundary\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nHello 雪.\r\n" +
              "--native-boundary\r\nContent-Type: application/octet-stream\r\n" +
              "Content-Disposition: attachment; filename*=windows-1252''caf%E9.bin\r\n" +
              "Content-Transfer-Encoding: binary\r\n\r\n",
          ),
          binary,
          bytes(
            "\r\n--native-boundary\r\nContent-Type: application/octet-stream\r\n" +
              'Content-Disposition: attachment; filename="large.bin"\r\n' +
              "Content-Transfer-Encoding: base64\r\n\r\n" +
              Buffer.from(large)
                .toString("base64")
                .match(/.{1,76}/g)
                .join("\r\n") +
              "\r\n--native-boundary\r\nContent-Type: application/octet-stream\r\n" +
              'Content-Disposition: attachment; filename="quoted.bin"\r\n' +
              "Content-Transfer-Encoding: quoted-printable\r\n\r\n" +
              quotedPrintable(binary) +
              "\r\n--native-boundary\r\nContent-Type: application/octet-stream\r\n" +
              'Content-Disposition: attachment; filename="empty.bin"\r\n' +
              "Content-Transfer-Encoding: base64\r\n\r\n\r\n--native-boundary--\r\n",
          ),
        ]),
      ),
      check(parsed) {
        assert.equal(parsed.attachments.length, 4);
        assert.equal(parsed.attachments[0].filename, "café.bin");
        assert.deepEqual(content(parsed.attachments[0]), binary);
        assert.deepEqual(content(parsed.attachments[1]), large);
        assert.deepEqual(content(parsed.attachments[2]), binary);
        assert.equal(content(parsed.attachments[3]).length, 0);
      },
    },
  ];
}

test(
  "mobile MIME matches the root parser under RN Blob and UTF-8-only decoder constraints",
  { concurrency: false },
  async (t) => {
    const cases = fixtures();
    for (const item of cases) {
      item.expected = await new OriginalPostalMime(options).parse(item.raw);
      item.check(item.expected);
    }
    const generated = prepareNativeMime();
    const blobDescriptor = Object.getOwnPropertyDescriptor(globalThis, "Blob"),
      decoderDescriptor = Object.getOwnPropertyDescriptor(globalThis, "TextDecoder"),
      NativeBlob = globalThis.Blob,
      NativeDecoder = globalThis.TextDecoder;
    let blobCalls = 0;
    class RnBlob extends NativeBlob {
      constructor(parts = [], configuration) {
        blobCalls++;
        if (parts.some((part) => part instanceof ArrayBuffer || ArrayBuffer.isView(part)))
          throw new Error("React Native does not implement Blob ArrayBuffer/typed-array parts");
        super(parts, configuration);
      }
    }
    class Utf8OnlyDecoder extends NativeDecoder {
      constructor(_label, configuration) {
        super("utf-8", configuration);
      }
    }
    Object.defineProperty(globalThis, "Blob", { ...blobDescriptor, value: RnBlob });
    Object.defineProperty(globalThis, "TextDecoder", {
      ...decoderDescriptor,
      value: Utf8OnlyDecoder,
    });
    try {
      assert.throws(() => new Blob([new Uint8Array([1])]), /React Native/);
      assert.notEqual(new TextDecoder("windows-1252").decode(new Uint8Array([0xe9])), "é");
      await assert.rejects(new OriginalPostalMime(options).parse(cases[0].raw), /React Native/);
      blobCalls = 0;
      const { default: MobilePostalMime } = await import(pathToFileURL(generated.entry).href);
      for (const item of cases)
        await t.test(item.name, async () => {
          const framed = new Uint8Array(item.raw.length + 24).fill(0xa5);
          framed.set(item.raw, 11);
          const input = framed.subarray(11, 11 + item.raw.length),
            originalHash = sha(input),
            parsed = await new MobilePostalMime(options).parse(input);
          assert.equal(sha(input), originalHash);
          item.check(parsed);
          assert.deepEqual(snapshot(parsed), snapshot(item.expected));
          if (parsed.attachments.length) {
            const dataView = new DataView(framed.buffer, input.byteOffset, input.byteLength),
              fromView = await new MobilePostalMime(options).parse(dataView);
            assert.deepEqual(snapshot(fromView), snapshot(item.expected));
          }
          const captured = snapshot(parsed);
          framed.fill(0);
          assert.deepEqual(
            snapshot(parsed),
            captured,
            "Parsed files must not borrow a mutable input view.",
          );
          assert.equal(
            globalThis.TextDecoder,
            Utf8OnlyDecoder,
            "The adapter must not replace global TextDecoder.",
          );
          assert.equal(globalThis.Blob, RnBlob, "The adapter must not replace global Blob.");
        });
      assert.equal(blobCalls, 0, "MIME byte assembly must not construct Blob values.");
    } finally {
      Object.defineProperty(globalThis, "Blob", blobDescriptor);
      Object.defineProperty(globalThis, "TextDecoder", decoderDescriptor);
    }
  },
);

test("native MIME byte assembly preserves view offsets and empty data with a preallocation size bound", async () => {
  const generated = prepareNativeMime(),
    { assembleNativeMimeBytes, NATIVE_MIME_PART_LIMIT } = await import(
      pathToFileURL(join(generated.directory, "assemble-bytes.js")).href
    ),
    backing = new Uint8Array([99, 0, 255, 128, 88]),
    first = new Uint8Array(backing.buffer, 1, 2),
    second = new DataView(backing.buffer, 3, 1),
    empty = new ArrayBuffer(0),
    assembled = await assembleNativeMimeBytes([first, empty, second]);
  assert.ok(assembled instanceof ArrayBuffer);
  assert.deepEqual(new Uint8Array(assembled), new Uint8Array([0, 255, 128]));
  backing.fill(0);
  assert.deepEqual(new Uint8Array(assembled), new Uint8Array([0, 255, 128]));
  assert.equal((await assembleNativeMimeBytes([])).byteLength, 0);
  assert.equal((await assembleNativeMimeBytes([empty, new Uint8Array()])).byteLength, 0);
  assert.equal(NATIVE_MIME_PART_LIMIT, 32 * 1024 * 1024);
  const chunk = new Uint8Array(1024 * 1024);
  await assert.rejects(assembleNativeMimeBytes(Array.from({ length: 33 }, () => chunk)));
  await assert.rejects(assembleNativeMimeBytes(["not a byte chunk"]));
});

test("native MIME generation rejects changed dependencies before modifying output and leaves original source untouched", () => {
  const directory = mkdtempSync(join(tmpdir(), "native-mime-generator-")),
    original = fileURLToPath(new URL("../node_modules/postal-mime/", import.meta.url)),
    manifest = require("../scripts/native-mime-sources.json"),
    pinnedFiles = Object.keys(manifest.files);
  const inputHashes = (root) =>
    Object.fromEntries(pinnedFiles.map((name) => [name, sha(readFileSync(join(root, name)))]));
  function outputSnapshot(root) {
    return Object.fromEntries(
      readdirSync(root)
        .sort()
        .map((name) => [name, readFileSync(join(root, name)).toString("base64")]),
    );
  }
  function copySource(name) {
    const sourceRoot = join(directory, name);
    for (const relative of pinnedFiles) {
      mkdirSync(dirname(join(sourceRoot, relative)), { recursive: true });
      copyFileSync(join(original, relative), join(sourceRoot, relative));
    }
    return sourceRoot;
  }
  try {
    assert.equal(pinnedFiles.filter((name) => name.endsWith(".js")).length, 12);
    const originalBefore = inputHashes(original),
      sourceRoot = copySource("valid-source"),
      sourceBefore = inputHashes(sourceRoot),
      generated = prepareNativeMime({ sourceRoot, destination: join(directory, "valid-output") });
    assert.ok(readFileSync(generated.entry).length > 0);
    assert.deepEqual(inputHashes(sourceRoot), sourceBefore);
    assert.deepEqual(inputHashes(original), originalBefore);
    for (const failure of ["source-byte", "package-version", "extra-module"]) {
      const changedSource = copySource(failure),
        destination = join(directory, failure + "-output");
      mkdirSync(destination);
      writeFileSync(join(destination, "sentinel.bin"), new Uint8Array([0, 255, 13, 10]));
      writeFileSync(join(destination, "postal-mime.js"), "existing output must survive refusal\n");
      const before = outputSnapshot(destination);
      let expected;
      if (failure === "source-byte") {
        const path = join(changedSource, "dist/esm/base64-decoder.js"),
          source = readFileSync(path);
        source[0] ^= 1;
        writeFileSync(path, source);
        expected = /source hash changed/;
      } else if (failure === "package-version") {
        const path = join(changedSource, "package.json"),
          info = JSON.parse(readFileSync(path, "utf8"));
        info.version = "0.0.0-unsupported-fixture";
        writeFileSync(path, JSON.stringify(info));
        expected = /dependency versions changed/;
      } else {
        writeFileSync(
          join(changedSource, "dist/esm/extra-module.js"),
          "export const extra = true;\n",
        );
        expected = /source module inventory changed/;
      }
      assert.throws(() => prepareNativeMime({ sourceRoot: changedSource, destination }), expected);
      assert.deepEqual(outputSnapshot(destination), before, failure);
      assert.deepEqual(inputHashes(original), originalBefore);
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("upstream shared chunk writer retains native exact-byte and preallocation limits", async () => {
  const generated = prepareNativeMime(),
    { default: ChunkWriter } = await import(
      pathToFileURL(join(generated.directory, "chunk-writer.js")).href
    );
  const framed = new Uint8Array([99, 0, 255, 128, 77]),
    writer = new ChunkWriter(3);
  writer.writeBytes(framed.subarray(1, 3));
  writer.writeByte(128);
  writer.append(new Uint8Array([13, 10]));
  const output = new Uint8Array(await writer.finalize());
  framed.fill(0);
  assert.deepEqual(output, new Uint8Array([0, 255, 128, 13, 10]));
  assert.equal((await new ChunkWriter().finalize()).byteLength, 0);
  const oversized = new ChunkWriter(),
    chunk = new Uint8Array(1024 * 1024);
  for (let index = 0; index < 33; index++) oversized.append(chunk);
  await assert.rejects(oversized.finalize(), /32 MiB limit/);
});
