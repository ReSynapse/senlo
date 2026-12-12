/** Ownership stays here until both local bindings are available. A failed
 * startup must not leave a Worker that its caller has no handle to dispose. */
export async function acquireBackupBindings(resource: {
  getD1Database(name: string): Promise<unknown>;
  getR2Bucket(name: string): Promise<unknown>;
  dispose(): Promise<void>;
}) {
  try {
    const db = (await resource.getD1Database("DB")) as D1Database;
    const bucket = (await resource.getR2Bucket("MAIL_FILES")) as R2Bucket;
    return { db, bucket };
  } catch (error) {
    try {
      await resource.dispose();
    } catch (cleanup) {
      throw new AggregateError([error, cleanup], "Offline binding setup and cleanup failed.");
    }
    throw error;
  }
}
