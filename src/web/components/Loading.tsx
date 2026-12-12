import type { ComponentChildren } from "preact";
import { useSignal } from "@preact/signals";
import { ReSynapseMark } from "./BrandMark.tsx";

/**
 * Calm loading indicators (DESIGN.md "Loading"). Each waits ~250ms before it
 * appears, so fast loads never flash, and sits still under reduced motion.
 */

/** Three typing dots, the conversation motif. Decorative; pair it with text. */
export function TypingDots() {
  return (
    <span class="typing-dots" aria-hidden="true">
      <i />
      <i />
      <i />
    </span>
  );
}

/** A status line for a section that is loading: a small typing bubble and its label. */
export function Loading({ label, class: className = "" }: { label: string; class?: string }) {
  return (
    <p role="status" class={`loading-line ${className}`}>
      <span class="loading-bubble">
        <TypingDots />
      </span>
      <span>{label}</span>
    </p>
  );
}

/** Quiet shapes of message rows while the first page of a list loads. */
export function MessageRowsSkeleton({ label, rows = 6 }: { label: string; rows?: number }) {
  return (
    <div class="rows-skeleton">
      <p role="status" class="sr-only">
        {label}
      </p>
      {Array.from({ length: rows }, (_, i) => (
        <div class="skeleton-row" style={{ "--i": i }} aria-hidden="true" key={i}>
          <span class="skeleton-shape round" />
          <span class="skeleton-lines">
            <span class="skeleton-shape" style={{ width: "36%" }} />
            <span class="skeleton-shape" style={{ width: "72%" }} />
            <span class="skeleton-shape faint" style={{ width: "90%" }} />
          </span>
        </div>
      ))}
    </div>
  );
}

/** A small floating pill over content that stays on screen while it refreshes. */
export function RefreshPill({ label, announce = true }: { label: string; announce?: boolean }) {
  return (
    <div class="refresh-pill-slot">
      <span class="refresh-pill" role={announce ? "status" : undefined}>
        <TypingDots />
        {label}
      </span>
    </div>
  );
}

/** When the static boot screen in index.html started, on the document timeline. */
let bootStart: number | undefined;

/**
 * How far the boot motion has run. The static screen starts it at first paint; the app's
 * screen continues from the same moment so the hand-over never restarts the animation.
 */
function bootClock() {
  const now = Number(document.timeline?.currentTime ?? performance.now());
  if (bootStart === undefined) {
    const start = document.querySelector("#boot .boot-aura")?.getAnimations?.()[0]?.startTime;
    bootStart = typeof start === "number" ? start : now;
  }
  return `${-Math.round(now - bootStart)}ms`;
}

/**
 * The one boot screen while the app finds the session (DESIGN.md "Loading"): the mark
 * draws itself, then a signal crosses the R and fires at its junction, over a slow aurora.
 * Pass `children` instead of a label when it failed (a message and Try again).
 */
export function BootScreen({ label, children }: { label?: string; children?: ComponentChildren }) {
  // Kept from the first render, while the static screen is still on the page.
  const clock = useSignal(bootClock()).value;
  return (
    <main class="boot-stage" style={{ "--boot-clock": clock }}>
      <div class="boot-emblem">
        <span class="boot-aura" aria-hidden="true" />
        <ReSynapseMark size={84} live />
      </div>
      <div class={`boot-caption${label ? "" : " boot-message"}`}>
        {label ? (
          <p role="status" class="boot-label">
            {label}
          </p>
        ) : (
          children
        )}
      </div>
    </main>
  );
}
