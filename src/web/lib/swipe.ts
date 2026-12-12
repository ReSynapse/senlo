/**
 * Rightward swipes on touch screens: back from the reader, Trash from an inbox row.
 * Vertical scrolling stays native; a gesture claims the touch only once it is
 * clearly sideways, and commits past a share of the width or on a quick flick.
 */

/** Movement before a gesture picks an axis, so a tap or a scroll start stays one. */
const LOCK_PX = 10;
/** Sideways means clearly more across than down. */
const AXIS_RATIO = 1.2;
const FLICK_PX = 40;
const FLICK_PX_PER_MS = 0.5;

/**
 * Whether a touch that moved by (dx, dy) becomes the swipe: `true` once it is
 * clearly sideways to the right, `false` for vertical or leftward moves (they
 * stay native scrolling and panning), `null` while it is still too short to tell.
 */
export function swipeClaims(dx: number, dy: number): boolean | null {
  if (Math.max(Math.abs(dx), Math.abs(dy)) < LOCK_PX) return null;
  return dx > 0 && Math.abs(dx) > Math.abs(dy) * AXIS_RATIO;
}

/** A pinch-zoomed page pans with one finger, so it takes no swipes. */
function zoomedIn(): boolean {
  return (globalThis.visualViewport?.scale ?? 1) > 1.01;
}

/** A rightward swipe commits past 35% of the width (64–160 px), or on a flick past 40 px. */
export function swipeCommits(dx: number, width: number, ms: number): boolean {
  if (dx <= 0) return false;
  const distance = Math.min(160, Math.max(64, width * 0.35));
  return dx >= distance || (dx >= FLICK_PX && dx / Math.max(ms, 1) >= FLICK_PX_PER_MS);
}

/** Fields, editors and content scrolled sideways keep their own horizontal touch. */
function blocksSwipe(target: EventTarget | null): boolean {
  // A frame's nodes come from another realm, so node types are read, not `instanceof`.
  for (let node = target as Node | null; node; node = node.parentNode) {
    if (node.nodeType !== 1) continue;
    const el = node as Element;
    if (el.matches("input, textarea, [contenteditable]:not([contenteditable='false'])"))
      return true;
    // A rightward swipe scrolls content that is already scrolled sideways back first.
    if (el.scrollLeft > 0 && el.scrollWidth > el.clientWidth) return true;
  }
  return false;
}

export type SwipeHandlers = {
  /** Whether a touch starting now may become this swipe. */
  enabled: () => boolean;
  /** The width the commit distance is measured against. */
  width: () => number;
  /** The rightward offset while the finger moves (never negative). */
  move: (dx: number) => void;
  /** The finger lifted (or the touch was cancelled) after a sideways move. */
  end: (commit: boolean) => void;
};

/**
 * Follows one-finger rightward swipes on `target` (an element or a frame's
 * document). Screen coordinates keep the distance right when the moved surface
 * holds the touch, as a message frame does. Returns the cleanup.
 */
export function trackSwipe(target: EventTarget, handlers: SwipeHandlers): () => void {
  let start: { x: number; y: number; at: number } | null = null;
  /** Whether this touch is the swipe; `null` until it has moved far enough to tell. */
  let claimed: boolean | null = null;
  let dx = 0;
  let swiped = false;
  const reset = () => {
    start = null;
    claimed = null;
    dx = 0;
  };
  const onStart = (event: Event) => {
    const e = event as TouchEvent;
    reset();
    swiped = false;
    if (e.touches.length !== 1 || !handlers.enabled() || zoomedIn() || blocksSwipe(e.target))
      return;
    const touch = e.touches[0]!;
    start = { x: touch.screenX, y: touch.screenY, at: e.timeStamp };
  };
  const onMove = (event: Event) => {
    const e = event as TouchEvent;
    if (!start) return;
    if (e.touches.length !== 1) {
      if (claimed) handlers.end(false);
      reset();
      return;
    }
    const touch = e.touches[0]!;
    const x = touch.screenX - start.x,
      y = touch.screenY - start.y;
    claimed ??= swipeClaims(x, y);
    if (claimed === false) {
      reset();
      return;
    }
    if (!claimed) return;
    // Only a touch already claimed as a rightward swipe loses its default handling.
    if (e.cancelable) e.preventDefault();
    dx = Math.max(0, x);
    handlers.move(dx);
  };
  const onEnd = (event: Event) => {
    if (!start || !claimed) return reset();
    const commit =
      event.type === "touchend" && swipeCommits(dx, handlers.width(), event.timeStamp - start.at);
    swiped = true;
    reset();
    handlers.end(commit);
  };
  // A finished swipe is not a tap on what it started from.
  const onClick = (event: Event) => {
    if (!swiped) return;
    swiped = false;
    event.preventDefault();
    event.stopPropagation();
  };
  target.addEventListener("touchstart", onStart, { passive: true });
  target.addEventListener("touchmove", onMove, { passive: false });
  target.addEventListener("touchend", onEnd);
  target.addEventListener("touchcancel", onEnd);
  target.addEventListener("click", onClick, true);
  return () => {
    target.removeEventListener("touchstart", onStart);
    target.removeEventListener("touchmove", onMove);
    target.removeEventListener("touchend", onEnd);
    target.removeEventListener("touchcancel", onEnd);
    target.removeEventListener("click", onClick, true);
  };
}

/** Slides `surface` with the finger; `settle` animates it back or out. */
export function slide(surface: HTMLElement, dx: number) {
  surface.classList.add("is-swiping");
  surface.classList.remove("swipe-settle");
  surface.style.transform = dx ? `translateX(${dx}px)` : "";
}

/** Animates `surface` to `dx` (0 returns it), then runs `done`. */
export function settle(surface: HTMLElement, dx: number | string, done?: () => void) {
  surface.classList.remove("is-swiping");
  surface.classList.add("swipe-settle");
  surface.style.transform = dx ? `translateX(${typeof dx === "number" ? `${dx}px` : dx})` : "";
  const finish = () => {
    clearTimeout(timer);
    surface.removeEventListener("transitionend", finish);
    done?.();
  };
  // The timer covers reduced motion, where no transition runs.
  const timer = setTimeout(finish, 200);
  surface.addEventListener("transitionend", finish);
}

/** Puts a surface back where it was, with no animation. */
export function unslide(surface: HTMLElement) {
  surface.classList.remove("is-swiping", "swipe-settle");
  surface.style.transform = "";
}
