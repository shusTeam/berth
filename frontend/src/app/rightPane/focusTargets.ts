import { getRecycleGroupLabel, type RecycleGroupKey } from "../../api/viewModels";
import { describeHostLiveState } from "../../workspaces/hosts/shared/hostLiveState";
import { t } from "../../i18n";
import type { HostsValue } from "../../state/hosts";
import type { ProjectsValue } from "../../state/projects";
import type { SpaceValue } from "../../state/space";
import type { RightDockFocusTarget } from "../../state/types";
import type { RightPaneContextKey, RightWorkbenchTarget } from "../../ui/shell";
import { getSpaceCategoryLabel } from "./defaultTargets";

export type RightPaneFocusData =
  Pick<HostsValue, "sshHosts" | "sshProbes"> &
  Pick<ProjectsValue, "fleet"> &
  Pick<SpaceValue, "storage">;

/**
 * 把 data.focusRightDock 的焦点请求翻译成右栏目标（纯内容构建）。
 * ctxKey 由调用方用 contextKeyForEntityType 解析（含 activityTab 等页签提示）；
 * 返回 null 表示该请求类型未知，调用方忽略。
 */
export function buildFocusRightPaneTarget(
  req: RightDockFocusTarget,
  data: RightPaneFocusData,
  ctxKey: RightPaneContextKey,
): RightWorkbenchTarget | null {
  const hosts = data.sshHosts ?? [];
  const projects = data.fleet?.projects ?? [];

  if (req.entityType === "project" && req.entityId) {
    const proj = projects.find((p) => p.id === req.entityId);
    return {
      id: `project:${req.entityId}`,
      contextKey: "projects:local",
      workspace: "projects",
      kind: "project",
      entityId: req.entityId,
      title: req.title || proj?.name || req.entityId,
      subtitle: proj?.local_path,
      icon: "fleet",
      iconSrc: proj?.logo_data_url,
      dotTone: proj && proj.running_count > 0 ? "ok" : "neutral",
      tab: req.tab || "services",
      extra: req.extra,
    };
  }

  if (req.entityType === "project-import") {
    const mode = req.extra?.mode;
    return {
      id: "project-import",
      contextKey: "projects:local",
      workspace: "projects",
      kind: "project-import",
      entityId: req.entityId || "import",
      title:
        mode === "clone"
          ? t("settings.dock.projectCloneTitle")
          : mode === "roots"
            ? t("settings.dock.projectRootsTitle")
            : t("settings.dock.projectImportTitle"),
      subtitle: t("settings.dock.projectImportSub"),
      icon: "folder",
      extra: req.extra,
    };
  }

  if (req.entityType === "host" && req.entityId) {
    const hostObj = hosts.find((h) => h.id === req.entityId);
    const live = hostObj ? describeHostLiveState(hostObj, data.sshProbes[hostObj.id]) : null;
    return {
      id: `host:${req.entityId}`,
      contextKey: "hosts:host",
      workspace: "hosts",
      kind: "host",
      entityId: req.entityId,
      title: req.title || hostObj?.name || req.entityId,
      subtitle: hostObj ? `${hostObj.user}@${hostObj.host}:${hostObj.port}` : undefined,
      icon: "server",
      dotTone: live?.tone ?? "neutral",
      tab: req.tab || "overview",
      extra: req.extra,
    };
  }

  if (req.entityType === "host-vault-extras") {
    return {
      id: "host-vault-extras",
      contextKey: "hosts:host",
      workspace: "hosts",
      kind: "host-vault-extras",
      entityId: req.entityId || "vault-extras",
      title: req.title || t("settings.dock.hostVaultExtrasTitle"),
      subtitle: t("settings.dock.hostVaultExtrasSub"),
      icon: "key",
    };
  }

  if (req.entityType === "host-batch") {
    return {
      id: "host-batch",
      contextKey: "hosts:host",
      workspace: "hosts",
      kind: "host-batch",
      entityId: "batch",
      title: req.title || t("settings.dock.hostBatchTitle"),
      subtitle: t("settings.dock.hostBatchSub"),
      icon: "layers",
    };
  }

  if (
    req.entityType === "ssh-backup-create" ||
    req.entityType === "ssh-backup-snaps" ||
    req.entityType === "ssh-migrate"
  ) {
    const title =
      req.title ||
      (req.entityType === "ssh-migrate"
        ? t("settings.dock.sshMigrateTitle")
        : req.entityType === "ssh-backup-snaps"
          ? t("settings.dock.sshSnapsTitle")
          : t("settings.dock.sshBackupCreateTitle"));
    return {
      id: `${req.entityType}:${req.entityId || "default"}`,
      contextKey: "hosts:backup",
      workspace: "hosts",
      kind: req.entityType,
      entityId: req.entityId || "create",
      title,
      subtitle:
        req.entityType === "ssh-migrate"
          ? t("settings.dock.sshMigrateSub")
          : t("settings.dock.sshBackupSub"),
      icon: "transfer",
      extra: req.extra,
    };
  }

  if (req.entityType === "space-placement") {
    const prob = (data.storage?.placement.items ?? []).find((it) => it.id === req.entityId);
    return {
      id: `space-placement:${req.entityId}`,
      contextKey: "space:volumes",
      workspace: "space",
      kind: "space-placement",
      entityId: req.entityId,
      title: req.title || prob?.label || req.entityId,
      subtitle: prob?.current_path,
      icon: "storage",
      extra: req.extra,
    };
  }

  if (req.entityType === "space-relocate") {
    return {
      id: "space-relocate:custom",
      contextKey: "space:volumes",
      workspace: "space",
      kind: "space-relocate",
      entityId: req.entityId || "custom",
      title: req.title || t("settings.dock.spaceRelocateTitle"),
      subtitle: t("settings.dock.spaceRelocateSub"),
      icon: "folder",
      extra: req.extra,
    };
  }

  if (req.entityType === "space-category") {
    const catKey = req.entityId || "cache";
    const catTitle =
      req.title ||
      (getSpaceCategoryLabel(catKey) !== catKey
        ? getSpaceCategoryLabel(catKey)
        : getRecycleGroupLabel(catKey as RecycleGroupKey));
    return {
      id: `space-category:${catKey}`,
      contextKey: "space:reclaim",
      workspace: "space",
      kind: "space-category",
      entityId: catKey,
      title: catTitle,
      subtitle: req.extra?.mount
        ? t("settings.dock.recycleMountSub", { mount: req.extra.mount })
        : t("settings.dock.recycleSub"),
      icon: "trash",
      extra: req.extra,
    };
  }

  if (req.entityType === "remote-repo") {
    return {
      id: `remote-repo:${req.entityId}`,
      contextKey: ctxKey,
      workspace: "projects",
      kind: "remote-repo",
      entityId: req.entityId,
      title: req.title || req.entityId,
      subtitle: req.extra?.language || t("common.v2.dock.repoDetailSub"),
      icon: "globe",
      extra: req.extra,
    };
  }

  if (
    req.entityType === "machine-unreg" ||
    req.entityType === "machine-port" ||
    req.entityType === "machine-container"
  ) {
    const icon =
      req.entityType === "machine-container"
        ? "container"
        : req.entityType === "machine-port"
          ? "layers"
          : "terminal";
    return {
      id: `${req.entityType}:${req.entityId}`,
      contextKey: ctxKey,
      workspace: "machine",
      kind: req.entityType,
      entityId: req.entityId,
      title: req.title || req.entityId,
      subtitle: req.extra?.subtitle,
      icon,
      extra: req.extra,
    };
  }

  if (
    req.entityType === "activity-run" ||
    req.entityType === "activity-journal" ||
    req.entityType === "activity-approval"
  ) {
    const icon =
      req.entityType === "activity-approval"
        ? "shield"
        : req.entityType === "activity-journal"
          ? "logs"
          : "activity";
    return {
      id: `${req.entityType}:${req.entityId}`,
      contextKey: ctxKey,
      workspace: "activity",
      kind: req.entityType,
      entityId: req.entityId,
      title: req.title || req.entityId,
      subtitle: req.extra?.subtitle,
      icon,
      extra: req.extra,
    };
  }

  if (req.entityType === "plugin-ext" || req.entityType === "plugin-builtin") {
    return {
      id: `${req.entityType}:${req.entityId}`,
      contextKey: ctxKey,
      workspace: "plugins",
      kind: req.entityType,
      entityId: req.entityId,
      title: req.title || req.entityId,
      subtitle: req.extra?.subtitle,
      icon: "puzzle",
      extra: req.extra,
    };
  }

  if (req.entityType === "env-rule") {
    return {
      id: `env-rule:${req.entityId}`,
      contextKey: "env:rules",
      workspace: "env",
      kind: "env-rule",
      entityId: req.entityId,
      title: req.title || req.entityId,
      subtitle: req.extra?.subtitle || t("common.v2.dock.envRuleSub"),
      icon: "code",
      extra: req.extra,
    };
  }

  return null;
}
