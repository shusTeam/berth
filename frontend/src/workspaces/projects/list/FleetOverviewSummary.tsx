import { useMemo, type CSSProperties } from "react";
import type { ProjectSummary } from "../../../api/types";
import { formatBytes } from "../../../api/viewModels";
import { useI18n } from "../../../i18n";
import { Pressable } from "../../../ui/buttons";

interface StatusBucket {
  key: string;
  label: string;
  count: number;
  tone: "ok" | "warn" | "info" | "muted";
  filterKind: "all" | "dirty";
}

/** 原生本地项目概览条：Git 仓健康分布分段 + 前 6 大构建产物横向读数条（零 ECharts 依赖）。 */
export function FleetOverviewSummary({
  projects,
  onSelectProject,
  onFilterByChart,
}: {
  projects: ProjectSummary[];
  onSelectProject: (proj: ProjectSummary) => void;
  onFilterByChart?: (kind: "all" | "dirty") => void;
}) {
  const { t, locale } = useI18n();

  const { buckets, totalProjects, topArtProjects, maxArtBytes } = useMemo(() => {
    let cleanCnt = 0;
    let dirtyCnt = 0;
    let unpushedCnt = 0;
    let nonGitCnt = 0;

    for (const p of projects) {
      if (!p.git.is_git_repo) nonGitCnt += 1;
      else if (p.git.dirty_count > 0) dirtyCnt += 1;
      else if (p.git.unpushed_count > 0) unpushedCnt += 1;
      else cleanCnt += 1;
    }

    const list: StatusBucket[] = [
      { key: "clean", label: t("common.chart.fleetClean", { count: cleanCnt }), count: cleanCnt, tone: "ok", filterKind: "all" },
      { key: "dirty", label: t("common.chart.fleetDirty", { count: dirtyCnt }), count: dirtyCnt, tone: "warn", filterKind: "dirty" },
      { key: "unpushed", label: t("common.chart.fleetUnpushed", { count: unpushedCnt }), count: unpushedCnt, tone: "info", filterKind: "dirty" },
      ...(nonGitCnt > 0
        ? [{ key: "nongit", label: t("common.chart.fleetNonGit", { count: nonGitCnt }), count: nonGitCnt, tone: "muted" as const, filterKind: "all" as const }]
        : []),
    ];

    const withArt = [...projects]
      .filter((p) => p.artifact_bytes > 0)
      .sort((a, b) => b.artifact_bytes - a.artifact_bytes)
      .slice(0, 6);

    const maxBytes = Math.max(1, withArt[0]?.artifact_bytes ?? 0);
    return {
      buckets: list,
      totalProjects: Math.max(1, projects.length),
      topArtProjects: withArt,
      maxArtBytes: maxBytes,
    };
  }, [projects, locale, t]);

  return (
    <div className="pj-chart-grid">
      <section className="pj-chart-block">
        <h3>
          <span>{t("common.chart.fleetStatusTitle")}</span>
          <span className="pj-fleet-total tabular-nums">
            {projects.length} {t("common.chart.fleetLocalRepos")}
          </span>
        </h3>
        <div className="pj-fleet-status-body">
          <div className="pj-fleet-bar" role="img" aria-label={t("common.chart.fleetStatusAria")}>
            {buckets
              .filter((bucket) => bucket.count > 0)
              .map((bucket) => (
                <span
                  key={bucket.key}
                  className="pj-fleet-bar-seg"
                  data-tone={bucket.tone}
                  style={{ "--pj-bar-w": `${(bucket.count / totalProjects) * 100}%` } as CSSProperties}
                />
              ))}
          </div>
          <div className="pj-fleet-pills">
            {buckets.map((bucket) => (
              <Pressable
                key={bucket.key}
                className="pj-fleet-pill"
                data-tone={bucket.tone}
                onClick={() => onFilterByChart?.(bucket.filterKind)}
              >
                <span className="pj-fleet-dot" aria-hidden="true" />
                <span className="tabular-nums">{bucket.label}</span>
              </Pressable>
            ))}
          </div>
        </div>
      </section>

      <section className="pj-chart-block">
        <h3>{t("common.chart.fleetArtifactsTitle")}</h3>
        {topArtProjects.length === 0 ? (
          <div className="pj-chart-empty">{t("common.chart.fleetArtifactsEmpty")}</div>
        ) : (
          <div className="pj-fleet-art-list" role="list" aria-label={t("common.chart.fleetArtifactsAria")}>
            {topArtProjects.map((proj) => {
              const pct = Math.max(3, Math.round((proj.artifact_bytes / maxArtBytes) * 100));
              return (
                <Pressable
                  key={proj.id}
                  className="pj-fleet-art-row"
                  role="listitem"
                  onClick={() => onSelectProject(proj)}
                >
                  <span className="pj-fleet-art-name">{proj.name}</span>
                  <span className="pj-fleet-art-track" aria-hidden="true">
                    <span className="pj-fleet-art-fill" style={{ "--pj-bar-w": `${pct}%` } as CSSProperties} />
                  </span>
                  <span className="pj-fleet-art-size tabular-nums">{formatBytes(proj.artifact_bytes)}</span>
                </Pressable>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}
