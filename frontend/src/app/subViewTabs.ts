import { useMemo } from "react";
import { buildUnifiedRecycleItems, formatBytes } from "../api/viewModels";
import { useI18n } from "../i18n";
import type {
  ActivitySubTab,
  EnvSubTab,
  HostsSubTab,
  MachineSubTab,
  PluginsSubTab,
  ProjectsSubTab,
  SettingsSubTab,
  SpaceSubTab,
} from "../state/types";
import { useActivity } from "../state/activity";
import { useHosts } from "../state/hosts";
import { useMachine } from "../state/machine";
import { useNav } from "../state/nav";
import { useProjects } from "../state/projects";
import { useSettingsStore } from "../state/settings";
import { useSpace } from "../state/space";
import type { TitleBreadcrumb, TitleSubTab, TitleSubTabsMore } from "../ui/shell";
import { hostNeedsAttention } from "../workspaces/hosts/shared/hostUtils";

export interface ActiveSubView {
  tabs: TitleSubTab[];
  more?: TitleSubTabsMore;
  active: string;
  onSelect: (next: string) => void;
}

/** Unified Titlebar 中部的二级子视图切换定义（含数量徽标），按当前工作区分派。 */
export function useActiveSubView(): ActiveSubView {
  const navStore = useNav();
  const projectsStore = useProjects();
  const machineStore = useMachine();
  const hostsStore = useHosts();
  const spaceStore = useSpace();
  const settingsStore = useSettingsStore();
  const activityStore = useActivity();
  const { t } = useI18n();
  const reclaimableBytes = useMemo(
    () => buildUnifiedRecycleItems(spaceStore.storage).filter((i) => i.grade === "safe").reduce((s, i) => s + i.bytes, 0),
    [spaceStore.storage],
  );
  const activeProjectCount = useMemo(
    () => projectsStore.fleet?.projects.filter((p) => !p.archived).length ?? 0,
    [projectsStore.fleet],
  );
  const remoteRepoCount = projectsStore.githubRepos.length;
  const starredRepoCount = projectsStore.starredRepos.length;
  const unregCount = machineStore.runtime?.unregistered.length ?? 0;
  const sshHostCount = hostsStore.sshHosts?.length ?? 0;
  const hostAlertCount = useMemo(
    () => (hostsStore.sshHosts ?? []).filter((h) => hostNeedsAttention(h, hostsStore.sshProbes[h.id])).length,
    [hostsStore.sshHosts, hostsStore.sshProbes],
  );
  const workbenchHostCount = navStore.workbenchHostIds.length;
  const syncDiagCount = settingsStore.sync?.diagnostics.length ?? 0;
  const syncBehindCount = machineStore.summary?.sync_behind ?? 0;
  const runningRunsCount = useMemo(() => activityStore.runs.filter((r) => r.status === "running").length, [activityStore.runs]);

  return useMemo<ActiveSubView>(() => {
    if (navStore.workspace === "projects") {
      return {
        tabs: [
          { value: "local", label: t("settings.nav.sub.projectsLocal"), badge: projectsStore.fleet ? activeProjectCount : undefined },
          { value: "remote", label: t("settings.nav.sub.projectsRemote"), badge: remoteRepoCount || undefined },
          { value: "starred", label: t("settings.nav.sub.projectsStarred"), badge: starredRepoCount || undefined },
        ],
        active: navStore.projectsTab,
        onSelect: (v) => navStore.setProjectsTab(v as ProjectsSubTab),
      };
    }
    if (navStore.workspace === "machine") {
      return {
        tabs: [
          { value: "resources", label: t("settings.nav.sub.machineResources") },
          { value: "gate", label: t("settings.nav.sub.machineGate"), badge: unregCount || undefined },
          { value: "ports", label: t("settings.nav.sub.machinePorts") },
          { value: "docker", label: "Docker" },
        ],
        active: navStore.machineTab,
        onSelect: (v) => navStore.setMachineTab(v as MachineSubTab),
      };
    }
    if (navStore.workspace === "hosts") {
      const moreActive =
        navStore.hostsTab === "backup" || navStore.hostsTab === "vault" || navStore.hostsTab === "batch";
      const moreLabel =
        navStore.hostsTab === "backup"
          ? t("settings.nav.sub.hostsBackup")
          : navStore.hostsTab === "vault"
            ? t("ssh.v2.subTab.hostsCredVaultShort")
            : navStore.hostsTab === "batch"
              ? t("ssh.v2.subTab.hostsBatchShort")
              : t("ssh.v2.subTab.more");
      return {
        tabs: [
          { value: "library", label: t("settings.nav.sub.hostsVault"), badge: sshHostCount || undefined },
          { value: "live", label: t("ssh.v2.subTab.hostsLive"), badge: hostAlertCount || undefined },
          {
            value: "sessions",
            label: t("ssh.v2.subTab.hostsSessions"),
            badge:
              navStore.terminalUnreadCount > 0
                ? `● ${workbenchHostCount || 1}`
                : workbenchHostCount || undefined,
          },
        ],
        more: {
          label: moreLabel,
          ariaLabel: t("ssh.v2.subTab.moreAria"),
          active: moreActive,
          items: [
            {
              label: t("ssh.v2.subTab.hostsBackupDots"),
              icon: "transfer",
              checked: navStore.hostsTab === "backup",
              action: () => navStore.setHostsTab("backup"),
            },
            {
              label: t("ssh.v2.subTab.hostsCredVault"),
              icon: "key",
              checked: navStore.hostsTab === "vault",
              action: () => navStore.setHostsTab("vault"),
            },
            {
              label: t("ssh.v2.subTab.hostsBatch"),
              icon: "play",
              checked: navStore.hostsTab === "batch",
              action: () => navStore.setHostsTab("batch"),
            },
          ],
        },
        active: navStore.hostsTab,
        onSelect: (v) => navStore.setHostsTab(v as HostsSubTab),
      };
    }
    if (navStore.workspace === "space") {
      return {
        tabs: [
          { value: "volumes", label: t("settings.nav.sub.spaceVolumes") },
          { value: "recycle", label: t("settings.nav.sub.spaceRecycle"), badge: reclaimableBytes > 0 ? formatBytes(reclaimableBytes) : undefined },
        ],
        active: navStore.spaceTab,
        onSelect: (v) => navStore.setSpaceTab(v as SpaceSubTab),
      };
    }
    if (navStore.workspace === "env") {
      return {
        tabs: [
          { value: "toolchains", label: t("settings.nav.sub.envToolchains") },
          { value: "rules", label: t("settings.nav.sub.envRules"), badge: syncDiagCount || undefined },
          { value: "path", label: t("settings.nav.sub.envPath") },
          { value: "agent", label: t("settings.nav.sub.envAgent") },
        ],
        active: navStore.envTab,
        onSelect: (v) => navStore.setEnvTab(v as EnvSubTab),
      };
    }
    if (navStore.workspace === "plugins") {
      return {
        tabs: [
          { value: "discover", label: t("settings.nav.sub.pluginsDiscover") },
          { value: "installed", label: t("settings.nav.sub.pluginsInstalled") },
          { value: "openers", label: t("settings.nav.sub.pluginsOpeners") },
        ],
        active: navStore.pluginsTab,
        onSelect: (v) => navStore.setPluginsTab(v as PluginsSubTab),
      };
    }
    if (navStore.workspace === "settings") {
      return {
        tabs: [
          { value: "appearance", label: t("settings.nav.sub.settingsAppearance") },
          { value: "statusbar", label: t("common.v2.subTab.settingsStatusbar") },
          { value: "activity_win", label: t("settings.nav.sub.settingsActivityWin") },
          { value: "sync", label: t("settings.nav.sub.settingsSync"), badge: syncBehindCount || undefined },
          { value: "accounts", label: t("settings.nav.sub.settingsAccounts") },
          { value: "startup", label: t("settings.nav.sub.settingsStartup") },
        ],
        active: navStore.settingsTab,
        onSelect: (v) => navStore.setSettingsTab(v as SettingsSubTab),
      };
    }
    if (navStore.workspace === "activity") {
      return {
        tabs: [
          { value: "running", label: t("settings.nav.sub.activityRunning"), badge: runningRunsCount || undefined },
          { value: "history", label: t("settings.nav.sub.activityHistory") },
          { value: "agent", label: t("settings.nav.sub.activityAgent") },
        ],
        active: navStore.activityTab,
        onSelect: (v) => navStore.setActivityTab(v as ActivitySubTab),
      };
    }
    return { tabs: [], active: "", onSelect: () => undefined };
  }, [
    t,
    navStore.workspace,
    projectsStore.fleet,
    navStore.projectsTab,
    navStore.setProjectsTab,
    navStore.machineTab,
    navStore.setMachineTab,
    navStore.hostsTab,
    navStore.setHostsTab,
    navStore.spaceTab,
    navStore.setSpaceTab,
    navStore.envTab,
    navStore.setEnvTab,
    navStore.pluginsTab,
    navStore.setPluginsTab,
    navStore.settingsTab,
    navStore.setSettingsTab,
    navStore.activityTab,
    navStore.setActivityTab,
    activeProjectCount,
    remoteRepoCount,
    starredRepoCount,
    unregCount,
    sshHostCount,
    hostAlertCount,
    navStore.terminalUnreadCount,
    workbenchHostCount,
    reclaimableBytes,
    syncDiagCount,
    syncBehindCount,
    runningRunsCount,
  ]);
}

