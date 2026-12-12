export interface TimingArtifacts {
  directory: string;
  write(value: unknown): Promise<void>;
  finish(value: unknown): Promise<void>;
}

export function timingArtifacts(
  kind: "verify" | "test" | `test-${string}`,
  options?: { root?: string; directory?: string },
): Promise<TimingArtifacts>;

export interface TimingCounts {
  tests: number;
  passed: number;
  failed: number;
  cancelled: number;
  skipped: number;
  todo: number;
  suites: number;
  topLevel: number;
}

export interface TimingResult {
  durationMilliseconds: number;
  success: boolean;
  counts: TimingCounts;
}

export interface FileTiming extends TimingResult {
  file: string;
}

export interface TestTimingSnapshot {
  schemaVersion: 1;
  complete: boolean;
  success: boolean | null;
  durationMilliseconds: number | null;
  counts: TimingCounts | null;
  unrecognizedSummaries: number;
  files: FileTiming[];
}

export function testTimingCollector(root?: string): {
  accept(event: {
    type: string;
    data?: unknown;
  }): ({ type: "file" } & FileTiming) | ({ type: "suite" } & TimingResult) | null;
  snapshot(): TestTimingSnapshot;
};

export interface TestPhaseResult {
  name: string;
  concurrency: number;
  status: number;
  summary: unknown;
}

export interface MergedTestSummary extends TestTimingSnapshot {
  streamEnded: boolean;
  phases: {
    name: string;
    concurrency: number;
    status: number;
    complete: boolean;
    success: boolean | null;
    durationMilliseconds: number | null;
    files: number;
  }[];
}

export function mergeTestSummaries(phases: readonly TestPhaseResult[]): MergedTestSummary;

export function recordedFileDurations(root?: string, runs?: number): Promise<Map<string, number>>;
