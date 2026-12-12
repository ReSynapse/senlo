export function initializePreviewSecrets(
  root: string,
): Promise<{ directory: string; state: string }>;
export function startPreview(options: {
  root?: string;
  env?: Record<string, string | undefined>;
  port?: string;
  run: (
    args: string[],
    options: { cwd: string; env: Record<string, string | undefined> },
  ) => Promise<void>;
}): Promise<void>;
