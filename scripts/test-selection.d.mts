export const SELECT_ALL_FILES: readonly string[];
export function changedFiles(root?: string): { base: string; files: string[] } | null;
export function selectTests(
  tests: readonly string[],
  changed: readonly string[],
  universe: readonly string[],
  read: (file: string) => string,
  root?: string,
): string[];
export function selectChangedTests(
  tests: readonly string[],
  root?: string,
  environment?: Record<string, string | undefined>,
): { files: string[]; reason?: string; changed?: number; base?: string };
