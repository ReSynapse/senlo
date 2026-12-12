import { Show } from "@preact/signals/utils";
import { useEffect, useRef } from "preact/hooks";
import type { HumanCheck } from "../../core/models/human-check.ts";
import { HUMAN_CHECK_PAGES, loadTurnstile } from "../lib/turnstile.ts";
import { Alert } from "./Alert.tsx";

/**
 * Cloudflare Turnstile for one form. Only the pages in HUMAN_CHECK_PAGES may
 * load Cloudflare's script (public/_headers). Links to them load a fresh document
 * (CLIENT_ROUTED); a programmatic route here reloads once for the same reason.
 */
export function HumanCheckWidget({ check, action }: { check: HumanCheck; action: string }) {
  const container = useRef<HTMLDivElement>(null);
  const siteKey = check.siteKey.value;
  useEffect(() => {
    if (!siteKey || !container.current) return;
    const path = location.pathname;
    if (!HUMAN_CHECK_PAGES.includes(path)) return;
    const entry = performance.getEntriesByType("navigation")[0] as
      | PerformanceNavigationTiming
      | undefined;
    if (entry && new URL(entry.name).pathname !== path) {
      location.replace(location.href);
      return;
    }
    let widget: string | undefined,
      closed = false;
    const unavailable =
      "The security check couldn't load. Check your connection and reload the page.";
    const stopReset = check.onReset(() => {
      if (widget !== undefined) window.turnstile?.reset(widget);
    });
    loadTurnstile().then(
      (turnstile) => {
        if (closed || !container.current) return;
        widget = turnstile.render(container.current, {
          sitekey: siteKey,
          action,
          theme: "auto",
          size: "flexible",
          callback: (token) => check.issued(token),
          "expired-callback": () => check.expired(),
          "error-callback": () => {
            check.failed("The security check didn't pass. Wait a moment or reload the page.");
            return true;
          },
        });
      },
      () => {
        if (!closed) check.failed(unavailable);
      },
    );
    return () => {
      closed = true;
      stopReset();
      if (widget !== undefined) window.turnstile?.remove(widget);
      check.expired();
    };
  }, [check, siteKey, action]);
  if (!siteKey) return null;
  return (
    <div class="flex flex-col gap-2">
      <div ref={container} class={check.failure.value ? undefined : "min-h-[65px]"} />
      <Show when={check.failure}>{(message) => <Alert>{message}</Alert>}</Show>
    </div>
  );
}
