export function configure(
  answers: Record<
    | "name"
    | "domain"
    | "owner"
    | "host"
    | "sender"
    | "account"
    | "database"
    | "siteKey"
    | "gateway",
    string
  >,
): void;
export function setup(): Promise<void>;
