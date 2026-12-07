import { t } from "../../i18n";
import type { NavValue } from "../../state/nav";

type SpotlightNavSource = Pick<NavValue, "navigate">;

export interface SpotlightNavEntry {
  id: string;
  badge: string;
  title: string;
  subtitle: string;
  keywords: string;
  shortcut?: string;
  action: () => void;
}

/** 命令面板「页面导航」条目（工作区直达与常用子页签），与原 App.tsx 内联列表一致。 */
export function buildNavEntries(store: SpotlightNavSource, modPrefix: string): SpotlightNavEntry[] {
  return [
    {
      id: "ws:overview",
      badge: t("settings.palette.badge.overview"),
      title: t("settings.palette.navOverviewTitle"),
      subtitle: t("settings.palette.navOverviewSub"),
      keywords: "overview home gailan",
      shortcut: `${modPrefix}1`,
      action: () => store.navigate({ workspace: "overview" }),
    },
    {
      id: "ws:projects",
      badge: t("settings.palette.badge.work"),
      title: t("settings.palette.navProjectsTitle"),
      subtitle: t("settings.palette.navProjectsSub"),
      keywords: "projects fleet git xiangmu",
      shortcut: `${modPrefix}2`,
      action: () => store.navigate({ workspace: "projects", projectsTab: "local" }),
    },
    {
      id: "ws:machine",
      badge: t("settings.palette.badge.device"),
      title: t("settings.palette.navMachineTitle"),
      subtitle: t("settings.palette.navMachineSub"),
      keywords: "machine runtime cpu mem benji",
      shortcut: `${modPrefix}3`,
      action: () => store.navigate({ workspace: "machine", machineTab: "resources" }),
    },
    {
      id: "ws:hosts",
      badge: t("settings.palette.badge.device"),
      title: t("settings.palette.navHostsTitle"),
      subtitle: t("settings.palette.navHostsSub"),
      keywords: "hosts ssh remote server yuancheng",
      shortcut: `${modPrefix}4`,
      action: () => store.navigate({ workspace: "hosts" }),
    },
    {
      id: "sub:hosts:backup",
      badge: t("settings.palette.badge.host"),
      title: t("settings.palette.navBackupTitle"),
      subtitle: t("settings.palette.navBackupSub"),
      keywords: t("settings.palette.navBackupKw"),
      action: () => store.navigate({ workspace: "hosts", hostsTab: "backup" }),
    },
    {
      id: "ws:space",
      badge: t("settings.palette.badge.maintain"),
      title: t("settings.palette.navSpaceTitle"),
      subtitle: t("settings.palette.navSpaceSub"),
      keywords: "space storage disk volume kongjian",
      shortcut: `${modPrefix}5`,
      action: () => store.navigate({ workspace: "space", spaceTab: "volumes" }),
    },
    {
      id: "ws:env",
      badge: t("settings.palette.badge.maintain"),
      title: t("settings.palette.navEnvTitle"),
      subtitle: t("settings.palette.navEnvSub"),
      keywords: "env toolchain mise rules path agent kaifa",
      shortcut: `${modPrefix}6`,
      action: () => store.navigate({ workspace: "env", envTab: "toolchains" }),
    },
    {
      id: "ws:plugins",
      badge: t("settings.palette.badge.ext"),
      title: t("settings.palette.navPluginsTitle"),
      subtitle: t("settings.palette.navPluginsSub"),
      keywords: "plugins openers chajian",
      shortcut: `${modPrefix}7`,
      action: () => store.navigate({ workspace: "plugins", pluginsTab: "discover" }),
    },
    {
      id: "ws:settings",
      badge: t("settings.palette.badge.settings"),
      title: t("settings.palette.navSettingsTitle"),
      subtitle: t("settings.palette.navSettingsSub"),
      keywords: "settings preferences shezhi",
      shortcut: `${modPrefix}8`,
      action: () => store.navigate({ workspace: "settings", settingsTab: "appearance" }),
    },
    {
      id: "ws:activity",
      badge: t("settings.palette.badge.activity"),
      title: t("settings.palette.navActivityTitle"),
      subtitle: t("settings.palette.navActivitySub"),
      keywords: "activity runs journal rollback huodong",
      shortcut: `${modPrefix}9`,
      action: () => store.navigate({ workspace: "activity", activityTab: "running" }),
    },
    {
      id: "sub:machine:gate",
      badge: t("settings.palette.badge.machine"),
      title: t("settings.palette.navGateTitle"),
      subtitle: t("settings.palette.navGateSub"),
      keywords: "gate process wild menjin jincheng",
      action: () => store.navigate({ workspace: "machine", machineTab: "gate" }),
    },
    {
      id: "sub:machine:ports",
      badge: t("settings.palette.badge.machine"),
      title: t("settings.palette.navPortsTitle"),
      subtitle: t("settings.palette.navPortsSub"),
      keywords: "ports listen duankou",
      action: () => store.navigate({ workspace: "machine", machineTab: "ports" }),
    },
    {
      id: "sub:machine:docker",
      badge: t("settings.palette.badge.machine"),
      title: t("settings.palette.navDockerTitle"),
      subtitle: t("settings.palette.navDockerSub"),
      keywords: "docker container rongqi",
      action: () => store.navigate({ workspace: "machine", machineTab: "docker" }),
    },
    {
      id: "sub:settings:statusbar",
      badge: t("settings.palette.badge.settings"),
      title: t("settings.palette.navStatusbarTitle"),
      subtitle: t("settings.palette.navStatusbarSub"),
      keywords: "statusbar monitor strip tray jianshi",
      action: () => store.navigate({ workspace: "settings", settingsTab: "statusbar" }),
    },
    {
      id: "sub:activity:history",
      badge: t("settings.palette.badge.activity"),
      title: t("settings.palette.navHistoryTitle"),
      subtitle: t("settings.palette.navHistorySub"),
      keywords: "history rollback journal undo lishi huigun",
      action: () => store.navigate({ workspace: "activity", activityTab: "history" }),
    },
  ];
}
