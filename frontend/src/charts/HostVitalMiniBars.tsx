import type { SSHHostEntry, SSHHostProbe, SSHTestResult } from "../api/types";
import { t, useI18n } from "../i18n";
import { StatusBadge, type BadgeTone } from "../ui/primitives";
import { useTooltip } from "../ui/useTooltip";

export interface HostVitalMiniBarsProps {
  cpu: number;
  mem: number;
  disk: number;
  variant?: "inline" | "tile";
}

export interface HostLiveStateSummary {
  tone: BadgeTone;
  label: string;
  state: "online" | "probing" | "warn" | "danger" | "idle";
  detail: string;
  latencyMs?: number;
}

function vitalTone(pct: number): "ok" | "warn" | "danger" {
  if (pct >= 95) return "danger";
  if (pct >= 85) return "warn";
  return "ok";
}

/**
 * 统一计算远程主机的实时显式状态（在线延迟 / 探测中 / 离线 / 认证失败 / 待信指纹 / 资源告警 / 未探测），
 * 供列表行、宫格仪器卡与监控墙复用同一套口径。
 */
export function describeHostLiveState(
  _host: SSHHostEntry,
  probe?: SSHHostProbe,
  testRes?: SSHTestResult,
  probing?: boolean,
): HostLiveStateSummary {
  if (probing) {
    return {
      tone: "starting",
      label: t("common.host.live.probing"),
      state: "probing",
      detail: t("common.host.live.probingDetail"),
    };
  }

  const latencyMs = testRes?.latency_ms || probe?.latency_ms || undefined;

  if (testRes && !testRes.reachable) {
    if (testRes.failure === "host_key_unknown") {
      return {
        tone: "warn",
        label: t("common.host.live.trustHostKey"),
        state: "warn",
        detail: testRes.detail || t("common.host.live.trustHostKeyDetailTest"),
      };
    }
    if (testRes.failure === "host_key_changed" || testRes.failure === "host_key_revoked") {
      return {
        tone: "danger",
        label: t("common.host.live.keyChanged"),
        state: "danger",
        detail: testRes.detail || t("common.host.live.keyChangedDetailTest"),
      };
    }
    if (testRes.failure === "auth") {
      return {
        tone: "danger",
        label: t("common.host.live.authFailed"),
        state: "danger",
        detail: testRes.detail || t("common.host.live.authFailedDetailTest"),
      };
    }
    if (testRes.failure === "config") {
      return {
        tone: "warn",
        label: t("common.host.live.badConfig"),
        state: "warn",
        detail: testRes.detail || t("common.host.live.badConfigDetail"),
      };
    }
    return {
      tone: "danger",
      label: t("common.host.live.offline"),
      state: "danger",
      detail: testRes.detail || t("common.host.live.offlineDetailTest"),
    };
  }

  if (probe) {
    if (!probe.reachable) {
      if (probe.failure === "host_key_unknown") {
        return {
          tone: "warn",
          label: t("common.host.live.trustHostKey"),
          state: "warn",
          detail: probe.alert || t("common.host.live.trustHostKeyDetailProbe"),
        };
      }
      if (probe.failure === "host_key_changed" || probe.failure === "host_key_revoked") {
        return {
          tone: "danger",
          label: t("common.host.live.keyChanged"),
          state: "danger",
          detail: probe.alert || t("common.host.live.keyChangedDetailProbe"),
        };
      }
      if (probe.failure === "auth") {
        return {
          tone: "danger",
          label: t("common.host.live.authFailed"),
          state: "danger",
          detail: probe.alert || t("common.host.live.authFailedDetailProbe"),
        };
      }
      return {
        tone: "danger",
        label: t("common.host.live.offline"),
        state: "danger",
        detail: probe.alert || t("common.host.live.offlineDetailProbe"),
      };
    }

    const cpuPct = Math.round(probe.cpu_pct_float ?? probe.cpu_pct ?? 0);
    const memPct = Math.round(probe.mem_pct_float ?? probe.mem_pct ?? 0);
    const diskPct = Math.round(probe.disk_pct_float ?? probe.disk_pct ?? 0);

    if (diskPct >= 95) {
      return {
        tone: "danger",
        label: t("common.host.live.diskPct", { pct: diskPct }),
        state: "danger",
        detail: t("common.host.live.diskCritDetail", { pct: diskPct }),
        latencyMs,
      };
    }
    if (cpuPct >= 90 || memPct >= 90) {
      return {
        tone: "warn",
        label: cpuPct >= 90 ? `CPU ${cpuPct}%` : t("common.host.live.memPct", { pct: memPct }),
        state: "warn",
        detail: latencyMs
          ? t("common.host.live.highLoadDetailLatency", { ms: latencyMs })
          : t("common.host.live.highLoadDetail"),
        latencyMs,
      };
    }
    if (probe.alert) {
      return {
        tone: "warn",
        label: latencyMs ? t("common.host.live.alertLatency", { ms: latencyMs }) : t("common.host.live.alert"),
        state: "warn",
        detail: probe.alert,
        latencyMs,
      };
    }
    if (diskPct >= 85) {
      return {
        tone: "warn",
        label: latencyMs ? t("common.host.live.onlineLatency", { ms: latencyMs }) : t("common.host.live.online"),
        state: "warn",
        detail: t("common.host.live.diskHighDetail", { pct: diskPct }),
        latencyMs,
      };
    }
    return {
      tone: "ok",
      label: latencyMs ? t("common.host.live.onlineLatency", { ms: latencyMs }) : t("common.host.live.online"),
      state: "online",
      detail: probe.uptime
        ? latencyMs
          ? t("common.host.live.onlineUptimeLatency", { uptime: probe.uptime, ms: latencyMs })
          : t("common.host.live.onlineUptime", { uptime: probe.uptime })
        : t("common.host.live.onlineHealthy"),
      latencyMs,
    };
  }

  if (testRes?.reachable) {
    return {
      tone: "ok",
      label: latencyMs ? t("common.host.live.onlineLatency", { ms: latencyMs }) : t("common.host.live.online"),
      state: "online",
      detail: t("common.host.live.handshakeOk"),
      latencyMs,
    };
  }

  return {
    tone: "neutral",
    label: t("common.host.live.unprobed"),
    state: "idle",
    detail: t("common.host.live.unprobedDetail"),
  };
}

