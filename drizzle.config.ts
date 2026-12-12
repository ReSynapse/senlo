import { defineConfig } from "drizzle-kit";

// drizzle-kit only generates SQL here. `npm run db:migrate:*` applies it with
// `cf d1 migrations apply`, which records applied files in d1_migrations.
export default defineConfig({
  dialect: "sqlite",
  schema: "./src/worker/db/schema/index.ts",
  out: "./drizzle",
  casing: "snake_case",
});
