import { connectionJourney } from "../lib/connection-journey.ts";
import { oauthAuthorization } from "../lib/oauth-client.ts";

const client = {
  id: "https://senlo-cimd-client.example.test/metadata.json",
  name: "Local CIMD journey assistant",
};
export default {
  ...connectionJourney(client),
  async prepareLocal(baseUrl: string) {
    // Docker's first local container start can change host network interfaces.
    // Complete that startup before Chromium exists, without retrying failures.
    const start = oauthAuthorization(baseUrl, client.id, "openid profile:read");
    const response = await fetch(start.url, {
      redirect: "manual",
      headers: { accept: "text/html" },
      signal: AbortSignal.timeout(15_000),
    });
    let location = response.headers.get("location");
    if (response.status === 200) {
      const data = (await response.json().catch(() => null)) as { url?: unknown } | null;
      if (typeof data?.url === "string") location = data.url;
    }
    const destination = location ? new URL(location, baseUrl) : null;
    if (
      ![200, 302].includes(response.status) ||
      destination?.origin !== baseUrl ||
      destination.pathname !== "/sign-in" ||
      destination.searchParams.get("client_id") !== client.id
    )
      throw new Error("Local CIMD transport did not become ready; see server.log.");
  },
};
