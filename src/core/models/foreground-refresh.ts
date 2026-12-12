import { createModel, effect, signal } from "@preact/signals-core";

export interface ForegroundRefreshRead {
  fresh: true;
  signal: AbortSignal;
}
export interface ForegroundRefreshReady {
  account: string;
  signal: AbortSignal;
  isCurrent(): boolean;
}
export interface ForegroundRefreshOptions {
  initiallyActive: boolean;
  /** Includes external credential/reset/sign-out operations. Never abort them. */
  pending(): boolean;
  /** True only for Session.refresh GET reconciliation, never credentials. */
  readPending(): boolean;
  externalFlow(): boolean;
  /** Identity only, e.g. primaryUser.id. This does not grant private access. */
  account(): string | null;
  isReady(account: string): boolean;
  /** Monotonic session revision, captured after our own refresh settles. */
  authority(): unknown;
  refresh(request: ForegroundRefreshRead): Promise<boolean>;
  suspend(): void;
  onReady?(request: ForegroundRefreshReady): void | Promise<void>;
  /** Must defer until the current credential promise/reactive settlement ends. */
  defer?(task: () => void): () => void;
}

/** Owns only explicit session GET reconciliation. An inactive epoch invalidates
 * its read and coalesces one replacement after that exact promise settles.
 * External reads are never aborted; a foreground epoch can queue one GET
 * after their pending read classification clears. Ordinary failures do not
 * create retry demand. Credentials and external OAuth are never replayed. */
export const ForegroundRefreshModel = createModel((options: ForegroundRefreshOptions) => {
  const running = signal(false),
    queued = signal(false);
  const defer =
    options.defer ??
    ((task) => {
      const timer = setTimeout(task, 0);
      return () => clearTimeout(timer);
    });
  let active = options.initiallyActive,
    closed = false,
    epoch = 0,
    scheduled: (() => void) | null = null,
    readyController: AbortController | null = null;
  type Flight = {
    controller: AbortController;
    epoch: number;
    invalidated: boolean;
    account: string | null;
  };
  let flight: Flight | null = null;
  const blocked = () => options.pending() || options.externalFlow();
  function stopReady() {
    readyController?.abort();
    readyController = null;
  }
  function valid(read: Flight) {
    return (
      !closed &&
      active &&
      read.epoch === epoch &&
      !read.invalidated &&
      !read.controller.signal.aborted
    );
  }
  function currentReady(read: Flight, account: string, authority: unknown) {
    return (
      valid(read) &&
      Object.is(options.authority(), authority) &&
      !blocked() &&
      options.account() === account &&
      options.isReady(account)
    );
  }
  function scheduleQueued() {
    if (closed || !active || flight || !queued.peek() || blocked() || scheduled) return;
    scheduled = defer(() => {
      scheduled = null;
      if (closed || !active || flight || !queued.peek() || blocked()) return;
      start();
    });
  }
  function start() {
    if (closed || !active || flight || blocked()) return false;
    stopReady();
    epoch++;
    const read: Flight = {
      controller: new AbortController(),
      epoch,
      invalidated: false,
      account: options.account(),
    };
    flight = read;
    queued.value = false;
    running.value = true;
    let pending: Promise<boolean>;
    try {
      // Close the private gate synchronously before a foreground frame renders.
      pending = Promise.resolve(options.refresh({ fresh: true, signal: read.controller.signal }));
    } catch {
      pending = Promise.resolve(false);
    }
    void pending
      .then(
        (ok) => {
          const account = read.account,
            authority = options.authority();
          if (!ok || !account || !currentReady(read, account, authority)) return;
          readyController = read.controller;
          try {
            const result = options.onReady?.({
              account,
              signal: read.controller.signal,
              isCurrent: () => currentReady(read, account, authority),
            });
            // Membership loaders own their errors/authority. Do not retain the read
            // slot while an unrelated membership request remains pending.
            if (result) void Promise.resolve(result).catch(() => {});
          } catch {
            /* The caller's models retain their own failure state. */
          }
        },
        () => {},
      )
      .finally(() => {
        if (flight !== read) return;
        flight = null;
        running.value = false;
        // Only a foreground-invalidated owned read leaves this demand set.
        // An ordinary false/rejected result does not create a retry loop.
        scheduleQueued();
      });
    return true;
  }
  effect(() => () => {
    closed = true;
    epoch++;
    scheduled?.();
    scheduled = null;
    stopReady();
    flight?.controller.abort();
    queued.value = false;
    running.value = false;
  });
  return {
    running,
    queued,
    requestRefresh: start,
    setActive(next: boolean) {
      if (closed) return;
      if (!next) {
        active = false;
        epoch++;
        scheduled?.();
        scheduled = null;
        stopReady();
        if (flight) {
          flight.invalidated = true;
          queued.value = true;
          // This signal belongs only to our GET, never a credential mutation.
          flight.controller.abort();
        }
        options.suspend();
        return;
      }
      if (active) {
        scheduleQueued();
        return;
      }
      active = true;
      epoch++;
      if (flight) return;
      // A foreground epoch also invalidates external native GET reads. We do
      // not own/abort them; wait for their pending classification to settle.
      if (options.pending() && options.readPending() && !options.externalFlow())
        queued.value = true;
      if (queued.peek()) scheduleQueued();
      else start();
    },
    notifyExternalState() {
      if (closed) return;
      if (blocked()) stopReady();
      // External work becoming idle is not itself a fresh-read demand.
      scheduleQueued();
    },
  };
});
export type ForegroundRefreshModel = InstanceType<typeof ForegroundRefreshModel>;
