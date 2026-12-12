import assert from "node:assert/strict";
import { test } from "node:test";
import { swipeClaims, swipeCommits, trackSwipe } from "../../src/web/lib/swipe.ts";

test("a swipe claims the touch only once it is clearly sideways to the right", () => {
  assert.equal(swipeClaims(6, 2), null);
  assert.equal(swipeClaims(30, 8), true);
  assert.equal(swipeClaims(14, 20), false);
  assert.equal(swipeClaims(20, 19), false);
  assert.equal(swipeClaims(-30, 8), false);
});

function touch(type: string, points: Array<[number, number]>, at: number) {
  const event = new Event(type, { cancelable: true });
  const touches = points.map(([screenX, screenY]) => ({ screenX, screenY }));
  Object.defineProperties(event, {
    touches: { value: touches },
    timeStamp: { value: at },
  });
  return event;
}

function drag(target: EventTarget, step: number) {
  const moves: Event[] = [];
  target.dispatchEvent(touch("touchstart", [[100, 100]], 0));
  for (let i = 1; i <= 6; i++) {
    const move = touch("touchmove", [[100 + i * step, 101]], i * 16);
    target.dispatchEvent(move);
    moves.push(move);
  }
  target.dispatchEvent(touch("touchend", [], 120));
  return moves;
}

test("only a rightward swipe takes over the touch; a leftward one stays native scrolling", () => {
  const target = new EventTarget();
  const seen: string[] = [];
  const stop = trackSwipe(target, {
    enabled: () => true,
    width: () => 390,
    move: (dx) => seen.push(`move ${dx}`),
    end: (commit) => seen.push(`end ${commit}`),
  });

  const left = drag(target, -30);
  assert.equal(
    left.some((move) => move.defaultPrevented),
    false,
  );
  assert.deepEqual(seen, []);

  const right = drag(target, 30);
  assert.equal(right.at(-1)!.defaultPrevented, true);
  assert.equal(seen.at(-1), "end true");
  stop();
});

test("a rightward swipe commits past a third of the width or on a flick", () => {
  assert.equal(swipeCommits(140, 390, 600), true);
  assert.equal(swipeCommits(100, 390, 600), false);
  assert.equal(swipeCommits(60, 390, 80), true);
  assert.equal(swipeCommits(-200, 390, 80), false);
  // A wide surface caps the distance, a narrow one keeps a floor.
  assert.equal(swipeCommits(160, 1200, 900), true);
  assert.equal(swipeCommits(50, 120, 900), false);
});

test("a pinch-zoomed page pans instead of swiping", () => {
  const target = new EventTarget();
  const seen: boolean[] = [];
  const stop = trackSwipe(target, {
    enabled: () => true,
    width: () => 390,
    move: () => {},
    end: (commit) => seen.push(commit),
  });
  Object.defineProperty(globalThis, "visualViewport", {
    value: { scale: 2 },
    configurable: true,
  });
  try {
    const moves = drag(target, 30);
    assert.equal(
      moves.some((move) => move.defaultPrevented),
      false,
    );
    assert.deepEqual(seen, []);
  } finally {
    delete (globalThis as { visualViewport?: unknown }).visualViewport;
    stop();
  }
});
