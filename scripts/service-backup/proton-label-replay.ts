/** Isolated Node restart replay mechanics. Source-faithful parser mechanics;
 * NOT an independent grammar oracle. Complete documents are separately checked
 * by proton-json.ts. No app imports. */
/** Resumable labels.json syntax/field decoder. All emitted labels are provisional
 * until done: Version may follow Payload. The range port must supply exact bytes
 * from an already owned, verified file; this is not a replacement for that proof. */
import { z } from "zod";
import { createHash } from "node:crypto";
const archiveSha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
import { sourceFixtureMetadata as encodeArchiveMetadata } from "./source-fixture.ts";
import { decodeOfflineMappingTree as decodeArchiveMetadata } from "./import-mapping.ts";
import {
  OFFLINE_PROTON_JSON_LIMITS as SOURCE_JSON_LIMITS,
  type OfflineProtonSourceLabel as ProtonSourceLabel,
} from "./proton-json.ts";

export const PROTON_LABEL_STREAM_LIMITS = Object.freeze({
  fileBytes: 32 * 1024 * 1024,
  codeUnits: SOURCE_JSON_LIMITS.codeUnits,
  fieldCodeUnits: SOURCE_JSON_LIMITS.fieldCodeUnits,
  stepBytes: 128 * 1024,
  stepLabels: 8,
  stackOps: 256,
  readBytes: 64 * 1024,
  checkpointBytes: 1024 * 1024,
  stackPageFrames: 4096,
  stackPageBytes: 16 * 1024,
});
const ZERO = "0".repeat(64),
  hash = z.string().regex(/^[a-f0-9]{64}$/),
  natural = z
    .number()
    .int()
    .nonnegative()
    .safe()
    .refine((n) => !Object.is(n, -0)),
  units = natural.max(PROTON_LABEL_STREAM_LIMITS.codeUnits),
  offset = natural.max(PROTON_LABEL_STREAM_LIMITS.fileBytes),
  field = z.string().max(PROTON_LABEL_STREAM_LIMITS.fieldCodeUnits);
export const protonLabelStreamSource = z
  .object({
    id: z.string().min(1).max(64),
    size: offset,
    sha256: hash,
  })
  .strict();
export type ProtonLabelStreamSource = z.output<typeof protonLabelStreamSource>;
const stringToken = z
  .object({
    kind: z.literal("string"),
    purpose: z.enum(["key", "skip", "ID", "Name", "ParentID", "Path"]),
    text: field,
    rawUnits: units,
    escape: natural.max(2),
    unicode: natural.max(65535),
    digits: natural.max(4),
    collect: z.boolean(),
  })
  .strict();
const numberToken = z
  .object({
    kind: z.literal("number"),
    version: z.boolean(),
    phase: natural.max(7),
    negative: z.boolean(),
    integerDigits: units,
    leadingZeros: units,
    prefix: z
      .string()
      .regex(/^[0-9]*$/)
      .max(80),
    sticky: z.boolean(),
    exponentSign: z.union([z.literal(-1), z.literal(1)]),
    exponent: natural.max(SOURCE_JSON_LIMITS.codeUnits * 2),
  })
  .strict();
const literalToken = z
  .object({
    kind: z.literal("literal"),
    value: z.enum(["true", "false", "null"]),
    position: natural.max(4),
  })
  .strict();
const labelState = z
  .object({
    seen: natural.max(15),
    ID: field.nullable(),
    Name: field.nullable(),
    ParentID: field.nullable(),
    Path: field.nullable(),
  })
  .strict();
function latin(value: string) {
  for (let i = 0; i < value.length; i++) if (value.charCodeAt(i) > 255) return false;
  return true;
}
function frameValid(frame: number) {
  const kind = frame >> 3,
    phase = frame & 7;
  return kind <= 4 && phase <= (kind <= 2 ? 4 : 2);
}
const frames = z
  .string()
  .max(PROTON_LABEL_STREAM_LIMITS.stackPageFrames)
  .refine((value) => {
    for (let i = 0; i < value.length; i++) if (!frameValid(value.charCodeAt(i))) return false;
    return true;
  });
