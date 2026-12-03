import { useState } from "react";
import type { DiskMountUsage, SSHHostProbe } from "../api/types";
import { t, useI18n } from "../i18n";
import { Select } from "../ui/controls";
import { StatusBadge } from "../ui/primitives";

export interface HostStatusRingsProps {
  probe: SSHHostProbe;
  hostName: string;
}

function splitPercent(rawPct: number): { intPart: string; fracPart: string } {
  const clamped = Math.max(0, Math.min(100, Number.isFinite(rawPct) ? rawPct : 0));
  const fixed = clamped.toFixed(1);
  const [i, f] = fixed.split(".");
  return { intPart: i || "0", fracPart: f && f !== "0" ? `.${f}%` : "%" };
}

function ringStrokeColor(pct: number): string {
  if (pct >= 95) return "var(--color-danger)";
  if (pct >= 85) return "var(--color-warn)";
  return "var(--color-ok)";
}

function describeLoadFluency(loadRatioPct: number): { label: string; tone: "ok" | "warn" | "danger" } {
  if (loadRatioPct >= 95) return { label: t("common.host.load.busy"), tone: "danger" };
  if (loadRatioPct >= 85) return { label: t("common.host.load.high"), tone: "warn" };
  return { label: t("common.host.load.smooth"), tone: "ok" };
}

function formatMBorGB(mb?: number): string {
  if (mb === undefined || mb <= 0) return t("common.unknown");
  if (mb >= 1024) return `${(mb / 1024).toFixed(1)} GB`;
  return `${Math.round(mb)} MB`;
}

/**
 * 1Panel 风格四圆环主机态势仪表盘（负载 · CPU · 内存 · 磁盘）：
 * 纯响应式 SVG 圆环，支持多挂载点切换，无后台逐帧重绘定时器。
 */
export function HostStatusRings({ probe, hostName }: HostStatusRingsProps) {
  const { t } = useI18n();
  const disks: DiskMountUsage[] = probe.disks ?? [];
  const [selectedMount, setSelectedMount] = useState<string>("/");

  const cores = Math.max(1, probe.cpu_cores || 1);
  const load1 = probe.load1 ?? (probe.load_avg ? Number.parseFloat(probe.load_avg.split(/\s+/)[0] || "0") : 0);
  const loadPct = Math.max(0, Math.min(100, (load1 / cores) * 100));
  const loadFluency = describeLoadFluency(loadPct);

  const cpuVal = probe.cpu_pct_float ?? probe.cpu_pct ?? 0;
  const memVal = probe.mem_pct_float ?? probe.mem_pct ?? 0;

  const activeDisk =
    disks.find((d) => d.mount === selectedMount) ??
    disks.find((d) => d.mount === "/") ??
    disks[0];

  const diskPct = activeDisk
    ? (activeDisk.pct_float ?? activeDisk.pct ?? activeDisk.used_pct ?? probe.disk_pct)
    : (probe.disk_pct_float ?? probe.disk_pct ?? 0);

  const diskUsedGB = activeDisk?.used_gb ?? probe.disk_used_gb;
  const diskTotalGB = activeDisk?.total_gb ?? probe.disk_total_gb;

  const r = 39;
  const circumference = 2 * Math.PI * r;

  const cards = [
    {
      key: "load",
      title: t("common.host.ring.load"),
      pct: loadPct,
      badge: <StatusBadge tone={loadFluency.tone} label={loadFluency.label} />,
      sub1: `1/5/15m: ${(probe.load1 ?? load1).toFixed(2)} / ${(probe.load5 ?? 0).toFixed(2)} / ${(probe.load15 ?? 0).toFixed(2)}`,
      sub2: t("common.host.ring.loadCores", { cores }),
    },
    {
      key: "cpu",
      title: t("common.host.ring.cpu"),
      pct: cpuVal,
      badge: null,
      sub1: probe.cpu_model || t("common.host.ring.cpuModelFallback", { cores }),
      sub2: probe.arch ? t("common.host.ring.cpuSubWithArch", { cores, arch: probe.arch }) : t("common.host.ring.cpuSub", { cores }),
    },
    {
      key: "mem",
      title: t("common.host.ring.mem"),
      pct: memVal,
      badge: null,
      sub1:
        probe.mem_used_mb !== undefined && probe.mem_total_mb
          ? `${formatMBorGB(probe.mem_used_mb)} / ${formatMBorGB(probe.mem_total_mb)}`
          : t("common.host.ring.memSampled"),
      sub2:
        probe.swap_total_mb && probe.swap_total_mb > 0
          ? `Swap ${formatMBorGB(probe.swap_used_mb ?? 0)} / ${formatMBorGB(probe.swap_total_mb)}`
          : t("common.host.ring.swapDisabled"),
    },
    {
      key: "disk",
      title: activeDisk ? t("common.host.ring.diskMount", { mount: activeDisk.mount }) : t("common.host.ring.rootPartition"),
      pct: diskPct,
      badge:
        disks.length > 1 ? (
          <Select
            label={t("common.host.ring.mountSelectAria", { host: hostName })}
            value={activeDisk?.mount ?? "/"}
            onChange={setSelectedMount}
            options={disks.map((d) => ({ value: d.mount, label: d.mount }))}
          />
        ) : null,
      sub1:
        diskUsedGB !== undefined && diskTotalGB
          ? `${diskUsedGB.toFixed(1)} GB / ${diskTotalGB.toFixed(1)} GB`
          : t("common.host.ring.diskUsedPct", { pct: Math.round(diskPct) }),
      sub2: diskPct >= 90 ? t("common.host.ring.diskAlert") : t("common.host.ring.diskHealthy"),
    },
  ];

  return (
    <section className="ssh-status-rings-grid" aria-label={t("common.host.ring.gridAria", { host: hostName })}>
      {cards.map((item) => {
        const { intPart, fracPart } = splitPercent(item.pct);
        const dashOffset = circumference * (1 - Math.max(0, Math.min(100, item.pct)) / 100);
        const stroke = ringStrokeColor(item.pct);
        return (
          <article key={item.key} className="ssh-ring-card">
            <div className="ssh-ring-figure" aria-label={`${item.title} ${intPart}${fracPart}`}>
              <svg className="ssh-ring-svg" viewBox="0 0 95 95" aria-hidden="true">
                <circle
                  cx="47.5"
                  cy="47.5"
                  r={r}
                  fill="none"
                  stroke="var(--mat-sunken)"
                  strokeWidth="7"
                />
                <circle
                  cx="47.5"
                  cy="47.5"
                  r={r}
                  fill="none"
                  stroke={stroke}
                  strokeWidth="7"
                  strokeLinecap="round"
                  strokeDasharray={circumference.toFixed(2)}
                  strokeDashoffset={dashOffset.toFixed(2)}
                  style={{ transition: "stroke-dashoffset var(--motion-normal) var(--ease-standard)" }}
                />
              </svg>
              <div className="ssh-ring-center tabular-nums">
                <span className="ssh-ring-int">{intPart}</span>
                <span className="ssh-ring-frac">{fracPart}</span>
              </div>
            </div>
            <div className="ssh-ring-meta">
              <div className="ssh-ring-title">
                <span>{item.title}</span>
                {item.badge}
              </div>
              <div className="ssh-ring-sub tabular-nums" title={item.sub1}>
                {item.sub1}
              </div>
              <div className="ssh-ring-sub tabular-nums" title={item.sub2}>
                {item.sub2}
              </div>
            </div>
          </article>
        );
      })}
    </section>
  );
}
