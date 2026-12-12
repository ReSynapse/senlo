// Generates the web icon files from one definition of the ReSynapse mark
// (DESIGN.md "Brand mark", ADR 0257). Run `node scripts/brand-icons.mjs` after
// changing the mark and commit the outputs; nothing renders these at build time.
// The phone app's icons come from apps/mobile/scripts/app-icons.mjs, not here.
// Uses Playwright's Chromium (`npm run tophat:install`) to rasterise.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

// The owner's product name (ADR 0257); product.json drives the app's own copy.
const PRODUCT = "ReSynapse Mail";
const INK = "#05070d";
const INK_TOP = "#111827";
const CANVAS = "#070a12";
const CYAN = "#17d6ea";
const CYAN_DEEP = "#0bb8cf";
const BLUE = "#1f83ff";
const VIOLET = "#6c37ff";
const CORE = "#67f3ff";

// The R synapse on a 58 × 58 grid; the same geometry as ReSynapseMark in
// src/web/components/BrandMark.tsx.
const R = ["M24 11H44A10 10 0 0 1 44 31H39", "M26.5 17L50.4 44.9", "M39 31L25.3 44.7"];
const NODES = [
  [20.5, 11],
  [22.6, 47.4],
  [52.8, 47.6],
];
const SPEED = "M6 24h0M11 24H22M2.5 31h0M7.5 31H30M7.5 38h0M12.5 38H24";
const JUNCTION = [39, 31];

const gradient = (id, from = CYAN) =>
  `<linearGradient id="${id}" gradientUnits="userSpaceOnUse" x1="4" y1="6" x2="54" y2="52"><stop offset="0" stop-color="${from}"/><stop offset=".55" stop-color="${BLUE}"/><stop offset="1" stop-color="${VIOLET}"/></linearGradient>`;

/** The mark's strokes and junction. `speed` keeps the three speed lines (dropped at 16px). */
function mark({ id = "m", from = CYAN, core = CORE, width = 4, speed = true } = {}) {
  const [jx, jy] = JUNCTION;
  return {
    defs: gradient(id, from),
    body: `<g fill="none" stroke="url(#${id})" stroke-width="${width}" stroke-linecap="round" stroke-linejoin="round">${R.map((d) => `<path d="${d}"/>`).join("")}${NODES.map(([cx, cy]) => `<circle cx="${cx}" cy="${cy}" r="3.4"/>`).join("")}${speed ? `<path d="${SPEED}" stroke-width="${width * 0.75}"/>` : ""}</g><circle cx="${jx}" cy="${jy}" r="7" fill="${from}" opacity=".3"/><circle cx="${jx}" cy="${jy}" r="3.9" fill="${core}"/>`,
  };
}

const svg = (viewBox, body, defs = "") =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${viewBox}">${defs ? `<defs>${defs}</defs>` : ""}${body}</svg>`;

// Ink tile: the mark at ~62% of the edge (inside every mask's safe zone) over a
// soft cyan glow, as on example.org.
function tile({ rounded = false } = {}) {
  const m = mark({ width: 3.6 });
  const defs = `<linearGradient id="t" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${INK_TOP}"/><stop offset="1" stop-color="${INK}"/></linearGradient><radialGradient id="glow" cx=".55" cy=".52" r=".42"><stop offset="0" stop-color="${CYAN}" stop-opacity=".22"/><stop offset="1" stop-color="${CYAN}" stop-opacity="0"/></radialGradient>${m.defs}`;
  return svg(
    "0 0 512 512",
    `<rect width="512" height="512"${rounded ? ' rx="115"' : ""} fill="url(#t)"/><rect width="512" height="512"${rounded ? ' rx="115"' : ""} fill="url(#glow)"/><g transform="translate(97 99) scale(5.5)">${m.body}</g>`,
    defs,
  );
}

// Favicon: the R alone with heavier strokes so it reads at 16px; the deeper cyan
// holds on light tab strips and still glows on dark ones.
function favicon() {
  const m = mark({ from: CYAN_DEEP, core: CYAN, width: 5, speed: false });
  return svg("11 2.5 53 53", m.body, m.defs);
}

// ICO fallback: the same R on a small ink tile.
function icoTile() {
  const m = mark({ width: 5.5, speed: false });
  return svg(
    "0 0 512 512",
    `<rect width="512" height="512" rx="104" fill="${INK}"/><g transform="translate(-22 33) scale(7.6)">${m.body}</g>`,
    m.defs,
  );
}

// Share card for link previews (og:image, src/web/lib/head.ts), 1200×630: the
// lockup and the product line on the ReSynapse ink with a faint circuit grid.
const font = (file) =>
  `data:font/woff2;base64,${readFileSync(join(root, "src/web/fonts", file)).toString("base64")}`;
