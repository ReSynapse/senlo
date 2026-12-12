/** Stop only after recording a failed flow; never turn an incomplete walk green. */
export async function runFlows<T extends { name: string }, R extends { ok: boolean }>(
  flows: T[],
  run: (flow: T) => Promise<R>,
  failFast: boolean,
): Promise<{ results: R[]; skipped: string[] }> {
  const results: R[] = [];
  for (const flow of flows) {
    const result = await run(flow);
    results.push(result);
    if (failFast && !result.ok) break;
  }
  return { results, skipped: flows.slice(results.length).map((flow) => flow.name) };
}

/**
 * One of `count` disjoint slices of the walk, by position in name order, so CI
 * runners can each start their own server and together run every flow once.
 */
export function shardFlows<T extends { name: string }>(
  flows: T[],
  spec: string,
  { allowEmpty = false } = {},
): T[] {
  const match = /^(\d+)\/(\d+)$/.exec(spec);
  const index = Number(match?.[1]);
  const count = Number(match?.[2]);
  if (!match || index < 1 || index > count)
    throw new Error(`Expected --shard <index>/<count> with 1 <= index <= count, got "${spec}"`);
  const sorted = [...flows].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  if (count > sorted.length && !allowEmpty)
    throw new Error("A tophat shard must contain at least one flow");
  return sorted.filter((_, position) => position % count === index - 1);
}
