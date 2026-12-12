export const PREVIEW_DIRECTORY = ".cloudflare/factory-preview";

/** A deliberate local-only opt-in; never silently change a production build. */
export function factoryPreview(mode, env = process.env) {
  const enabled = env.SENLO_FACTORY_PREVIEW === "1";
  if (enabled && mode !== "development")
    throw new Error("Factory preview is only available in development mode.");
  return enabled;
}