const checkpointSchema = z
  .object({
    format: z.literal("senlo-proton-label-stream-v1"),
    source: protonLabelStreamSource,
    readOffset: offset,
    position: offset,
    pending: z.string().max(PROTON_LABEL_STREAM_LIMITS.readBytes).refine(latin),
    codeUnits: units,
    rootSeen: natural.max(3),
    versionOne: z.boolean().nullable(),
    started: z.boolean(),
    rootDone: z.boolean(),
    done: z.boolean(),
    key: natural.max(6),
    label: labelState.nullable(),
    nextLabelOrdinal: units,
    labelsChainSha256: hash,
    rangeChainSha256: hash,
    utf8: z
      .object({
        remaining: natural.max(3),
        value: natural.max(0x10ffff),
        minimum: natural.max(65536),
      })
      .strict(),
    token: z.discriminatedUnion("kind", [stringToken, numberToken, literalToken]).nullable(),
    stack: z.object({ depth: units, headSha256: hash.nullable(), top: frames }).strict(),
  })
  .strict()
  .superRefine((value, context) => {
    if (
      value.readOffset > value.source.size ||
      value.position > value.readOffset ||
      value.readOffset - value.position !== value.pending.length ||
      value.stack.depth < value.stack.top.length ||
      (value.stack.headSha256 === null
        ? value.stack.depth !== value.stack.top.length
        : value.stack.depth === value.stack.top.length ||
          (value.stack.depth - value.stack.top.length) %
            PROTON_LABEL_STREAM_LIMITS.stackPageFrames !==
            0) ||
      (value.done &&
        (value.position !== value.source.size ||
          !value.rootDone ||
          value.stack.depth !== 0 ||
          value.token !== null ||
          value.label !== null ||
          value.rootSeen !== 3 ||
          value.versionOne !== true ||
          value.utf8.remaining !== 0))
    )
      context.addIssue({ code: "custom", message: "Proton label cursor is inconsistent." });
  });
export type ProtonLabelCheckpoint = z.output<typeof checkpointSchema>;
export interface ProtonLabelStreamPorts {
  readRange(start: number, end: number): Promise<Uint8Array>;
  /** Private immutable content-addressed scratch rows, scoped to this review.
   * Caller owns their lifecycle. False means an existing exact node, not overwrite. */
  spool: {
    insert(key: string, bytes: Uint8Array): Promise<boolean>;
    get(key: string): Promise<Uint8Array | null>;
  };
}
export class ProtonLabelStreamError extends Error {
  constructor(readonly code: "invalid" | "changed" | "storage") {
    super(
      code === "changed"
        ? "The verified Proton label source changed."
        : code === "storage"
          ? "Proton label parser storage is unavailable or inconsistent."
          : "Proton label JSON is malformed, ambiguous or exceeds its supported structure.",
    );
    this.name = "ProtonLabelStreamError";
  }
}
function invalid(): never {
  throw new ProtonLabelStreamError("invalid");
}
function current(signal?: AbortSignal) {
  if (signal?.aborted)
    throw Object.assign(new Error("Proton label inspection stopped."), { name: "AbortError" });
}
export function encodeProtonLabelCheckpoint(checkpoint: ProtonLabelCheckpoint) {
  return encodeArchiveMetadata(
    checkpointSchema.parse(checkpoint),
    PROTON_LABEL_STREAM_LIMITS.checkpointBytes,
  );
}
export function decodeProtonLabelCheckpoint(bytes: Uint8Array): ProtonLabelCheckpoint {
  return checkpointSchema.parse(
    decodeArchiveMetadata(bytes, PROTON_LABEL_STREAM_LIMITS.checkpointBytes),
  );
}
export function beginProtonLabelStream(source: ProtonLabelStreamSource): ProtonLabelCheckpoint {
  return checkpointSchema.parse({
    format: "senlo-proton-label-stream-v1",
    source: protonLabelStreamSource.parse(source),
    readOffset: 0,
    position: 0,
    pending: "",
    codeUnits: 0,
    rootSeen: 0,
    versionOne: null,
    started: false,
    rootDone: false,
    done: false,
    key: 0,
    label: null,
    nextLabelOrdinal: 0,
    labelsChainSha256: ZERO,
    rangeChainSha256: ZERO,
    utf8: { remaining: 0, value: 0, minimum: 0 },
    token: null,
    stack: { depth: 0, headSha256: null, top: "" },
  });
}
const stackNodeSchema = z
  .object({
    format: z.literal("senlo-proton-label-stack-v1"),
    previousSha256: hash.nullable(),
    depth: units.positive(),
    frames: frames.refine((value) => value.length === PROTON_LABEL_STREAM_LIMITS.stackPageFrames),
  })
  .strict();
