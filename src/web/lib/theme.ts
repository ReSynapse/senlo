import { effect, signal } from "@preact/signals";

// Presentation only: the colour theme on this device (DESIGN.md "Theme", ADR 0257).
// public/theme.js applies the same choice before first paint; keep the key, the
// default and the resolution in step with it.
export const THEME_KEY = "senlo:theme:v1";

export type ThemeChoice = "dark" | "light" | "system";
export type Theme = "dark" | "light";

export const THEME_CHOICES: readonly { value: ThemeChoice; label: string }[] = [
  { value: "dark", label: "Dark" },
  { value: "light", label: "Light" },
  { value: "system", label: "System" },
];

/** The page colour of each theme, for the browser's `theme-color`. */
export const THEME_CANVAS: Record<Theme, string> = { dark: "#070a12", light: "#f3f6fa" };

/** Anything unknown or missing is the ReSynapse default: dark. */
export function parseThemeChoice(value: unknown): ThemeChoice {
  return value === "light" || value === "system" ? value : "dark";
}

export function resolveTheme(choice: ThemeChoice, systemPrefersLight: boolean): Theme {
  if (choice === "system") return systemPrefersLight ? "light" : "dark";
  return choice;
}

function read(): ThemeChoice {
  try {
    return parseThemeChoice(localStorage.getItem(THEME_KEY));
  } catch {
    return "dark";
  }
}

export const themeChoice = signal<ThemeChoice>(read());

export function setThemeChoice(choice: ThemeChoice) {
  themeChoice.value = choice;
  try {
    if (choice === "dark") localStorage.removeItem(THEME_KEY);
    else localStorage.setItem(THEME_KEY, choice);
  } catch {
    // Without storage the choice lasts until reload.
  }
}

/** Keeps `<html data-theme>` and `theme-color` on the chosen theme, following the system when asked. */
export function installTheme() {
  const media = globalThis.matchMedia?.("(prefers-color-scheme: light)");
  const systemLight = signal(media?.matches ?? false);
  media?.addEventListener("change", (event) => (systemLight.value = event.matches));
  effect(() => {
    const theme = resolveTheme(themeChoice.value, systemLight.value);
    document.documentElement.dataset.theme = theme;
    document
      .querySelector('meta[name="theme-color"]')
      ?.setAttribute("content", THEME_CANVAS[theme]);
  });
}
