import type { Context } from "hono";
import type { AppEnv } from "./env.ts";
import { AccountProtectionError } from "./account-security-error.ts";
import { SECURITY_NOW_SQL } from "./account-security-clock.ts";
import {
  actorAssured,
  requireAccountAssurance,
  securityDigest,
  type SecurityActor,
} from "./account-security.ts";

export interface SecurityWriteScope {
  predicate(): { sql: string; params: unknown[] };
  reserve(db: D1Database): D1PreparedStatement[];
}
export function sensitiveSecurityRequest(method: string, path: string) {
  const pathname = path.split("?")[0]!;
  if (/^\/api\/account-security\/(?:revoke-all|sessions\/[^/]+|recovery-codes)$/.test(pathname))
    return method !== "GET";
  // Removing a passkey or security key. Adding one checks its proof itself.
  if (/^\/api\/account-security\/passkeys\/[^/]+$/.test(pathname)) return method === "DELETE";
  if (pathname === "/api/auth/organization/set-active") return false;
  if (method === "GET" || method === "HEAD")
    return /^\/api\/(?:account\/data-export|calendars\/[^/]+\/export|mailboxes\/[^/]+\/export(?:-v2)?|mail\/[^/]+\/export(?:-v2|-content|-attachments)?)(?:\/|$)/.test(
      pathname,
    );
  return (
    /^\/api\/(?:domains|domain-orders|mailboxes|mail-routing|mail-forwarding|agent-grants|mail-exports|billing|calendar-feeds)(?:\/|$)/.test(
      pathname,
    ) ||
    /^\/api\/mail\/[^/]+\/(?:invoice-facts|details|next-steps)$/.test(pathname) ||
    /^\/api\/notion\/(?:connect(?:\/complete)?|disconnect|selection|mapping)$/.test(pathname) ||
    /^\/api\/auth\/(?:organization|sso|oauth2|change-|update-user|delete-|link-|unlink-|set-password|revoke-)/.test(
      pathname,
    )
  );
}
export async function createSecurityScope(
  c: Context<AppEnv>,
  actor?: SecurityActor,
  forceSensitive = false,
): Promise<SecurityWriteScope | null> {
  const url = new URL(c.req.url);
  return buildSecurityScope(
    c,
    actor,
    forceSensitive || sensitiveSecurityRequest(c.req.method, url.pathname + url.search),
  );
}
/** OAuth code/refresh exchanges already hold a server-issued session-bound grant.
 * They still receive final epoch/factor admission, without a browser action proof. */
export function createAgentSecurityScope(c: Context<AppEnv>, actor: SecurityActor) {
  return buildSecurityScope(c, actor, false);
}
/** Final session admission for a protected account. Binds, in order: session ID, user
 * ID, the epoch (unless `epoch` is an SQL expression) and the security generation three
 * times. */
