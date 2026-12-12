import { effect } from "@preact/signals";
import { loadAppServices, type Services } from "../services.ts";

const appPath = (path: string) => path === "/app" || path.startsWith("/app/");

/**
 * Starts work the first app page would otherwise start only after its lazy chunk
 * arrives: the Mail chunk and the app-only services (when this browser was signed
 * in last time) and the workspace reads once the session settles signed in. Pages keep their own
 * triggers; this only moves the first one earlier, once, for `/app` paths.
 */
export function prefetchAppStartup(services: Services, path: string, expectSession: boolean) {
  if (!appPath(path)) return;
  // Same specifier as the route's lazyPage import, so the browser fetches it once.
  if (expectSession) {
    void import("../pages/Mail.tsx").catch(() => {});
    void loadAppServices().catch(() => {});
  }
  const { session, organizations } = services;
  let stop: (() => void) | undefined = undefined;
  let done = false;
  stop = effect(() => {
    const status = session.status.value;
    if (done || status === "unknown") return;
    done = true;
    // After this batch's effects: a new user resets the workspace model to idle,
    // which would discard a load started here.
    queueMicrotask(() => {
      stop?.();
      if (
        status === "signed-in" &&
        session.status.peek() === "signed-in" &&
        appPath(location.pathname) &&
        organizations.status.peek() === "idle" &&
        !organizations.busy.peek()
      )
        void organizations.load();
    });
  });
}
