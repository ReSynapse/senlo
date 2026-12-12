export function buildBrowserHarness(options: {
  contents: string;
  sourcefile: string;
  globalName: string;
}): Promise<string>;
