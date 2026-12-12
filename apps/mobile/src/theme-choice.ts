import { signal } from "@preact/signals-core";
import { storageAdapter } from "@better-auth/expo/client";
import * as SecureStore from "expo-secure-store";
import { Appearance } from "react-native";

// Dark by default in the ReSynapse look; Light and System are this device's choice,
// like the undo-send window (send-preferences.ts).
export const THEME_CHOICES = ["dark", "light", "system"] as const;
export type ThemeChoice = (typeof THEME_CHOICES)[number];

const storage = storageAdapter(SecureStore),
  KEY = "senlo.theme.v1";

function read(): ThemeChoice {
  try {
    const value = storage.getItem(KEY);
    return THEME_CHOICES.includes(value as ThemeChoice) ? (value as ThemeChoice) : "dark";
  } catch {
    return "dark";
  }
}

export const themeChoice = signal<ThemeChoice>(read());

// Native pickers, alerts and the keyboard follow the same choice.
function apply(choice: ThemeChoice) {
  try {
    Appearance.setColorScheme(choice === "system" ? "unspecified" : choice);
  } catch {
    // Platforms without an override keep the system appearance for native controls.
  }
}
apply(themeChoice.value);

export function setThemeChoice(choice: ThemeChoice) {
  themeChoice.value = choice;
  apply(choice);
  try {
    storage.setItem(KEY, choice);
  } catch {
    // Without storage the choice lasts until the app restarts.
  }
}
