/** Isolated Node restart replay mechanics. Source-faithful parser mechanics;
 * NOT an independent grammar oracle. Complete documents are separately checked
 * by proton-json.ts. No app imports. */
/** Resumable per-item Proton metadata syntax/field decoder. All emitted IDs and
 * scalar state are provisional until the complete document validates.
 * The range port must supply exact bytes
 * from an already owned, verified file; this is not a replacement for that proof. */
import { z } from "zod";
import { createHash } from "node:crypto";
const archiveSha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
import { sourceFixtureMetadata as encodeArchiveMetadata } from "./source-fixture.ts";
import { decodeOfflineMappingTree as decodeArchiveMetadata } from "./import-mapping.ts";
import {
  OFFLINE_PROTON_JSON_LIMITS as SOURCE_JSON_LIMITS,
  type OfflineProtonSourceFields as ProtonSourceFields,
} from "./proton-json.ts";

export const PROTON_METADATA_STREAM_LIMITS = Object.freeze({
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
  units = natural.max(PROTON_METADATA_STREAM_LIMITS.codeUnits),
  offset = natural.max(PROTON_METADATA_STREAM_LIMITS.fileBytes),
  field = z.string().max(PROTON_METADATA_STREAM_LIMITS.fieldCodeUnits);
export const protonMetadataStreamSource = z
  .object({
    id: z.string().min(1).max(64),
    size: offset,
    sha256: hash,
  })
  .strict();
export type ProtonMetadataStreamSource = z.output<typeof protonMetadataStreamSource>;
const stringToken = z
  .object({
    kind: z.literal("string"),
    purpose: z.enum(["key", "skip", "ID", "LabelID"]),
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
    target: z.enum(["version", "WriterType", "Time", "Unread"]).nullable(),
    phase: natural.max(7),
    negative: z.boolean(),
    integerDigits: units,
    leadingZeros: units,
    prefix: z
      .string()
      .regex(/^[0-9]*$/)
      .max(1100),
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
const bits = z.string().regex(/^[a-f0-9]{16}$/);
const payloadState = z
  .object({
    seen: natural.max(31),
    ID: field.nullable(),
    WriterType: bits.nullable(),
    Time: bits.nullable(),
    Unread: bits.nullable(),
    labelCount: units,
    labelsOverflow: z.boolean(),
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
  .max(PROTON_METADATA_STREAM_LIMITS.stackPageFrames)
  .refine((value) => {
    for (let i = 0; i < value.length; i++) if (!frameValid(value.charCodeAt(i))) return false;
    return true;
  });
const checkpointSchema = z
  .object({
    format: z.literal("senlo-proton-metadata-stream-v1"),
    source: protonMetadataStreamSource,
    readOffset: offset,
    position: offset,
    pending: z.string().max(PROTON_METADATA_STREAM_LIMITS.readBytes).refine(latin),
    codeUnits: units,
    rootSeen: natural.max(3),
    version: bits.nullable(),
    started: z.boolean(),
    rootDone: z.boolean(),
    done: z.boolean(),
    key: natural.max(7),
    payload: payloadState.nullable(),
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
            PROTON_METADATA_STREAM_LIMITS.stackPageFrames !==
            0) ||
      (value.done &&
        (value.position !== value.source.size ||
          !value.rootDone ||
          value.stack.depth !== 0 ||
          value.token !== null ||
          value.utf8.remaining !== 0))
    )
      context.addIssue({ code: "custom", message: "Proton metadata cursor is inconsistent." });
  });
/** Trusted private resume state, not a client-supplied source proof. */
export type ProtonMetadataCheckpoint = z.output<typeof checkpointSchema>;
export interface ProtonMetadataStreamPorts {
  readRange(start: number, end: number): Promise<Uint8Array>;
  /** Private immutable content-addressed scratch rows, scoped to this review.
   * Caller owns their lifecycle. False means an existing exact node, not overwrite. */
  spool: {
    insert(key: string, bytes: Uint8Array): Promise<boolean>;
    get(key: string): Promise<Uint8Array | null>;
  };
}
export class ProtonMetadataStreamError extends Error {
  constructor(readonly code: "invalid" | "changed" | "storage") {
    super(
      code === "changed"
        ? "The verified Proton metadata source changed."
        : code === "storage"
          ? "Proton metadata parser storage is unavailable or inconsistent."
          : "Proton metadata JSON is malformed, ambiguous or exceeds its supported structure.",
    );
    this.name = "ProtonMetadataStreamError";
  }
}
function invalid(): never {
  throw new ProtonMetadataStreamError("invalid");
}
function current(signal?: AbortSignal) {
  if (signal?.aborted)
    throw Object.assign(new Error("Proton metadata inspection stopped."), { name: "AbortError" });
}
export function encodeProtonMetadataCheckpoint(checkpoint: ProtonMetadataCheckpoint) {
  return encodeArchiveMetadata(
    checkpointSchema.parse(checkpoint),
    PROTON_METADATA_STREAM_LIMITS.checkpointBytes,
  );
}
export function decodeProtonMetadataCheckpoint(bytes: Uint8Array): ProtonMetadataCheckpoint {
  return checkpointSchema.parse(
    decodeArchiveMetadata(bytes, PROTON_METADATA_STREAM_LIMITS.checkpointBytes),
  );
}
export function beginProtonMetadataStream(
  source: ProtonMetadataStreamSource,
): ProtonMetadataCheckpoint {
  return checkpointSchema.parse({
    format: "senlo-proton-metadata-stream-v1",
    source: protonMetadataStreamSource.parse(source),
    readOffset: 0,
    position: 0,
    pending: "",
    codeUnits: 0,
    rootSeen: 0,
    version: null,
    started: false,
    rootDone: false,
    done: false,
    key: 0,
    payload: null,
    labelsChainSha256: ZERO,
    rangeChainSha256: ZERO,
    utf8: { remaining: 0, value: 0, minimum: 0 },
    token: null,
    stack: { depth: 0, headSha256: null, top: "" },
  });
}
const stackNodeSchema = z
  .object({
    format: z.literal("senlo-proton-metadata-stack-v1"),
    previousSha256: hash.nullable(),
    depth: units.positive(),
    frames: frames.refine(
      (value) => value.length === PROTON_METADATA_STREAM_LIMITS.stackPageFrames,
    ),
  })
  .strict();
function packed(bytes: Uint8Array) {
  const parts: string[] = [];
  for (let start = 0; start < bytes.length; start += 4096)
    parts.push(String.fromCharCode(...bytes.subarray(start, start + 4096)));
  return parts.join("");
}
const ROOT = 0,
  PAYLOAD = 1,
  OBJECT = 2,
  LABELIDS = 3,
  ARRAY = 4;
const names = ["", "Version", "Payload", "ID", "WriterType", "Time", "Unread", "LabelIDs"] as const;
type StringToken = z.output<typeof stringToken>;
type NumberToken = z.output<typeof numberToken>;

function numberBits(value: number) {
  const bytes = new Uint8Array(8);
  new DataView(bytes.buffer).setFloat64(0, value, false);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}
function bitsNumber(value: string) {
  const bytes = Uint8Array.from(value.match(/../g)!, (byte) => parseInt(byte, 16));
  return new DataView(bytes.buffer).getFloat64(0, false);
}
export interface ProtonMetadataSummary {
  version?: number;
  /** Raw LabelIDs arrive separately; a missing array differs from an empty one
   * through presence.LabelIDs. Scalar values may be -0 or nonfinite, just as
   * Number(source span) in the existing decoder. */
  payload?: Omit<ProtonSourceFields, "LabelIDs">;
  presence: {
    version: boolean;
    payload: boolean;
    ID: boolean;
    WriterType: boolean;
    Time: boolean;
    Unread: boolean;
    LabelIDs: boolean;
  };
}
function summary(checkpoint: ProtonMetadataCheckpoint): ProtonMetadataSummary {
  const payload = checkpoint.payload;
  return {
    ...(checkpoint.version === null ? {} : { version: bitsNumber(checkpoint.version) }),
    ...(payload === null
      ? {}
      : {
          payload: {
            ...(payload.ID === null ? {} : { ID: payload.ID }),
            ...(payload.WriterType === null ? {} : { WriterType: bitsNumber(payload.WriterType) }),
            ...(payload.Time === null ? {} : { Time: bitsNumber(payload.Time) }),
            ...(payload.Unread === null ? {} : { Unread: bitsNumber(payload.Unread) }),
            labelCount: payload.labelCount,
            labelsOverflow: payload.labelsOverflow,
          },
        }),
    presence: {
      version: !!(checkpoint.rootSeen & 1),
      payload: !!(checkpoint.rootSeen & 2),
      ID: !!(payload && payload.seen & 1),
      WriterType: !!(payload && payload.seen & 2),
      Time: !!(payload && payload.seen & 4),
      Unread: !!(payload && payload.seen & 8),
      LabelIDs: !!(payload && payload.seen & 16),
    },
  };
}

export async function stepProtonMetadataStream(
  identity: ProtonMetadataStreamSource,
  saved: ProtonMetadataCheckpoint,
  ports: ProtonMetadataStreamPorts,
  options: {
    maxBytes?: number;
    maxLabels?: number;
    maxStackOps?: number;
    signal?: AbortSignal;
  } = {},
): Promise<{
  checkpoint: ProtonMetadataCheckpoint;
  labelIds: { ordinal: number; id: string }[];
  summary: ProtonMetadataSummary | null;
  done: boolean;
  consumedBytes: number;
  readBytes: number;
  stackOps: number;
}> {
  const source = protonMetadataStreamSource.parse(identity),
    state = decodeProtonMetadataCheckpoint(encodeProtonMetadataCheckpoint(saved)),
    maxBytes = options.maxBytes ?? PROTON_METADATA_STREAM_LIMITS.stepBytes,
    maxLabels = options.maxLabels ?? PROTON_METADATA_STREAM_LIMITS.stepLabels,
    maxStackOps = options.maxStackOps ?? PROTON_METADATA_STREAM_LIMITS.stackOps,
    signal = options.signal,
    readRange = ports.readRange.bind(ports),
    spoolInsert = ports.spool.insert.bind(ports.spool),
    spoolGet = ports.spool.get.bind(ports.spool);
  if (
    !Number.isSafeInteger(maxBytes) ||
    maxBytes < 1 ||
    maxBytes > PROTON_METADATA_STREAM_LIMITS.stepBytes ||
    !Number.isSafeInteger(maxLabels) ||
    maxLabels < 1 ||
    maxLabels > PROTON_METADATA_STREAM_LIMITS.stepLabels ||
    !Number.isSafeInteger(maxStackOps) ||
    maxStackOps < 1 ||
    maxStackOps > PROTON_METADATA_STREAM_LIMITS.stackOps
  )
    invalid();
  if (
    source.id !== state.source.id ||
    source.size !== state.source.size ||
    source.sha256 !== state.source.sha256
  )
    throw new ProtonMetadataStreamError("changed");
  current(signal);
  const labelIds: { ordinal: number; id: string }[] = [],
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
    const bytes = await spoolGet("proton-metadata-stack/" + digest);
    current(signal);
    if (
      !(bytes instanceof Uint8Array) ||
      bytes.length > PROTON_METADATA_STREAM_LIMITS.stackPageBytes ||
      archiveSha256(bytes) !== digest
    )
      throw new ProtonMetadataStreamError("storage");
    const node = stackNodeSchema.parse(
      decodeArchiveMetadata(bytes, PROTON_METADATA_STREAM_LIMITS.stackPageBytes),
    );
    if (
      node.depth !== state.stack.depth ||
      (node.previousSha256 === null) !== (node.depth === node.frames.length)
    )
      throw new ProtonMetadataStreamError("storage");
    top = Array.from(node.frames, (char) => char.charCodeAt(0));
    state.stack.headSha256 = node.previousSha256;
  }
  async function push(kind: number) {
    if (top.length === PROTON_METADATA_STREAM_LIMITS.stackPageFrames) {
      const bytes = encodeArchiveMetadata(
          {
            format: "senlo-proton-metadata-stack-v1",
            previousSha256: state.stack.headSha256,
            depth: state.stack.depth,
            frames: String.fromCharCode(...top),
          },
          PROTON_METADATA_STREAM_LIMITS.stackPageBytes,
        ),
        digest = archiveSha256(bytes),
        key = "proton-metadata-stack/" + digest;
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
        throw new ProtonMetadataStreamError("storage");
      state.stack.headSha256 = digest;
      top = [];
    }
    if (state.stack.depth >= PROTON_METADATA_STREAM_LIMITS.codeUnits) invalid();
    top.push(kind << 3);
    state.stack.depth++;
  }
  function setPhase(phase: number) {
    top[top.length - 1] = (top[top.length - 1]! & ~7) | phase;
  }
  function emitLabelId(id: string) {
    const payload = state.payload;
    if (!payload) invalid();
    const ordinal = payload.labelCount++;
    if (ordinal >= SOURCE_JSON_LIMITS.labels) {
      payload.labelsOverflow = true;
      return;
    }
    state.labelsChainSha256 = archiveSha256(
      encodeArchiveMetadata(
        {
          format: "senlo-proton-metadata-output-v1",
          previousSha256: state.labelsChainSha256,
          ordinal,
          id,
        },
        PROTON_METADATA_STREAM_LIMITS.checkpointBytes,
      ),
    );
    labelIds.push({ ordinal, id });
  }
  function pop(kind: number) {
    top.pop();
    state.stack.depth--;
    if (kind === ROOT) state.rootDone = true;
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
            : kind === PAYLOAD
              ? key === "ID"
                ? 3
                : key === "WriterType"
                  ? 4
                  : key === "Time"
                    ? 5
                    : key === "Unread"
                      ? 6
                      : key === "LabelIDs"
                        ? 7
                        : 0
              : 0;
        setPhase(2);
      } else if (token.purpose !== "skip") {
        if (!state.payload || token.rawUnits > SOURCE_JSON_LIMITS.fieldCodeUnits * 6 + 2) invalid();
        if (token.purpose === "ID") state.payload.ID = token.text;
        else emitLabelId(token.text);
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
    else if (token.prefix.length < 1100) token.prefix += digit;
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
    if (token.target !== null) {
      // Every binary64 rounding midpoint is a dyadic rational whose terminating
      // decimal has fewer than1100 significant digits. Prefix+sticky preserves
      // which side of every midpoint the source occupies, including subnormals.
      const order =
        token.integerDigits - token.leadingZeros - 1 + token.exponentSign * token.exponent;
      const tail = token.prefix.slice(1) + (token.sticky ? "1" : "");
      const value = token.prefix.length
        ? Number(
            (token.negative ? "-" : "") + token.prefix[0] + (tail ? "." + tail : "") + "e" + order,
          )
        : token.negative
          ? -0
          : 0;
      if (token.target === "version") state.version = numberBits(value);
      else {
        if (!state.payload) invalid();
        state.payload[token.target] = numberBits(value);
      }
    }
    state.token = null;
  }
  function beginNumber(char: string, target: NumberToken["target"]) {
    const token: NumberToken = {
      kind: "number",
      target,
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
        if (char !== "{") invalid();
        state.payload = {
          seen: 0,
          ID: null,
          WriterType: null,
          Time: null,
          Unread: null,
          labelCount: 0,
          labelsOverflow: false,
        };
        await push(PAYLOAD);
        return;
      }
      if (!/^[0-9-]$/.test(char)) invalid();
      beginNumber(char, "version");
      return;
    }
    if (parentKind === PAYLOAD && selected >= 3) {
      if (!state.payload) invalid();
      const bit = 1 << (selected - 3);
      if (state.payload.seen & bit) invalid();
      state.payload.seen |= bit;
      if (selected === 3) {
        if (char !== '"') invalid();
        beginString("ID");
      } else if (selected === 7) {
        if (char !== "[") invalid();
        await push(LABELIDS);
      } else {
        if (!/^[0-9-]$/.test(char)) invalid();
        beginNumber(char, names[selected] as NumberToken["target"]);
      }
      return;
    }
    if (parentKind === LABELIDS) {
      if (char !== '"') invalid();
      beginString("LabelID");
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
    else if (/^[0-9-]$/.test(char)) beginNumber(char, null);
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
  while (
    !state.done &&
    state.position - initialPosition < maxBytes &&
    labelIds.length < maxLabels &&
    stackOps < maxStackOps
  ) {
    current(signal);
    if (pendingAt === pending.length) {
      if (state.readOffset === source.size) break;
      const start = state.readOffset,
        end = Math.min(
          source.size,
          start + PROTON_METADATA_STREAM_LIMITS.readBytes,
          start + maxBytes - (state.position - initialPosition),
        ),
        bytes = await readRange(start, end);
      current(signal);
      if (!(bytes instanceof Uint8Array) || bytes.length !== end - start)
        throw new ProtonMetadataStreamError("changed");
      pending = packed(bytes);
      pendingAt = 0;
      state.readOffset = end;
      state.rangeChainSha256 = archiveSha256(
        encodeArchiveMetadata(
          {
            format: "senlo-proton-metadata-range-v1",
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
    if (!state.rootDone || state.stack.depth || state.token) invalid();
    state.done = true;
  }
  state.pending = pending.slice(pendingAt);
  state.stack.top = String.fromCharCode(...top);
  current(signal);
  const checkpoint = decodeProtonMetadataCheckpoint(encodeProtonMetadataCheckpoint(state));
  encodeArchiveMetadata({ labelIds }, PROTON_METADATA_STREAM_LIMITS.checkpointBytes);
  return {
    checkpoint,
    labelIds,
    summary: checkpoint.done ? summary(checkpoint) : null,
    done: checkpoint.done,
    consumedBytes: state.position - initialPosition,
    readBytes: state.readOffset - initialRead,
    stackOps,
  };
}
