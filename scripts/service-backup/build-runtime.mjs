/** Compile the offline operator separately from the measured operation process.
 * All storage, ORM, crypto and Miniflare work stays in that measured process. */
import { build, RUNTIME_MODULE_ID } from "rolldown";
import { chmod, lstat, mkdir, mkdtemp, realpath, rename, rm } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = await realpath(fileURLToPath(new URL("../..", import.meta.url)));
const directory = join(root, ".cloudflare", "service-backup");
async function directoryAt(path, privateMode = false) {
  await mkdir(path, { mode: 0o700 }).catch((error) => {
    if (error.code !== "EEXIST") throw error;
  });
  const entry = await lstat(path);
  if (
    !entry.isDirectory() ||
    entry.isSymbolicLink() ||
    (privateMode && (entry.mode & 0o777) !== 0o700)
  )
    throw new Error("backup_runtime_directory");
}

await directoryAt(dirname(directory));
await directoryAt(directory, true);
const temporary = await mkdtemp(join(directory, "build-"));
try {
  const names = ["rehearse", "resource-check"];
  const allowed = ["miniflare", "zod", "drizzle-orm", "drizzle-orm/sqlite-core"];
  const storedFileModules = ["object-encryption.ts", "key-ring.ts"].map((name) =>
    join(root, "src", "worker", name),
  );
  await build(
    names.map((name) => ({
      input: join(root, "scripts", "service-backup", `${name}.ts`),
      platform: "node",
      external(id) {
        if (id.startsWith(".") || isAbsolute(id)) return false;
        if (!id.startsWith("node:") && !allowed.includes(id))
          throw new Error("backup_runtime_dependency");
        return true;
      },
      transform: {
        target: "node22.22",
        define: { SENLO_BACKUP_REPOSITORY_ROOT: JSON.stringify(root) },
      },
      plugins: [
        {
          name: "backup-runtime-boundary",
          moduleParsed({ id }) {
            if (
              id !== RUNTIME_MODULE_ID &&
              !id.startsWith(join(root, "scripts", "service-backup") + "/") &&
              !id.startsWith(join(root, "src", "worker", "db", "schema") + "/") &&
              // Audits decrypt stored files with the Worker's format (ADR 0151).
              !storedFileModules.includes(id) &&
              id !== join(root, "test", "support", "service-backup-seed.ts")
            )
              throw new Error("backup_runtime_application_import");
          },
        },
      ],
      output: { dir: temporary, entryFileNames: "[name].mjs", format: "esm", codeSplitting: false },
    })),
  );
  for (const name of names) {
    const output = join(temporary, `${name}.mjs`),
      target = join(directory, `${name}.mjs`);
    await chmod(output, 0o600);
    const existing = await lstat(target).catch((error) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (existing && (!existing.isFile() || existing.isSymbolicLink()))
      throw new Error("backup_runtime_file");
    await rename(output, target);
  }
  process.stdout.write("Built offline backup runtime. No service or provider was started.\n");
} finally {
  await rm(temporary, { recursive: true, force: true });
}
