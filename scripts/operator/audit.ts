import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync } from "node:fs";
import { userInfo } from "node:os";
import { dirname } from "node:path";

/** Where every operator command is recorded. `work/` stays out of git; copy
 * production entries into the run record (docs/support-and-abuse.md). */
export const OPERATOR_AUDIT_PATH = "work/operator/audit.jsonl";

export interface OperatorAuditEntry {
  /** One ID per command; `started` and `finished`/`failed` share it. */
  id: string;
  at: string;
  phase: "started" | "finished" | "failed";
  actor: string;
  command: string;
  environment: string;
  dryRun: boolean;
  /** Account, workspace or mailbox IDs. Never an address. */
  subjectIds: string[];
  /** Ticket and category; `operatorReason` already refuses addresses. */
  reason: string;
  rows?: number;
}

/** The person running the command: SENLO_OPERATOR, else git user.name, else
 * the OS user. It names the operator, not the subject. */
export function operatorActor(env: NodeJS.ProcessEnv = process.env) {
  const named = env.SENLO_OPERATOR?.trim();
  if (named) return named;
  try {
    const git = execFileSync("git", ["config", "user.name"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (git) return git;
  } catch {
    /* No git identity; fall back to the OS user. */
  }
  return userInfo().username;
}

/** Appends one JSON line. The file is opened append-only and private to the
 * operator; earlier lines are never rewritten. */
export function appendOperatorAudit(
  entry: OperatorAuditEntry,
  path = process.env.SENLO_OPERATOR_AUDIT ?? OPERATOR_AUDIT_PATH,
) {
  if (JSON.stringify(entry).match(/[^\s@"]+@[^\s@"]+\.[^\s@"]+/))
    throw new Error("Operator audit entries must not contain email addresses.");
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  appendFileSync(path, `${JSON.stringify(entry)}\n`, { flag: "a", mode: 0o600 });
}