async function socialCard(browser) {
  const page = await browser.newPage({ viewport: { width: 1200, height: 630 } });
  const m = mark();
  await page.setContent(`<html><head><style>
@font-face { font-family: "Space Grotesk"; src: url(${font("space-grotesk-latin-wght-normal.woff2")}) format("woff2"); font-weight: 300 700; }
@font-face { font-family: "Inter Tight"; src: url(${font("inter-tight-latin-wght-normal.woff2")}) format("woff2"); font-weight: 100 900; }
@font-face { font-family: "JetBrains Mono"; src: url(${font("jetbrains-mono-latin-wght-normal.woff2")}) format("woff2"); font-weight: 100 800; }
body { margin: 0; width: 1200px; height: 630px; display: flex; flex-direction: column; justify-content: center;
  gap: 36px; padding: 0 96px; box-sizing: border-box; color: #f8fafc; font-family: "Inter Tight", sans-serif;
  background:
    radial-gradient(circle at 82% 30%, rgba(23,214,234,.16), transparent 34%),
    radial-gradient(circle at 12% 90%, rgba(108,55,255,.14), transparent 40%),
    linear-gradient(rgba(23,214,234,.05) 1px, transparent 1px) 0 0 / 48px 48px,
    linear-gradient(90deg, rgba(31,131,255,.05) 1px, transparent 1px) 0 0 / 48px 48px,
    ${CANVAS}; }
.brand { display: flex; align-items: center; gap: 22px; font-family: "Space Grotesk"; font-size: 44px; font-weight: 600; letter-spacing: -0.02em; }
.brand svg { width: 96px; height: 96px; }
.eyebrow { font-family: "JetBrains Mono"; font-size: 20px; letter-spacing: .16em; text-transform: uppercase; color: ${CYAN}; }
h1 { margin: 0; font-family: "Space Grotesk"; font-size: 80px; line-height: 1.04; font-weight: 600; letter-spacing: -0.03em; max-width: 980px; }
h1 em { font-style: normal; background: linear-gradient(90deg, ${CYAN}, ${BLUE} 58%, ${VIOLET}); -webkit-background-clip: text; color: transparent; }
p { margin: 0; font-size: 30px; color: #c8d2e2; }
</style></head><body>
<div class="brand">${svg("0 0 58 58", m.body, m.defs)}${PRODUCT}</div>
<h1>Mail that reads like a <em>conversation.</em></h1>
<p>Your assistant drafts. Only you press send.</p>
</body></html>`);
  await page.evaluate(() => document.fonts.ready);
  const png = await page.screenshot({ type: "png" });
  await page.close();
  return png;
}

async function render(browser, markup, size, { transparent = false } = {}) {
  const page = await browser.newPage({ viewport: { width: size, height: size } });
  await page.setContent(
    `<html><body style="margin:0;background:${transparent ? "transparent" : "#000"}"><div style="width:${size}px;height:${size}px">${markup.replace("<svg ", '<svg width="100%" height="100%" ')}</div></body></html>`,
  );
  const png = await page.screenshot({ omitBackground: transparent, type: "png" });
  await page.close();
  return png;
}

// ICO with embedded PNG images (supported by every current browser).
function ico(images) {
  const header = Buffer.alloc(6 + images.length * 16);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(images.length, 4);
  let offset = header.length;
  images.forEach(({ size, png }, i) => {
    const e = 6 + i * 16;
    header.writeUInt8(size >= 256 ? 0 : size, e);
    header.writeUInt8(size >= 256 ? 0 : size, e + 1);
    header.writeUInt16LE(1, e + 4);
    header.writeUInt16LE(32, e + 6);
    header.writeUInt32LE(png.length, e + 8);
    header.writeUInt32LE(offset, e + 12);
    offset += png.length;
  });
  return Buffer.concat([header, ...images.map((i) => i.png)]);
}

function write(path, data) {
  const full = join(root, path);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, data);
  console.log(path);
}

const manifest = {
  name: PRODUCT,
  short_name: "ReSynapse",
  start_url: "/app",
  scope: "/",
  display: "standalone",
  background_color: CANVAS,
  theme_color: CANVAS,
  icons: [
    { src: "/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
    { src: "/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
    { src: "/icon-maskable-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" },
    { src: "/favicon.svg", sizes: "any", type: "image/svg+xml", purpose: "any" },
  ],
};

const browser = await chromium.launch();
try {
  write("public/favicon.svg", favicon() + "\n");
  write(
    "public/favicon.ico",
    ico([
      { size: 16, png: await render(browser, icoTile(), 16, { transparent: true }) },
      { size: 32, png: await render(browser, icoTile(), 32, { transparent: true }) },
    ]),
  );
  write("public/apple-touch-icon.png", await render(browser, tile(), 180));
  write(
    "public/icon-192.png",
    await render(browser, tile({ rounded: true }), 192, { transparent: true }),
  );
  write(
    "public/icon-512.png",
    await render(browser, tile({ rounded: true }), 512, { transparent: true }),
  );
  write("public/icon-maskable-512.png", await render(browser, tile(), 512));
  write("public/manifest.webmanifest", JSON.stringify(manifest, null, 2) + "\n");
  write("public/og-image.png", await socialCard(browser));
} finally {
  await browser.close();
}
