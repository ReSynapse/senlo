import { HTTPException } from "hono/http-exception";
import { notionAccess, notionRead, type NotionAccess } from "./notion-access.ts";
import {
  buildNotionTaskRequest,
  notionMappingFingerprint,
  NotionProviderError,
} from "./notion-provider.ts";
import { assertLiveService } from "./recovery-mode.ts";
import {
  assertNotionTaskActor,
  type NotionActor,
  type NotionConnectionPorts,
} from "./notion-connection.ts";
import type { NotionStoredTaskPayload } from "./notion-types.ts";
import type { AppBindings } from "./env.ts";

const unavailable = () =>
  new HTTPException(503, {
    message: "Notion task validation is unavailable. Refresh status before continuing.",
  });
const changed = () =>
  new HTTPException(409, {
    message: "Notion connection changed during task review. Refresh before continuing.",
  });

/** Read-only checks for one immutable journal snapshot. The caller still must
 * claim the write with current mail/mapping/actor/connection SQL authority.
 */
export async function preflightNotionTask(
  env: AppBindings,
  actor: NotionActor,
  ports: NotionConnectionPorts,
  expectedConnectionId: string,
  input: NotionStoredTaskPayload,
  signal?: AbortSignal,
): Promise<NotionAccess> {
  assertLiveService(env);
  await assertNotionTaskActor(env, actor);
  const payload = structuredClone(input);
  buildNotionTaskRequest(payload);
  if (
    !ports.provider ||
    (payload.snapshot.projectId && !ports.provider.project) ||
    (payload.snapshot.assigneeIds.length && !ports.provider.person)
  )
    throw unavailable();
  const before = await notionAccess(env, actor, ports, expectedConnectionId);
  if (before.workspaceId !== payload.snapshot.workspaceId) throw changed();
  signal?.throwIfAborted();
  const controller = new AbortController(),
    abort = () => controller.abort();
  signal?.addEventListener("abort", abort, { once: true });
  const timer = setTimeout(abort, 20_000);
  try {
    const checked = await notionRead(
      env,
      actor,
      ports,
      (provider, token) =>
        provider.dataSource(token, payload.snapshot.dataSourceId, controller.signal),
      { signal: controller.signal },
    );
    const access = checked.access;
    function sameConnection(current: NotionAccess) {
      if (
        current.connectionId !== expectedConnectionId ||
        current.workspaceId !== payload.snapshot.workspaceId ||
        current.generation !== access.generation ||
        current.revision !== access.revision
      )
        throw changed();
    }
    sameConnection(access);
    const fingerprint = await notionMappingFingerprint(checked.result, payload.fields);
    if (fingerprint !== payload.schemaHash)
      throw new NotionProviderError("destination_changed", true);
    const jobs: (() => Promise<void>)[] = [];
    if (payload.snapshot.projectId) {
      const projectId = payload.snapshot.projectId,
        target = checked.result.properties.find(
          (property) => property.id === payload.fields.project,
        )?.relatedDataSourceId;
      if (!target) throw new NotionProviderError("destination_changed", true);
      jobs.push(async () => {
        const result = await notionRead(
          env,
          actor,
          ports,
          (provider, token) => {
            if (!provider.project) throw unavailable();
            return provider.project(token, projectId, target, controller.signal);
          },
          { signal: controller.signal },
        );
        sameConnection(result.access);
      });
    }
    for (const personId of payload.snapshot.assigneeIds)
      jobs.push(async () => {
        const result = await notionRead(
          env,
          actor,
          ports,
          (provider, token) => {
            if (!provider.person) throw unavailable();
            return provider.person(token, personId, controller.signal);
          },
          { signal: controller.signal },
        );
        sameConnection(result.access);
      });
    let cursor = 0;
    const completed = await Promise.allSettled(
      Array.from({ length: Math.min(4, jobs.length) }, async () => {
        try {
          while (cursor < jobs.length) {
            controller.signal.throwIfAborted();
            await jobs[cursor++]!();
          }
        } catch (error) {
          abort();
          throw error;
        }
      }),
    );
    const failed = completed.find((result) => result.status === "rejected");
    if (failed?.status === "rejected") throw failed.reason;
    controller.signal.throwIfAborted();
    assertLiveService(env);
    const current = await notionAccess(env, actor, ports, expectedConnectionId);
    sameConnection(current);
    controller.signal.throwIfAborted();
    return current;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
    abort();
  }
}
