import type { ReactNode } from "react";
import type { MobileMailboxModel } from "../../../../src/core/models/mobile-mailbox.ts";
import { BETA_SURFACES } from "../../../../src/core/product-surfaces.ts";
import { organizations } from "../services";
import { SOURCE_ARCHIVE_PREVIEW } from "../config";
import { AccountSheet } from "../AccountSheet";
import { AgentsSheet } from "./account/Agents";
import { TeamSheet } from "../TeamSheet";
import { DomainsSheet } from "../DomainsSheet";
import { NotionSheet } from "../screens/Notion";
import { CategoriesSheet } from "./Categories";
import { AutomationsSheet } from "./Filters";
import { MailboxSettingsSheet } from "./MailSettings";

export interface SettingsPageProps {
  model: MobileMailboxModel;
  close: () => void;
  /** Leave settings and open one message in the mail section. */
  openMail: (id: string) => void;
}

export interface SettingsPage {
  id: string;
  label: string;
  group: "Mail" | "Account";
  visible: () => boolean;
  render: (props: SettingsPageProps) => ReactNode;
}

/**
 * The settings the web app keeps behind its Settings cog, in its order.
 * A hidden surface (product-surfaces.ts) stays out of this list on mobile too.
 */
export const SETTINGS_PAGES: readonly SettingsPage[] = [
  {
    id: "categories",
    label: "Categories",
    group: "Mail",
    visible: () => true,
    render: ({ model, close }) => <CategoriesSheet model={model} close={close} />,
  },
  {
    id: "domains",
    label: "Domains",
    group: "Mail",
    visible: () => true,
    render: ({ model, close }) => (
      <DomainsSheet close={close} reloadMail={() => model.mail.load()} />
    ),
  },
  {
    id: "mail-settings",
    label: "Signature and auto-reply",
    group: "Mail",
    visible: () => true,
    render: ({ model, close }) => <MailboxSettingsSheet model={model} close={close} />,
  },
  {
    // Filters and forwarding became one list (ADR 0251); forwarding opens from it.
    id: "automations",
    label: "Automations",
    group: "Mail",
    visible: () => true,
    render: ({ model, close, openMail }) => (
      <AutomationsSheet model={model} close={close} openMail={openMail} />
    ),
  },
  {
    id: "team",
    label: "Team",
    group: "Account",
    // Team only lists members; it opens with invitations or addresses for people (ADR 0252).
    visible: () => BETA_SURFACES.invitations || BETA_SURFACES.people,
    render: ({ model, close }) => <TeamSheet model={model} close={close} />,
  },
  {
    id: "notion",
    label: "Notion",
    group: "Mail",
    visible: () => BETA_SURFACES.notion && organizations.canManage.value,
    render: ({ close }) => <NotionSheet close={close} />,
  },
  {
    id: "agents",
    label: "Agents",
    group: "Account",
    visible: () => true,
    render: ({ model, close, openMail }) => (
      <AgentsSheet model={model} close={close} openMail={openMail} />
    ),
  },
  {
    id: "account",
    label: "Account security",
    group: "Account",
    visible: () => true,
    render: ({ close }) => <AccountSheet close={close} />,
  },
];

/** Mail import preview stays a development-only control (README). */
export const importPreviewVisible = () => SOURCE_ARCHIVE_PREVIEW && organizations.canManage.value;
