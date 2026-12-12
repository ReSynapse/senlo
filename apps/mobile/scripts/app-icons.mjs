// Draws the phone app's icon files from one definition of the ReSynapse mark
// (DESIGN.md "Brand mark"; same geometry as BrandMark in src/calm.tsx). Run
// `node apps/mobile/scripts/app-icons.mjs` from the repository root after
// changing the mark and commit the outputs; nothing renders these at build time.
// Uses Playwright's Chromium from the root package (`npm run tophat:install`).
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const assets = join(dirname(fileURLToPath(import.meta.url)), "../assets");
const INK = "#05070d";

// The mark in a 512 box; its strokes span x 40–467, y 52–377 (centre 255, 215).
// `paint` is the stroke colour; `core` draws the glowing junction node, cut out
// of the strokes by a halo in `halo` (or a plain dot for one-colour icons).
// Icons draw 30% heavier strokes than the in-app mark so they hold at 40px.
const W = 1.3;
function mark({ paint = "url(#g)", core = "glow", halo = INK } = {}) {
  const defs = `<linearGradient id="g" gradientUnits="userSpaceOnUse" x1="140" y1="60" x2="470" y2="390"><stop offset="0" stop-color="#17d6ea"/><stop offset=".6" stop-color="#1f83ff"/><stop offset="1" stop-color="#6c37ff"/></linearGradient><radialGradient id="glow"><stop offset="0" stop-color="#67f3ff" stop-opacity=".7"/><stop offset="1" stop-color="#17d6ea" stop-opacity="0"/></radialGradient>`;
  const strokes = `<g fill="none" stroke="${paint}" stroke-width="${16 * W}" stroke-linecap="round" stroke-linejoin="round"><circle cx="174" cy="76" r="16"/><path d="M190 76H370A72 72 0 0 1 370 220H330"/><path d="M222 122L430 340"/><path d="M306 232L200 340"/><circle cx="442" cy="352" r="17"/><circle cx="188" cy="352" r="17"/></g><path d="M148 180H210M92 246H184M148 278H208M72 213H280" fill="none" stroke="${paint}" stroke-width="${10 * W}" stroke-linecap="round"/><g fill="${paint}"><circle cx="102" cy="180" r="${5 * W}"/><circle cx="126" cy="180" r="${5 * W}"/><circle cx="48" cy="213" r="${5 * W}"/><circle cx="70" cy="246" r="${5 * W}"/><circle cx="125" cy="278" r="${5 * W}"/></g>`;
  const node =
    core === "glow"
      ? `<circle cx="318" cy="220" r="27" fill="${halo}"/><circle cx="318" cy="220" r="46" fill="url(#glow)"/><circle cx="318" cy="220" r="14" fill="#c9fbff" stroke="#17d6ea" stroke-width="7"/>`
      : `<circle cx="318" cy="220" r="20" fill="${paint}"/>`;
  return { defs, body: strokes + node };
}

// Centre the mark's strokes in the 512 box at `scale`.
const placed = (body, scale) =>
  `<g transform="translate(256 256) scale(${scale}) translate(-255 -215)">${body}</g>`;

const svg = (body, defs = "") =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512"><defs>${defs}</defs>${body}</svg>`;

// A faint cyan glow behind the junction, like example.org's tiles.
const backdrop = `<radialGradient id="bg" cx=".56" cy=".46" r=".6"><stop offset="0" stop-color="#0f2136"/><stop offset="1" stop-color="${INK}"/></radialGradient>`;

// iOS light and Android legacy icon: full-bleed ink square; the system masks the corners.
function appIcon() {
  const m = mark();
  return svg(
    `<rect width="512" height="512" fill="url(#bg)"/>${placed(m.body, 0.8)}`,
    backdrop + m.defs,
  );
}

// iOS dark: no tile, the system supplies the dark background.
function iosDark() {
  const m = mark({ halo: "#000" });
  return svg(placed(m.body, 0.8), m.defs);
}

// One colour on transparent: iOS tinted (grayscale) and Android themed icons.
function mono(color, scale) {
  const m = mark({ paint: color, core: "solid" });
  return svg(placed(m.body, scale));
}

// Android adaptive foreground: 108dp canvas, 66dp safe circle; background is app.json's ink.
function androidForeground() {
  const m = mark();
  return svg(placed(m.body, 0.56), m.defs);
}

async function render(browser, markup, size, transparent) {
  const page = await browser.newPage({ viewport: { width: size, height: size } });
  await page.setContent(
    `<html><body style="margin:0;background:transparent"><div style="width:${size}px;height:${size}px">${markup.replace("<svg ", '<svg width="100%" height="100%" ')}</div></body></html>`,
  );
  const png = await page.screenshot({ omitBackground: transparent, type: "png" });
  await page.close();
  return png;
}

function write(name, data) {
  writeFileSync(join(assets, name), data);
  console.log(`apps/mobile/assets/${name}`);
}

const browser = await chromium.launch();
try {
  write("icon.png", await render(browser, appIcon(), 1024, false));
  write("icon-ios-dark.png", await render(browser, iosDark(), 1024, true));
  write("icon-ios-tinted.png", await render(browser, mono("#f2f2f2", 0.8), 1024, true));
  write("adaptive-icon.png", await render(browser, androidForeground(), 1024, true));
  write("adaptive-icon-monochrome.png", await render(browser, mono("#ffffff", 0.56), 1024, true));
} finally {
  await browser.close();
}