/** 顶栏面包屑：一级工作区标题 + 当前二级页签名 + 副标题提示。 */
export function useTitleBreadcrumb(activeSubView: ActiveSubView): TitleBreadcrumb {
  const navStore = useNav();
  const { t } = useI18n();
  return useMemo<TitleBreadcrumb>(() => {
    const hints: Record<typeof navStore.workspace, string> = {
      overview: t("settings.nav.hint.overview"),
      projects: t("settings.nav.hint.projects"),
      machine: t("settings.nav.hint.machine"),
      hosts: t("settings.nav.hint.hosts"),
      space: t("settings.nav.hint.space"),
      env: t("settings.nav.hint.env"),
      plugins: t("settings.nav.hint.plugins"),
      settings: t("settings.nav.hint.settings"),
      activity: t("settings.nav.hint.activity"),
    };
    const titles: Record<typeof navStore.workspace, string> = {
      overview: t("common.workspace.overview"),
      projects: t("common.workspace.projects"),
      machine: t("common.workspace.machine"),
      hosts: t("common.workspace.hosts"),
      space: t("common.workspace.space"),
      env: t("common.workspace.env"),
      plugins: t("common.workspace.plugins"),
      settings: t("common.workspace.settings"),
      activity: t("common.workspace.activity"),
    };
    const activeSub = activeSubView.tabs.find((tab) => tab.value === activeSubView.active);
    if (activeSub) {
      return {
        parentLabel: titles[navStore.workspace],
        currentLabel: activeSub.label,
        subtitleHint: hints[navStore.workspace],
      };
    }
    const activeMore = activeSubView.more?.items.find((item) => item.checked);
    if (activeMore) {
      return {
        parentLabel: titles[navStore.workspace],
        currentLabel: activeMore.label,
        subtitleHint: hints[navStore.workspace],
      };
    }
    return {
      currentLabel: titles[navStore.workspace],
      subtitleHint: hints[navStore.workspace],
    };
  }, [navStore.workspace, activeSubView, t]);
}
