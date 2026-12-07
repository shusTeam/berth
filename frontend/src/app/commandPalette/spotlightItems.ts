import { berthApi, classifyError } from "../../api/client";
import { formatBytes } from "../../api/viewModels";
import { t } from "../../i18n";
import type { FeedbackValue } from "../../state/feedback";
import type { HostsValue } from "../../state/hosts";
import type { MachineValue } from "../../state/machine";
import type { NavValue } from "../../state/nav";
import type { PluginsValue } from "../../state/plugins";
import type { ProjectsValue } from "../../state/projects";
import type { SpaceValue } from "../../state/space";
import type { ThemeMode } from "../../ui/shell";
import { buildNavEntries } from "./spotlightNav";

type SpotlightStore =
  Pick<FeedbackValue, "setError" | "showToast"> &
  Pick<HostsValue, "sshHosts"> &
  Pick<MachineValue, "refreshHeader" | "refreshRuntime" | "runtime"> &
  Pick<NavValue, "navigate" | "spaceTab"> &
  Pick<PluginsValue, "builtinPlugins" | "extPlugins"> &
  Pick<ProjectsValue, "controlServices" | "fleet" | "serviceStates"> &
  Pick<SpaceValue, "refreshStorage">;

export type CommandGroup = "quick" | "services" | "projects" | "hosts" | "plugins" | "nav";

export function getCommandGroupLabel(group: CommandGroup): string {
  return t(`settings.palette.group.${group}`);
}

export interface SpotlightItem {
  id: string;
  group: CommandGroup;
  badge: string;
  tone: "ok" | "warn" | "danger" | "info" | "neutral";
  title: string;
  subtitle: string;
  keywords?: string;
  shortcut?: string;
  actionHint?: string;
  action: () => void;
}

export function scoreToken(token: string, text: string): number {
  if (!token) return 1;
  const direct = text.indexOf(token);
  if (direct >= 0) {
    const boundary = direct === 0 || /[\s·:/\-_@]/.test(text[direct - 1]) ? 240 : 0;
    return 1000 + boundary - Math.min(direct, 200);
  }
  let qi = 0;
  let score = 0;
  let prev = -2;
  for (let i = 0; i < text.length && qi < token.length; i++) {
    if (text[i] === token[qi]) {
      score += 40;
      if (i === prev + 1) score += 35;
      if (i === 0 || /[\s·:/\-_@]/.test(text[i - 1])) score += 30;
      prev = i;
      qi++;
    }
  }
  return qi === token.length ? score : -1;
}

export function scoreFuzzyItem(query: string, primary: string, secondary: string): number {
  const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return 1;
  const p = primary.toLowerCase();
  const s = secondary.toLowerCase();
  let total = 0;
  for (const tok of tokens) {
    const ps = scoreToken(tok, p);
    const ss = scoreToken(tok, s);
    const best = Math.max(ps >= 0 ? ps * 1.4 : -1, ss);
    if (best < 0) return -1;
    total += best;
  }
  return total;
}

/** 空查询时的快速入口组合 + 有查询时的模糊匹配过滤，与原 App.tsx 内联逻辑一致。 */
export function filterSpotlightItems(all: SpotlightItem[], query: string): SpotlightItem[] {
  const q = query.trim();
  if (!q) {
    const quick = all.filter((it) => it.group === "quick").slice(0, 6);
    const svcs = all.filter((it) => it.group === "services").slice(0, 4);
    const hosts = all.filter((it) => it.group === "hosts" && it.id.startsWith("host-term:")).slice(0, 3);
    const projs = all.filter((it) => it.group === "projects" && it.id.startsWith("proj:")).slice(0, 3);
    const navs = all.filter((it) => it.group === "nav" && it.shortcut).slice(0, 9);
    return [...quick, ...svcs, ...hosts, ...projs, ...navs];
  }
  return all
    .map((item) => ({
      item,
      score: scoreFuzzyItem(q, `${item.title} ${item.badge}`, `${item.subtitle} ${item.keywords ?? ""} ${getCommandGroupLabel(item.group)}`),
    }))
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 16)
    .map((entry) => entry.item);
}

