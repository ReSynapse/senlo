import { productSurfaces, routeVisible } from "../../core/product-surfaces.ts";

/** Surfaces this build shows (ADR 0164). Only a local development server can reveal hidden ones. */
export const surfaces = productSurfaces(
  import.meta.env.DEV && import.meta.env.VITE_REVEAL_HIDDEN_SURFACES === "1",
);

export const showRoute = (path: string) => routeVisible(path, surfaces);
