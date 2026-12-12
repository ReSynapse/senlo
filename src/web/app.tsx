import { signal } from "@preact/signals";
import { Component, type ComponentChildren, type ComponentType } from "preact";
import { LocationProvider, Route, Router, useLocation } from "preact-iso";
import { useEffect } from "preact/hooks";
import { MarketingLayout } from "./components/MarketingLayout.tsx";
import { CLIENT_ROUTED } from "./lib/turnstile.ts";
import { NotFound } from "./pages/NotFound.tsx";
import { loadAppServices, ServicesContext, type Services } from "./services.ts";
import { AccountProtectionGate } from "./components/AccountProtectionGate.tsx";
import { lazyPage } from "./lib/lazy-page.ts";
import { useDefaultHead } from "./lib/head.ts";
import { showRoute, surfaces } from "./lib/surfaces.ts";
import { onNotificationOpen } from "./lib/push-device.ts";

// Each page loads on first visit (lib/lazy-page.ts); the marketing layout and the
// session gate stay in the entry. App pages also wait for the app-only services,
// and those in AppLayout load the layout with them, so public pages download neither.
function appPage<P>(load: () => Promise<ComponentType<P>>) {
  return lazyPage(() => Promise.all([load(), loadAppServices()]).then(([page]) => page));
}
function inAppLayout(load: () => Promise<ComponentType>) {
  return lazyPage(() =>
    Promise.all([import("./components/AppLayout.tsx"), load(), loadAppServices()]).then(
      ([{ AppLayout }, Page]) =>
        () => (
          <AppLayout>
            <Page />
          </AppLayout>
        ),
    ),
  );
}
const AcceptAddress = lazyPage(() =>
  import("./pages/AcceptAddress.tsx").then((m) => m.AcceptAddress),
);
const AcceptInvitation = lazyPage(() =>
  import("./pages/AcceptInvitation.tsx").then((m) => m.AcceptInvitation),
);
const Billing = inAppLayout(() => import("./pages/Billing.tsx").then((m) => m.Billing));
const ForgotPassword = lazyPage(() =>
  import("./pages/ForgotPassword.tsx").then((m) => m.ForgotPassword),
);
const Landing = lazyPage(() => import("./pages/marketing/Landing.tsx").then((m) => m.Landing));
const Pricing = lazyPage(() => import("./pages/marketing/Pricing.tsx").then((m) => m.Pricing));
const AcceptableUse = lazyPage(() =>
  import("./pages/legal/AcceptableUse.tsx").then((m) => m.AcceptableUse),
);
const Privacy = lazyPage(() => import("./pages/legal/Privacy.tsx").then((m) => m.Privacy));
const Terms = lazyPage(() => import("./pages/legal/Terms.tsx").then((m) => m.Terms));
const NewOrganization = inAppLayout(() =>
  import("./pages/NewOrganization.tsx").then((m) => m.NewOrganization),
);
const Consent = lazyPage(() => import("./pages/Consent.tsx").then((m) => m.Consent));
const Mail = appPage(() => import("./pages/Mail.tsx").then((m) => m.Mail));
const Notion = inAppLayout(() => import("./pages/Notion.tsx").then((m) => m.Notion));
const ConfirmForwarding = lazyPage(() =>
  import("./pages/ConfirmForwarding.tsx").then((m) => m.ConfirmForwarding),
);
const LinkCheck = lazyPage(() => import("./pages/LinkCheck.tsx").then((m) => m.LinkCheck));
const ResetPassword = lazyPage(() =>
  import("./pages/ResetPassword.tsx").then((m) => m.ResetPassword),
);
const ResumeConnection = lazyPage(() =>
  import("./pages/ResumeConnection.tsx").then((m) => m.ResumeConnection),
);
const SignIn = lazyPage(() => import("./pages/SignIn.tsx").then((m) => m.SignIn));
const SignUp = lazyPage(() => import("./pages/SignUp.tsx").then((m) => m.SignUp));
const VerifyEmail = lazyPage(() => import("./pages/VerifyEmail.tsx").then((m) => m.VerifyEmail));

interface AppProps {
  services: Services;
  onError?: (error: unknown) => void;
}

function inLayout(Layout: ComponentType<{ children: ComponentChildren }>, Page: ComponentType) {
  return () => (
    <Layout>
      <Page />
    </Layout>
  );
}

