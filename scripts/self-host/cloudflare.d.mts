export const cli: string;
type Cloudflare = (...args: string[]) => Record<string, unknown>;
export function cloudflare(...args: string[]): Record<string, unknown>;
export function verifyAccount(account: string, cf?: Cloudflare): void;
export function provision(name: string, account: string, cf?: Cloudflare): string;
