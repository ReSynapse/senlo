/** Fresh isolated fixtures have no readers until all migrations succeed.
 * Combine compatible whole files to avoid one local transport connection per
 * file. Never split a migration or use this for a served/hosted database.
 * Connection/transaction controls and unrecognized SQL retain their own batch. */
export function freshFixtureMigrationBatches(migrations: readonly (readonly string[])[]) {
  const batches: string[][] = [];
  let pending: string[] = [];
  const flush = () => {
    if (pending.length) batches.push(pending);
    pending = [];
  };
  for (const statements of migrations) {
    const compatible = statements.every((statement) =>
      /^(?:CREATE\s+(?:UNIQUE\s+)?(?:TABLE|INDEX)\b|ALTER\s+TABLE\b|DROP\s+INDEX\b|UPDATE\b|INSERT\s+INTO\b|DELETE\s+FROM\b)/i.test(
        statement,
      ),
    );
    if (!statements.length || !compatible || statements.length > 32) {
      flush();
      batches.push([...statements]);
      continue;
    }
    if (pending.length + statements.length > 32) flush();
    pending.push(...statements);
  }
  flush();
  return batches;
}
