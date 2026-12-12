// Structured logging for the Worker. Workers Logs indexes the fields of objects
// passed to console.*, so every record is one flat object with an `event` name.
// Every value passes through `redact` first: callers may hand over request
// data, and logs leave the Worker (dashboard, Logpush, Issues automations).

export type LogLevel = "debug" | "info" | "warn" | "error";
export type LogFields = Record<string, unknown>;

export interface Logger {
  debug(event: string, fields?: LogFields): void;
  info(event: string, fields?: LogFields): void;
  warn(event: string, fields?: LogFields): void;
  error(event: string, fields?: LogFields): void;
  child(fields: LogFields): Logger;
}

const REDACTED = "[redacted]";
const MAX_STRING_LENGTH = 1_000;
// Stacks get more room: the frames past the first few are usually the useful ones.
const MAX_STACK_LENGTH = 4_000;
const MAX_DEPTH = 4;
const MAX_KEYS = 50;

// Keys whose values are credentials or personal data. Most matching is by
// substring, so `x-session-token` and `userEmail` are covered too. Names,
// domains and envelope fields are anchored so `errorName`, `domainId` and
// `fromCache` stay readable.
const SENSITIVE_KEY = new RegExp(
  [
    "pass(word|phrase)?|secret|token|jwt|authorization|auth[-_]?header|cookie|session",
    "api[-_]?key|access[-_]?key|private[-_]?key|credential|signature|otp|verifier",
    "email|phone|address|^ip$|client[-_]?ip|remote[-_]?ip|user[-_]?agent",
    // People, customers and their content: `name`, `displayName`, `orgName`, subjects, files.
    "^name$|(display|full|first|last|user|sender|recipient|contact|customer|org|organization|workspace)[-_]?name$",
    "subject|file[-_]?name",
    // Customer domains and URLs (paths and hosts identify people and workspaces).
    "domain$|domain[-_]?name|^ur[il]|ur[il]$|href",
    "^(from|to|cc|bcc|sender|recipients?|reply[-_]?to)$",
  ].join("|"),
  "i",
);

