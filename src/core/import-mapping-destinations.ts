/** Bounded current category reads. No cached definition or cursor is authority. */
import { effect, type ReadonlySignal } from "@preact/signals-core";
import { ApiError, type ApiClient } from "./api/client.ts";
import * as c from "./contracts/import-mapping-destinations.ts";
import type {
  ImportMappingReviewPorts,
  ImportMappingReviewAuthority,
} from "./models/import-mapping-review.ts";
export interface ImportMappingDestinationAuthority extends ImportMappingReviewAuthority {
  organizationId: string;
}
function aborted(): never {
  throw Object.assign(new Error("Import mapping destination review changed or stopped."), {
    name: "AbortError",
  });
}
function mismatch(): never {
  throw new ApiError(
    409,
    "mapping_destination_mismatch",
    "The category page does not match this workspace review. Refresh the choices.",
  );
}

export function createImportMappingDestinations(
  api: ApiClient,
  authority: ReadonlySignal<ImportMappingDestinationAuthority | null>,
  options: { signal?: AbortSignal; isCurrent?(): boolean } = {},
): ImportMappingReviewPorts["destinations"] {
  const lifetimeSignal = options.signal,
    isCurrent = options.isCurrent;
  async function request<T>(
    scope: string,
    signal: AbortSignal,
    work: (context: ImportMappingDestinationAuthority, signal: AbortSignal) => Promise<T>,
  ) {
    if (signal.aborted || lifetimeSignal?.aborted || isCurrent?.() === false) aborted();
    const live = authority.peek();
    if (!live?.canManage)
      throw new ApiError(
        403,
        "forbidden",
        "Only workspace owners and admins can review category destinations.",
      );
    if (
      scope !== live.scope ||
      !live.scope ||
      !live.key ||
      !live.organizationId ||
      live.organizationId.length > 512
    )
      mismatch();
    const captured = {
        scope: live.scope,
        key: live.key,
        organizationId: live.organizationId,
        canManage: live.canManage,
      },
      controller = new AbortController();
    const current = () => {
      const next = authority.peek();
      return (
        !controller.signal.aborted &&
        !signal.aborted &&
        !lifetimeSignal?.aborted &&
        isCurrent?.() !== false &&
        !!next?.canManage &&
        next.scope === captured.scope &&
        next.key === captured.key &&
        next.organizationId === captured.organizationId
      );
    };
    const abort = () => controller.abort();
    signal.addEventListener("abort", abort, { once: true });
    lifetimeSignal?.addEventListener("abort", abort, { once: true });
    const dispose = effect(() => {
      const next = authority.value;
      if (
        !next?.canManage ||
        next.scope !== captured.scope ||
        next.key !== captured.key ||
        next.organizationId !== captured.organizationId
      )
        controller.abort();
    });
    try {
      if (!current()) aborted();
      const result = await work(captured, controller.signal);
      if (!current()) aborted();
      return result;
    } catch (error) {
      if (!current()) aborted();
      throw error;
    } finally {
      dispose();
      signal.removeEventListener("abort", abort);
      lifetimeSignal?.removeEventListener("abort", abort);
    }
  }
  return {
    async page(input) {
      const scope = input.scope,
        after = input.after,
        limit = input.limit,
        signal = input.signal;
      if (limit !== 20)
        throw new ApiError(
          422,
          "invalid_mapping_destination_page",
          "Read at most 20 category destinations.",
        );
      let previous = after === null ? null : c.decodeImportMappingDestinationCursor(after);
      return request(scope, signal, async (context, signal) => {
        const result = await api.call(c.listImportMappingDestinations, {
          query: after === null ? {} : { after },
          signal,
        });
        if (result.organizationId !== context.organizationId || result.destinations.length > 20)
          mismatch();
        for (const row of result.destinations) {
          if (previous !== null && c.compareImportMappingDestinationIds(row.id, previous) <= 0)
            mismatch();
          previous = row.id;
        }
        if (
          result.nextCursor !== null &&
          (result.destinations.length !== 20 ||
            c.encodeImportMappingDestinationCursor(result.destinations.at(-1)!.id) !==
              result.nextCursor)
        )
          mismatch();
        return { scope, destinations: result.destinations, nextCursor: result.nextCursor };
      });
    },
    async get(input) {
      const scope = input.scope,
        id = c.importMappingDestinationId.parse(input.id),
        signal = input.signal;
      return request(scope, signal, async (context, signal) => {
        try {
          const result = await api.call(c.getImportMappingDestination, { params: { id }, signal });
          if (result.organizationId !== context.organizationId || result.destination.id !== id)
            mismatch();
          return { scope, destination: result.destination };
        } catch (error) {
          if (error instanceof ApiError && error.status === 404)
            return { scope, destination: null };
          throw error;
        }
      });
    },
  };
}
