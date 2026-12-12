export interface Change {
  status: string;
  file: string;
}
export type Reach = Record<string, string[]>;
export interface FlowPlan {
  all?: boolean;
  files?: string[];
  reason: string;
}
export const RUN_ALL_FILES: readonly string[];
export function planTests(input: {
  changes: readonly Change[];
  tier: readonly string[];
  reached: (changed: string[]) => string[];
}): { files: string[]; reason: string };
export function planFlows(input: {
  changes: readonly Change[];
  flows: readonly string[];
  reach: Reach | null;
  reached: (changed: string[]) => string[];
}): FlowPlan;
export function shardCount(count: number, perShard: number, max: number): number;
export function planCi(input: {
  changes: readonly Change[] | null;
  tier: readonly string[];
  flows: readonly string[];
  reach: Reach | null;
  reachedTests: (changed: string[]) => string[];
  reachedFlows: (changed: string[]) => string[];
}): {
  reason: string | null;
  mobile: boolean;
  tests: { files: string[]; reason: string; shards: number };
  tophat: FlowPlan & { shards: number };
};
export function mergeReach(
  previous: Reach,
  fragments: readonly {
    ran?: { file: string; ok: boolean; modules: string[] }[];
    skipped?: string[];
  }[],
  planned: readonly string[] | "all",
): Reach;
