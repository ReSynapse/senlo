/** Select only supported Proton fields from a bounded opaque JSON string.
 * Unknown objects/arrays are validated and skipped, never materialized into a
 * mailbox-sized object graph. The caller retains the exact original string. */
export const SOURCE_JSON_LIMITS = Object.freeze({
  codeUnits: 8 * 1024 * 1024,
  fieldCodeUnits: 65536,
  labels: 1000,
});
function invalid(): never {
  throw new Error("Source JSON is malformed, ambiguous or exceeds its supported structure.");
}
class Reader {
  private offset = 0;
  private stack = new Uint8Array(256);
  constructor(private readonly text: string) {
    if (text.length > SOURCE_JSON_LIMITS.codeUnits) invalid();
    if (text.charCodeAt(0) === 0xfeff) this.offset = 1;
  }
  private whitespace() {
    while (
      this.offset < this.text.length &&
      [32, 9, 10, 13].includes(this.text.charCodeAt(this.offset))
    )
      this.offset++;
  }
  private peek() {
    this.whitespace();
    return this.text[this.offset];
  }
  private take(char: string) {
    if (this.peek() !== char) invalid();
    this.offset++;
  }
  private stringSpan() {
    this.take('"');
    const start = this.offset - 1;
    while (this.offset < this.text.length) {
      const char = this.text[this.offset++]!;
      if (char === '"') return { start, end: this.offset };
      if (char.charCodeAt(0) < 32) invalid();
      if (char === "\\") {
        const escaped = this.text[this.offset++];
        if (escaped === "u") {
          for (let i = 0; i < 4; i++)
            if (!/^[0-9a-f]$/i.test(this.text[this.offset++] ?? "")) invalid();
        } else if (!escaped || !'"\\/bfnrt'.includes(escaped)) invalid();
      }
    }
    return invalid();
  }
  string() {
    const span = this.stringSpan();
    if (span.end - span.start > SOURCE_JSON_LIMITS.fieldCodeUnits * 6 + 2) invalid();
    const value = JSON.parse(this.text.slice(span.start, span.end)) as string;
    if (value.length > SOURCE_JSON_LIMITS.fieldCodeUnits) invalid();
    return value;
  }
  *members() {
    this.take("{");
    if (this.peek() === "}") {
      this.offset++;
      return;
    }
    for (;;) {
      const span = this.stringSpan();
      // Supported keys are short even in escaped form. Long unknown keys need
      // validation, but no allocation just to discover that they are unknown.
      const key =
        span.end - span.start <= 1024
          ? (JSON.parse(this.text.slice(span.start, span.end)) as string)
          : null;
      this.take(":");
      yield key;
      if (this.peek() === "}") {
        this.offset++;
        return;
      }
      this.take(",");
    }
  }
  *items() {
    this.take("[");
    if (this.peek() === "]") {
      this.offset++;
      return;
    }
    for (;;) {
      yield;
      if (this.peek() === "]") {
        this.offset++;
        return;
      }
      this.take(",");
    }
  }
  private numberSpan() {
    this.whitespace();
    const start = this.offset,
      digit = () => {
        const n = this.text.charCodeAt(this.offset);
        return n >= 48 && n <= 57;
      };
    if (this.text[this.offset] === "-") this.offset++;
    if (this.text[this.offset] === "0") this.offset++;
    else {
      const first = this.text.charCodeAt(this.offset);
      if (first < 49 || first > 57 || !Number.isFinite(first)) invalid();
      while (digit()) this.offset++;
    }
    if (this.text[this.offset] === ".") {
      this.offset++;
      if (!digit()) invalid();
      while (digit()) this.offset++;
    }
    if (this.text[this.offset] === "e" || this.text[this.offset] === "E") {
      this.offset++;
      if (this.text[this.offset] === "+" || this.text[this.offset] === "-") this.offset++;
      if (!digit()) invalid();
      while (digit()) this.offset++;
    }
    return { start, end: this.offset };
  }
  number() {
    const span = this.numberSpan();
    return Number(this.text.slice(span.start, span.end));
  }
  skip() {
    let depth = 0;
    const push = (state: number) => {
      if (depth >= this.stack.length) {
        const larger = new Uint8Array(
          Math.min(this.stack.length * 2, SOURCE_JSON_LIMITS.codeUnits),
        );
        if (larger.length <= depth) invalid();
        larger.set(this.stack);
        this.stack = larger;
      }
      this.stack[depth++] = state;
    };
    const value = () => {
      switch (this.peek()) {
        case "{":
          this.offset++;
          push(1);
          break;
        case "[":
          this.offset++;
          push(5);
          break;
        case '"':
          this.stringSpan();
          break;
        case "t":
          if (!this.text.startsWith("true", this.offset)) invalid();
          this.offset += 4;
          break;
        case "f":
          if (!this.text.startsWith("false", this.offset)) invalid();
          this.offset += 5;
          break;
        case "n":
          if (!this.text.startsWith("null", this.offset)) invalid();
          this.offset += 4;
          break;
        default:
          this.numberSpan();
      }
    };
    value();
    while (depth) {
      const state = this.stack[depth - 1]!,
        char = this.peek();
      if (
        ((state === 1 || state === 3) && char === "}") ||
        ((state === 5 || state === 6) && char === "]")
      ) {
        this.offset++;
        depth--;
        continue;
      }
      if (state === 1 || state === 4) {
        this.stringSpan();
        this.take(":");
        this.stack[depth - 1] = 3;
        value();
      } else if (state === 3 || state === 6) {
        this.take(",");
        this.stack[depth - 1] = state === 3 ? 4 : 7;
      } else if (state === 5 || state === 7) {
        this.stack[depth - 1] = 6;
        value();
      } else invalid();
    }
  }
  finish() {
    this.whitespace();
    if (this.offset !== this.text.length) invalid();
  }
}
export interface ProtonSourceFields {
  ID?: string;
  WriterType?: number;
  Time?: number;
  Unread?: number;
  LabelIDs?: string[];
  labelCount: number;
  labelsOverflow: boolean;
}
function unique(seen: Set<string>, key: string) {
  if (seen.has(key)) invalid();
  seen.add(key);
}
export function protonSourceFields(text: string) {
  const reader = new Reader(text),
    seen = new Set<string>();
  let version: number | undefined, payload: ProtonSourceFields | undefined;
  for (const key of reader.members()) {
    if (key === "Version") {
      unique(seen, key);
      version = reader.number();
    } else if (key === "Payload") {
      unique(seen, key);
      const fieldsSeen = new Set<string>(),
        result: ProtonSourceFields = { labelCount: 0, labelsOverflow: false };
      for (const field of reader.members()) {
        if (field === "ID") {
          unique(fieldsSeen, field);
          result.ID = reader.string();
        } else if (field === "WriterType" || field === "Time" || field === "Unread") {
          unique(fieldsSeen, field);
          result[field] = reader.number();
        } else if (field === "LabelIDs") {
          unique(fieldsSeen, field);
          result.LabelIDs = [];
          for (const _ of reader.items()) {
            const id = reader.string();
            result.labelCount++;
            if (result.LabelIDs.length < SOURCE_JSON_LIMITS.labels) result.LabelIDs.push(id);
            else result.labelsOverflow = true;
          }
        } else reader.skip();
      }
      payload = result;
    } else reader.skip();
  }
  reader.finish();
  return { version, payload };
}
export interface ProtonSourceLabel {
  ID: string;
  Name: string;
  ParentID?: string;
  Path?: string;
}
export function* protonSourceLabels(text: string): Generator<ProtonSourceLabel> {
  const reader = new Reader(text),
    seen = new Set<string>();
  let version: number | undefined,
    found = false;
  for (const key of reader.members()) {
    if (key === "Version") {
      unique(seen, key);
      version = reader.number();
    } else if (key === "Payload") {
      unique(seen, key);
      found = true;
      for (const _ of reader.items()) {
        const seen = new Set<string>();
        let ID: string | undefined,
          Name: string | undefined,
          ParentID: string | undefined,
          Path: string | undefined;
        for (const field of reader.members()) {
          if (field === "ID" || field === "Name" || field === "ParentID" || field === "Path") {
            unique(seen, field);
            const value = reader.string();
            if (field === "ID") ID = value;
            else if (field === "Name") Name = value;
            else if (field === "ParentID") ParentID = value;
            else Path = value;
          } else reader.skip();
        }
        if (!ID || Name === undefined) invalid();
        yield {
          ID,
          Name,
          ...(ParentID === undefined ? {} : { ParentID }),
          ...(Path === undefined ? {} : { Path }),
        };
      }
    } else reader.skip();
  }
  reader.finish();
  if (version !== 1 || !found) invalid();
}
