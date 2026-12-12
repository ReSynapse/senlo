import { sessionApiOptions } from "../../../src/core/auth/session-api.ts";
import {
  expoClient,
  getCookie,
  getSetCookie,
  hasBetterAuthCookies,
  parseSetCookieHeader,
} from "@better-auth/expo/client";
import { createAuthClient } from "better-auth/client";
import * as SecureStore from "expo-secure-store";
import { uuid } from "expo-modules-core";
import { computed, signal } from "@preact/signals-core";
import { organizationClient } from "better-auth/client/plugins";
import { betterAuthOrganizationPort } from "../../../src/core/auth/organization-port.ts";
import { OrganizationsModel } from "../../../src/core/models/organizations.ts";
import { createApiClient, type ApiClient } from "../../../src/core/api/client.ts";
import { getAccountSecurity } from "../../../src/core/contracts/account-security.ts";
import { AccountProtectionModel } from "../../../src/core/models/account-protection.ts";
import { createActionProofFetch } from "../../../src/core/auth/action-proof-fetch.ts";
import { archiveSha256 } from "../../../src/core/archive-hash.ts";
import { betterAuthPort } from "../../../src/core/auth/port.ts";
import { SessionModel } from "../../../src/core/models/session.ts";
import { API_URL, APP_SCHEME, SOURCE_ARCHIVE_PREVIEW, VERIFIED_CALLBACK_URL } from "./config";
import { EventCreationModel } from "../../../src/core/models/event-creation.ts";
import { eventCreationContext } from "../../../src/core/models/event-creation-context.ts";
import { nativeEventCreationStore } from "./event-creation-store";
import { draftRecovery } from "./draft-recovery";
import { sendIntentRecovery } from "./send-intent-recovery";
import { createNativeSessionFetch, createNativeSessionStorage } from "./native-session-fetch";

// React Native has no browser cookie jar. The Expo plugin stores Better Auth's
// cookies in SecureStore and replays them on auth requests; the API client
// sends the same cookie on product requests.
let activeSession: SessionModel,
  activeApi: ApiClient,
  activeProtection: AccountProtectionModel,
  activeOrganizations: OrganizationsModel;
const nativeSecurityRevision = signal(0);
function nativeAuthorityContext() {
  return JSON.stringify([
    activeSession?.revision.peek() ?? 0,
    nativeSecurityRevision.peek(),
    activeOrganizations?.activeId.peek(),
    activeOrganizations?.myRole.peek(),
    activeOrganizations?.switching.peek(),
  ]);
}
const protectedFetch = createActionProofFetch({
  origin: API_URL,
  context: nativeAuthorityContext,
  authorize: (action, signal) => activeProtection.requestActionProof(action, signal),
  restricted: () => {
    activeSession.suspendProtection();
    void activeSession.refresh({ fresh: true });
  },
  // Hermes has no WebCrypto digest.
  sha256: archiveSha256,
});
// Reuse Expo's cookie parser, serialized SecureStore writes and notifications.
// Product security ceremonies rotate sessions outside the SDK's auth routes.
const nativeSessionStorage = createNativeSessionStorage(SecureStore);
const nativeExpo = expoClient({
  scheme: APP_SCHEME,
  storagePrefix: APP_SCHEME,
  storage: nativeSessionStorage.storage,
});
const originalCookieHooks = nativeExpo.fetchPlugins.map((plugin) => plugin.hooks.onSuccess);
const nativeSessionTransport = createNativeSessionFetch({
  origin: API_URL,
  fetch: protectedFetch,
  context: nativeAuthorityContext,
  getCookie: () => authClient.getCookie(),
  persist: async (context) => {
    const header = context.response.headers.get("set-cookie");
    if (!header || !hasBetterAuthCookies(header, "better-auth")) return;
    const storageFailures = nativeSessionStorage.failureRevision;
    for (const hook of originalCookieHooks) await hook(context);
    if (nativeSessionStorage.failureRevision !== storageFailures)
      throw new Error("Could not save the updated session. Sign in again.");
    // Expo logs failed storage updates instead of rejecting its hook. Read back
    // every cookie this response changes before reporting ceremony completion.
    const pairs = (value: string) =>
      new Map(
        value
          .split(/;\s*/)
          .filter(Boolean)
          .map((pair) => {
            const separator = pair.indexOf("=");
            return [pair.slice(0, separator), pair.slice(separator + 1)] as const;
          }),
      );
    const expected = pairs(getCookie(getSetCookie(header))),
      stored = pairs(await authClient.getCookie());
    for (const name of parseSetCookieHeader(header).keys()) {
      if (stored.get(name) !== expected.get(name))
        throw new Error("Could not save the updated session. Sign in again.");
    }
  },
});
for (const [index, plugin] of nativeExpo.fetchPlugins.entries()) {
  const hook = originalCookieHooks[index]!;
  plugin.hooks.onSuccess = (context) =>
    nativeSessionTransport.runSdk(context, async () => {
      const storageFailures = nativeSessionStorage.failureRevision;
      await hook(context);
      if (nativeSessionStorage.failureRevision !== storageFailures)
        throw new Error("Could not save the updated session. Sign in again.");
    });
}

