import { t } from "../../i18n";
import { type BadgeTone } from "../readouts";

export type WorkspaceKey = "overview" | "projects" | "machine" | "hosts" | "space" | "env" | "plugins" | "settings" | "activity";

export type ThemeMode = "light" | "dark" | "system";

export interface NavSubItem {
  key: string;
  label: string;
  badge?: string | number;
  count?: number;
  active: boolean;
  onSelect: () => void;
}

export interface TitleBreadcrumb {
  parentLabel?: string;
  onParentClick?: () => void;
  currentLabel: string;
  subtitleHint?: string;
  statusTone?: BadgeTone;
  statusText?: string;
}

export function getWorkspaceTitle(key: WorkspaceKey): string {
  return t(`common.workspace.${key}`);
}

export const WORKSPACE_TITLES: Record<WorkspaceKey, string> = {
  get overview() { return t("common.workspace.overview"); },
  get projects() { return t("common.workspace.projects"); },
  get machine() { return t("common.workspace.machine"); },
  get hosts() { return t("common.workspace.hosts"); },
  get space() { return t("common.workspace.space"); },
  get env() { return t("common.workspace.env"); },
  get plugins() { return t("common.workspace.plugins"); },
  get settings() { return t("common.workspace.settings"); },
  get activity() { return t("common.workspace.activity"); },
};

export interface TitleSubTab {
  value: string;
  label: string;
  badge?: string | number;
}

export interface TitleSubTabsMore {
  label: string;
  ariaLabel: string;
  active?: boolean;
  items: import("../overlays").AnchoredMenuItem[];
}
