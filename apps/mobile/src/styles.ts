import { useSyncExternalStore } from "react";
import { StyleSheet, useColorScheme } from "react-native";
import { themeChoice } from "./theme-choice";

// ReSynapse (DESIGN.md): dark ink first, cyan accent, blue for your own messages.
// Text keeps at least 4.5:1 and control borders 1.5:1 against their surface.
const light = {
  codePaper: "#ffffff",
  codeInk: "#000000",
  canvas: "#f8fafc",
  surface: "#ffffff",
  ink: "#0b101a",
  muted: "#526077",
  line: "#b8c2d3",
  accent: "#0b63ce",
  accentInk: "#ffffff",
  selection: "#e3f1fb",
  bubble: "#eef2f7",
  mine: "#0b63ce",
  mineInk: "#ffffff",
  draft: "#f2f8ff",
  draftEdge: "#1f83ff",
  danger: "#b42318",
  dangerSurface: "#fdecea",
  overlay: "rgba(5,7,13,0.42)",
};
const dark: typeof light = {
  codePaper: "#ffffff",
  codeInk: "#000000",
  canvas: "#05070d",
  surface: "#0b101a",
  ink: "#f8fafc",
  muted: "#8591a7",
  // line-strong: at least 1.5:1 against the surface, so control borders read.
  line: "#334869",
  accent: "#17d6ea",
  accentInk: "#05070d",
  selection: "#0e2a33",
  bubble: "#111827",
  mine: "#1769d6",
  mineInk: "#ffffff",
  draft: "#0d1726",
  draftEdge: "#1f83ff",
  danger: "#f87171",
  dangerSurface: "#3a1518",
  overlay: "rgba(0,0,0,0.66)",
};
const categoryLight = {
  sage: "#1d5a43",
  blue: "#24427a",
  amber: "#7a4a00",
  rose: "#8a2846",
  violet: "#3a2a8c",
};
const categoryDark = {
  sage: "#9fd4b8",
  blue: "#a9c2f2",
  amber: "#e8c27f",
  rose: "#f0a9bd",
  violet: "#c9bdf7",
};
const toneLight = {
  sage: "#e2f3ea",
  blue: "#e3ecff",
  amber: "#fff0d9",
  rose: "#ffe4ec",
  violet: "#ebe6ff",
};
const toneDark = {
  sage: "#1f3a2e",
  blue: "#1f2c47",
  amber: "#3a2d14",
  rose: "#40222c",
  violet: "#2c2547",
};
function styles(p: typeof light) {
  return StyleSheet.create({
    root: { flex: 1, backgroundColor: p.canvas },
    screen: { flex: 1 },
    content: { padding: 20, gap: 16 },
    row: { flexDirection: "row", alignItems: "center", gap: 10 },
    wrap: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
    grow: { flex: 1 },
    title: {
      fontSize: 24,
      fontWeight: "600",
      color: p.ink,
      letterSpacing: -0.6,
    },
    heading: { fontSize: 16, fontWeight: "600", color: p.ink },
    dialogTitle: { fontSize: 18, fontWeight: "600", color: p.ink },
    body: { color: p.ink, fontSize: 16, lineHeight: 25 },
    muted: { color: p.muted, fontSize: 14, lineHeight: 21 },
    label: { fontSize: 14, fontWeight: "500", color: p.ink, marginBottom: 7 },
    input: {
      borderWidth: 1,
      borderColor: p.line,
      borderRadius: 12,
      backgroundColor: p.surface,
      paddingHorizontal: 14,
      paddingVertical: 12,
      color: p.ink,
      fontSize: 16,
      minHeight: 48,
    },
    fieldError: { color: p.danger, marginTop: 5 },
    alert: {
      color: p.danger,
      backgroundColor: p.dangerSurface,
      padding: 14,
      borderRadius: 12,
      lineHeight: 21,
    },
    card: {
      padding: 18,
      gap: 10,
      backgroundColor: p.surface,
      borderWidth: 1,
      borderColor: p.line,
      borderRadius: 12,
    },
    // One 44pt pill family with Pill (calm.tsx); actions hug their label.
    button: {
      alignSelf: "flex-start",
      maxWidth: "100%",
      minHeight: 44,
      borderRadius: 999,
      paddingHorizontal: 16,
      paddingVertical: 10,
      alignItems: "center",
      justifyContent: "center",
      backgroundColor: p.accent,
    },
    quietButton: {
      backgroundColor: p.surface,
      borderWidth: 1,
      borderColor: p.line,
    },
    // Quiet red is a row's Remove; solid red confirms something that cannot be undone.
    dangerButton: { backgroundColor: "transparent", borderWidth: 0 },
    destructiveButton: { backgroundColor: p.danger },
    selected: { backgroundColor: p.selection, borderColor: p.accent },
    buttonDisabled: { opacity: 0.5 },
    buttonText: {
      color: p.accentInk,
      fontWeight: "600",
      fontSize: 15,
      flexShrink: 1,
      textAlign: "center",
    },
    quietText: { color: p.ink },
    link: { color: p.accent, textAlign: "center", fontSize: 15 },
    header: {
      paddingHorizontal: 20,
      paddingVertical: 14,
      borderBottomWidth: 1,
      borderColor: p.line,
      gap: 6,
    },
    // A dialog's title row: no hairline under it (DESIGN.md "Dialogs").
    dialogHeader: { paddingLeft: 24, paddingRight: 12, paddingTop: 12, paddingBottom: 4 },
    footer: {
      padding: 14,
      gap: 10,
      borderTopWidth: 1,
      borderColor: p.line,
      backgroundColor: p.surface,
    },
    message: {
      paddingHorizontal: 20,
      paddingVertical: 17,
      borderBottomWidth: 1,
      borderColor: p.line,
      gap: 6,
    },
    badge: { color: p.accent, fontSize: 12, fontWeight: "600" },
    avatar: {
      width: 36,
      height: 36,
      borderRadius: 18,
      alignItems: "center",
      justifyContent: "center",
    },
    avatarText: { fontSize: 13, fontWeight: "600" },
    bubble: {
      alignSelf: "flex-start",
      maxWidth: "88%",
      paddingHorizontal: 16,
      paddingVertical: 12,
      backgroundColor: p.bubble,
      borderRadius: 18,
      borderBottomLeftRadius: 4,
    },
    bubbleMine: {
      alignSelf: "flex-end",
      backgroundColor: p.mine,
      borderBottomLeftRadius: 18,
      borderBottomRightRadius: 4,
    },
    bubbleDraft: {
      alignSelf: "flex-end",
      backgroundColor: p.draft,
      borderWidth: 2,
      borderStyle: "dashed",
      borderColor: p.draftEdge,
      borderBottomLeftRadius: 18,
      borderBottomRightRadius: 4,
    },
    bubbleMineText: { color: p.mineInk },
    draftLabel: {
      alignSelf: "flex-end",
      color: p.muted,
      fontSize: 12,
      fontWeight: "600",
    },
    empty: { padding: 28, gap: 12 },
    dialogBackdrop: {
      flex: 1,
      backgroundColor: p.overlay,
      justifyContent: "center",
      padding: 20,
    },
    dialog: {
      backgroundColor: p.surface,
      borderRadius: 12,
      maxHeight: "90%",
      overflow: "hidden",
      borderWidth: 1,
      borderColor: p.line,
    },
  });
}
const lightStyles = styles(light),
  darkStyles = styles(dark);
/** The palette for the stored Theme choice (Settings); System follows the device. */
export function useTheme() {
  const choice = useSyncExternalStore(
    (change) => themeChoice.subscribe(change),
    () => themeChoice.value,
  );
  const system = useColorScheme();
  const isDark = choice === "system" ? system !== "light" : choice === "dark";
  return {
    colors: isDark ? dark : light,
    categoryColors: isDark ? categoryDark : categoryLight,
    toneColors: isDark ? toneDark : toneLight,
    ui: isDark ? darkStyles : lightStyles,
    isDark,
  };
}
