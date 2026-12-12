/** Evaluate final authority expiry inside the executing SQLite statement.
 * A JavaScript timestamp captured before awaited D1 dispatch can become stale. */
export const SECURITY_NOW_SQL = "CAST(unixepoch('subsecond') * 1000 AS INTEGER)";
