import type { SSHHostProbe, SSHHostView } from "../api/types";

export function formatRemoteBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "—";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
}

export function formatNetRate(bps?: number): string {
  if (bps === undefined || !Number.isFinite(bps) || bps <= 0) return "0 B/s";
  if (bps < 1024) return `${Math.round(bps)} B/s`;
  if (bps < 1024 * 1024) return `${(bps / 1024).toFixed(1)} KB/s`;
  return `${(bps / (1024 * 1024)).toFixed(2)} MB/s`;
}

export function formatMemSummary(probe?: SSHHostProbe): string {
  if (!probe) return "—";
  if (probe.mem_used_mb && probe.mem_total_mb && probe.mem_total_mb > 0) {
    const usedG = (probe.mem_used_mb / 1024).toFixed(1);
    const totalG = (probe.mem_total_mb / 1024).toFixed(1);
    return `${usedG} / ${totalG} GiB`;
  }
  return probe.connected ? "常驻通道在线" : "已采样";
}

/** 将远端 `uptime -p` 英文输出（如 `up 3 weeks, 1 hour, 2 minutes`）格式化为简洁中文，不泄漏英文原串。 */
export function formatChineseUptime(raw?: string): string {
  if (!raw) return "";
  const cleaned = raw.trim().replace(/^up\s+/i, "").trim();
  if (!cleaned) return "";
  if (/[\u4e00-\u9fa5]/.test(cleaned)) return cleaned;

  let totalDays = 0;
  let hours = 0;
  let minutes = 0;
  let matched = false;

  const re = /(\d+)\s*(year|week|day|hour|minute|min|hr|wk|yr)s?/gi;
  for (const m of cleaned.matchAll(re)) {
    matched = true;
    const val = Number.parseInt(m[1], 10) || 0;
    const unit = m[2].toLowerCase();
    if (unit.startsWith("y")) totalDays += val * 365;
    else if (unit.startsWith("w")) totalDays += val * 7;
    else if (unit.startsWith("d")) totalDays += val;
    else if (unit.startsWith("h")) hours += val;
    else if (unit.startsWith("m")) minutes += val;
  }

  if (!matched) return cleaned;
  const parts: string[] = [];
  if (totalDays > 0) parts.push(`${totalDays} 天`);
  if (hours > 0) parts.push(`${hours} 小时`);
  if (totalDays === 0 && minutes > 0) parts.push(`${minutes} 分钟`);
  if (parts.length === 0) return "刚启动";
  return parts.slice(0, 2).join(" ");
}

export function parentPosixPath(p: string): string {
  const clean = p.replace(/\/+$/, "");
  if (!clean || clean === "/" || clean === "." || clean === "~") return "/";
  const idx = clean.lastIndexOf("/");
  if (idx <= 0) return "/";
  return clean.slice(0, idx);
}

export function buildSSHCommand(h: SSHHostView): string {
  const parts = ["ssh"];
  if (h.proxy_jump?.trim()) parts.push("-J", h.proxy_jump.trim());
  if (h.port && h.port !== 22) parts.push("-p", String(h.port));
  if (h.auth_mode === "key" && h.key_path) parts.push("-i", h.key_path);
  parts.push(`${h.user || "root"}@${h.host}`);
  return parts.join(" ");
}

export interface HostSecurityStatus {
  needsHardening: boolean;
  pendingPort: number;
  badgeLabel: string;
  headline: string;
  detail: string;
}

export function describeHostSecurity(host: SSHHostView, probe?: SSHHostProbe): HostSecurityStatus {
  const pendingPort = probe?.pending_harden_port ?? 0;
  if (pendingPort > 0) {
    return {
      needsHardening: true,
      pendingPort,
      badgeLabel: `待放行 :${pendingPort}`,
      headline: `正在等待云安全组放行新端口 TCP ${pendingPort}`,
      detail: `服务器内部已同时监听原端口 ${host.port} 与新端口 ${pendingPort}，放行安全组后即可一键收口切换。`,
    };
  }
  const hint = probe?.security_hint ?? "";
  if (host.auth_mode === "password" || hint === "password_mode") {
    return {
      needsHardening: true,
      pendingPort: 0,
      badgeLabel: "密码登录",
      headline: "当前使用密码登录，建议一键切换为 Ed25519 密钥并关闭密码认证",
      detail: "Berth 会先生成托管密钥并新建独立连接验证免密登录成功，再关闭 sshd 密码认证，避免误锁死。",
    };
  }
  if (hint === "password_auth_open" || probe?.sshd_password_auth === "yes") {
    return {
      needsHardening: true,
      pendingPort: 0,
      badgeLabel: "允许密码暴破",
      headline: "本机已使用密钥，但远端 sshd 仍允许密码登录",
      detail: "关闭密码认证无需改动腾讯云/阿里云安全组，可立即拦截公网字典暴力破解（自动覆盖 50-cloud-init.conf）。",
    };
  }
  if (host.port === 22 || hint === "default_port_22") {
    return {
      needsHardening: true,
      pendingPort: 0,
      badgeLabel: "默认 22 端口",
      headline: "已启用密钥认证，仍监听默认 22 端口（可选迁移高位端口）",
      detail: "如需减少公网扫描噪音，可启用双端口过渡监听，待安全组放行且本机实连通过后再关闭 22 端口。",
    };
  }
  return {
    needsHardening: false,
    pendingPort: 0,
    badgeLabel: `密钥 · :${host.port}`,
    headline: `已完成 SSH 安全加固（密钥登录 · 端口 ${host.port}）`,
    detail: "密码认证已关闭且运行在非默认高位端口。",
  };
}
