/** Until setup returns a fixture, its caller has no cleanup handle. Keep that
 * ownership here so a failed SQL/binding setup cannot strand a Worker. */
export async function finishFixtureSetup<Resource extends { dispose(): Promise<void> }, Result>(
  resource: Resource,
  prepare: () => Promise<Result>,
): Promise<Result> {
  try {
    return await prepare();
  } catch (error) {
    try {
      await resource.dispose();
    } catch (cleanup) {
      throw new AggregateError([error, cleanup], "Fixture setup and cleanup failed.");
    }
    throw error;
  }
}
