import { spawn } from "node:child_process";

const groups = new Set();
function killGroup(pid, signal) {
  if (!pid) return;
  try {
    process.kill(-pid, signal);
  } catch {
    /* Already stopped. */
  }
}
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    for (const pid of groups) killGroup(pid, "SIGKILL");
    process.exit(130);
  });
}
process.on("exit", () => {
  for (const pid of groups) killGroup(pid, "SIGKILL");
});

/** A complete JSON result ends the operation; hung CLI descendants must also stop. */
export function jsonCommand(command, args, { timeoutMs = 120_000, shutdownMs = 2_000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      detached: true,
      stdio: ["inherit", "pipe", "inherit"],
      env: { ...process.env, NPM_CONFIG_LOGLEVEL: "error" },
    });
    if (child.pid) groups.add(child.pid);
    let stdout = "",
      settled = false;
    const parsed = () => {
      try {
        return { value: JSON.parse(stdout.trim()) };
      } catch {
        return null;
      }
    };
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      killGroup(child.pid, "SIGTERM");
      // A descendant can ignore TERM and keep stdout open after its parent exits.
      // Detach that pipe and retain a bounded kill deadline until the group stops.
      child.stdout.destroy();
      child.unref();
      if (child.pid)
        setTimeout(() => {
          killGroup(child.pid, "SIGKILL");
          groups.delete(child.pid);
        }, shutdownMs);
      if (error) reject(error);
      else resolve(value);
    };
    const timer = setTimeout(
      () => finish(new Error(`${command} ${args.join(" ")} timed out after ${timeoutMs / 1000}s`)),
      timeoutMs,
    );
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
      const result = parsed();
      if (result) finish(null, result.value);
    });
    child.once("error", (error) => finish(error));
    child.once("exit", (code) => {
      const result = parsed();
      if (code === 0 && result) finish(null, result.value);
      else finish(new Error(`${command} ${args.join(" ")} exited with ${code}\n${stdout}`));
    });
  });
}
