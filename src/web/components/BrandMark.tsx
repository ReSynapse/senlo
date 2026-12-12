import { useId } from "preact/hooks";

// The ReSynapse mark and the glyphs derived from Stream's bubble shapes
// (DESIGN.md "Brand mark" and "Icons"). Generated icon files come from
// scripts/brand-icons.mjs; keep both geometries in step.

/** The R synapse on a 58 × 58 grid: the R's strokes, its three nodes and the junction. */
export const MARK_R = [
  "M24 11H44A10 10 0 0 1 44 31H39",
  "M26.5 17L50.4 44.9",
  "M39 31L25.3 44.7",
] as const;
export const MARK_NODES = [
  [20.5, 11],
  [22.6, 47.4],
  [52.8, 47.6],
] as const;
/** Three speed lines on the left, each led by a dot. */
export const MARK_SPEED = "M6 24h0M11 24H22M2.5 31h0M7.5 31H30M7.5 38h0M12.5 38H24";
export const MARK_JUNCTION = [39, 31] as const;

/**
 * The R synapse: one cyan → blue → violet stroke with a glowing junction. The gradient
 * stops read `--mark-*` tokens, so the light theme deepens the cyan; forced colours draw
 * it in `CanvasText`.
 */
export function ReSynapseMark({
  size = 24,
  class: className,
  live = false,
}: {
  size?: number;
  class?: string;
  /** The boot screen's mark: strokes measure 1 for drawing in, plus a signal layer. */
  live?: boolean;
}) {
  const gradient = `rs-mark-${useId()}`;
  const [jx, jy] = MARK_JUNCTION;
  return (
    <svg
      class={`rs-mark${className ? ` ${className}` : ""}`}
      width={size}
      height={size}
      viewBox="0 0 58 58"
      fill="none"
      aria-hidden="true"
      focusable="false"
    >
      <defs>
        <linearGradient id={gradient} gradientUnits="userSpaceOnUse" x1="4" y1="6" x2="54" y2="52">
          <stop class="rs-mark-from" offset="0" />
          <stop class="rs-mark-via" offset="0.55" />
          <stop class="rs-mark-to" offset="1" />
        </linearGradient>
      </defs>
      <g
        class="rs-mark-lines"
        stroke={`url(#${gradient})`}
        stroke-width="4"
        stroke-linecap="round"
        stroke-linejoin="round"
      >
        {MARK_R.map((d) => (
          <path key={d} d={d} pathLength={live ? 1 : undefined} />
        ))}
        {MARK_NODES.map(([cx, cy]) => (
          <circle key={cx} cx={cx} cy={cy} r="3.4" />
        ))}
        <path class="rs-mark-speed" d={MARK_SPEED} stroke-width="3" />
      </g>
      {live ? (
        <g class="rs-mark-signal" stroke-width="4" stroke-linecap="round">
          {MARK_R.map((d) => (
            <path key={d} d={d} pathLength={1} />
          ))}
        </g>
      ) : null}
      <circle class="rs-mark-halo" cx={jx} cy={jy} r="7" />
      <circle class="rs-mark-core" cx={jx} cy={jy} r="3.9" />
    </svg>
  );
}

/**
 * The product name beside the mark: the brand on the first line and the product
 * ("Mail") as a small mono eyebrow under it, so "ReSynapse Mail" fits the rail.
 */
export function BrandName({ name }: { name: string }) {
  const [brand, ...rest] = name.split(" ");
  return (
    <span class="brand-name">
      <span>{brand}</span>
      {rest.length ? <span class="brand-product">{rest.join(" ")}</span> : null}
    </span>
  );
}

/**
 * A draft waiting for a person: your bubble in a dashed outline, matching how
 * drafts render in a conversation. Lucide-compatible props.
 */
export function DraftBubble({
  size = 24,
  strokeWidth = 2,
  class: className,
}: {
  size?: number | string;
  strokeWidth?: number | string;
  class?: string;
}) {
  return (
    <svg
      class={className}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width={strokeWidth}
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <path
        d="M9.5 5H14.5A6.5 6.5 0 0 1 21 11.5V16.5A1.5 1.5 0 0 1 19.5 18H9.5A6.5 6.5 0 0 1 9.5 5Z"
        stroke-dasharray="3.4 2.6"
      />
    </svg>
  );
}
