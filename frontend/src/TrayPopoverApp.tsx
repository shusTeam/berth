import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { berthApi, classifyError, normalizeTray, onDesktopEvent, type StructuredUIError } from "./api/client";
import type {
  ManagedServiceView,
  MonitorLevel,
  MonitorView,
  TrayPopoverSnapshot,
  UnregisteredService,
  VitalTrendPoint,
} from "./api/types";
import { buildMonitorReadoutCards } from "./api/viewModels";
import { t as translate, useI18n } from "./i18n";
import { CopyPill } from "./ui/CopyPill";
import { MorphIcon, type IconName } from "./ui/MorphIcon";
import { ActionButton, FeedbackBanner, IconButton, SkeletonRows, StatusBadge } from "./ui/primitives";

const DB_PORTS = new Set([3306, 5432, 5439, 6379, 6389, 27017, 9092, 4222]);
const isWebLikelyPort = (port: number) => port > 0 && !DB_PORTS.has(port);

const METRIC_ICONS: Record<string, IconName> = {
  cpu: "runtime",
  gpu: "layers",
  memory: "database",
  sensors: "sun",
  fan: "refresh",
  network: "globe",
  disk: "storage",
  ssd: "folder",
  services: "play",
  wild: "terminal",
  task: "logs",
  agent: "code",
};

function readTraySeed<T>(key: string): T | null {
  if (typeof localStorage === "undefined") return null;
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : null;
  } catch {
    return null;
  }
}

function writeTraySeed<T>(key: string, val: T): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(key, JSON.stringify(val));
  } catch {
    // ignore
  }
}

export function formatRate(bps: number): string {
  if (bps >= 1024 ** 3) return (bps / 1024 ** 3).toFixed(1) + " GB/s";
  if (bps >= 1024 ** 2) return (bps / 1024 ** 2).toFixed(1) + " MB/s";
  return Math.round(bps / 1024) + " KB/s";
}

function trayStatusTitle(level: string): string {
  switch (level) {
    case "ok":
      return translate("settings.tray.level.ok");
    case "warn":
      return translate("settings.tray.level.warn");
    case "danger":
      return translate("settings.tray.level.danger");
    case "unknown":
      return translate("settings.tray.level.unknown");
    default:
      return translate("settings.tray.level.fallback");
  }
}

const TONES: Record<string, "ok" | "starting" | "warn" | "danger" | "neutral"> = {
  ok: "ok",
  warn: "warn",
  danger: "danger",
  unknown: "starting",
};