// Public pages share the marketing header and footer; /app pages require a
// session and an active organization (AppLayout enforces both). Routes of a
// hidden surface (lib/surfaces.ts) are dropped and render Not found.
const allRoutes: [path: string, component: ComponentType][] = [
  // A single-owner build has no landing page: "/" opens the app, which asks to sign in.
  ["/", surfaces.publicSite ? inLayout(MarketingLayout, Landing) : OpenApp],
  ["/connect/resume", inLayout(MarketingLayout, ResumeConnection)],
  ["/consent", inLayout(MarketingLayout, Consent)],
  ["/pricing", inLayout(MarketingLayout, Pricing)],
  ["/terms", inLayout(MarketingLayout, Terms)],
  ["/privacy", inLayout(MarketingLayout, Privacy)],
  ["/acceptable-use", inLayout(MarketingLayout, AcceptableUse)],
  ["/sign-in", inLayout(MarketingLayout, SignIn)],
  ["/sign-up", inLayout(MarketingLayout, SignUp)],
  ["/verify-email", inLayout(MarketingLayout, VerifyEmail)],
  ["/forgot-password", inLayout(MarketingLayout, ForgotPassword)],
  ["/reset-password", inLayout(MarketingLayout, ResetPassword)],
  // Account security and the workspace pages share the mailbox shell (pages/mail/workspace-pages.ts).
  ["/account-security", Mail],
  ["/accept-invitation/:id", inLayout(MarketingLayout, AcceptInvitation)],
  ["/accept-address/:id", inLayout(MarketingLayout, AcceptAddress)],
  ["/app", Mail],
  ["/app/mail-transfer", Mail],
  ["/app/automations", Mail],
  ["/app/automations/forwarding", Mail],
  ["/app/mail-forwarding", Mail],
  ["/app/filters", Mail],
  ["/app/mail-settings", Mail],
  ["/app/tasks", Mail],
  ["/app/drive", Mail],
  ["/app/chat", Mail],
  ["/app/integrations", Mail],
  ["/app/notion", Notion],
  ["/forwarding/confirm", inLayout(MarketingLayout, ConfirmForwarding)],
  ["/link", inLayout(MarketingLayout, LinkCheck)],
  ["/app/team", Mail],
  ["/app/billing", Billing],
  ["/app/new-organization", NewOrganization],
  // Development-only pages stay inside this branch so production omits their chunks.
  ...(import.meta.env.DEV
    ? [
        [
          "/dev/mailbox",
          inLayout(
            MarketingLayout,
            lazyPage(() => import("./pages/DevMailbox.tsx").then((m) => m.DevMailbox)),
          ),
        ] as [string, ComponentType],
        [
          "/app/mail-transfer/preview",
          inAppLayout(() => import("./pages/SourceTransfer.tsx").then((m) => m.SourceTransfer)),
        ] as [string, ComponentType],
        [
          "/app/mail-transfer/mapping-preview",
          inAppLayout(() =>
            import("./pages/SourceMappingTransfer.tsx").then((m) => m.SourceMappingTransfer),
          ),
        ] as [string, ComponentType],
        [
          "/app/mail-transfer/portable-preview",
          inAppLayout(() => import("./pages/PortableArchive.tsx").then((m) => m.PortableArchive)),
        ] as [string, ComponentType],
        [
          "/app/mail-transfer/source-archive-preview",
          inAppLayout(() => import("./pages/SourceArchive.tsx").then((m) => m.SourceArchive)),
        ] as [string, ComponentType],
      ]
    : []),
];
const routes = allRoutes.filter(([path]) => showRoute(path));

const NotFoundPage = inLayout(MarketingLayout, NotFound);

/** "/" without a public site loads the app afresh. A client-side route would cancel the
 * first session read mid-flight and leave "Couldn't connect" instead of sign-in. */
function OpenApp() {
  useEffect(() => window.location.replace("/app"), []);
  return null;
}

export function App({ services, onError }: AppProps) {
  useDefaultHead();
  return (
    <ServicesContext.Provider value={services}>
      <LocationProvider scope={CLIENT_ROUTED}>
        <RenderErrorBoundary onError={onError}>
          <NotificationLinks />
          <AccountProtectionGate>
            <Router>
              {routes.map(([path, component]) => (
                // One key for the mailbox shell, so moving between its pages keeps
                // the rail mounted instead of remounting the whole frame.
                <Route
                  key={component === Mail ? "mail-shell" : path}
                  path={path}
                  component={component}
                />
              ))}
              <Route default component={NotFoundPage} />
            </Router>
          </AccountProtectionGate>
        </RenderErrorBoundary>
      </LocationProvider>
    </ServicesContext.Provider>
  );
}

/** A clicked notification opens its message in this tab (public/sw.js, ADR 0223). */
function NotificationLinks() {
  const { route } = useLocation();
  useEffect(() => onNotificationOpen((path) => route(path)), [route]);
  return null;
}

class RenderErrorBoundary extends Component<{
  onError?: (error: unknown) => void;
  children: ComponentChildren;
}> {
  failed = signal(false);

  override componentDidCatch(error: unknown) {
    this.props.onError?.(error);
    this.failed.value = true;
  }

  override render() {
    if (this.failed.value) {
      return (
        <main class="mx-auto max-w-md p-8 text-center">
          <h1 class="text-lg font-semibold">Something went wrong</h1>
          <p class="mt-2 text-sm text-muted">
            The error was reported. Reload the page to try again.
          </p>
        </main>
      );
    }
    return this.props.children;
  }
}
