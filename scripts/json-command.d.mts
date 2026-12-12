export function jsonCommand(
  command: string,
  args: string[],
  options?: { timeoutMs?: number; shutdownMs?: number },
): Promise<unknown>;