export function HostStatusPill({
  host,
  probe,
  testRes,
  probing,
}: {
  host: SSHHostEntry;
  probe?: SSHHostProbe;
  testRes?: SSHTestResult;
  probing?: boolean;
}) {
  useI18n();
  const live = describeHostLiveState(host, probe, testRes, probing);
  const tip = useTooltip<HTMLSpanElement>(live.detail);
  return (
    <span ref={tip.ref} className="host-status-pill tabular-nums" {...tip.bind}>
      <StatusBadge tone={live.tone} label={live.label} />
      {tip.node}
    </span>
  );
}

/**
 * 远程主机实时三项读数条（CPU / 内存 / 磁盘）：
 * 同时直出百分比数字与 3px 语义进度条，无需悬停即可一眼判读负载。
 */
export function HostVitalMiniBars({ cpu, mem, disk, variant = "inline" }: HostVitalMiniBarsProps) {
  const { t } = useI18n();
  const clamp = (v: number) => Math.max(0, Math.min(100, Math.round(Number.isFinite(v) ? v : 0)));
  const c = clamp(cpu);
  const m = clamp(mem);
  const d = clamp(disk);
  const label = t("common.host.vitals.aria", { cpu: c, mem: m, disk: d });
  const tip = useTooltip<HTMLSpanElement>(label);

  const items = [
    { key: "cpu", short: "CPU", pct: c, tone: vitalTone(c) },
    { key: "mem", short: t("common.host.vitals.memShort"), pct: m, tone: vitalTone(m) },
    { key: "dsk", short: t("common.host.vitals.diskShort"), pct: d, tone: vitalTone(d) },
  ];

  return (
    <span
      ref={tip.ref}
      className={variant === "tile" ? "host-vitals-tile tabular-nums" : "host-vitals-inline tabular-nums"}
      aria-label={label}
      {...tip.bind}
    >
      {items.map((it) => (
        <span key={it.key} className="host-vital-cell">
          <span className="host-vital-top">
            <span className="host-vital-key">{it.short}</span>
            <span className="host-vital-val" data-tone={it.tone}>
              {it.pct}%
            </span>
          </span>
          <span className="host-vital-track" aria-hidden="true">
            <span
              className="host-vital-fill"
              data-tone={it.tone}
              style={{ width: `${it.pct > 0 ? Math.max(8, it.pct) : 0}%` }}
            />
          </span>
        </span>
      ))}
      {tip.node}
    </span>
  );
}
