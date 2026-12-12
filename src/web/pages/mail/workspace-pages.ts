import type { ComponentType } from "preact";
import { useEffect } from "preact/hooks";
import { useLocation } from "preact-iso";
import { lazyPage } from "../../lib/lazy-page.ts";
import { withTemporal } from "../../lib/temporal.ts";

/**
 * Pages that open inside the mailbox shell, so the rail (folders, categories,
 * apps and the Settings cog) stays mounted while they load. Each loads on its
 * first visit. Provider callbacks, billing and workspace creation keep the
 * separate AppLayout shell.
 */
export const WORKSPACE_PAGES: Readonly<Record<string, ComponentType>> = {
  "/app/team": lazyPage(() => import("../Team.tsx").then((m) => m.Team)),
  "/app/mail-transfer": lazyPage(() => import("../MailTransfer.tsx").then((m) => m.MailTransfer)),
  "/app/automations": lazyPage(() => import("../Automations.tsx").then((m) => m.Automations)),
  "/app/automations/forwarding": lazyPage(() =>
    import("../MailForwarding.tsx").then((m) => m.MailForwarding),
  ),
  // Filters and Forwarding became Automations (ADR 0251); old links still land.
  "/app/filters": redirectTo("/app/automations", { "#filter-editor": "#automation-editor" }),
  "/app/mail-forwarding": redirectTo("/app/automations/forwarding"),
  // Its dates are picked in a time zone.
  "/app/mail-settings": lazyPage(
    withTemporal(() => import("../MailSettings.tsx").then((m) => m.MailSettings)),
  ),
  "/app/drive": lazyPage(() => import("../Drive.tsx").then((m) => m.Drive)),
  "/app/chat": lazyPage(() => import("../Chat.tsx").then((m) => m.Chat)),
  "/app/tasks": lazyPage(() => import("../Tasks.tsx").then((m) => m.Tasks)),
  "/app/integrations": lazyPage(() => import("../Integrations.tsx").then((m) => m.Integrations)),
  "/account-security": lazyPage(() =>
    import("../AccountSecurity.tsx").then((m) => m.AccountSecurity),
  ),
};

/** Replaces the address with `path`, keeping the query and (renamed) fragment. */
function redirectTo(path: string, fragments: Record<string, string> = {}): ComponentType {
  return function Redirect() {
    const { route } = useLocation();
    useEffect(() => {
      const hash = fragments[location.hash] ?? location.hash;
      route(`${path}${location.search}${hash}`, true);
    }, [route]);
    return null;
  };
}

/** Account security is per person: it opens without an active workspace and when signed out. */
export const ACCOUNT_PAGE = "/account-security";
