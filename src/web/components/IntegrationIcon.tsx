import { CalendarDays, Link } from "lucide-preact";
import type { IntegrationIcon as IconName } from "../../core/integrations/catalog.ts";
const icons = { link: Link, calendar: CalendarDays };
export function IntegrationIcon({ name, size = 17 }: { name: IconName; size?: number }) {
  const Icon = icons[name];
  return <Icon size={size} aria-hidden="true" />;
}
