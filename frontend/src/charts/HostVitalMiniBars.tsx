import type { SSHHostEntry, SSHHostProbe, SSHTestResult } from "../api/types";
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
      label: "探测中",
      state: "probing",
      detail: "正在采样 SSH 连通性与系统负载",
    };
  }

  const latencyMs = testRes?.latency_ms || probe?.latency_ms || undefined;

  if (testRes && !testRes.reachable) {
    if (testRes.failure === "host_key_unknown") {
      return {
        tone: "warn",
        label: "待信指纹",
        state: "warn",
        detail: testRes.detail || "首次连接需确认远端主机公钥指纹",
      };
    }
    if (testRes.failure === "host_key_changed" || testRes.failure === "host_key_revoked") {
      return {
        tone: "danger",
        label: "指纹变更",
        state: "danger",
        detail: testRes.detail || "远端公钥与本机已知记录不一致",
      };
    }
    if (testRes.failure === "auth") {
      return {
        tone: "danger",
        label: "认证失败",
        state: "danger",
        detail: testRes.detail || "SSH 密钥或登录凭据被拒绝",
      };
    }
    if (testRes.failure === "config") {
      return {
        tone: "warn",
        label: "配置有误",
        state: "warn",
        detail: testRes.detail || "请检查主机地址或端口配置",
      };
    }
    return {
      tone: "danger",
      label: "离线",
      state: "danger",
      detail: testRes.detail || "SSH 端口不可达或握手超时",
    };
  }

  if (probe) {
    if (!probe.reachable) {
      if (probe.failure === "host_key_unknown") {
        return {
          tone: "warn",
          label: "待信指纹",
          state: "warn",
          detail: probe.alert || "需核验远端主机指纹",
        };
      }
      if (probe.failure === "host_key_changed" || probe.failure === "host_key_revoked") {
        return {
          tone: "danger",
          label: "指纹变更",
          state: "danger",
          detail: probe.alert || "远端主机指纹已变化",
        };
      }
      if (probe.failure === "auth") {
        return {
          tone: "danger",
          label: "认证失败",
          state: "danger",
          detail: probe.alert || "SSH 认证被拒绝",
        };
      }
      return {
        tone: "danger",
        label: "离线",
        state: "danger",
        detail: probe.alert || "主机离线或网络不可达",
      };
    }

    const cpuPct = Math.round(probe.cpu_pct_float ?? probe.cpu_pct ?? 0);
    const memPct = Math.round(probe.mem_pct_float ?? probe.mem_pct ?? 0);
    const diskPct = Math.round(probe.disk_pct_float ?? probe.disk_pct ?? 0);

    if (diskPct >= 95) {
      return {
        tone: "danger",
        label: `磁盘 ${diskPct}%`,
        state: "danger",
        detail: `在线 · 根分区已用 ${diskPct}%`,
        latencyMs,
      };
    }
    if (cpuPct >= 90 || memPct >= 90) {
      return {
        tone: "warn",
        label: cpuPct >= 90 ? `CPU ${cpuPct}%` : `内存 ${memPct}%`,
        state: "warn",
        detail: `在线 · 高负载运行${latencyMs ? ` (${latencyMs}ms)` : ""}`,
        latencyMs,
      };
    }
    if (probe.alert) {
      return {
        tone: "warn",
        label: latencyMs ? `告警 · ${latencyMs}ms` : "告警",
        state: "warn",
        detail: probe.alert,
        latencyMs,
      };
    }
    if (diskPct >= 85) {
      return {
        tone: "warn",
        label: latencyMs ? `在线 · ${latencyMs}ms` : "在线",
        state: "warn",
        detail: `磁盘占用偏高 (${diskPct}%)`,
        latencyMs,
      };
    }
    return {
      tone: "ok",
      label: latencyMs ? `在线 · ${latencyMs}ms` : "在线",
      state: "online",
      detail: probe.uptime
        ? `在线 · 运行 ${probe.uptime}${latencyMs ? ` · 探针耗时 ${latencyMs}ms` : ""}`
        : "SSH 在线且各项指标正常",
      latencyMs,
    };
  }

  if (testRes?.reachable) {
    return {
      tone: "ok",
      label: latencyMs ? `在线 · ${latencyMs}ms` : "在线",
      state: "online",
      detail: "SSH 握手验证通过",
      latencyMs,
    };
  }

  return {
    tone: "neutral",
    label: "未探测",
    state: "idle",
    detail: "尚未采样主机状态",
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
  const clamp = (v: number) => Math.max(0, Math.min(100, Math.round(Number.isFinite(v) ? v : 0)));
  const c = clamp(cpu);
  const m = clamp(mem);
  const d = clamp(disk);
  const label = `CPU ${c}% · 内存 ${m}% · 磁盘 ${d}%`;
  const tip = useTooltip<HTMLSpanElement>(label);

  const items = [
    { key: "cpu", short: "CPU", pct: c, tone: vitalTone(c) },
    { key: "mem", short: "内存", pct: m, tone: vitalTone(m) },
    { key: "dsk", short: "磁盘", pct: d, tone: vitalTone(d) },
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
