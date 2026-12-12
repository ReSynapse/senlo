// Read only by `npm run auth:schema`: the Better Auth CLI inspects this
// instance's plugins and fields to generate src/worker/db/schema/auth.ts.
// It never connects to a database, so the D1 client is an empty stand-in.
import { drizzle } from "drizzle-orm/d1";
import { metadataDiscovery } from "./src/worker/cimd.ts";
import { createAuth } from "./src/worker/auth.ts";
import * as schema from "./src/worker/db/schema/index.ts";

export const auth = createAuth(
  drizzle(
    {
      prepare() {
        throw new Error("no such table: schema generation only");
      },
    } as unknown as D1Database,
    { schema },
  ),
  {
    clientDiscovery: metadataDiscovery(async () => {
      throw new Error("Schema generation never fetches metadata.");
    }),
    appName: "schema-generation",
    baseURL: "http://localhost:5173",
    secret: "schema-generation-only-not-a-secret-value",
  },
);
