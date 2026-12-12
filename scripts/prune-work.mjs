// Lists (and with --delete removes) generated `work/` output that no tracked
// document links to and that has not changed recently. Entries are top-level
// `work/*` items, except `work/tophat/*` runs, which are judged one by one.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { lstat, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";

const { values } = parseArgs({
  options: { delete: { type: "boolean", default: false }, days: { type: "string", default: "3" } },
});
const days = Number(values.days);
if (!Number.isFinite(days) || days < 0) throw new Error("--days must be a non-negative number.");
const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;

const docs = execFileSync("git", ["ls-files", "-z", "*.md", "*.json", "*.ts", "*.mjs"], {
  encoding: "utf8",
})
  .split("\0")
  .filter(Boolean)
  .map((file) => readFileSync(file, "utf8"))
  .join("\n");
const referenced = (path) => docs.includes(path);

/** Newest modification time anywhere below path, without following links. */
async function newest(path) {
  const info = await lstat(path);
  let time = info.mtimeMs;
  if (info.isDirectory())
    for (const child of await readdir(path)) time = Math.max(time, await newest(join(path, child)));
  return time;
}
async function size(path) {
  const info = await lstat(path);
  if (!info.isDirectory()) return info.size;
  let total = 0;
  for (const child of await readdir(path)) total += await size(join(path, child));
  return total;
}

const entries = [];
for (const name of await readdir("work").catch(() => [])) {
  if (name === "tophat")
    for (const run of await readdir("work/tophat")) entries.push(`work/tophat/${run}`);
  else entries.push(`work/${name}`);
}

let kept = 0,
  freed = 0;
for (const path of entries) {
  if (referenced(path) || (await newest(path)) >= cutoff) {
    kept++;
    continue;
  }
  const bytes = await size(path);
  freed += bytes;
  console.log(
    `${values.delete ? "remove" : "would remove"} ${path} (${(bytes / 2 ** 20).toFixed(1)} MiB)`,
  );
  if (values.delete) await rm(path, { recursive: true, force: true });
}
console.log(
  `${values.delete ? "Removed" : "Would remove"} ${(freed / 2 ** 30).toFixed(2)} GiB; kept ${kept} linked or recent entries.${values.delete ? "" : " Pass --delete to remove."}`,
);
