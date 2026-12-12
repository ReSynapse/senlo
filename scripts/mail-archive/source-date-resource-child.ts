/** Parent owns one private root and one detached group. Fatal/timeout recovery
 * is measured separately from successful operation-owned cleanup. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { lstat, mkdtemp, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, relative } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { RESOURCE_POLICY } from "../service-backup/format.ts";

export async function runSourceResourceChild(input: {
  command: string;
  args: string[];
  signal: AbortSignal;
  env?: NodeJS.ProcessEnv;
  timeoutMilliseconds?: number;
}) {
  assert.ok(process.platform === "darwin" || process.platform === "linux");
  assert.ok(
    input.timeoutMilliseconds === undefined ||
      (Number.isSafeInteger(input.timeoutMilliseconds) &&
        input.timeoutMilliseconds > 0 &&
        input.timeoutMilliseconds <= RESOURCE_POLICY.hangGuardMilliseconds),
  );
  const base = await realpath(tmpdir()),
    root = await realpath(await mkdtemp(join(base, "senlo-source-resource-parent-")));
  const identity = await lstat(root);
  assert.ok(identity.isDirectory() && !identity.isSymbolicLink());
  assert.equal(identity.mode & 0o777, 0o700);
  const child = spawn(input.command, input.args, {
    detached: true,
    env: { ...process.env, ...input.env, SENLO_SOURCE_RESOURCE_PARENT: root },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "",
    stderr = "",
    error: Error | undefined,
    status: number | null = null,
    caughtSignal: NodeJS.Signals | null = null,
    groupTerminal = false,
    groupRunningAfterWrapper = false;
  const recovery = {
    ownedRoot: root,
    ownedRootRemoved: false,
    groupConfirmedTerminal: false,
    emptyAfterChild: false,
    recoveryCleanupRequired: false,
    remainingFiles: 0,
    remainingDirectories: 0,
    remainingSymlinks: 0,
    remainingLogicalBytes: 0,
    remainingAllocatedBytes: 0,
    filenames: [] as string[],
  };
  const groupAlive = () => {
    if (!child.pid) return false;
    try {
      process.kill(-child.pid, 0);
      return true;
    } catch (value) {
      if ((value as NodeJS.ErrnoException).code === "ESRCH") return false;
      throw value;
    }
  };
  const kill = () => {
    if (child.pid)
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch (value) {
        if ((value as NodeJS.ErrnoException).code !== "ESRCH") error ??= value as Error;
      }
  };
  const abort = () => {
    error ??= new Error("source_resource_aborted");
    kill();
  };
  const deadline = setTimeout(() => {
    error ??= new Error("source_resource_deadline");
    kill();
  }, input.timeoutMilliseconds ?? RESOURCE_POLICY.hangGuardMilliseconds);
  input.signal.addEventListener("abort", abort, { once: true });
  process.once("exit", kill);
  try {
    if (input.signal.aborted) abort();
    for (const [stream, name] of [
      [child.stdout, "stdout"],
      [child.stderr, "stderr"],
    ] as const)
      stream.on("data", (bytes: Buffer) => {
        if (name === "stdout") stdout += bytes.toString();
        else stderr += bytes.toString();
        if (Buffer.byteLength(stdout) > 128 * 1024 || Buffer.byteLength(stderr) > 128 * 1024) {
          error ??= new Error("source_resource_output_bound");
          kill();
        }
      });
    await new Promise<void>((resolve) => {
      child.once("error", (value) => {
        error = value;
      });
      child.once("close", (code, signal) => {
        status = code;
        caughtSignal = signal;
        resolve();
      });
    });
    // close proves the wrapper terminal; independently fence any surviving group.
    groupRunningAfterWrapper = groupAlive();
    if (groupRunningAfterWrapper) {
      error ??= new Error("source_resource_orphaned_group");
      kill();
    }
    for (let attempt = 0; attempt < 100 && groupAlive(); attempt++) await delay(10);
    groupTerminal = !groupAlive();
    recovery.groupConfirmedTerminal = groupTerminal;
    if (!groupTerminal) error ??= new Error("source_resource_group_not_terminal");
  } finally {
    clearTimeout(deadline);
    input.signal.removeEventListener("abort", abort);
    try {
      // Never remove this root while the wrapper/group can still use its files.
      if (groupTerminal) {
        const actual = await lstat(root);
        assert.ok(actual.isDirectory() && !actual.isSymbolicLink());
        assert.equal(actual.dev, identity.dev);
        assert.equal(actual.ino, identity.ino);
        assert.equal(await realpath(root), root);
        assert.ok(basename(root).startsWith("senlo-source-resource-parent-"));
        const entries = await readdir(root);
        recovery.emptyAfterChild = entries.length === 0;
        recovery.recoveryCleanupRequired = entries.length > 0;
        async function census(directory: string) {
          for (const name of await readdir(directory)) {
            const path = join(directory, name),
              value = await lstat(path);
            if (recovery.filenames.length < 64) recovery.filenames.push(relative(root, path));
            if (value.isSymbolicLink()) recovery.remainingSymlinks++;
            else if (value.isDirectory()) {
              recovery.remainingDirectories++;
              await census(path);
            } else {
              recovery.remainingFiles++;
              recovery.remainingLogicalBytes += value.size;
              recovery.remainingAllocatedBytes += value.blocks * 512;
            }
          }
        }
        await census(root);
        await rm(root, { recursive: true, force: false });
        await assert.rejects(lstat(root), { code: "ENOENT" });
        recovery.ownedRootRemoved = true;
      }
    } finally {
      process.removeListener("exit", kill);
    }
  }
  return {
    status,
    signal: caughtSignal,
    error,
    stdout,
    stderr,
    groupRunningAfterWrapper,
    parentRecovery: recovery,
  };
}
