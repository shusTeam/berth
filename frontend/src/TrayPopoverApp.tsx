import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { berthApi, classifyError, normalizeTray, onDesktopEvent, type StructuredUIError } from "./api/client";
import type { ManagedServiceView, MonitorLevel, MonitorView, TrayPopoverSnapshot, UnregisteredService } from "./api/types";
import { buildMonitorReadoutCards } from "./api/viewModels";
import { ActionButton, IconButton, Pressable } from "./ui/buttons";
import { FeedbackBanner, SkeletonRows } from "./ui/overlays";
import { CopyPill, Readout, SegMeter, StatusLeds } from "./ui/readouts";
import { useRenderMode } from "./ui/tokens";
import { useI18n } from "./i18n";

const DB_PORTS = new Set([3306, 5432, 5439, 6379, 6389, 27017, 9092, 4222]);
const isWebLikelyPort = (port: number) => port > 0 && !DB_PORTS.has(port);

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
    // 缓存失败不影响托盘。
  }
}

const LED_TONES: Record<string, "ok" | "warn" | "danger" | "off"> = {
  ok: "ok",
  warn: "warn",
  danger: "danger",
  unknown: "off",
};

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
  useRenderMode();
  const { t } = useI18n();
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

  const loadTray = useCallback(() => {
    void Promise.allSettled([berthApi.getMonitor(5).then(applyMonitor), berthApi.getTrayPopover().then(applyDev)]).then((results) => {
      const failed = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
      if (failed.length === results.length) setReadError(classifyError(failed[0].reason as Error));
    });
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
    const observer = new ResizeObserver(scheduleSyncHeight);
    observer.observe(el);
    return () => observer.disconnect();
  }, [scheduleSyncHeight]);

  const jump = (target: string) => void berthApi.showMainWindowTarget(target);
  const level: MonitorLevel = monitor?.overall ?? "unknown";
  const levelTitle =
    level === "ok"
      ? t("settings.tray.level.ok")
      : level === "warn"
        ? t("settings.tray.level.warn")
        : level === "danger"
          ? t("settings.tray.level.danger")
          : level === "unknown"
            ? t("settings.tray.level.unknown")
            : t("settings.tray.level.fallback");
  const cards = useMemo(() => buildMonitorReadoutCards(monitor), [monitor, t]);
  const visibleCards = useMemo(
    () => cards.filter((c) => c.key !== "battery" || monitor?.battery_pct != null),
    [cards, monitor?.battery_pct],
  );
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
      return portDiff !== 0 ? portDiff : b.cpu_percent - a.cpu_percent;
    });
    for (const proc of sortedUnreg) {
      if (out.length >= 5) break;
      out.push({ kind: "unregistered", key: `unreg:${proc.identity.pid}:${proc.identity.create_time}`, proc });
    }
    return out;
  }, [dev]);

  const topLoads = useMemo(() => (monitor?.top ?? []).slice(0, 2), [monitor?.top]);
  const overviewHint = useMemo(() => {
    if (dev?.health_issues && dev.health_issues.length > 0) return dev.health_issues[0].message;
    if ((monitor?.port_conflicts ?? 0) > 0) return t("settings.tray.portConflicts", { count: monitor?.port_conflicts ?? 0 });
    if ((monitor?.failed_services ?? 0) > 0) return t("settings.tray.failedServices", { count: monitor?.failed_services ?? 0 });
    if (dev?.secondary_line) return dev.secondary_line;
    if (monitor) return t("settings.tray.cpuMemSummary", { cpu: Math.round(monitor.cpu_pct), mem: Math.round(monitor.mem_pct) });
    return "";
  }, [dev, monitor, t]);

  useLayoutEffect(() => {
    syncHeight();
  }, [syncHeight, monitor, dev, readError, focusMetric, mergedDevRows.length, topLoads.length, activeTasks, pendingApprovals, wildCount]);

  return (
    <div ref={shellRef} className="mc-tray-shell">
      <header className="mc-tray-header">
        <div className="mc-tray-title">
          <StatusLeds leds={[{ tone: LED_TONES[level] ?? "off", label: levelTitle }]} />
          <strong className="mc-tray-state">{levelTitle}</strong>
          {overviewHint ? <span className="mc-tray-hint tabular-nums" title={overviewHint}>{overviewHint}</span> : null}
        </div>
        <div className="mc-tray-actions">
          <ActionButton size="sm" variant="ghost" onClick={() => jump("settings:statusbar")}>{t("settings.tray.monitorSettings")}</ActionButton>
          <ActionButton size="sm" icon="external" onClick={() => jump("overview")}>{t("settings.tray.openBerth")}</ActionButton>
        </div>
      </header>

      <FeedbackBanner
        error={readError ? { ...readError, message: t("settings.tray.readError", { message: readError.message }) } : null}
        dismissLabel={t("common.retry")}
        onDismiss={loadTray}
      />

      <section className="mc-tray-readouts" aria-label={t("common.v2.tray.gridAriaCount", { count: visibleCards.length })}>
        {visibleCards.map((card) => (
          <Pressable
            key={card.key}
            className="mc-tray-readout-row"
            data-highlighted={focusMetric === card.key ? "true" : undefined}
            title={t("settings.tray.metricTitle", { label: card.label, value: card.value })}
            onClick={() => jump(metricJumpTarget(card.key))}
          >
            <span className="mc-tray-readout-label">{card.label}</span>
            <Readout value={card.value} meter={card.ratio == null ? null : card.ratio * 100} tone={card.level === "danger" ? "danger" : card.level === "warn" ? "warn" : "auto"} />
          </Pressable>
        ))}
      </section>

      {activeTasks > 0 || pendingApprovals > 0 || wildCount > 0 ? (
        <section className="mc-tray-section" aria-label={t("settings.tray.tasksSection")}>
          <h2 className="mc-tray-section-title">{t("settings.tray.tasksSection")}</h2>
          {activeTasks > 0 ? (
            <div className="mc-tray-line">
              <StatusLeds size="sm" leds={[{ tone: "warn", label: monitor?.active_task_title || t("settings.tray.bgTaskRunning") }]} />
              <span className="mc-tray-line-label">{monitor?.active_task_title || t("settings.tray.bgTaskRunning")}</span>
              <span className="mc-tray-line-value tabular-nums">{monitor?.active_task_pct ?? 0}%</span>
              <SegMeter value={monitor?.active_task_pct ?? null} />
              <ActionButton size="sm" variant="ghost" onClick={() => jump("activity")}>{t("settings.tray.view")}</ActionButton>
            </div>
          ) : null}
          {pendingApprovals > 0 ? (
            <div className="mc-tray-line">
              <StatusLeds size="sm" leds={[{ tone: "danger", label: t("settings.tray.pendingApprovals", { count: pendingApprovals }) }]} />
              <span className="mc-tray-line-label">{t("settings.tray.pendingApprovals", { count: pendingApprovals })}</span>
              <span className="mc-tray-line-spacer" />
              <ActionButton size="sm" variant="primary" onClick={() => jump("activity")}>{t("settings.tray.handle")}</ActionButton>
            </div>
          ) : null}
          {wildCount > 0 ? (
            <div className="mc-tray-line">
              <StatusLeds size="sm" leds={[{ tone: "warn", label: t("settings.tray.wildProcesses", { count: wildCount }) }]} />
              <span className="mc-tray-line-label">{t("settings.tray.wildProcesses", { count: wildCount })}</span>
              <span className="mc-tray-line-spacer" />
              <ActionButton size="sm" variant="ghost" onClick={() => jump("machine:gate")}>{t("runtime.tasks.attributeBtn")}</ActionButton>
            </div>
          ) : null}
        </section>
      ) : null}

      <section className="mc-tray-section" aria-label={t("settings.tray.activeSection")}>
        {mergedDevRows.length > 0 ? (
          <>
            <div className="mc-tray-section-head">
              <h2 className="mc-tray-section-title">{t("settings.tray.activeSection")}</h2>
              <ActionButton size="sm" variant="ghost" onClick={() => jump("projects")}>{t("runtime.overview.allProjectsBtn")}</ActionButton>
            </div>
            {mergedDevRows.map((row) => {
              if (row.kind === "managed") {
                const { svc } = row;
                const svcKey = `${svc.project_id}/${svc.name}`;
                return (
                  <div key={row.key} className="mc-tray-service-row">
                    <StatusLeds size="sm" leds={[{ tone: "ok", label: `${svc.project_name} · ${svc.name}` }]} />
                    <span className="mc-tray-service-name">{svc.project_name} · {svc.name}</span>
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
                <div key={row.key} className="mc-tray-service-row" title={proc.cmdline || labelText}>
                  <StatusLeds size="sm" leds={[{ tone: primaryPort ? "warn" : "off", label: labelText }]} />
                  <span className="mc-tray-service-name">{labelText}</span>
                  {primaryPort ? (
                    <CopyPill
                      label={`:${primaryPort}`}
                      value={`http://localhost:${primaryPort}`}
                      tone="neutral"
                      onActivate={isWebLikelyPort(primaryPort) ? () => void berthApi.openLocalURL(primaryPort) : undefined}
                    />
                  ) : null}
                  <IconButton icon="terminal" label={t("settings.tray.goGate")} onClick={() => jump("machine:gate")} />
                </div>
              );
            })}
          </>
        ) : topLoads.length > 0 ? (
          <>
            <div className="mc-tray-section-head">
              <h2 className="mc-tray-section-title">{t("settings.tray.topLoads")}</h2>
              <ActionButton size="sm" variant="ghost" onClick={() => jump("machine:resources")}>{t("runtime.common.process")}</ActionButton>
            </div>
            {topLoads.map((proc) => (
              <Pressable
                key={proc.pid}
                className="mc-tray-load-row"
                onClick={() => jump("machine:resources")}
              >
                <span className="mc-tray-load-name">{proc.name}{proc.project_name ? ` · ${proc.project_name}` : ""}</span>
                <Readout value={proc.cpu_pct.toFixed(1)} unit="%" meter={proc.cpu_pct} />
                <span className="mc-tray-line-value tabular-nums">{Math.round(proc.mem_mb)} MB</span>
              </Pressable>
            ))}
          </>
        ) : !monitor && !dev ? (
          readError ? null : <SkeletonRows rows={2} />
        ) : (
          <div className="mc-tray-quiet-row">
            <span>{t("settings.tray.quiet")}</span>
            <ActionButton size="sm" variant="ghost" onClick={() => jump("projects")}>{t("settings.tray.projects")}</ActionButton>
          </div>
        )}
      </section>
    </div>
  );
}
