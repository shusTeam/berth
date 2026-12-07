import type { SSHHostEntry, SSHHostProbe, SSHTestResult } from "../../../api/types";
import { t, useI18n } from "../../../i18n";
import { StatusBadge, type BadgeTone } from "../../../ui/readouts";
import { useTooltip } from "../../../ui/overlays";

export interface HostLiveStateSummary {
  tone: BadgeTone;
  label: string;
  state: "online" | "probing" | "warn" | "danger" | "idle";
  detail: string;
  latencyMs?: number;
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
  const { locale } = useI18n();
  void locale;
  const live = describeHostLiveState(host, probe, testRes, probing);
  const tip = useTooltip<HTMLSpanElement>(live.detail);
  return (
    <span ref={tip.ref} className="hs-status-pill tabular-nums" {...tip.bind}>
      <StatusBadge tone={live.tone} label={live.label} />
      {tip.node}
    </span>
  );
}
