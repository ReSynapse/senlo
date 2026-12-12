import { networkInterfaces } from "node:os";

function snapshot() {
  return JSON.stringify(
    Object.entries(networkInterfaces())
      .flatMap(([name, rows]) =>
        (rows ?? []).map(
          ({ address, family, internal, netmask }) =>
            `${name}:${family}:${address}:${netmask}:${internal}`,
        ),
      )
      .sort(),
  );
}

/** Observe local address stability before Chromium exists; never retry browser failures. */
export async function waitForStableNetwork(
  options: {
    snapshot?: () => string;
    now?: () => number;
    pause?: (ms: number) => Promise<void>;
    stableMs?: number;
    deadlineMs?: number;
  } = {},
) {
  const read = options.snapshot ?? snapshot,
    now = options.now ?? Date.now,
    pause = options.pause ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms))),
    stableMs = options.stableMs ?? 2_000,
    deadlineMs = options.deadlineMs ?? 10_000;
  const start = now();
  let previous = read(),
    stableSince = start;
  while (now() - start < deadlineMs) {
    await pause(100);
    const current = read(),
      time = now();
    if (current !== previous) {
      previous = current;
      stableSince = time;
    }
    if (time - stableSince >= stableMs) return;
  }
  throw new Error("Local host network addresses did not settle before browser launch.");
}
