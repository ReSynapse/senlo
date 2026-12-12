import type { ReadonlySignal } from "@preact/signals-core";
import type { NativeArchiveSelection } from "./native-archive-selection";

export interface NativeArchiveLifetime {
  generation: number;
  controller: AbortController;
  selected: NativeArchiveSelection | null;
  provisional: NativeArchiveSelection | null;
  /** Set only after fresh authority and owned journal/settings are settled. */
  preparedContext: string | null;
}
export interface NativeArchiveInvalidation {
  cleared(): void;
  failed(error: unknown): void;
}
/** Fresh account/membership reads may replace transient model context. After
 * restoring the owned journal/settings, pin that exact settled context before
 * any lengthy native preparation. A later revision cannot become a fresh review. */
export function createNativeArchiveAdmissionFence(
  isCurrent: () => boolean,
  context: () => string | null,
) {
  let settled: string | undefined;
  const current = () => isCurrent() && (settled === undefined || context() === settled);
  return {
    current,
    settle() {
      if (!current()) return false;
      const value = context();
      if (!value) return false;
      if (settled === undefined) settled = value;
      return current();
    },
  };
}
export function createNativeArchiveLifetime(): NativeArchiveLifetime {
  return {
    generation: 0,
    controller: new AbortController(),
    selected: null,
    provisional: null,
    preparedContext: null,
  };
}
function release(
  state: NativeArchiveLifetime,
  selection: NativeArchiveSelection | null,
  callbacks: NativeArchiveInvalidation,
) {
  const generation = state.generation;
  if (selection)
    void selection.dispose().catch((error) => {
      if (generation === state.generation) callbacks.failed(error);
    });
}
/** Native lifetimes only. Shared model context changes already cancel/reload
 * their own requests; calling model.stop here would cancel that new loading. */
export function invalidateNativeArchiveSelection(
  state: NativeArchiveLifetime,
  callbacks: NativeArchiveInvalidation,
) {
  state.generation++;
  state.preparedContext = null;
  state.controller.abort();
  state.controller = new AbortController();
  release(state, state.selected, callbacks);
  release(state, state.provisional, callbacks);
  state.selected = null;
  state.provisional = null;
  callbacks.cleared();
}
export function watchNativeArchiveAuthority(
  state: NativeArchiveLifetime,
  pickerScope: ReadonlySignal<string | null>,
  context: ReadonlySignal<string | null>,
  callbacks: NativeArchiveInvalidation & { resetError(): void },
  observe: (work: () => void) => () => void,
) {
  const picker = observe(() => {
    void pickerScope.value;
    invalidateNativeArchiveSelection(state, callbacks);
    callbacks.resetError();
  });
  const review = observe(() => {
    const live = context.value;
    // A pending membership refresh may reset the model and return to the SAME
    // context string before a native await settles. Cancel at the transition,
    // rather than relying only on an equality check after the await.
    if (state.provisional && state.preparedContext !== null && live !== state.preparedContext) {
      invalidateNativeArchiveSelection(state, callbacks);
      return;
    }
    // Fresh session verification may retain an unadmitted picker result, but
    // never an old admitted review. Account/role/background uses pickerScope.
    if (state.selected) {
      release(state, state.selected, callbacks);
      state.selected = null;
      callbacks.cleared();
    }
  });
  return () => {
    review();
    picker();
  };
}
