// The Worker's origin. A simulator can reach the host's localhost; a physical
// device needs the host's LAN IP, e.g. EXPO_PUBLIC_API_URL=http://192.168.1.20:5173
import * as Linking from "expo-linking";

export const API_URL = process.env.EXPO_PUBLIC_API_URL ?? "http://localhost:5173";

// Must match "scheme" in app.json and the trusted origin on the server
// (`${APP_SCHEME}://`); see docs/guides/react-native.md.
export const APP_SCHEME = "senlo";
export const RESET_CALLBACK_URL = Linking.createURL("reset-password");
export const VERIFIED_CALLBACK_URL = Linking.createURL("verified");
export const INVITATION_BASE_URL = Linking.createURL("accept-invitation");

// Explicit unfinished local journey; never enabled by hosted/public build defaults.
export const SOURCE_ARCHIVE_PREVIEW =
  __DEV__ && process.env.EXPO_PUBLIC_SOURCE_ARCHIVE_PREVIEW === "1";
