/** Independent offline Proton field grammar. No application/provider imports.
 * Text must come from the operator's owned, rehashed retained-file reader.
 * Unknown values are syntax-checked with a byte stack, never object graphs.
 * This does not interpret provider Type, folders or mapping authority. */
export const OFFLINE_PROTON_JSON_LIMITS = Object.freeze({
  codeUnits: 8 * 1024 * 1024,
  fieldCodeUnits: 65536,
  labels: 1000,
});
function invalid(): never {
  throw new Error("invalid_proton_source_json");
}
class OfflineJson {
  private position = 0;
  private frames = new Uint8Array(256);
  constructor(private readonly text: string) {
    if (typeof text !== "string" || text.length > OFFLINE_PROTON_JSON_LIMITS.codeUnits) invalid();
    if (text.charCodeAt(0) === 0xfeff) this.position = 1;
  }
  private peek() {
    for (;;) {
      const code = this.text.charCodeAt(this.position);
      if (code !== 32 && code !== 9 && code !== 10 && code !== 13) break;
      this.position++;
    }
    return this.text[this.position];
  }
  private expect(char: string) {
    if (this.peek() !== char) invalid();
    this.position++;
  }
  private stringSpan() {
    this.expect('"');
    const start = this.position - 1;
    while (this.position < this.text.length) {
      const char = this.text[this.position++]!;
      if (char === '"') return { start, end: this.position };
      if (char.charCodeAt(0) < 32) invalid();
      if (char !== "\\") continue;
      const escaped = this.text[this.position++];
      if (escaped === "u") {
        for (let i = 0; i < 4; i++) {
          const code = this.text.charCodeAt(this.position++);
          if (
            !(
              (code >= 48 && code <= 57) ||
              (code >= 65 && code <= 70) ||
              (code >= 97 && code <= 102)
            )
          )
            invalid();
        }
      } else if (escaped === undefined || !'"\\/bfnrt'.includes(escaped)) invalid();
    }
    return invalid();
  }
  selectedString() {
    const { start, end } = this.stringSpan();
    if (end - start > OFFLINE_PROTON_JSON_LIMITS.fieldCodeUnits * 6 + 2) invalid();
    const value: unknown = JSON.parse(this.text.slice(start, end));
    if (typeof value !== "string" || value.length > OFFLINE_PROTON_JSON_LIMITS.fieldCodeUnits)
      invalid();
    return value;
  }
  *members(): Generator<string | null> {
    this.expect("{");
    if (this.peek() === "}") {
      this.position++;
      return;
    }
    for (;;) {
      const { start, end } = this.stringSpan(),
        key = end - start <= 1024 ? (JSON.parse(this.text.slice(start, end)) as string) : null;
      this.expect(":");
      yield key;
      if (this.peek() === "}") {
        this.position++;
        return;
      }
      this.expect(",");
    }
  }
  *elements(): Generator<void> {
    this.expect("[");
    if (this.peek() === "]") {
      this.position++;
      return;
    }
    for (;;) {
      yield;
      if (this.peek() === "]") {
        this.position++;
        return;
      }
      this.expect(",");
    }
  }
  private numberSpan() {
    this.peek();
    const start = this.position,
      digit = () => {
        const code = this.text.charCodeAt(this.position);
        return code >= 48 && code <= 57;
      };
    if (this.text[this.position] === "-") this.position++;
    if (this.text[this.position] === "0") this.position++;
    else {
      const code = this.text.charCodeAt(this.position);
      if (!(code >= 49 && code <= 57)) invalid();
      do {
        this.position++;
      } while (digit());
    }
    if (this.text[this.position] === ".") {
      this.position++;
      if (!digit()) invalid();
      do {
        this.position++;
      } while (digit());
    }
    if (this.text[this.position] === "e" || this.text[this.position] === "E") {
      this.position++;
      if (this.text[this.position] === "+" || this.text[this.position] === "-") this.position++;
      if (!digit()) invalid();
      do {
        this.position++;
      } while (digit());
    }
    return { start, end: this.position };
  }
  selectedNumber() {
    const { start, end } = this.numberSpan();
    // Native Number(full span) preserves Infinity, -0 and exact rounding.
    // These values are retained declarations, not provider instructions.
    return Number(this.text.slice(start, end));
  }
  skipValue() {
    // object: first-key0 / next-key1 / after-value2
    // array: first-value3 / next-value4 / after-value5
    let depth = 0;
    const push = (frame: number) => {
      if (depth === this.frames.length) {
        const size = Math.min(this.frames.length * 2, OFFLINE_PROTON_JSON_LIMITS.codeUnits);
        if (size <= depth) invalid();
        const next = new Uint8Array(size);
        next.set(this.frames);
        this.frames = next;
      }
      this.frames[depth++] = frame;
    };
    const value = () => {
      const char = this.peek();
      if (char === "{") {
        this.position++;
        push(0);
      } else if (char === "[") {
        this.position++;
        push(3);
      } else if (char === '"') this.stringSpan();
      else if (char === "t" || char === "f" || char === "n") {
        const literal = char === "t" ? "true" : char === "f" ? "false" : "null";
        if (!this.text.startsWith(literal, this.position)) invalid();
        this.position += literal.length;
      } else this.numberSpan();
    };
    value();
    while (depth) {
      const frame = this.frames[depth - 1]!,
        char = this.peek();
      if (
        ((frame === 0 || frame === 2) && char === "}") ||
        ((frame === 3 || frame === 5) && char === "]")
      ) {
        this.position++;
        depth--;
        continue;
      }
      if (frame === 0 || frame === 1) {
        this.stringSpan();
        this.expect(":");
        this.frames[depth - 1] = 2;
        value();
      } else if (frame === 2) {
        this.expect(",");
        this.frames[depth - 1] = 1;
      } else if (frame === 3 || frame === 4) {
        this.frames[depth - 1] = 5;
        value();
      } else if (frame === 5) {
        this.expect(",");
        this.frames[depth - 1] = 4;
      } else invalid();
    }
  }
  finish() {
    this.peek();
    if (this.position !== this.text.length) invalid();
  }
}
function once(seen: Set<string>, key: string) {
  if (seen.has(key)) invalid();
  seen.add(key);
}
export interface OfflineProtonSourceFields {
  ID?: string;
  WriterType?: number;
  Time?: number;
  Unread?: number;
  LabelIDs?: string[];
  labelCount: number;
  labelsOverflow: boolean;
}
export function offlineProtonSourceFields(text: string): {
  version: number | undefined;
  payload: OfflineProtonSourceFields | undefined;
} {
  const json = new OfflineJson(text),
    rootKeys = new Set<string>();
  let version: number | undefined, payload: OfflineProtonSourceFields | undefined;
  for (const key of json.members()) {
    if (key === "Version") {
      once(rootKeys, key);
      version = json.selectedNumber();
    } else if (key === "Payload") {
      once(rootKeys, key);
      const selected = new Set<string>(),
        result: OfflineProtonSourceFields = { labelCount: 0, labelsOverflow: false };
      for (const key of json.members()) {
        if (key === "ID") {
          once(selected, key);
          result.ID = json.selectedString();
        } else if (key === "WriterType" || key === "Time" || key === "Unread") {
          once(selected, key);
          result[key] = json.selectedNumber();
        } else if (key === "LabelIDs") {
          once(selected, key);
          result.LabelIDs = [];
          for (const _ of json.elements()) {
            const id = json.selectedString();
            result.labelCount++;
            if (result.LabelIDs.length < OFFLINE_PROTON_JSON_LIMITS.labels)
              result.LabelIDs.push(id);
            else result.labelsOverflow = true;
          }
        } else json.skipValue();
      }
      payload = result;
    } else json.skipValue();
  }
  json.finish();
  return { version, payload };
}
export interface OfflineProtonSourceLabel {
  ID: string;
  Name: string;
  ParentID?: string;
  Path?: string;
}
/** Yields raw global label definitions without a global label-count limit or
 * collection. Outputs remain provisional until the generator is exhausted:
 * Version may follow Payload, and malformed trailing JSON must still reject. */
export function* offlineProtonSourceLabels(text: string): Generator<OfflineProtonSourceLabel> {
  const json = new OfflineJson(text),
    rootKeys = new Set<string>();
  let version: number | undefined,
    found = false;
  for (const key of json.members()) {
    if (key === "Version") {
      once(rootKeys, key);
      version = json.selectedNumber();
    } else if (key === "Payload") {
      once(rootKeys, key);
      found = true;
      for (const _ of json.elements()) {
        const keys = new Set<string>();
        let ID: string | undefined,
          Name: string | undefined,
          ParentID: string | undefined,
          Path: string | undefined;
        for (const key of json.members()) {
          if (key === "ID" || key === "Name" || key === "ParentID" || key === "Path") {
            once(keys, key);
            const value = json.selectedString();
            if (key === "ID") ID = value;
            else if (key === "Name") Name = value;
            else if (key === "ParentID") ParentID = value;
            else Path = value;
          } else json.skipValue();
        }
        if (!ID || Name === undefined) invalid();
        yield {
          ID,
          Name,
          ...(ParentID === undefined ? {} : { ParentID }),
          ...(Path === undefined ? {} : { Path }),
        };
      }
    } else json.skipValue();
  }
  json.finish();
  if (version !== 1 || !found) invalid();
}