function MiniSparkline({ points, kind }: { points: VitalTrendPoint[]; kind: "net" | "disk" }) {
  const recent = points.slice(-14);
  if (recent.length < 2) {
    return <span className="card-gauge-track" aria-hidden="true" />;
  }
  const vals = recent.map((p) => (kind === "net" ? p.net_rx_bps : p.disk_read_bps + (p.disk_write_bps ?? 0)));
  const peak = Math.max(1024, ...vals);
  const poly = vals
    .map((v, i) => `${((i / (vals.length - 1)) * 65).toFixed(1)},${(7 - Math.min(1, v / peak) * 6).toFixed(1)}`)
    .join(" ");
  return (
    <svg className="tray-sparkline" width="65" height="7" viewBox="0 0 65 7" preserveAspectRatio="none" aria-hidden="true">
      <polyline
        points={poly}
        fill="none"
        stroke="currentColor"
        strokeOpacity="0.82"
        strokeWidth="1.2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function metricJumpTarget(metric: string): string {
  switch (metric) {
    case "services":
      return "projects";
    case "wild":
      return "machine:gate";
    case "ssd":
    case "disk":
      return "space:volumes";
    case "task":
    case "agent":
      return "activity";
    default:
      return "machine:resources";
  }
}

type MergedDevRow =
  | { kind: "managed"; key: string; svc: ManagedServiceView }
  | { kind: "unregistered"; key: string; proc: UnregisteredService };

export function TrayPopoverApp() {
  const { t, locale } = useI18n();
  const [monitor, setMonitor] = useState<MonitorView | null>(() => readTraySeed<MonitorView>("berth.cache.v2.tray.monitor"));
  const [dev, setDev] = useState<TrayPopoverSnapshot | null>(() => readTraySeed<TrayPopoverSnapshot>("berth.cache.v2.tray.dev"));
  const [focusMetric, setFocusMetric] = useState<string>(() => new URLSearchParams(window.location.search).get("focus") ?? "");
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [readError, setReadError] = useState<StructuredUIError | null>(null);

  const applyMonitor = useCallback((next: MonitorView) => {
    setMonitor(next);
    setReadError(null);
    writeTraySeed("berth.cache.v2.tray.monitor", next);
  }, []);
  const applyDev = useCallback((next: TrayPopoverSnapshot) => {
    setDev(next);
    setReadError(null);
    writeTraySeed("berth.cache.v2.tray.dev", next);
  }, []);
  // 两路都失败才算读取失败；已读到的缓存照常显示，横幅只说明并给出重试。
  const loadTray = useCallback(() => {
    void Promise.allSettled([berthApi.getMonitor(5).then(applyMonitor), berthApi.getTrayPopover().then(applyDev)]).then(
      (results) => {
        const failed = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
        if (failed.length === results.length) setReadError(classifyError(failed[0].reason as Error));
      },
    );
  }, [applyMonitor, applyDev]);

  const shellRef = useRef<HTMLDivElement>(null);
  const lastHeightRef = useRef<number>(0);
  const resizeRafRef = useRef<number>(0);

  const syncHeight = useCallback(() => {
    const el = shellRef.current;
    if (!el) return;
    const nextHeight = Math.ceil(el.getBoundingClientRect().height);
    if (nextHeight > 0 && nextHeight !== lastHeightRef.current) {
      lastHeightRef.current = nextHeight;
      void berthApi.resizePopover(nextHeight).catch(() => undefined);
    }
  }, []);

  const scheduleSyncHeight = useCallback(() => {
    if (resizeRafRef.current) cancelAnimationFrame(resizeRafRef.current);
    resizeRafRef.current = requestAnimationFrame(() => {
      resizeRafRef.current = 0;
      syncHeight();
    });
  }, [syncHeight]);

  useEffect(() => {
    const root = document.documentElement;
    root.setAttribute("data-view", "tray");

    loadTray();
    const offs = [
      onDesktopEvent<MonitorView>("monitor:changed", applyMonitor),
      onDesktopEvent<Partial<TrayPopoverSnapshot>>("card:changed", (next) => applyDev(normalizeTray(next))),
      onDesktopEvent<string>("tray:focus", (metric) => setFocusMetric(metric)),
    ];
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") void berthApi.hidePopover();
    };
    window.addEventListener("keydown", onKey);
    return () => {
      root.removeAttribute("data-view");
      offs.forEach((off) => off());
      window.removeEventListener("keydown", onKey);
      if (resizeRafRef.current) cancelAnimationFrame(resizeRafRef.current);
    };
  }, [loadTray, applyMonitor, applyDev]);

  useEffect(() => {
    const el = shellRef.current;
    if (!el || typeof ResizeObserver !== "function") return undefined;
    const ro = new ResizeObserver(scheduleSyncHeight);
    ro.observe(el);
    return () => ro.disconnect();
  }, [scheduleSyncHeight]);

  const jump = (target: string) => void berthApi.showMainWindowTarget(target);
  const level: MonitorLevel = monitor?.overall ?? "unknown";
  const cards = useMemo(() => buildMonitorReadoutCards(monitor), [monitor, locale]);
  const trends = monitor?.trends ?? dev?.trends ?? [];
  const activeTasks = monitor?.active_tasks ?? 0;
  const pendingApprovals = monitor?.pending_approvals ?? 0;
  const wildCount = monitor?.wild_processes ?? 0;

  const mergedDevRows = useMemo<MergedDevRow[]>(() => {
    const out: MergedDevRow[] = [];
    for (const svc of dev?.running_services ?? []) {
      out.push({ kind: "managed", key: `svc:${svc.project_id}/${svc.name}`, svc });
      if (out.length >= 5) return out;
    }
    const sortedUnreg = [...(dev?.top_unregistered ?? [])].sort((a, b) => {
      const portDiff = (b.ports.length > 0 ? 1 : 0) - (a.ports.length > 0 ? 1 : 0);
      if (portDiff !== 0) return portDiff;
      return b.cpu_percent - a.cpu_percent;
    });
    for (const proc of sortedUnreg) {
      if (out.length >= 5) break;
      out.push({
        kind: "unregistered",
        key: `unreg:${proc.identity.pid}:${proc.identity.create_time}`,
        proc,
      });
    }
    return out;
  }, [dev]);

  const topLoads = useMemo(() => (monitor?.top ?? []).slice(0, 2), [monitor?.top]);

  const overviewHint = useMemo(() => {
    if (dev?.health_issues && dev.health_issues.length > 0) {
      return dev.health_issues[0].message;
    }
    if ((monitor?.port_conflicts ?? 0) > 0) {
      return t("settings.tray.portConflicts", { count: monitor?.port_conflicts ?? 0 });
    }
    if ((monitor?.failed_services ?? 0) > 0) {
      return t("settings.tray.failedServices", { count: monitor?.failed_services ?? 0 });
    }
    if (dev?.secondary_line) {
      return dev.secondary_line;
    }
    if (monitor) {
      return t("settings.tray.cpuMemSummary", {
        cpu: Math.round(monitor.cpu_pct),
        mem: Math.round(monitor.mem_pct),
      });
    }
    return "";
  }, [dev, monitor, locale, t]);

  useLayoutEffect(() => {
    syncHeight();
  }, [syncHeight, monitor, dev, readError, focusMetric, mergedDevRows.length, topLoads.length, activeTasks, pendingApprovals, wildCount]);

  return (
    <div ref={shellRef} className="tray-popover-shell monitor-card">
      <header className="tray-header">
        <div className="tray-header-copy">
          <StatusBadge tone={TONES[level] ?? "neutral"} label={trayStatusTitle(level)} />
          {overviewHint ? (
            <span className="tray-overview-hint tabular-nums" title={overviewHint}>
              {overviewHint}
            </span>
          ) : null}
        </div>
        <div className="tray-header-actions">
          <ActionButton size="sm" variant="ghost" onClick={() => jump("settings:statusbar")}>
            {t("settings.tray.monitorSettings")}
          </ActionButton>
          <ActionButton size="sm" icon="external" onClick={() => jump("overview")}>
            {t("settings.tray.openBerth")}
          </ActionButton>
        </div>
      </header>

      <FeedbackBanner
        error={readError ? { ...readError, message: t("settings.tray.readError", { message: readError.message }) } : null}
        dismissLabel={t("settings.common.retry")}
        onDismiss={loadTray}
      />

      <section className="tray-grid-12" aria-label={t("settings.tray.gridAria")}>
        {cards.map((card) => (
          <button
            key={card.key}
            type="button"
            className="tray-cell-card ctrl-focus"
            data-highlighted={focusMetric === card.key ? "true" : undefined}
            title={t("settings.tray.metricTitle", { label: card.label, value: card.value })}
            onClick={() => jump(metricJumpTarget(card.key))}
          >
            <div className="tray-cell-head">
              <MorphIcon name={METRIC_ICONS[card.key] ?? "runtime"} size={13} />
              <span>{card.label}</span>
            </div>
            <div className="tray-cell-val tabular-nums" data-level={card.level}>
              {card.value}
            </div>
            {card.ratio !== null ? (
              <span className="card-gauge-track" aria-hidden="true">
                <span
                  className="card-gauge-fill"
                  data-level={card.level}
                  style={{ inlineSize: `${Math.round(Math.min(1, Math.max(0, card.ratio)) * 100)}%` }}
                />
              </span>
            ) : card.sparkKind ? (
              <MiniSparkline points={trends} kind={card.sparkKind} />
            ) : (
              <span className="card-gauge-track" style={{ opacity: 0.25 }} aria-hidden="true" />
            )}
          </button>
        ))}
      </section>

      {activeTasks > 0 || pendingApprovals > 0 || wildCount > 0 ? (
        <section className="tray-section" aria-label={t("settings.tray.tasksSection")}>
          <div className="tray-section-head">
            <span className="tray-section-title">{t("settings.tray.tasksSection")}</span>
          </div>
          {activeTasks > 0 ? (
            <div className="tray-svc-row">
              <span className="status-dot" data-tone="starting" aria-hidden="true" />
              <span className="tray-svc-name" style={{ flex: 1 }}>
                {monitor?.active_task_title || t("settings.tray.bgTaskRunning")}
              </span>
              <span className="tray-svc-meta tabular-nums">{monitor?.active_task_pct ?? 0}%</span>
              <ActionButton size="sm" variant="ghost" onClick={() => jump("activity")}>
                {t("settings.tray.view")}
              </ActionButton>
            </div>
          ) : null}
          {pendingApprovals > 0 ? (
            <div className="tray-svc-row">
              <span className="status-dot" data-tone="danger" aria-hidden="true" />
              <span className="tray-svc-name" style={{ flex: 1 }}>
                {t("settings.tray.pendingApprovals", { count: pendingApprovals })}
              </span>
              <ActionButton size="sm" variant="primary" onClick={() => jump("activity")}>
                {t("settings.tray.handle")}
              </ActionButton>
            </div>
          ) : null}
          {wildCount > 0 ? (
            <div className="tray-svc-row">
              <span className="status-dot" data-tone="warn" aria-hidden="true" />
              <span className="tray-svc-name" style={{ flex: 1 }}>
                {t("settings.tray.wildProcesses", { count: wildCount })}
              </span>
              <ActionButton size="sm" variant="ghost" onClick={() => jump("machine:gate")}>
                {t("settings.tray.attribute")}
              </ActionButton>
            </div>
          ) : null}
        </section>
      ) : null}

      <section className="tray-section" aria-label={t("settings.tray.activeSection")}>
        {mergedDevRows.length > 0 ? (
          <>
            <div className="tray-section-head">
              <span className="tray-section-title">{t("settings.tray.activeSection")}</span>
              <ActionButton size="sm" variant="ghost" onClick={() => jump("projects")}>
                {t("settings.tray.allProjects")}
              </ActionButton>
            </div>
            {mergedDevRows.map((row) => {
              if (row.kind === "managed") {
                const { svc } = row;
                const svcKey = `${svc.project_id}/${svc.name}`;
                return (
                  <div key={row.key} className="tray-svc-row">
                    <div className="tray-svc-main">
                      <span className="status-dot" data-tone="ok" aria-hidden="true" />
                      <span className="tray-svc-name" title={`${svc.project_name} · ${svc.name}`}>
                        {svc.project_name} · {svc.name}
                      </span>
                    </div>
                    {svc.port ? (
                      <CopyPill
                        label={`:${svc.port}`}
                        value={`http://localhost:${svc.port}`}
                        tone={isWebLikelyPort(svc.port) ? "accent" : "neutral"}
                        onActivate={isWebLikelyPort(svc.port) ? () => void berthApi.openLocalURL(svc.port!) : undefined}
                      />
                    ) : null}
                    <IconButton
                      icon="stop"
                      label={t("settings.tray.stopService", { name: svc.name })}
                      busy={busyKey === svcKey}
                      onClick={() => {
                        setBusyKey(svcKey);
                        void berthApi.stopService(svc.project_id, svc.name).finally(() => setBusyKey(null));
                      }}
                    />
                  </div>
                );
              }
              const { proc } = row;
              const primaryPort = proc.ports[0];
              const labelText = proc.project_name ? `${proc.short_label} · ${proc.project_name}` : proc.short_label;
              return (
                <div key={row.key} className="tray-svc-row">
                  <div className="tray-svc-main">
                    <span className="status-dot" data-tone={primaryPort ? "warn" : "info"} aria-hidden="true" />
                    <span className="tray-svc-name" title={proc.cmdline || labelText}>
                      {labelText}
                    </span>
                  </div>
                  {primaryPort ? (
                    <CopyPill
                      label={`:${primaryPort}`}
                      value={`http://localhost:${primaryPort}`}
                      tone="neutral"
                      onActivate={isWebLikelyPort(primaryPort) ? () => void berthApi.openLocalURL(primaryPort) : undefined}
                    />
                  ) : null}
                  <IconButton
                    icon="terminal"
                    label={t("settings.tray.goGate")}
                    onClick={() => jump("machine:gate")}
                  />
                </div>
              );
            })}
          </>
        ) : topLoads.length > 0 ? (
          <>
            <div className="tray-section-head">
              <span className="tray-section-title">{t("settings.tray.topLoads")}</span>
              <ActionButton size="sm" variant="ghost" onClick={() => jump("machine:processes")}>
                {t("settings.tray.processes")}
              </ActionButton>
            </div>
            {topLoads.map((proc) => (
              <button
                key={proc.pid}
                type="button"
                className="tray-load-row ctrl-focus"
                onClick={() => jump("machine:processes")}
              >
                <span className="tray-svc-name" style={{ flex: 1 }}>
                  {proc.name}
                  {proc.project_name ? ` · ${proc.project_name}` : ""}
                </span>
                <span className="tray-svc-meta tabular-nums">{proc.cpu_pct.toFixed(1)}%</span>
                <span className="tray-svc-meta tabular-nums">{Math.round(proc.mem_mb)} MB</span>
              </button>
            ))}
          </>
        ) : !monitor && !dev ? (
          readError ? null : <SkeletonRows rows={2} />
        ) : (
          <div className="tray-quiet-row">
            <span>{t("settings.tray.quiet")}</span>
            <ActionButton size="sm" variant="ghost" onClick={() => jump("projects")}>
              {t("settings.tray.projects")}
            </ActionButton>
          </div>
        )}
      </section>
    </div>
  );
}
