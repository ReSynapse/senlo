import "./zod-jitless.ts";
import { hydrate } from "preact-iso";
import { App } from "./app.tsx";
import { installErrorReporting } from "./report-errors.ts";
import { createServices } from "./services.ts";
import { sessionExpected, trackSessionExpected } from "./lib/session-hint.ts";
import { prefetchAppStartup } from "./lib/startup-prefetch.ts";
import { installTheme } from "./lib/theme.ts";
import "./style.css";

installTheme();

const services = createServices();
const reporter = installErrorReporting(services.api, import.meta.env.VITE_RELEASE ?? "dev");
// Read the hint before tracking can change it.
const expectSession = sessionExpected();
trackSessionExpected(services.session.status);
void services.session.refresh(undefined, { expectSession });
prefetchAppStartup(services, location.pathname, expectSession);

// Hydrates a prerendered public page (docs/frontend.md#prerendering); renders
// into the empty app shell everywhere else.
hydrate(<App services={services} onError={reporter.report} />, document.getElementById("app")!);