function packed(bytes: Uint8Array) {
  const parts: string[] = [];
  for (let start = 0; start < bytes.length; start += 4096)
    parts.push(String.fromCharCode(...bytes.subarray(start, start + 4096)));
  return parts.join("");
}
const ROOT = 0,
  LABEL = 1,
  OBJECT = 2,
  PAYLOAD = 3,
  ARRAY = 4;
const names = ["", "Version", "Payload", "ID", "Name", "ParentID", "Path"] as const;
type StringToken = z.output<typeof stringToken>;
type NumberToken = z.output<typeof numberToken>;

export async function stepProtonLabelStream(
  identity: ProtonLabelStreamSource,
  saved: ProtonLabelCheckpoint,
  ports: ProtonLabelStreamPorts,
  options: {
    maxBytes?: number;
    maxLabels?: number;
    maxStackOps?: number;
    signal?: AbortSignal;
  } = {},
): Promise<{
  checkpoint: ProtonLabelCheckpoint;
  labels: { ordinal: number; label: ProtonSourceLabel }[];
  done: boolean;
  consumedBytes: number;
  readBytes: number;
  stackOps: number;
}> {
  const source = protonLabelStreamSource.parse(identity),
    state = decodeProtonLabelCheckpoint(encodeProtonLabelCheckpoint(saved)),
    maxBytes = options.maxBytes ?? PROTON_LABEL_STREAM_LIMITS.stepBytes,
    maxLabels = options.maxLabels ?? PROTON_LABEL_STREAM_LIMITS.stepLabels,
    maxStackOps = options.maxStackOps ?? PROTON_LABEL_STREAM_LIMITS.stackOps,
    signal = options.signal,
    readRange = ports.readRange.bind(ports),
    spoolInsert = ports.spool.insert.bind(ports.spool),
    spoolGet = ports.spool.get.bind(ports.spool);
  if (
    !Number.isSafeInteger(maxBytes) ||
    maxBytes < 1 ||
    maxBytes > PROTON_LABEL_STREAM_LIMITS.stepBytes ||
    !Number.isSafeInteger(maxLabels) ||
    maxLabels < 1 ||
    maxLabels > PROTON_LABEL_STREAM_LIMITS.stepLabels ||
    !Number.isSafeInteger(maxStackOps) ||
    maxStackOps < 1 ||
    maxStackOps > PROTON_LABEL_STREAM_LIMITS.stackOps
  )
    invalid();
  if (
    source.id !== state.source.id ||
    source.size !== state.source.size ||
    source.sha256 !== state.source.sha256
  )
    throw new ProtonLabelStreamError("changed");
  current(signal);
  const labels: { ordinal: number; label: ProtonSourceLabel }[] = [],
    initialPosition = state.position,
    initialRead = state.readOffset;
  let stackOps = 0,
    top = Array.from(state.stack.top, (char) => char.charCodeAt(0)),
    pending = state.pending,
    pendingAt = 0;
  async function loadTop() {
    if (top.length || !state.stack.headSha256) return;
    const digest = state.stack.headSha256;
    stackOps++;
    const bytes = await spoolGet("proton-label-stack/" + digest);
    current(signal);
    if (
      !(bytes instanceof Uint8Array) ||
      bytes.length > PROTON_LABEL_STREAM_LIMITS.stackPageBytes ||
      archiveSha256(bytes) !== digest
    )
      throw new ProtonLabelStreamError("storage");
    const node = stackNodeSchema.parse(
      decodeArchiveMetadata(bytes, PROTON_LABEL_STREAM_LIMITS.stackPageBytes),
    );
    if (
      node.depth !== state.stack.depth ||
      (node.previousSha256 === null) !== (node.depth === node.frames.length)
    )
      throw new ProtonLabelStreamError("storage");
    top = Array.from(node.frames, (char) => char.charCodeAt(0));
    state.stack.headSha256 = node.previousSha256;
  }
  async function push(kind: number) {
    if (top.length === PROTON_LABEL_STREAM_LIMITS.stackPageFrames) {
      const bytes = encodeArchiveMetadata(
          {
            format: "senlo-proton-label-stack-v1",
            previousSha256: state.stack.headSha256,
            depth: state.stack.depth,
            frames: String.fromCharCode(...top),
          },
          PROTON_LABEL_STREAM_LIMITS.stackPageBytes,
        ),
        digest = archiveSha256(bytes),
        key = "proton-label-stack/" + digest;
      stackOps++;
      await spoolInsert(key, bytes.slice());
      current(signal);
      stackOps++;
      const retained = await spoolGet(key);
      current(signal);
      if (
        !(retained instanceof Uint8Array) ||
        retained.length !== bytes.length ||
        !retained.every((byte, i) => byte === bytes[i])
      )
        throw new ProtonLabelStreamError("storage");
      state.stack.headSha256 = digest;
      top = [];
    }
    if (state.stack.depth >= PROTON_LABEL_STREAM_LIMITS.codeUnits) invalid();
    top.push(kind << 3);
    state.stack.depth++;
  }
  function setPhase(phase: number) {
    top[top.length - 1] = (top[top.length - 1]! & ~7) | phase;
  }
  function emitLabel() {
    const saved = state.label;
    if (!saved?.ID || saved.Name === null) invalid();
    const label: ProtonSourceLabel = {
      ID: saved.ID,
      Name: saved.Name,
      ...(saved.ParentID === null ? {} : { ParentID: saved.ParentID }),
      ...(saved.Path === null ? {} : { Path: saved.Path }),
    };
    const ordinal = state.nextLabelOrdinal++;
    state.labelsChainSha256 = archiveSha256(
      encodeArchiveMetadata(
        {
          format: "senlo-proton-label-output-v1",
          previousSha256: state.labelsChainSha256,
          ordinal,
          label,
        },
        PROTON_LABEL_STREAM_LIMITS.checkpointBytes,
      ),
    );
    labels.push({ ordinal, label });
    state.label = null;
  }
  function pop(kind: number) {
    top.pop();
    state.stack.depth--;
    if (kind === ROOT) state.rootDone = true;
    else if (kind === LABEL) emitLabel();
  }
  function beginString(purpose: StringToken["purpose"]) {
    state.token = {
      kind: "string",
      purpose,
      text: "",
      rawUnits: 1,
      escape: 0,
      unicode: 0,
      digits: 0,
      collect: purpose !== "skip",
    };
  }
  function appendString(token: StringToken, char: string) {
    if (!token.collect) return;
    token.text += char;
    if (token.purpose === "key") {
      if (token.rawUnits > 1024) {
        token.collect = false;
        token.text = "";
      }
    } else if (token.text.length > SOURCE_JSON_LIMITS.fieldCodeUnits) invalid();
  }
  function consumeString(token: StringToken, char: string) {
    token.rawUnits += char.length;
    if (token.escape === 2) {
      if (!/^[0-9a-f]$/i.test(char)) invalid();
      token.unicode = token.unicode * 16 + parseInt(char, 16);
      if (++token.digits === 4) {
        appendString(token, String.fromCharCode(token.unicode));
        token.escape = 0;
      }
      return;
    }
    if (token.escape === 1) {
      if (char === "u") {
        token.escape = 2;
        token.digits = 0;
        token.unicode = 0;
        return;
      }
      const escaped = {
        '"': '"',
        "\\": "\\",
        "/": "/",
        b: "\b",
        f: "\f",
        n: "\n",
        r: "\r",
        t: "\t",
      }[char];
      if (escaped === undefined) invalid();
      appendString(token, escaped);
      token.escape = 0;
      return;
    }
    if (char === '"') {
      if (token.purpose === "key") {
        const kind = top[top.length - 1]! >> 3,
          key = token.collect && token.rawUnits <= 1024 ? token.text : "";
        state.key =
          kind === ROOT
            ? key === "Version"
              ? 1
              : key === "Payload"
                ? 2
                : 0
            : kind === LABEL
              ? key === "ID"
                ? 3
                : key === "Name"
                  ? 4
                  : key === "ParentID"
                    ? 5
                    : key === "Path"
                      ? 6
                      : 0
              : 0;
        setPhase(2);
      } else if (token.purpose !== "skip") {
        if (!state.label || token.rawUnits > SOURCE_JSON_LIMITS.fieldCodeUnits * 6 + 2) invalid();
        state.label[token.purpose] = token.text;
      }
      state.token = null;
      return;
    }
    if (char.charCodeAt(0) < 32) invalid();
    if (char === "\\") token.escape = 1;
    else appendString(token, char);
  }
  function mantissa(token: NumberToken, digit: string, integer: boolean) {
    if (integer) token.integerDigits++;
    if (!token.prefix && digit === "0") token.leadingZeros++;
    else if (token.prefix.length < 80) token.prefix += digit;
    else if (digit !== "0") token.sticky = true;
  }
  function exponent(token: NumberToken, digit: string) {
    token.exponent = Math.min(
      SOURCE_JSON_LIMITS.codeUnits * 2,
      token.exponent * 10 + Number(digit),
    );
  }
  function consumeNumber(token: NumberToken, char: string) {
    const digit = /^[0-9]$/.test(char);
    if (token.phase === 0) {
      if (!digit) invalid();
      mantissa(token, char, true);
      token.phase = char === "0" ? 1 : 2;
      return true;
    }
    if (token.phase === 1 || token.phase === 2) {
      if (token.phase === 2 && digit) {
        mantissa(token, char, true);
        return true;
      }
      if (char === ".") {
        token.phase = 3;
        return true;
      }
      if (char === "e" || char === "E") {
        token.phase = 5;
        return true;
      }
      return false;
    }
    if (token.phase === 3 || token.phase === 4) {
      if (digit) {
        mantissa(token, char, false);
        token.phase = 4;
        return true;
      }
      if (token.phase === 3) invalid();
      if (char === "e" || char === "E") {
        token.phase = 5;
        return true;
      }
      return false;
    }
    if (token.phase === 5 && (char === "+" || char === "-")) {
      token.exponentSign = char === "-" ? -1 : 1;
      token.phase = 6;
      return true;
    }
    if (token.phase === 5 || token.phase === 6) {
      if (!digit) invalid();
      exponent(token, char);
      token.phase = 7;
      return true;
    }
    if (digit) {
      exponent(token, char);
      return true;
    }
    return false;
  }
  function finishNumber(token: NumberToken) {
    if (![1, 2, 4, 7].includes(token.phase)) invalid();
    if (token.version) {
      // Both rounding midpoints adjacent to IEEE754 1 have finite decimal
      // expansions shorter than80 significant digits. Prefix+sticky therefore
      // preserves Number(fullSpan)===1, including very long balanced exponents.
      const order =
          token.integerDigits - token.leadingZeros - 1 + token.exponentSign * token.exponent,
        tail = token.prefix.slice(1) + (token.sticky ? "1" : "");
      state.versionOne =
        !token.negative &&
        token.prefix.length > 0 &&
        (order === -1 || order === 0) &&
        Number(token.prefix[0] + (tail ? "." + tail : "") + "e" + order) === 1;
    }
    state.token = null;
  }
  function beginNumber(char: string, version: boolean) {
    const token: NumberToken = {
      kind: "number",
      version,
      phase: 0,
      negative: char === "-",
      integerDigits: 0,
      leadingZeros: 0,
      prefix: "",
      sticky: false,
      exponentSign: 1,
      exponent: 0,
    };
    state.token = token;
    if (char !== "-") consumeNumber(token, char);
  }
  async function value(char: string, parentKind: number) {
    const selected = state.key;
    state.key = 0;
    setPhase(parentKind <= OBJECT ? 4 : 2);
    if (parentKind === ROOT && (selected === 1 || selected === 2)) {
      const bit = selected === 1 ? 1 : 2;
      if (state.rootSeen & bit) invalid();
      state.rootSeen |= bit;
      if (selected === 2) {
        if (char !== "[") invalid();
        await push(PAYLOAD);
        return;
      }
      if (!/^[0-9-]$/.test(char)) invalid();
      beginNumber(char, true);
      return;
    }
    if (parentKind === LABEL && selected >= 3) {
      if (!state.label || char !== '"') invalid();
      const bit = 1 << (selected - 3);
      if (state.label.seen & bit) invalid();
      state.label.seen |= bit;
      beginString(names[selected] as StringToken["purpose"]);
      return;
    }
    if (parentKind === PAYLOAD) {
      if (char !== "{") invalid();
      state.label = { seen: 0, ID: null, Name: null, ParentID: null, Path: null };
      await push(LABEL);
      return;
    }
    if (char === "{") await push(OBJECT);
    else if (char === "[") await push(ARRAY);
    else if (char === '"') beginString("skip");
    else if (char === "t" || char === "f" || char === "n")
      state.token = {
        kind: "literal",
        value: char === "t" ? "true" : char === "f" ? "false" : "null",
        position: 1,
      };
    else if (/^[0-9-]$/.test(char)) beginNumber(char, false);
    else invalid();
  }
  async function character(char: string) {
    for (;;) {
      if (state.token?.kind === "string") {
        consumeString(state.token, char);
        return;
      }
      if (state.token?.kind === "literal") {
        const token = state.token;
        if (char !== token.value[token.position++]) invalid();
        if (token.position === token.value.length) state.token = null;
        return;
      }
      if (state.token?.kind === "number") {
        if (consumeNumber(state.token, char)) return;
        finishNumber(state.token);
        continue;
      }
      if (char === " " || char === "\t" || char === "\r" || char === "\n") return;
      if (!state.started) {
        if (char !== "{") invalid();
        state.started = true;
        await push(ROOT);
        return;
      }
      if (state.rootDone || state.stack.depth === 0) invalid();
      await loadTop();
      const frame = top[top.length - 1]!,
        kind = frame >> 3,
        phase = frame & 7;
      if (kind <= OBJECT) {
        if (phase === 0 || phase === 1) {
          if (phase === 0 && char === "}") {
            pop(kind);
            return;
          }
          if (char !== '"') invalid();
          beginString("key");
          return;
        }
        if (phase === 2) {
          if (char !== ":") invalid();
          setPhase(3);
          return;
        }
        if (phase === 3) {
          await value(char, kind);
          return;
        }
        if (char === "}") {
          pop(kind);
          return;
        }
        if (char !== ",") invalid();
        setPhase(1);
        return;
      }
      if (phase === 0 || phase === 1) {
        if (phase === 0 && char === "]") {
          pop(kind);
          return;
        }
        await value(char, kind);
        return;
      }
      if (char === "]") {
        pop(kind);
        return;
      }
      if (char !== ",") invalid();
      setPhase(1);
      return;
    }
  }
  function utf8(byte: number): string | null {
    const pending = state.utf8;
    if (pending.remaining) {
      if (byte < 0x80 || byte > 0xbf) invalid();
      pending.value = pending.value * 64 + (byte & 63);
      if (--pending.remaining) return null;
      const point = pending.value;
      if (point < pending.minimum || point > 0x10ffff || (point >= 0xd800 && point <= 0xdfff))
        invalid();
      pending.value = 0;
      pending.minimum = 0;
      return String.fromCodePoint(point);
    }
    if (byte < 0x80) return String.fromCharCode(byte);
    if (byte >= 0xc2 && byte <= 0xdf) {
      pending.remaining = 1;
      pending.value = byte & 31;
      pending.minimum = 128;
    } else if (byte >= 0xe0 && byte <= 0xef) {
      pending.remaining = 2;
      pending.value = byte & 15;
      pending.minimum = 2048;
    } else if (byte >= 0xf0 && byte <= 0xf4) {
      pending.remaining = 3;
      pending.value = byte & 7;
      pending.minimum = 65536;
    } else invalid();
    return null;
  }
  // Yield only between complete characters. One character may need a stack
  // load plus spill/readback, so the operation budget may overshoot by at most2.
  while (
    !state.done &&
    state.position - initialPosition < maxBytes &&
    labels.length < maxLabels &&
    stackOps < maxStackOps
  ) {
    current(signal);
    if (pendingAt === pending.length) {
      if (state.readOffset === source.size) break;
      const start = state.readOffset,
        end = Math.min(
          source.size,
          start + PROTON_LABEL_STREAM_LIMITS.readBytes,
          start + maxBytes - (state.position - initialPosition),
        ),
        bytes = await readRange(start, end);
      current(signal);
      if (!(bytes instanceof Uint8Array) || bytes.length !== end - start)
        throw new ProtonLabelStreamError("changed");
      pending = packed(bytes);
      pendingAt = 0;
      state.readOffset = end;
      state.rangeChainSha256 = archiveSha256(
        encodeArchiveMetadata(
          {
            format: "senlo-proton-label-range-v1",
            previousSha256: state.rangeChainSha256,
            source,
            start,
            end,
            sha256: archiveSha256(bytes),
          },
          4096,
        ),
      );
    }
    const char = utf8(pending.charCodeAt(pendingAt++));
    state.position++;
    if (char !== null) {
      const first = state.codeUnits === 0;
      state.codeUnits += char.length;
      if (state.codeUnits > SOURCE_JSON_LIMITS.codeUnits) invalid();
      if (!(first && char === "\ufeff")) await character(char);
    }
  }
  if (state.position === source.size) {
    if (state.utf8.remaining) invalid();
    if (state.token?.kind === "number") finishNumber(state.token);
    if (
      !state.rootDone ||
      state.stack.depth ||
      state.token ||
      state.label ||
      state.rootSeen !== 3 ||
      state.versionOne !== true
    )
      invalid();
    state.done = true;
  }
  state.pending = pending.slice(pendingAt);
  state.stack.top = String.fromCharCode(...top);
  current(signal);
  const checkpoint = decodeProtonLabelCheckpoint(encodeProtonLabelCheckpoint(state));
  encodeArchiveMetadata({ labels }, PROTON_LABEL_STREAM_LIMITS.checkpointBytes);
  return {
    checkpoint,
    labels,
    done: checkpoint.done,
    consumedBytes: state.position - initialPosition,
    readBytes: state.readOffset - initialRead,
    stackOps,
  };
}
