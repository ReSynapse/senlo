/** A failed transport is not evidence that a table lacks its hidden rowid.
 * Accept only SQLite's exact missing-column diagnostic for this fixed probe. */
export async function inspectRowid(read: () => Promise<unknown>): Promise<boolean> {
  try {
    await read();
    return true;
  } catch (error) {
    const message =
      error instanceof Error ? Object.getOwnPropertyDescriptor(error, "message")?.value : undefined;
    if (
      typeof message === "string" &&
      /^(?:D1_ERROR: )?no such column: _rowid_(?: at offset [0-9]{1,4})?(?:: SQLITE_ERROR)?$/.test(
        message,
      )
    )
      return false;
    throw error;
  }
}

/** Share the empty rowid probe with bounded, read-only metadata queries. Only
 * SQLite's known unsupported-column result permits reading metadata separately;
 * an uncertain transport failure propagates without another request. */
export async function inspectRowidMetadata<T>(read: (withProbe: boolean) => Promise<T>) {
  let metadata: T | undefined;
  const rowid = await inspectRowid(async () => {
    metadata = await read(true);
  });
  if (!rowid) metadata = await read(false);
  return { rowid, metadata: metadata! };
}
