import type { ProjectSummary, UnregisteredService } from "../../api/types";
import { t } from "../../i18n";

export function workloadLabel(kind?: string): string {
  switch (kind) {
    case "listener":
      return t("runtime.workload.listener");
    case "build":
      return t("runtime.workload.build");
    case "test":
      return t("runtime.workload.test");
    case "worker":
      return t("runtime.workload.worker");
    default:
      return t("runtime.workload.unregistered");
  }
}

export function isSameProcessIdentity(
  a: UnregisteredService["identity"],
  b: UnregisteredService["identity"],
): boolean {
  return (
    a.pid === b.pid &&
    a.create_time === b.create_time &&
    a.exe === b.exe &&
    (a.name ?? "") === (b.name ?? "")
  );
}

export function resolveAdoptTarget(
  u: UnregisteredService,
  fallbackProj: ProjectSummary | null,
): { name: string; dir: string } {
  if (u.project_name) {
    return { name: u.project_name, dir: u.project_dir || "" };
  }
  return {
    name: fallbackProj?.name || "",
    dir: fallbackProj?.local_path || "",
  };
}

/** 资源页进程表与门禁页未登记进程表共用列宽；前五个共同列 x 边完全一致。 */
export const PROCESS_TABLE_WIDTHS = {
  name: "271px",
  pid: "63px",
  cpu: "63px",
  memory: "75px",
  ports: "79px",
  owner: "minmax(81px,0.8fr)",
  extra: "81px",
  actions: "91px",
} as const;

export function formatPercentValue(value: number | undefined): string {
  if (value === undefined || !Number.isFinite(value)) return t("runtime.common.unknown");
  return `${value.toFixed(1)}%`;
}

export function formatMemoryMb(value: number | undefined): string {
  if (value === undefined || !Number.isFinite(value)) return t("runtime.common.unknown");
  return `${Math.round(value)} MB`;
}
