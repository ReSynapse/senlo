// Actual Darwin session engine only. UIKit/Expo picker, entitlements, Android
// providers and device/release behavior require separate installed-native checks.
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

if (process.platform !== "darwin") {
  console.error("The directory host check requires macOS and Xcode. No native check ran.");
  process.exit(2);
}
const root = fileURLToPath(new URL("../", import.meta.url));
const temporary = mkdtempSync(join(tmpdir(), "senlo-directory-host-"));
try {
  const executable = join(temporary, "directory-host");
  const compiled = spawnSync(
    "xcrun",
    [
      "swiftc",
      "-swift-version",
      "6",
      join(root, "modules/senlo-archive-directory/ios/SenloArchiveDirectorySession.swift"),
      join(root, "test/native-directory-host.swift"),
      "-o",
      executable,
    ],
    { stdio: "inherit", timeout: 120_000 },
  );
  if (compiled.status !== 0) process.exitCode = compiled.status ?? 1;
  else {
    const checked = spawnSync(executable, [], { stdio: "inherit", timeout: 120_000 });
    process.exitCode = checked.status ?? 1;
  }
} finally {
  rmSync(temporary, { recursive: true, force: true });
}
