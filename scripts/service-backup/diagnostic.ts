/** Operator failure metadata only. Never serialize messages, stacks, SQL,
 * object keys, paths, row values or arbitrary properties from thrown values. */
import type { BoundedReport, FailureCode } from "./format.ts";

const errorNames = new Set([
  "Error",
  "TypeError",
  "RangeError",
  "AssertionError",
  "AggregateError",
  "AbortError",
  "TimeoutError",
]);
const errorCodes = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ECONNABORTED",
  "EADDRNOTAVAIL",
  "ENETDOWN",
  "ENETUNREACH",
  "EHOSTUNREACH",
  "EAGAIN",
  "ERR_SOCKET_CLOSED",
  "ERR_WORKER_NOT_RUNNING",
  "EPIPE",
  "ETIMEDOUT",
  "EMFILE",
  "ENFILE",
  "ENOMEM",
  "ENOSPC",
  "EACCES",
  "EPERM",
  "ENOENT",
  "ERR_ASSERTION",
  "UND_ERR_SOCKET",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "ERR_RUNTIME_FAILURE",
]);
const failureCodes = new Set<FailureCode>([
  "unsupported_bound",
  "identity_mismatch",
  "source_changed",
  "source_not_frozen",
  "target_not_empty",
  "recovery_required",
  "corrupt_archive",
  "authentication_failed",
  "io_failed",
  "restore_mismatch",
  "lease_lost",
  "stored_file_unreadable",
]);

function own(value: object, key: string): unknown {
  try {
    return Object.getOwnPropertyDescriptor(value, key)?.value;
  } catch {
    return undefined;
  }
}

export function backupFailureDiagnostic(error: unknown, report?: BoundedReport) {
  const causes: { kind: string; code?: string; reason?: string }[] = [],
    seen = new Set<object>();
  for (let item = error; item !== null && typeof item === "object" && causes.length < 4;) {
    if (seen.has(item)) break;
    seen.add(item);
    const rawName = own(item, "name"),
      rawCode = own(item, "code");
    const name =
      typeof rawName === "string" && errorNames.has(rawName)
        ? rawName
        : item instanceof TypeError
          ? "TypeError"
          : item instanceof RangeError
            ? "RangeError"
            : item instanceof AggregateError
              ? "AggregateError"
              : item instanceof Error
                ? "Error"
                : "other";
    const code = typeof rawCode === "string" && errorCodes.has(rawCode) ? rawCode : undefined;
    const message = own(item, "message");
    const reason =
      message === "fetch failed"
        ? "fetch_failed"
        : message === "Network connection lost."
          ? "network_connection_lost"
          : undefined;
    causes.push({ kind: name, ...(code ? { code } : {}), ...(reason ? { reason } : {}) });
    item = own(item, "cause");
  }
  return {
    causes,
    ...(report
      ? {
          operation: report.phase,
          complete: report.complete,
          rows: report.rows,
          objects: report.objects,
          failures: report.failures,
          codes: report.examples
            .slice(0, 4)
            .map((item) => (failureCodes.has(item.code) ? item.code : "unknown")),
        }
      : {}),
  };
}
