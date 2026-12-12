// Applies the stored colour theme before first paint, so the page never flashes the
// other one (ADR 0257). A same-origin file because the CSP allows no inline script.
// src/web/lib/theme.ts owns the model; keep the key, default and resolution in step.
(function () {
  var choice = "dark";
  try {
    var stored = localStorage.getItem("senlo:theme:v1");
    if (stored === "light" || stored === "system") choice = stored;
  } catch {
    // Without storage the default applies.
  }
  var light =
    choice === "light" ||
    (choice === "system" && window.matchMedia("(prefers-color-scheme: light)").matches);
  var theme = light ? "light" : "dark";
  document.documentElement.dataset.theme = theme;
  var meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute("content", light ? "#f3f6fa" : "#070a12");
})();
