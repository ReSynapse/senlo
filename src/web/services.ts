import { sessionApiOptions } from "../core/auth/session-api.ts";
import { computed } from "@preact/signals";
import { ssoClient } from "@better-auth/sso/client";
import { createAuthClient } from "better-auth/client";
import { organizationClient } from "better-auth/client/plugins";
import { createContext } from "preact";
import { useContext } from "preact/hooks";
import { ApiError, createApiClient, type ApiClient } from "../core/api/client.ts";
import {
  betterAuthOrganizationPort,
  type OrganizationPort,
} from "../core/auth/organization-port.ts";
import { betterAuthPort, type AuthPort } from "../core/auth/port.ts";
import { OrganizationsModel } from "../core/models/organizations.ts";
import type { SsoPort } from "../core/models/login-flow.ts";
import { SessionModel } from "../core/models/session.ts";
import { AccountProtectionModel } from "../core/models/account-protection.ts";
import { createActionProofFetch } from "../core/auth/action-proof-fetch.ts";
import type { PasskeyPort } from "../core/auth/passkey-port.ts";
import { browserPasskeys } from "./lib/passkeys.ts";
import { getAccountSecurity } from "../core/contracts/account-security.ts";
import { draftRecovery } from "./lib/draft-recovery.ts";
import { sendIntentRecovery } from "./lib/send-intent-recovery.ts";
import { navigationContext } from "./lib/reader-url.ts";
import { browserEventCreationStore } from "./lib/event-creation-store.ts";
import type { EventCreationModel } from "../core/models/event-creation.ts";
import type { IntegrationsModel } from "../core/models/integrations.ts";
import type { ChatModel } from "../core/models/chat.ts";
import type { PushNotificationsModel } from "../core/models/push-notifications.ts";
import { pushDevice } from "./lib/push-device.ts";
import type { EventRemindersModel } from "../core/models/event-reminders.ts";
import type { CalendarsModel } from "../core/models/calendars.ts";
import type { QueryClient } from "../core/query/client.ts";

/** Every page's dependencies: the API, auth, session, workspaces and protection. */
export interface CoreServices {
  api: ApiClient;
  sso: SsoPort;
  auth: AuthPort;
  organizationPort: OrganizationPort;
  session: SessionModel;
  organizations: OrganizationsModel;
  protection: AccountProtectionModel;
  /** This browser's passkeys and security keys (ADR 0234). */
  passkeys: PasskeyPort;
}

/** Models only `/app` pages use (`app-services.ts`), loaded with those pages. */
export interface AppServices {
  eventCreations: EventCreationModel;
  integrations: IntegrationsModel;
  /** The tab's unsaved AI chat; cleared when the user or workspace changes. */
  chat: ChatModel;
  /** New-mail notifications for this browser; read when the Settings menu opens. */
  notifications: PushNotificationsModel;
  /** Calendar reminder choices and the reminders due now (ADR 0239). */
  reminders: EventRemindersModel;
  /** The workspace's calendars and which ones this person shows (ADR 0237). */
  calendars: CalendarsModel;
  /** Server-read cache shared by screen models; emptied whenever the account changes. */
  queries: QueryClient;
}

export interface Services extends CoreServices, AppServices {}

let loadApp: (() => Promise<void>) | undefined;

/**
 * Loads the app-only services of the tab's services. App routes await this
 * before rendering (app.tsx), so public pages never download them; reading one
 * of them earlier throws.
 */
export function loadAppServices(): Promise<void> {
  return loadApp ? loadApp() : Promise.reject(new Error("Create the services first."));
}

/**
 * App-lifetime dependencies. Tests and stories can build their own. The build's
 * prerenderer passes an origin: nothing here calls the network until a page acts.
 */
export function createServices(origin = window.location.origin): Services {
  let session: SessionModel,
    api: ApiClient,
    protection: AccountProtectionModel,
    organizations: OrganizationsModel;
  const protectedFetch = createActionProofFetch({
    origin,
    context: () =>
      JSON.stringify([
        session?.revision.peek() ?? 0,
        navigationContext(window.location.href),
        organizations?.activeId.peek(),
        organizations?.myRole.peek(),
        organizations?.switching.peek(),
      ]),
    authorize: (action, signal) => protection.requestActionProof(action, signal),
    restricted: () => {
      session.suspendProtection();
      void session.refresh({ fresh: true });
    },
  });
  const authClient = createAuthClient({
    basePath: "/api/auth",
    // Models validate context before navigation; the default redirect hook runs too early.
    disableDefaultFetchPlugins: true,
    fetchOptions: { customFetchImpl: protectedFetch },
    plugins: [organizationClient(), ssoClient()],
  });
  const auth = betterAuthPort(authClient, { verifiedCallbackURL: "/app?verified=1" });
  session = new SessionModel(
    auth,
    (request) => api.call(getAccountSecurity, { signal: request?.signal }),
    // Signing out also stops this browser's notifications (ADR 0223).
    [draftRecovery, sendIntentRecovery, browserEventCreationStore, pushDevice],
  );
  api = createApiClient({ baseUrl: "", fetch: protectedFetch, ...sessionApiOptions(session) });
  const sso: SsoPort = {
    async signIn(email, callbackPath, request) {
      const { data, error } = await authClient.signIn.sso({
        email,
        callbackURL: new URL(callbackPath, window.location.origin).href,
        fetchOptions: { signal: request.signal },
      });
      if (error)
        throw new ApiError(
          error.status,
          error.code?.toLowerCase() ?? "sso_error",
          error.message || "SSO sign-in failed.",
        );
      if (!data?.url)
        throw new ApiError(200, "contract_mismatch", "Could not start single sign-on.");
      const destination = new URL(data.url, window.location.origin);
      if (!["https:", "http:"].includes(destination.protocol))
        throw new ApiError(200, "contract_mismatch", "Could not start single sign-on.");
      return destination.href;
    },
  };
  protection = new AccountProtectionModel(api, session, sso, "/app?verified=1", browserPasskeys);
  const organizationPort = betterAuthOrganizationPort(authClient);
  organizations = new OrganizationsModel(
    organizationPort,
    computed(() => session.user.value?.id),
  );
  const core: CoreServices = {
    api,
    auth,
    organizationPort,
    session,
    organizations,
    protection,
    sso,
    passkeys: browserPasskeys,
  };
  let app: AppServices | undefined, loading: Promise<void> | undefined;
  loadApp = () =>
    (loading ??= import("./app-services.ts").then(
      (module) => {
        app ??= module.createAppServices(core);
      },
      (error: unknown) => {
        loading = undefined;
        throw error;
      },
    ));
  const loaded = () => {
    if (!app) throw new Error("App services are not loaded yet; await loadAppServices().");
    return app;
  };
  return {
    ...core,
    get eventCreations() {
      return loaded().eventCreations;
    },
    get integrations() {
      return loaded().integrations;
    },
    get chat() {
      return loaded().chat;
    },
    get reminders() {
      return loaded().reminders;
    },
    get calendars() {
      return loaded().calendars;
    },
    get queries() {
      return loaded().queries;
    },
    get notifications() {
      return loaded().notifications;
    },
  };
}

export const ServicesContext = createContext<Services | null>(null);

export function useServices(): Services {
  const services = useContext(ServicesContext);
  if (!services) throw new Error("useServices() needs a <ServicesContext.Provider>.");
  return services;
}
