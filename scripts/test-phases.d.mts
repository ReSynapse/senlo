export const ISOLATED_TEST_FILES: readonly string[];
export interface TestPhase {
  name: "pooled" | "isolated";
  concurrency: number;
  files: string[];
}
export function testPhases(
  files: readonly string[],
  concurrency: number,
  root?: string,
): TestPhase[];
export function poolShards(
  files: readonly string[],
  count: number,
  durations?: ReadonlyMap<string, number>,
  root?: string,
): string[][];
export function pooledProcesses(files: number, concurrency: number): number;
