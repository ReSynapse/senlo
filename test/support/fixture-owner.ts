import { after } from "node:test";

/** Keep shared before-hook fixtures alive through their whole file. Explicit
 * cleanup releases promptly; file teardown owns handles that callers lost. */
export function createFixtureOwner() {
  const pending = new Set<() => Promise<void>>();
  return {
    own(resource: { dispose(): Promise<void> }) {
      let disposal: Promise<void> | undefined;
      const dispose = () => {
        pending.delete(dispose);
        return (disposal ??= Promise.resolve().then(() => resource.dispose()));
      };
      pending.add(dispose);
      return { dispose };
    },
    async dispose() {
      const results = await Promise.allSettled([...pending].map((dispose) => dispose()));
      const errors = results.flatMap((result) =>
        result.status === "rejected" ? [result.reason] : [],
      );
      if (errors.length) throw new AggregateError(errors, "Test fixture cleanup failed.");
    },
  };
}

// Register during module loading, before any test/before-hook creates storage.
// Registering after() from inside a before hook attaches to that hook's lifetime.
const fileOwner = createFixtureOwner();
after(() => fileOwner.dispose());
export const ownTestFixture = fileOwner.own;