export function admissionSql(epoch: string) {
  return `EXISTS(SELECT 1 FROM session gs JOIN account_security gu ON gu.user_id=gs.user_id JOIN account_session_protection gp ON gp.session_id=gs.id AND gp.user_id=gs.user_id JOIN account_factor gf ON gf.user_id=gs.user_id JOIN account_security_environment ge ON ge.id='primary' WHERE gs.id=? AND gs.user_id=? AND gs.expires_at>${SECURITY_NOW_SQL} AND gu.epoch=${epoch} AND gu.credential_pending IS NULL AND gu.operator_blocked=0 AND gu.factor_replacement_required=0 AND gp.epoch=gu.epoch AND gp.security_generation=? AND gp.factor_generation=gf.generation AND gp.factor_at IS NOT NULL AND gp.factor_at<=${SECURITY_NOW_SQL} AND gp.recovery_until IS NULL AND gf.secret IS NOT NULL AND gf.security_generation=? AND ge.generation=?)`;
}
async function buildSecurityScope(
  c: Context<AppEnv>,
  actor: SecurityActor | undefined,
  required: boolean,
): Promise<SecurityWriteScope | null> {
  const a = actor ?? (await requireAccountAssurance(c));
  if (!a.mandatory) return null;
  if (!actorAssured(a))
    throw new AccountProtectionError(
      "account_protection_required",
      "Complete account protection before continuing.",
    );
  const url = new URL(c.req.url),
    path = url.pathname + url.search,
    method = c.req.method,
    nonce = crypto.randomUUID();
  const proofId = c.req.header("X-Senlo-Action-Proof") ?? "";
  const bodyHash = required
    ? (c.var.securityRequestBodyHash ??
      (await securityDigest(new Uint8Array(await c.req.raw.clone().arrayBuffer()))))
    : "";
  const predicate = () => {
    let sql = admissionSql("?");
    const params: unknown[] = [
      a.sessionId,
      a.userId,
      a.security.epoch,
      a.generation,
      a.generation,
      a.generation,
    ];
    if (required) {
      sql += ` AND EXISTS(SELECT 1 FROM account_action_proof q WHERE q.id=? AND q.session_id=? AND q.user_id=? AND q.security_generation=? AND q.epoch=? AND q.factor_generation=? AND q.method=? AND q.path=? AND q.body_sha256=? AND q.expires_at>${SECURITY_NOW_SQL} AND (q.consumed_by IS NULL OR q.consumed_by=?))`;
      params.push(
        proofId,
        a.sessionId,
        a.userId,
        a.generation,
        a.security.epoch,
        a.factor!.generation,
        method,
        path,
        bodyHash,
        nonce,
      );
    }
    return { sql, params };
  };
  // No effect can start before a missing/changed action is surfaced to the caller.
  // Without an action proof, an actor read with `admission` already evaluated this
  // predicate in its own statement, bound to the epoch it returned.
  const check = predicate(),
    admitted =
      !required && a.admitted !== undefined
        ? a.admitted
        : Boolean(
            (
              await c.env.DB.prepare(
                `SELECT CASE WHEN (${check.sql}) THEN 1 ELSE 0 END AS admitted`,
              )
                .bind(...check.params)
                .first<{ admitted: number }>()
            )?.admitted,
          );
  if (!admitted)
    throw new AccountProtectionError(
      required ? "action_proof_required" : "account_protection_required",
      required
        ? "Approve this exact action with account protection before continuing."
        : "Refresh account protection before continuing.",
    );
  return {
    predicate,
    reserve(db) {
      return required
        ? [
            db
              .prepare(
                "UPDATE account_action_proof SET consumed_by=? WHERE id=? AND (consumed_by IS NULL OR consumed_by=?)",
              )
              .bind(nonce, proofId, nonce),
          ]
        : [];
    },
  };
}
/** Keep every caller's SQL, bindings, result and batch ordering unchanged when unprotected.
 * Active scopes add only transaction-local admission/reservation around writes. */
