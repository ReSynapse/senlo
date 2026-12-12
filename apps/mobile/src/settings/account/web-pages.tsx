import { Text, View } from "react-native";
import * as WebBrowser from "expo-web-browser";
import { BETA_SURFACES } from "../../../../../src/core/product-surfaces.ts";
import { API_URL } from "../../config";
import { useTheme } from "../../styles";

/** Opens one of the website's public pages (terms, sign-up, reset) in the in-app browser. */
export function openWebPage(path: string) {
  return WebBrowser.openBrowserAsync(new URL(path, API_URL).href).then(
    () => true,
    () => false,
  );
}

/** The website's host, for labels such as "Continue on mail.example.org". */
export const webHost = new URL(API_URL).host;

/** The three policy pages, as links under a terms checkbox, while the public site is open. */
export function TermsLinks() {
  const { ui, colors } = useTheme();
  // Without the public site these pages are Not found (ADR 0254).
  if (!BETA_SURFACES.publicSite) return null;
  return (
    <View style={ui.wrap}>
      {(
        [
          ["Terms", "/terms"],
          ["Acceptable Use Policy", "/acceptable-use"],
          ["Privacy Policy", "/privacy"],
        ] as const
      ).map(([label, path]) => (
        <Text
          key={path}
          accessibilityRole="link"
          onPress={() => void openWebPage(path)}
          suppressHighlighting
          style={[
            ui.muted,
            {
              color: colors.accent,
              textDecorationLine: "underline",
              paddingVertical: 12,
              minHeight: 44,
            },
          ]}
        >
          {label}
        </Text>
      ))}
    </View>
  );
}