export const authClient = createAuthClient({
  baseURL: API_URL,
  basePath: "/api/auth",
  fetchOptions: {
    customFetchImpl: nativeSessionTransport.sdkFetch,
    // The response itself carries dispatch authority in a private WeakMap.
    hookOptions: { cloneResponse: false },
  },
  plugins: [organizationClient(), nativeExpo],
});

export const auth = betterAuthPort(authClient, {
  verifiedCallbackURL: VERIFIED_CALLBACK_URL,
});
export const session = (activeSession = new SessionModel(
  auth,
  (request) => activeApi.call(getAccountSecurity, { signal: request?.signal }),
  [draftRecovery, sendIntentRecovery, nativeEventCreationStore],
));
export const organizationPort = betterAuthOrganizationPort(authClient);
export const organizations = (activeOrganizations = new OrganizationsModel(
  organizationPort,
  computed(() => session.user.value?.id),
));

export const api = (activeApi = createApiClient({
  baseUrl: API_URL,
  fetch: nativeSessionTransport.fetch,
  // "omit" keeps the native cookie store from adding or overriding cookies;
  // the session cookie comes only from SecureStore.
  credentials: "omit",
  headers: async (): Promise<Record<string, string>> => {
    const cookie = await authClient.getCookie();
    return cookie ? { Cookie: cookie } : {};
  },
  ...sessionApiOptions(session),
}));
export const eventCreations = new EventCreationModel(
  api,
  eventCreationContext(session, organizations),
  nativeEventCreationStore,
  () => uuid.v4(),
);
export const protection = (activeProtection = new AccountProtectionModel(
  api,
  session,
  undefined,
  VERIFIED_CALLBACK_URL,
));
export function suspendAccountSecurity() {
  nativeSecurityRevision.value++;
  protection.suspendInputs();
}

/** Durable ownership is independent of transient session/role/background authority. */
export const nativeSourceArchiveScope = computed(() => {
  const user = session.user.value,
    org = organizations.activeId.value,
    status = session.status.value;
  return user && org && status === "signed-in" ? JSON.stringify([user.id, org]) : null;
});
export const nativeSourceArchiveContext = computed(() => {
  const user = session.user.value,
    scope = nativeSourceArchiveScope.value,
    role = organizations.myRole.value,
    revision = session.revision.value,
    pending = session.pending.value,
    status = organizations.status.value,
    switching = organizations.switching.value,
    organizationBusy = organizations.busy.value;
  return SOURCE_ARCHIVE_PREVIEW &&
    scope &&
    user?.emailVerified &&
    ["owner", "admin"].includes(role ?? "") &&
    !pending &&
    status === "ready" &&
    !switching &&
    !organizationBusy
    ? `${scope}:${role}:${revision}`
    : null;
});