// Credential-shaped substrings that show up inside free text such as error
// messages: bearer tokens, query-string secrets, JWTs, emails.
const SENSITIVE_TEXT: [RegExp, string][] = [
  // Drizzle's "Failed query: … params: …" puts row values (user content,
  // hashes, tokens) into error messages and stacks.
  [/(\bparams:)[\s\S]*/g, `$1 ${REDACTED}`],
  // JSON-shaped secrets inside text: "password":"…", "token": "…"
  [
    /("(?:[a-z_]*token|[a-z_]*key|secret|password|jwt|cookie|authorization)"\s*:\s*)"[^"]*"/gi,
    `$1"${REDACTED}"`,
  ],
  // Token- and ID-carrying paths: /reset-password/<token>, /accept-invitation/<id>
  // (a route pattern's `:id` stays).
  [
    /(\/(?:reset-password|verify-email|magic-link|(?:accept-)?invitation|accept-address)\/)(?!:)[^\s/?#"']+/gi,
    `$1${REDACTED}`,
  ],
  [/\b(bearer|basic)\s+[\w.~+/=-]+/gi, `$1 ${REDACTED}`],
  [/(\b(?:code|state|signature|link)=)[^&\s"',;]+/gi, `$1${REDACTED}`],
  [/(\b(?:[a-z_]*token|[a-z_]*key|secret|password)\s*[=:]\s*)[^&\s"',;]+/gi, `$1${REDACTED}`],
  [/\beyJ[\w-]+\.[\w-]+\.[\w-]+/g, REDACTED],
  [/[\w.+-]+@[\w-]+\.[\w.-]+/g, REDACTED],
  // Client IP addresses: IPv4, full IPv6 (four or more groups, so clock times
  // and `file.js:12:34` positions survive) and compressed IPv6 (`::`).
  [/(?<![\w.])(?:\d{1,3}\.){3}\d{1,3}(?![\w.])/g, REDACTED],
  [
    /(?<![\w:])(?:(?:[0-9a-f]{1,4}:){3,7}[0-9a-f]{1,4}|(?:[0-9a-f]{1,4}(?::[0-9a-f]{1,4}){0,6})?::(?:[0-9a-f]{1,4}(?::[0-9a-f]{1,4}){0,6})?)(?![\w:])/gi,
    REDACTED,
  ],
];

export function redactText(value: string, maxLength = MAX_STRING_LENGTH): string {
  let text = value;
  for (const [pattern, replacement] of SENSITIVE_TEXT) text = text.replace(pattern, replacement);
  return text.length > maxLength ? `${text.slice(0, maxLength)}…` : text;
}

/**
 * A dependency's free-text message reduced to its wording: URLs and host or
 * domain names (an SSO provider's domain, a rejected redirect origin) become
 * placeholders, then the usual text redaction applies. For messages that
 * interpolate values, such as Better Auth's logger.
 */
export function messageShape(value: string): string {
  return redactText(
    value
      .replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/gi, "[url]")
      .replace(/\b(?:[a-z0-9-]+\.)+[a-z]{2,}\b/gi, "[domain]"),
    300,
  );
}

export function serializeError(error: unknown): LogFields {
  if (error instanceof Error) {
    return {
      name: error.name,
      message: redactText(error.message),
      ...(error.stack ? { stack: redactText(error.stack, MAX_STACK_LENGTH) } : {}),
      ...(error.cause === undefined ? {} : { cause: serializeError(error.cause) }),
    };
  }
  return { name: "NonError", message: redactText(String(error)) };
}

const SAFE_ERROR_NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const errorName = (value: unknown) =>
  !(value instanceof Error) ? "NonError" : SAFE_ERROR_NAME.test(value.name) ? value.name : "Error";
/**
 * A content-free description of an error: its class name and, for provider or
 * HTTP errors, the numeric status. Use it where the message can embed provider
 * response bodies or bound query values; text redaction is only a backstop.
 */
export function errorSummary(error: unknown): {
  errorName: string;
  causeName?: string;
  statusCode?: number;
} {
  const status =
    typeof error === "object" && error !== null
      ? "statusCode" in error
        ? error.statusCode
        : "status" in error
          ? error.status
          : undefined
      : undefined;
  return {
    errorName: errorName(error),
    ...(error instanceof Error && error.cause !== undefined
      ? { causeName: errorName(error.cause) }
      : {}),
    ...(typeof status === "number" && Number.isInteger(status) && status >= 100 && status < 600
      ? { statusCode: status }
      : {}),
  };
}

export function redact(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === "string") return redactText(value);
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (typeof value === "bigint") return value.toString();
  if (value instanceof Error) return serializeError(value);
  if (value instanceof Date) return value.toISOString();
  if (depth >= MAX_DEPTH) return "[truncated]";
  if (Array.isArray(value)) return value.slice(0, MAX_KEYS).map((item) => redact(item, depth + 1));
  if (typeof value === "object") {
    const output: LogFields = {};
    for (const [key, item] of Object.entries(value).slice(0, MAX_KEYS)) {
      output[key] = SENSITIVE_KEY.test(key) ? REDACTED : redact(item, depth + 1);
    }
    return output;
  }
  return `[${typeof value}]`;
}

const LEVEL_ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

export interface LoggerOptions {
  minLevel?: LogLevel;
  sink?: (level: LogLevel, record: LogFields) => void;
}

function consoleSink(level: LogLevel, record: LogFields) {
  console[level](record);
}

export function createLogger(base: LogFields = {}, options: LoggerOptions = {}): Logger {
  const minLevel = LEVEL_ORDER[options.minLevel ?? "info"];
  const sink = options.sink ?? consoleSink;
  const safeBase = redact(base) as LogFields;
  const emit = (level: LogLevel, event: string, fields?: LogFields) => {
    if (LEVEL_ORDER[level] < minLevel) return;
    const safeFields = fields ? (redact(fields) as LogFields) : {};
    sink(level, { level, event, ...safeBase, ...safeFields });
  };
  return {
    debug: (event, fields) => emit("debug", event, fields),
    info: (event, fields) => emit("info", event, fields),
    warn: (event, fields) => emit("warn", event, fields),
    error: (event, fields) => emit("error", event, fields),
    child: (fields) => createLogger({ ...base, ...fields }, options),
  };
}
