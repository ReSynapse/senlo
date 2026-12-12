import { h, type ComponentType } from "preact";
import { ErrorBoundary, lazy } from "preact-iso";

const RELOADED_AT = "senlo:chunk-reload";
const RELOAD_WINDOW_MS = 30_000;

/**
 * A page, view or panel loaded when it first renders. Its own boundary holds
 * the suspension, so the Router swaps routes at once as it did with eager
 * pages: the previous page unmounts (and runs its cleanup) on the URL change
 * instead of staying mounted, and reacting, while the next chunk loads.
 *
 * A deploy replaces hashed chunks, so a tab opened before it fails to import:
 * reload once to pick up the new build. A second failure within the window
 * renders a component that throws, so the app's error boundary reports it.
 */
export function lazyPage<P>(load: () => Promise<ComponentType<P>>): ComponentType<P> {
  const Page: ComponentType<P> = lazy(() =>
    load().catch((error: unknown): ComponentType<P> | Promise<never> => {
      if (reloadOnce()) return new Promise<never>(() => {});
      return () => {
        throw error;
      };
    }),
  );
  return (props: P) => h(ErrorBoundary, null, h(Page as ComponentType<object>, props as object));
}

function reloadOnce(): boolean {
  try {
    const last = Number(sessionStorage.getItem(RELOADED_AT));
    if (Date.now() - last < RELOAD_WINDOW_MS) return false;
    sessionStorage.setItem(RELOADED_AT, String(Date.now()));
  } catch {
    return false;
  }
  location.reload();
  return true;
}
