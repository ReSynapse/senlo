import { useEffect, useRef } from "preact/hooks";

/** A text field keeps its caret: a reload may disable it while the person types. */
function typing() {
  const active = document.activeElement;
  if (!(active instanceof HTMLElement)) return false;
  if (active.isContentEditable || active instanceof HTMLTextAreaElement) return true;
  return (
    active instanceof HTMLInputElement &&
    !["button", "checkbox", "radio", "submit", "reset", "file", "range", "color"].includes(
      active.type,
    )
  );
}

/**
 * Settings pages keep their data fresh without a Refresh button: `load` runs
 * when the person returns to the tab (visibility or window focus). A return
 * is ignored while the previous load is pending, while a text field has focus
 * or while `when()` is false (busy, unsaved edits, an open review).
 */
export function useRefreshOnReturn(load: () => unknown, when: () => boolean = () => true) {
  const latest = useRef({ load, when });
  latest.current = { load, when };
  useEffect(() => {
    let pending = false;
    const returned = () => {
      if (pending || document.visibilityState !== "visible" || typing()) return;
      if (!latest.current.when()) return;
      pending = true;
      void Promise.resolve()
        .then(() => latest.current.load())
        .catch(() => undefined)
        .finally(() => (pending = false));
    };
    window.addEventListener("focus", returned);
    document.addEventListener("visibilitychange", returned);
    return () => {
      window.removeEventListener("focus", returned);
      document.removeEventListener("visibilitychange", returned);
    };
  }, []);
}
