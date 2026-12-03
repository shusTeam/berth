import type { SSHHostProbe, SSHHostView } from "../api/types";
import { t } from "../i18n";

export function splitInlineCode(text: string): Array<{ code: boolean; text: string }> {
  const parts = text.split(/(`[^`]+`)/g);
  return parts
    .filter((p) => p.length > 0)
    .map((p) =>
      p.startsWith("`") && p.endsWith("`") && p.length >= 2
        ? { code: true, text: p.slice(1, -1) }
        : { code: false, text: p },
    );
}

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
  return probe.connected ? t("ssh.fmt.channelOnline") : t("ssh.fmt.sampled");
}

/** Format remote `uptime -p` output into concise localized duration without leaking raw English strings. */
export function formatChineseUptime(raw?: string): string {
  if (!raw) return "";
  const cleaned = raw.trim().replace(/^up\s+/i, "").trim();
  if (!cleaned) return "";
  if (/[\u4e00-\u9fa5]/.test(cleaned)) return cleaned; /* i18n-ignore */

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
  if (totalDays > 0) parts.push(t("ssh.fmt.uptimeDays", { count: totalDays }));
  if (hours > 0) parts.push(t("ssh.fmt.uptimeHours", { count: hours }));
  if (totalDays === 0 && minutes > 0) parts.push(t("ssh.fmt.uptimeMins", { count: minutes }));
  if (parts.length === 0) return t("ssh.fmt.justStarted");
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
      badgeLabel: t("ssh.sec.pendingBadge", { port: pendingPort }),
      headline: t("ssh.sec.pendingHeadline", { port: pendingPort }),
      detail: t("ssh.sec.pendingDetail", { oldPort: host.port, newPort: pendingPort }),
    };
  }
  const hint = probe?.security_hint ?? "";
  if (host.auth_mode === "password" || hint === "password_mode") {
    return {
      needsHardening: true,
      pendingPort: 0,
      badgeLabel: t("ssh.sec.passwordBadge"),
      headline: t("ssh.sec.passwordHeadline"),
      detail: t("ssh.sec.passwordDetail"),
    };
  }
  if (hint === "password_auth_open" || probe?.sshd_password_auth === "yes") {
    return {
      needsHardening: true,
      pendingPort: 0,
      badgeLabel: t("ssh.sec.pwdOpenBadge"),
      headline: t("ssh.sec.pwdOpenHeadline"),
      detail: t("ssh.sec.pwdOpenDetail"),
    };
  }
  if (host.port === 22 || hint === "default_port_22") {
    return {
      needsHardening: true,
      pendingPort: 0,
      badgeLabel: t("ssh.sec.port22Badge"),
      headline: t("ssh.sec.port22Headline"),
      detail: t("ssh.sec.port22Detail"),
    };
  }
  return {
    needsHardening: false,
    pendingPort: 0,
    badgeLabel: t("ssh.sec.hardenedBadge", { port: host.port }),
    headline: t("ssh.sec.hardenedHeadline", { port: host.port }),
    detail: t("ssh.sec.hardenedDetail"),
  };
}