export function securityD1(raw: D1Database, current: () => SecurityWriteScope | null): D1Database {
  const originals = new WeakMap<object, D1PreparedStatement>();
  const writes = new WeakSet<object>();
  const mutation = (query: string) => !/^\s*(?:SELECT\b|EXPLAIN\b|PRAGMA\s+(?!.*=))/i.test(query);
  async function execute(statements: D1PreparedStatement[], mutating: boolean) {
    const scope = current();
    if (!scope || !mutating) return raw.batch(statements);
    const id = crypto.randomUUID(),
      p = scope.predicate(),
      reserves = scope.reserve(raw);
    try {
      const results = await raw.batch([
        raw
          .prepare(
            `INSERT INTO batch_guard(id,verdict) SELECT ?,CASE WHEN (${p.sql}) THEN 1 ELSE 0 END`,
          )
          .bind(id, ...p.params),
        ...reserves,
        ...statements,
        raw.prepare("DELETE FROM batch_guard WHERE id=?").bind(id),
      ]);
      return results.slice(1 + reserves.length, -1);
    } catch (error) {
      if (error instanceof Error && /batch_guard_admitted/.test(error.message))
        throw new AccountProtectionError(
          "account_protection_required",
          "Security changed before the write. Refresh before retrying.",
        );
      throw error;
    }
  }
  function wrap(statement: D1PreparedStatement, mutating: boolean): D1PreparedStatement {
    const proxy = new Proxy(statement, {
      get(target, property) {
        if (property === "bind")
          return (...values: unknown[]) => wrap(target.bind(...values), mutating);
        if (["run", "all", "first", "raw"].includes(String(property)))
          return async (...args: unknown[]) => {
            if (!mutating || !current())
              return Reflect.apply(Reflect.get(target, property), target, args);
            const result = (await execute([target], true))[0]!;
            if (property === "first") {
              const row = result.results[0] as Record<string, unknown> | undefined;
              return args[0] && row ? row[String(args[0])] : (row ?? null);
            }
            if (property === "raw") {
              const rows = result.results.map((row) =>
                Object.values(row as Record<string, unknown>),
              );
              return (args[0] as { columnNames?: boolean } | undefined)?.columnNames
                ? [Object.keys(result.results[0] ?? {}), ...rows]
                : rows;
            }
            return result;
          };
        const value = Reflect.get(target, property);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    originals.set(proxy, statement);
    if (mutating) writes.add(proxy);
    return proxy;
  }
  return new Proxy(raw, {
    get(target, property) {
      if (property === "prepare")
        return (query: string) => wrap(target.prepare(query), mutation(query));
      if (property === "batch")
        return (statements: D1PreparedStatement[]) =>
          execute(
            statements.map((s) => originals.get(s) ?? s),
            statements.some((s) => !originals.has(s) || writes.has(s)),
          );
      if (property === "withSession")
        return (...args: unknown[]) => {
          if (current())
            throw new AccountProtectionError(
              "account_protection_required",
              "Database sessions cannot escape a protected request.",
            );
          return securityD1(Reflect.apply(Reflect.get(target, property), target, args), current);
        };
      if (property === "exec")
        return (query: string) => {
          if (current())
            throw new AccountProtectionError(
              "account_protection_required",
              "Unbounded statements cannot run in a protected request.",
            );
          return target.exec(query);
        };
      const value = Reflect.get(target, property);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}
/** Recheck immediately before an external dispatch, reserving the one-use request proof. */
export async function assertSecurityDispatch(c: Context<AppEnv>) {
  const scope = c.var.securityWriteScope;
  if (!scope) return;
  const p = scope.predicate(),
    id = crypto.randomUUID();
  try {
    await c.var.accountSecurityDB.batch([
      c.var.accountSecurityDB
        .prepare(
          `INSERT INTO batch_guard(id,verdict) SELECT ?,CASE WHEN (${p.sql}) THEN 1 ELSE 0 END`,
        )
        .bind(id, ...p.params),
      ...scope.reserve(c.var.accountSecurityDB),
      c.var.accountSecurityDB.prepare("DELETE FROM batch_guard WHERE id=?").bind(id),
    ]);
  } catch (error) {
    if (error instanceof Error && /batch_guard_admitted/.test(error.message))
      throw new AccountProtectionError(
        "account_protection_required",
        "Security changed before dispatch.",
      );
    throw error;
  }
}

/** R2 resume constructs only a handle; all actual I/O remains request-fenced. */
export function securityObjectStore(raw: R2Bucket, check: () => Promise<void>): R2Bucket {
  const multipart = (upload: R2MultipartUpload) =>
    new Proxy(upload, {
      get(target, property) {
        const value = Reflect.get(target, property);
        if (typeof value !== "function") return value;
        return async (...args: unknown[]) => {
          await check();
          return Reflect.apply(value, target, args);
        };
      },
    });
  return new Proxy(raw, {
    get(target, property) {
      const value = Reflect.get(target, property);
      if (typeof value !== "function") return value;
      if (property === "resumeMultipartUpload")
        return (...args: unknown[]) =>
          multipart(Reflect.apply(value, target, args) as R2MultipartUpload);
      return async (...args: unknown[]) => {
        await check();
        const result = await Reflect.apply(value, target, args);
        return property === "createMultipartUpload"
          ? multipart(result as R2MultipartUpload)
          : result;
      };
    },
  });
}