export interface SpotlightBuildArgs {
  store: SpotlightStore;
  themeMode: ThemeMode;
  setThemeMode: (mode: ThemeMode) => void;
  compactRows: boolean | undefined;
  changeAppearance: (patch: { compact_rows: boolean }) => void;
  railCollapsed: boolean;
  onToggleSidebar: () => void;
  rightPaneAllowed: boolean;
  rightPaneOpen: boolean;
  onToggleRightPane: () => void;
  modPrefix: string;
  reclaimableBytes: number;
}

/** 构建全部命令面板条目（仅面板打开时调用），行为与原 App.tsx allSpotlightItems 一致。 */
export function buildSpotlightItems(args: SpotlightBuildArgs): SpotlightItem[] {
  const {
    store,
    themeMode,
    setThemeMode,
    compactRows,
    changeAppearance,
    railCollapsed,
    onToggleSidebar,
    rightPaneAllowed,
    rightPaneOpen,
    onToggleRightPane,
    modPrefix,
    reclaimableBytes,
  } = args;

  const items: SpotlightItem[] = [
    {
      id: "act:theme:dark",
      group: "quick",
      badge: themeMode === "dark" ? t("settings.palette.badge.current") : t("settings.palette.badge.appearance"),
      tone: themeMode === "dark" ? "ok" : "neutral",
      title: t("settings.palette.themeDarkTitle"),
      subtitle: t("settings.palette.themeDarkSub"),
      keywords: t("settings.palette.themeDarkKw"),
      actionHint: t("settings.palette.hintExec"),
      action: () => {
        setThemeMode("dark");
        store.showToast(t("settings.palette.themeDarkToast"));
      },
    },
    {
      id: "act:theme:light",
      group: "quick",
      badge: themeMode === "light" ? t("settings.palette.badge.current") : t("settings.palette.badge.appearance"),
      tone: themeMode === "light" ? "ok" : "neutral",
      title: t("settings.palette.themeLightTitle"),
      subtitle: t("settings.palette.themeLightSub"),
      keywords: t("settings.palette.themeLightKw"),
      actionHint: t("settings.palette.hintExec"),
      action: () => {
        setThemeMode("light");
        store.showToast(t("settings.palette.themeLightToast"));
      },
    },
    {
      id: "act:theme:system",
      group: "quick",
      badge: themeMode === "system" ? t("settings.palette.badge.current") : t("settings.palette.badge.appearance"),
      tone: themeMode === "system" ? "ok" : "neutral",
      title: t("settings.palette.themeSysTitle"),
      subtitle: t("settings.palette.themeSysSub"),
      keywords: t("settings.palette.themeSysKw"),
      actionHint: t("settings.palette.hintExec"),
      action: () => {
        setThemeMode("system");
        store.showToast(t("settings.palette.themeSysToast"));
      },
    },
    {
      id: "act:compact-rows",
      group: "quick",
      badge: compactRows ? t("settings.palette.badge.enabled") : t("settings.palette.badge.layoutType"),
      tone: compactRows ? "ok" : "neutral",
      title: compactRows ? t("settings.palette.compactOffTitle") : t("settings.palette.compactOnTitle"),
      subtitle: compactRows ? t("settings.palette.compactOffSub") : t("settings.palette.compactOnSub"),
      keywords: t("settings.palette.compactKw"),
      actionHint: t("settings.palette.hintToggle"),
      action: () => {
        const next = !compactRows;
        changeAppearance({ compact_rows: next });
        store.showToast(next ? t("settings.palette.compactOnToast") : t("settings.palette.compactOffToast"));
      },
    },
    {
      id: "act:toggle-rail",
      group: "quick",
      badge: t("settings.palette.badge.layout"),
      tone: "neutral",
      title: railCollapsed ? t("settings.palette.railExpandTitle") : t("settings.palette.railCollapseTitle"),
      subtitle: t("settings.palette.railSub"),
      keywords: t("settings.palette.railKw"),
      shortcut: `${modPrefix}B`,
      actionHint: t("settings.palette.hintToggle"),
      action: () => onToggleSidebar(),
    },
  ];

  if (rightPaneAllowed) {
    items.push({
      id: "act:toggle-right-dock",
      group: "quick",
      badge: rightPaneOpen ? t("settings.palette.badge.opened") : t("settings.palette.badge.dock"),
      tone: rightPaneOpen ? "ok" : "info",
      title: rightPaneOpen ? t("settings.palette.dockCloseTitle") : t("settings.palette.dockOpenTitle"),
      subtitle: t("settings.palette.dockSub"),
      keywords: t("settings.palette.dockKw"),
      shortcut: `${modPrefix}\\`,
      actionHint: t("settings.palette.hintToggle"),
      action: () => onToggleRightPane(),
    });
  }

  items.push(
    {
      id: "act:task-manager",
      group: "quick",
      badge: t("settings.palette.badge.window"),
      tone: "info",
      title: t("settings.palette.taskMgrTitle"),
      subtitle: t("settings.palette.taskMgrSub"),
      keywords: t("settings.palette.taskMgrKw"),
      actionHint: t("settings.palette.hintOpen"),
      action: () => {
        void berthApi
          .openToolWindow("task-manager", "/?view=task-manager", t("common.win.taskManager"), 761, 561, true)
          .catch((e) => store.setError(classifyError(e)));
      },
    },
    {
      id: "act:win:space",
      group: "quick",
      badge: t("settings.palette.badge.window"),
      tone: "info",
      title: t("settings.palette.winSpaceTitle"),
      subtitle: t("settings.palette.winSpaceSub"),
      keywords: t("settings.palette.winSpaceKw"),
      actionHint: t("settings.palette.hintOpen"),
      action: () => void berthApi.openSpaceWindow(store.spaceTab).catch((e) => store.setError(classifyError(e))),
    },
    {
      id: "act:win:ssh-backup",
      group: "quick",
      badge: t("settings.palette.badge.window"),
      tone: "info",
      title: t("settings.palette.winBackupTitle"),
      subtitle: t("settings.palette.winBackupSub"),
      keywords: t("settings.palette.winBackupKw"),
      actionHint: t("settings.palette.hintOpen"),
      action: () => void berthApi.openSSHBackupWindow().catch((e) => store.setError(classifyError(e))),
    },
    {
      id: "act:win:ssh-network",
      group: "quick",
      badge: t("settings.palette.badge.window"),
      tone: "info",
      title: t("settings.palette.winNetworkTitle"),
      subtitle: t("settings.palette.winNetworkSub"),
      keywords: t("settings.palette.winNetworkKw"),
      actionHint: t("settings.palette.hintOpen"),
      action: () => void berthApi.openSSHNetworkWindow().catch((e) => store.setError(classifyError(e))),
    },
    {
      id: "act:win:ports",
      group: "quick",
      badge: t("settings.palette.badge.window"),
      tone: "info",
      title: t("settings.palette.winPortsTitle"),
      subtitle: t("settings.palette.winPortsSub"),
      keywords: t("settings.palette.winPortsKw"),
      actionHint: t("settings.palette.hintOpen"),
      action: () => void berthApi.openPortsWindow().catch((e) => store.setError(classifyError(e))),
    },
    {
      id: "act:win:docker",
      group: "quick",
      badge: t("settings.palette.badge.window"),
      tone: "info",
      title: t("settings.palette.winDockerTitle"),
      subtitle: t("settings.palette.winDockerSub"),
      keywords: t("settings.palette.winDockerKw"),
      actionHint: t("settings.palette.hintOpen"),
      action: () => void berthApi.openDockerWindow().catch((e) => store.setError(classifyError(e))),
    },
    {
      id: "act:refresh-runtime",
      group: "quick",
      badge: t("settings.palette.badge.sample"),
      tone: "info",
      title: t("settings.palette.refreshRuntimeTitle"),
      subtitle: t("settings.palette.refreshRuntimeSub"),
      keywords: t("settings.palette.refreshRuntimeKw"),
      actionHint: t("settings.palette.hintExec"),
      action: () => {
        void Promise.all([store.refreshRuntime(true), store.refreshHeader()])
          .then(() => store.showToast(t("settings.palette.refreshRuntimeToast")))
          .catch((e) => store.setError(classifyError(e)));
      },
    },
    {
      id: "act:scan-recycle",
      group: "quick",
      badge: reclaimableBytes > 0 ? formatBytes(reclaimableBytes) : t("settings.palette.badge.space"),
      tone: "info",
      title: t("settings.palette.scanRecycleTitle"),
      subtitle:
        reclaimableBytes > 0
          ? t("settings.palette.scanRecycleReclaimSub", { size: formatBytes(reclaimableBytes) })
          : t("settings.palette.scanRecycleEmptySub"),
      keywords: t("settings.palette.scanRecycleKw"),
      actionHint: t("settings.palette.hintExec"),
      action: () => {
        store.navigate({ workspace: "space", spaceTab: "recycle" });
        void store.refreshStorage(true);
      },
    },
  );

  const managedList = store.serviceStates.length > 0 ? store.serviceStates : store.runtime?.managed_services ?? [];
  for (const svc of managedList) {
    const running = ["Running", "Launched", "Foreground"].includes(svc.status) && svc.pid > 0;
    if (!running) continue;
    if (svc.port) {
      items.push({
        id: `svc-open:${svc.project_id}:${svc.name}:${svc.port}`,
        group: "services",
        badge: `:${svc.port}`,
        tone: "ok",
        title: t("settings.palette.svcOpenTitle", { port: svc.port, project: svc.project_name, service: svc.name }),
        subtitle: `http://localhost:${svc.port} · PID ${svc.pid}`,
        keywords: `port localhost open url :${svc.port} ${svc.port} ${svc.project_name} ${svc.name}`,
        actionHint: t("settings.palette.hintOpen"),
        action: () => void berthApi.openLocalURL(svc.port!).catch((e) => store.setError(classifyError(e))),
      });
    }
    items.push({
      id: `svc-stop:${svc.project_id}:${svc.name}`,
      group: "services",
      badge: t("settings.palette.badge.stop"),
      tone: "danger",
      title: t("settings.palette.svcStopTitle", { project: svc.project_name, service: svc.name }),
      subtitle: svc.port ? t("settings.palette.svcStopSub", { port: svc.port, command: svc.command }) : svc.command,
      keywords: `stop kill service ${svc.project_name} ${svc.name} ${svc.port ?? ""}`,
      actionHint: t("settings.palette.hintStop"),
      action: () => {
        void store.controlServices("stop", svc.project_id, svc.name).then((ok) => {
          if (ok) store.showToast(t("settings.app.stoppedService", { project: svc.project_name, service: svc.name }));
        });
      },
    });
  }

  for (const u of (store.runtime?.unregistered ?? []).filter((item) => item.ports.length > 0).slice(0, 6)) {
    const port = u.ports[0];
    items.push({
      id: `unreg-port:${u.identity.pid}:${port}`,
      group: "services",
      badge: `:${port}`,
      tone: "warn",
      title: t("settings.palette.unregPortTitle", { port, label: u.short_label }),
      subtitle: `${u.project_name ? `${u.project_name} · ` : ""}PID ${u.identity.pid}`,
      keywords: `port unregistered wild :${port} ${port} ${u.short_label} ${u.project_name ?? ""}`,
      actionHint: t("settings.palette.hintOpen"),
      action: () => void berthApi.openLocalURL(port).catch((e) => store.setError(classifyError(e))),
    });
  }

  for (const p of store.fleet?.projects ?? []) {
    items.push({
      id: `proj:${p.id}`,
      group: "projects",
      badge: p.running_count > 0 ? t("settings.palette.projRunningBadge", { count: p.running_count }) : p.git.branch || p.kind,
      tone: p.running_count > 0 ? "ok" : "neutral",
      title: p.name,
      subtitle: p.local_path,
      keywords: `project ${p.name} ${p.git.branch} ${p.kind} ${p.local_path}`,
      actionHint: t("settings.palette.hintGo"),
      action: () => store.navigate({ workspace: "projects", projectsTab: "local", openProjectId: p.id }),
    });
    items.push({
      id: `proj-dir:${p.id}`,
      group: "projects",
      badge: t("settings.palette.badge.dir"),
      tone: "neutral",
      title: t("settings.palette.projDirTitle", { name: p.name }),
      subtitle: p.local_path,
      keywords: `open folder dir explorer finder ${p.name} ${p.local_path}`,
      actionHint: t("settings.palette.hintOpen"),
      action: () => void berthApi.openDirectory(p.local_path).catch((e) => store.setError(classifyError(e))),
    });
    items.push({
      id: `proj-svc:${p.id}`,
      group: "projects",
      badge: p.running_count > 0 ? t("settings.palette.badge.stop") : t("settings.palette.badge.start"),
      tone: p.running_count > 0 ? "neutral" : "ok",
      title: p.running_count > 0 ? t("settings.palette.projStopTitle", { name: p.name }) : t("settings.palette.projStartTitle", { name: p.name }),
      subtitle: p.running_count > 0 ? t("settings.palette.projRunningSub", { count: p.running_count }) : t("settings.palette.projStartSub", { name: p.name }),
      keywords: `${p.running_count > 0 ? "stop" : "start"} project service ${p.name}`,
      actionHint: p.running_count > 0 ? t("settings.palette.hintStop") : t("settings.palette.hintStart"),
      action: () => {
        const intent = p.running_count > 0 ? "stop" : "start";
        void store.controlServices(intent, p.id).then((ok) => {
          if (ok) store.showToast(intent === "stop" ? t("settings.app.stoppedProject", { name: p.name }) : t("settings.app.startedProject", { name: p.name }));
        });
      },
    });
  }

  for (const h of store.sshHosts ?? []) {
    items.push({
      id: `host-term:${h.id}`,
      group: "hosts",
      badge: t("settings.palette.badge.sshTerm"),
      tone: h.env_tag === "prod" ? "info" : "ok",
      title: t("settings.palette.hostTermTitle", { name: h.name }),
      subtitle: `${h.user}@${h.host}:${h.port}${h.note ? ` · ${h.note}` : ""}`,
      keywords: `ssh terminal connect host ${h.name} ${h.host} ${h.user} ${h.port} ${h.env_tag ?? ""}`,
      actionHint: t("settings.palette.hintTerminal"),
      action: () => void berthApi.openSSHHostTerminal(h.id).catch((e) => store.setError(classifyError(e))),
    });
    items.push({
      id: `host-test:${h.id}`,
      group: "hosts",
      badge: `${h.host}`,
      tone: "info",
      title: t("settings.palette.hostTestTitle", { name: h.name }),
      subtitle: t("settings.palette.hostTestSub", { user: h.user, host: h.host, port: h.port }),
      keywords: `ssh test ping probe host ${h.name} ${h.host} ${h.user}`,
      actionHint: t("settings.palette.hintPing"),
      action: () => {
        store.navigate({ workspace: "hosts", openHostId: h.id });
        void berthApi
          .testSSHHost(h.id)
          .then((res) => {
            if (res.reachable) {
              store.showToast(t("settings.app.hostConnected", { name: h.name, latency: res.latency_ms }));
            } else {
              store.setError({
                kind: "network",
                message: res.detail
                  ? t("settings.app.hostConnectFailedDetail", { name: h.name, detail: res.detail })
                  : t("settings.app.hostConnectFailed", { name: h.name }),
              });
            }
          })
          .catch((e) => store.setError(classifyError(e)));
      },
    });
  }

  for (const bp of store.builtinPlugins ?? []) {
    items.push({
      id: `plugin:${bp.id}`,
      group: "plugins",
      badge: bp.enabled ? t("settings.palette.badge.pluginEnabled") : t("settings.palette.badge.pluginBuiltin"),
      tone: bp.enabled ? "ok" : "neutral",
      title: bp.name,
      subtitle: bp.description,
      keywords: `plugin builtin ${bp.id} ${bp.name}`,
      actionHint: t("settings.palette.hintGo"),
      action: () => store.navigate({ workspace: "plugins", pluginsTab: "installed", pluginId: bp.id }),
    });
  }

  for (const ep of store.extPlugins?.plugins ?? []) {
    items.push({
      id: `plugin:${ep.id}`,
      group: "plugins",
      badge: ep.installed
        ? ep.enabled
          ? t("settings.palette.badge.pluginEnabled")
          : t("settings.palette.badge.pluginInstalled")
        : t("settings.palette.badge.pluginAvailable"),
      tone: ep.installed && ep.enabled ? "ok" : "neutral",
      title: ep.name,
      subtitle: ep.summary,
      keywords: `plugin ${ep.id} ${ep.name} ${ep.category} ${ep.publisher}`,
      actionHint: t("settings.palette.hintGo"),
      action: () =>
        store.navigate({ workspace: "plugins", pluginsTab: ep.installed ? "installed" : "discover", pluginId: ep.id }),
    });
  }

  const navEntries = buildNavEntries(store, modPrefix);

  for (const nav of navEntries) {
    items.push({
      id: nav.id,
      group: "nav",
      badge: nav.badge,
      tone: "info",
      title: nav.title,
      subtitle: nav.subtitle,
      keywords: nav.keywords,
      shortcut: nav.shortcut,
      actionHint: t("settings.palette.hintGo"),
      action: nav.action,
    });
  }

  return items;
}
