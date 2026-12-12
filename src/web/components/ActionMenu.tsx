import type { ComponentChildren } from "preact";
import { useEffect, useId, useRef } from "preact/hooks";
import { ChevronDown } from "lucide-preact";

/** Matches `.action-menu-panel` width in style.css. */
const WIDTH = 240,
  GAP = 6,
  EDGE = 8;

/**
 * A button that folds a short list of actions out as a floating panel. It uses
 * the native popover, so Escape and outside clicks close it and focus returns
 * to the button. Children receive `close` to dismiss the panel after an action.
 */
export function ActionMenu({
  label,
  icon,
  busy,
  class: className = "",
  children,
}: {
  label: string;
  /** Shown before the label; narrow layouts may show only the icon (the label stays its name). */
  icon?: ComponentChildren;
  /** An action chosen from this menu is running: the button shows the spinner. */
  busy?: boolean;
  class?: string;
  children: (close: () => void) => ComponentChildren;
}) {
  const id = useId();
  const button = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);

  // Placement needs only the button's box, so it runs before the panel paints.
  function place() {
    const anchor = button.current?.getBoundingClientRect(),
      panel = menu.current;
    if (!anchor || !panel) return;
    const below = window.innerHeight - anchor.bottom - GAP - EDGE,
      above = anchor.top - GAP - EDGE;
    // The panel has a fixed CSS width, so it is known before the panel shows.
    const right = window.innerWidth - WIDTH - EDGE;
    panel.style.left = `${Math.max(EDGE, Math.min(anchor.left, right))}px`;
    // A hidden panel has no height yet; estimate it from its rows (≤44px each).
    const needed = panel.childElementCount * 44 + 14;
    if (below >= needed || below >= above) {
      panel.style.top = `${anchor.bottom + GAP}px`;
      panel.style.bottom = "auto";
      panel.style.maxHeight = `${below}px`;
    } else {
      panel.style.top = "auto";
      panel.style.bottom = `${window.innerHeight - anchor.top + GAP}px`;
      panel.style.maxHeight = `${above}px`;
    }
  }
  // By id rather than ref: `close` is handed to children during render.
  const close = () => document.getElementById(id)?.hidePopover();

  // The panel is fixed to the viewport; follow the button while the reader scrolls.
  useEffect(() => {
    const panel = menu.current;
    if (!panel) return;
    const follow = () => {
      if (panel.matches(":popover-open")) place();
    };
    window.addEventListener("scroll", follow, { capture: true, passive: true });
    window.addEventListener("resize", follow);
    return () => {
      window.removeEventListener("scroll", follow, { capture: true });
      window.removeEventListener("resize", follow);
    };
  }, []);

  return (
    <div class={`action-menu ${className}`}>
      <button
        ref={button}
        type="button"
        class="quiet-button action-menu-button"
        popovertarget={id}
        aria-label={icon ? label : undefined}
        aria-busy={busy || undefined}
        disabled={busy}
      >
        {icon}
        <span class="action-menu-label">{label}</span>
        <ChevronDown size={14} aria-hidden="true" />
      </button>
      <div
        ref={menu}
        id={id}
        class="action-menu-panel"
        popover="auto"
        aria-label={label}
        onBeforeToggle={(event) => {
          if (event.newState === "open") place();
        }}
      >
        {children(close)}
      </div>
    </div>
  );
}
