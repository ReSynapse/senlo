import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";

if (process.argv.length === 2) {
  const { setup } = await import("./self-host/setup.mjs");
  try {
    await setup();
  } catch (error) {
    console.error(
      error instanceof SyntaxError ? "Check the installation JSON files." : error.message,
    );
    process.exit(1);
  }
  process.exit(0);
}

const [name, ...displayWords] = process.argv.slice(2);
if (!name || !/^[a-z][a-z0-9-]{1,39}$/.test(name) || name.endsWith("-")) {
  console.error(
    'Usage: npm run setup -- my-product ["My Product"] (2–40 lowercase letters, digits, hyphens; start with a letter)',
  );
  process.exit(1);
}
const displayName = displayWords.join(" ").trim() || name;

// Prepare every manifest before writing, so invalid input cannot leave names split.
const manifests = ["product.json", "package.json", "package-lock.json"].map((file) => {
  const data = JSON.parse(readFileSync(file, "utf8"));
  data.name = name;
  if (file === "product.json") data.displayName = displayName;
  if (file === "package-lock.json") data.packages[""].name = name;
  return { file, content: JSON.stringify(data, null, 2) + "\n" };
});
for (const { file, content } of manifests) {
  writeFileSync(file, content);
}

// Local-only secret for `npm run dev`. Hosted environments get their own via
// `cf deploy --secrets-file` (docs/auth.md); never reuse this one.
if (!existsSync(".dev.vars")) {
  writeFileSync(".dev.vars", `BETTER_AUTH_SECRET=${randomBytes(32).toString("base64url")}\n`, {
    mode: 0o600,
  });
  console.log("Created .dev.vars with a local BETTER_AUTH_SECRET.");
}

console.log(
  `Named product ${name} ("${displayName}"). Run npm run preview to try the local mailbox.`,
);
