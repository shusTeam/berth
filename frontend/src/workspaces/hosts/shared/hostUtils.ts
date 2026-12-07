import type { RemoteRecipeSpec, SSHConfigCandidate, SSHHostEntry, SSHHostProbe, SSHHostView, SSHTestResult } from "../../../api/types";
import type { StatusLedItem } from "../../../ui/readouts";
import type { TagTone } from "../../../ui/readouts";
import { t } from "../../../i18n";

export type HostInnerTab =
  | "overview"
  | "docker"
  | "sites"
  | "services"
  | "processes"
  | "firewall"
  | "cron"
  | "recipes";

export type HostEnvFilter = "all" | "prod" | "staging" | "dev" | "alert";

export interface ParsedSSHCommand {
  host: string;
  port: number;
  user?: string;
  key_path?: string;
  proxy_jump?: string;
  auth_mode?: "key" | "password" | "agent";
  name: string;
}

export const EMPTY_HOST: SSHHostEntry = {
  id: "",
  name: "",
  group: "",
  starred: false,
  host: "",
  port: 22,
  user: "root",
  auth_mode: "key",
  key_path: "",
  proxy_jump: "",
  project_id: "",
  panel_url: "",
  provider: "",
  expires_at: "",
  billing_cycle: "",
  renew_url: "",
  env_tag: "dev",
  require_confirm: false,
  note: "",
};

function billingCycleLabel(cycle: string): string {
  if (cycle === "monthly") return t("ssh.billing.monthly");
  if (cycle === "quarterly") return t("ssh.billing.quarterly");
  if (cycle === "yearly") return t("ssh.billing.yearly");
  if (cycle === "3y") return t("ssh.billing.3y");
  if (cycle === "lifetime") return t("ssh.billing.lifetime");
  return cycle;
}

export function formatRemoteBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return t("common.unknown");
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
}

export function formatBps(bytesPerSecond?: number): string | null {
  if (bytesPerSecond === undefined || !Number.isFinite(bytesPerSecond)) return null;
  if (bytesPerSecond < 1024) return `${Math.round(bytesPerSecond)} B/s`;
  if (bytesPerSecond < 1024 ** 2) return `${(bytesPerSecond / 1024).toFixed(1)} KB/s`;
  return `${(bytesPerSecond / 1024 ** 2).toFixed(1)} MB/s`;
}

export function parentPosixPath(p: string): string {
  const clean = p.replace(/\/+$/, "");
  if (!clean || clean === "/" || clean === "." || clean === "~") return "/";
  const idx = clean.lastIndexOf("/");
  if (idx <= 0) return "/";
  return clean.slice(0, idx);
}

const SSH_ARG_FLAGS = new Set(["B", "b", "c", "D", "E", "e", "F", "I", "J", "L", "m", "O", "o", "Q", "R", "S", "W", "w"]);

function tokenizeSSHInput(raw: string): string[] {
  const tokens: string[] = [];
  let cur = "";
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (cur) {
        tokens.push(cur);
        cur = "";
      }
      continue;
    }
    cur += ch;
  }
  if (cur) tokens.push(cur);
  return tokens;
}

function parseValidPort(raw?: string): number | undefined {
  if (!raw || !/^\d+$/.test(raw)) return undefined;
  const num = Number.parseInt(raw, 10);
  return num >= 1 && num <= 65535 ? num : undefined;
}

export function deriveHostDisplayName(host: string): string {
  const isIP = /^(\d{1,3}\.){3}\d{1,3}$/.test(host) || host.includes(":");
  return isIP ? host : host.split(".")[0] || host;
}

/** 解析一行 ssh 连接命令或目标地址，提取 host / port / user / key_path / auth_mode / 默认 name。 */
export function parseSSHCommandInput(raw: string): ParsedSSHCommand | null {
  let trimmed = raw.trim();
  if (!trimmed) return null;
  if (
    (trimmed.startsWith("`") && trimmed.endsWith("`")) ||
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    trimmed = trimmed.slice(1, -1).trim();
  }
  if (!trimmed) return null;

  const tokens = tokenizeSSHInput(trimmed);
  if (tokens.length === 0) return null;
  if (/^ssh(\.exe)?$/i.test(tokens[0])) tokens.shift();
  if (tokens.length === 0) return null;

  let flagPort: number | undefined;
  let flagUser: string | undefined;
  let keyPath: string | undefined;
  let proxyJump: string | undefined;
  let targetToken = "";
  let stopFlags = false;

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (!stopFlags && tok === "--") {
      stopFlags = true;
      continue;
    }
    if (!stopFlags && tok.startsWith("-") && tok.length > 1) {
      if (tok === "-p" || tok === "--port") {
        flagPort = parseValidPort(tokens[i + 1]) ?? flagPort;
        i += 1;
        continue;
      }
      if (tok.startsWith("-p") && tok.length > 2) {
        flagPort = parseValidPort(tok.slice(2)) ?? flagPort;
        continue;
      }
      if (tok.startsWith("--port=")) {
        flagPort = parseValidPort(tok.slice(7)) ?? flagPort;
        continue;
      }
      if (tok === "-l") {
        if (tokens[i + 1]) flagUser = tokens[i + 1];
        i += 1;
        continue;
      }
      if (tok.startsWith("-l") && tok.length > 2) {
        flagUser = tok.slice(2);
        continue;
      }
      if (tok === "-i") {
        if (tokens[i + 1]) keyPath = tokens[i + 1];
        i += 1;
        continue;
      }
      if (tok.startsWith("-i") && tok.length > 2) {
        keyPath = tok.slice(2);
        continue;
      }
      if (tok === "-J") {
        if (tokens[i + 1]) proxyJump = tokens[i + 1];
        i += 1;
        continue;
      }
      if (tok.startsWith("-J") && tok.length > 2) {
        proxyJump = tok.slice(2);
        continue;
      }
      const shortOpt = tok[1];
      if (!tok.startsWith("--") && SSH_ARG_FLAGS.has(shortOpt)) {
        if (tok.length === 2) i += 1;
        continue;
      }
      continue;
    }
    if (!targetToken) targetToken = tok;
    else break;
  }

  if (!targetToken) return null;
  let target = targetToken.trim();
  if (/^ssh:\/\//i.test(target)) {
    target = target.replace(/^ssh:\/\//i, "");
    const slashIdx = target.indexOf("/");
    if (slashIdx >= 0) target = target.slice(0, slashIdx);
  }

  let parsedUser: string | undefined;
  const atIdx = target.lastIndexOf("@");
  if (atIdx > 0) {
    parsedUser = target.slice(0, atIdx).trim() || undefined;
    target = target.slice(atIdx + 1).trim();
  }

  let host = "";
  let targetPort: number | undefined;
  const ipv6Match = target.match(/^\[([^\]]+)\](?::(\d+))?$/);
  if (ipv6Match) {
    host = ipv6Match[1].trim();
    targetPort = parseValidPort(ipv6Match[2]);
  } else {
    const colonParts = target.split(":");
    if (colonParts.length === 2 && /^\d+$/.test(colonParts[1])) {
      host = colonParts[0].trim();
      targetPort = parseValidPort(colonParts[1]);
    } else {
      host = target.trim();
    }
  }

  if (!host || /\s/.test(host)) return null;
  const user = flagUser ?? parsedUser;
  const port = flagPort ?? targetPort ?? 22;
  return {
    host,
    port,
    ...(user ? { user } : {}),
    ...(keyPath ? { key_path: keyPath, auth_mode: "key" as const } : {}),
    ...(proxyJump ? { proxy_jump: proxyJump } : {}),
    name: deriveHostDisplayName(host),
  };
}

export function buildSSHCommand(h: SSHHostView): string {
  const parts = ["ssh"];
  if (h.proxy_jump?.trim()) parts.push("-J", h.proxy_jump.trim());
  if (h.port && h.port !== 22) parts.push("-p", String(h.port));
  if (h.auth_mode === "key" && h.key_path) parts.push("-i", h.key_path);
  parts.push(`${h.user || "root"}@${h.host}`);
  return parts.join(" ");
}

export function describeHostExpiry(h: SSHHostView): {
  label: string;
  shortLabel: string;
  tone: "danger" | "warn" | "neutral";
  urgent: boolean;
  tooltip: string;
  days: number;
} | null {
  if (h.days_until_expiry === undefined || h.days_until_expiry === null) return null;
  const days = h.days_until_expiry;
  const daySummary = days < 0 ? t("ssh.expiry.overdue", { days: Math.abs(days) }) : days === 0 ? t("ssh.expiry.today") : t("ssh.expiry.remaining", { days });
  const tooltip = [
    h.expires_at ? t("ssh.expiry.date", { date: h.expires_at }) : "",
    daySummary,
    h.provider ? t("ssh.expiry.provider", { provider: h.provider }) : "",
    h.billing_cycle ? billingCycleLabel(h.billing_cycle) : "",
  ]
    .filter(Boolean)
    .join(" · ");
  if (days < 0) return { label: t("ssh.expiry.expiredBadge", { days: Math.abs(days) }), shortLabel: t("ssh.v2.expiryShortExpired", { days: Math.abs(days) }), tone: "danger", urgent: true, tooltip, days };
  if (days === 0) return { label: t("ssh.expiry.today"), shortLabel: t("ssh.expiry.today"), tone: "danger", urgent: true, tooltip, days };
  if (days <= 3) return { label: t("ssh.expiry.urgentBadge", { days }), shortLabel: t("ssh.v2.expiryShortLeft", { days }), tone: "danger", urgent: true, tooltip, days };
  if (days <= 7) return { label: t("ssh.expiry.urgentBadge", { days }), shortLabel: t("ssh.v2.expiryShortLeft", { days }), tone: "warn", urgent: true, tooltip, days };
  return { label: t("ssh.expiry.futureBadge", { days }), shortLabel: t("ssh.v2.expiryShortDays", { days }), tone: "neutral", urgent: false, tooltip, days };
}

export function resolveRecipeParams(recipe: RemoteRecipeSpec, drafts: Record<string, string> | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, spec] of Object.entries(recipe.parameters ?? {})) {
    out[k] = drafts?.[k] ?? spec.default ?? spec.choices?.[0] ?? "";
  }
  return out;
}

export function failureLabel(failure?: string): string {
  if (failure === "host_key_changed") return t("ssh.failure.hostKeyChanged");
  if (failure === "host_key_unknown") return t("ssh.failure.hostKeyUnknown");
  if (failure === "host_key_revoked") return t("ssh.failure.hostKeyRevoked");
  if (failure === "auth") return t("ssh.failure.auth");
  if (failure === "config") return t("ssh.failure.config");
  return t("ssh.failure.network");
}

export function envLabel(tag?: string): string {
  if (tag === "prod") return t("ssh.env.prod");
  if (tag === "staging") return t("ssh.env.staging");
  if (tag === "dev") return t("ssh.env.dev");
  return t("ssh.env.unset");
}

export function envTagTone(tag?: string): TagTone {
  if (tag === "prod") return "warn";
  return "neutral";
}

export function describeHostEnvTooltip(tag?: string, requireConfirm?: boolean): string | undefined {
  if (tag === "prod") return t("ssh.tooltip.envProd");
  if (tag === "staging") return requireConfirm ? t("ssh.tooltip.envStagingConfirm") : t("ssh.tooltip.envStaging");
  if (tag === "dev") return requireConfirm ? t("ssh.tooltip.envDevConfirm") : t("ssh.tooltip.envDev");
  return requireConfirm ? t("ssh.tooltip.requireConfirm") : undefined;
}

export function describeHostAuthTooltip(h: SSHHostView): string {
  if (h.auth_mode === "password") {
    return h.has_secret ? t("ssh.tooltip.authPwdSaved") : t("ssh.tooltip.authPwdUnsaved");
  }
  if (h.auth_mode === "agent") return t("ssh.tooltip.authAgent");
  return h.key_path
    ? t("ssh.tooltip.authKeyPath", { path: h.key_path, secretSuffix: h.has_secret ? t("ssh.tooltip.keySecretSaved") : "" })
    : t("ssh.tooltip.authDefaultKey");
}

export function describeHostProbeTooltip(h: SSHHostView, probe?: SSHHostProbe, testRes?: SSHTestResult): string {
  const addr = `${h.user || "root"}@${h.host}:${h.port || 22}`;
  const authShort = h.auth_mode === "password" ? t("ssh.tooltip.authShortPwd") : h.auth_mode === "agent" ? "ssh-agent" : t("ssh.tooltip.authShortKey");
  if (probe?.reachable) {
    const metrics = [probe.os, `CPU ${Math.round(probe.cpu_pct)}%`, t("ssh.tooltip.probeMem", { pct: Math.round(probe.mem_pct) }), t("ssh.tooltip.probeDisk", { pct: Math.round(probe.disk_pct) }), probe.latency_ms ? `${probe.latency_ms} ms` : ""].filter(Boolean);
    return `${addr} (${authShort}) · ${metrics.join(" · ")}${probe.alert ? ` · ${probe.alert}` : ""}`;
  }
  if (probe && !probe.reachable) return `${addr} (${authShort}) · ${probe.alert || failureLabel(probe.failure)}`;
  if (testRes) {
    return `${addr} (${authShort}) · ${testRes.reachable ? t("ssh.tooltip.testOk", { ms: testRes.latency_ms }) : testRes.detail || failureLabel(testRes.failure)}`;
  }
  return `${addr} · ${authShort}${h.proxy_jump ? ` · ${t("ssh.tooltip.jump", { jump: h.proxy_jump })}` : ""}`;
}

export function normalizeHostEntry(raw: SSHHostEntry): SSHHostEntry {
  return {
    ...raw,
    name: raw.name.trim() || raw.host.trim(),
    group: (raw.group ?? "").trim(),
    starred: Boolean(raw.starred),
    host: raw.host.trim(),
    port: Number.isFinite(raw.port) && raw.port > 0 ? raw.port : 22,
    user: raw.user.trim() || "root",
    key_path: raw.auth_mode === "key" ? (raw.key_path ?? "").trim() : "",
    proxy_jump: (raw.proxy_jump ?? "").trim(),
    project_id: (raw.project_id ?? "").trim() || undefined,
    panel_url: (raw.panel_url ?? "").trim() || undefined,
    provider: (raw.provider ?? "").trim() || undefined,
    expires_at: (raw.expires_at ?? "").trim() || undefined,
    billing_cycle: (raw.billing_cycle ?? "").trim() || undefined,
    renew_url: (raw.renew_url ?? "").trim() || undefined,
    note: (raw.note ?? "").trim(),
  };
}

export function isCandidateExisting(hosts: SSHHostView[], cand: SSHConfigCandidate): boolean {
  return hosts.some(
    (h) =>
      (h.host === cand.host && (h.port || 22) === (cand.port || 22) && (h.user || "root") === (cand.user || "root")) ||
      (cand.alias && h.name === cand.alias),
  );
}

export function candidateKey(cand: SSHConfigCandidate): string {
  return `${cand.source_file}:${cand.alias}:${cand.host}:${cand.port}`;
}

export function probePercent(probe: SSHHostProbe | undefined, key: "cpu" | "mem" | "disk"): number | null {
  if (!probe?.reachable) return null;
  const raw = key === "cpu" ? probe.cpu_pct_float ?? probe.cpu_pct : key === "mem" ? probe.mem_pct_float ?? probe.mem_pct : probe.disk_pct_float ?? probe.disk_pct;
  return Number.isFinite(raw) ? Math.round(raw) : null;
}

export function hostNeedsAttention(h: SSHHostView, probe?: SSHHostProbe, testRes?: SSHTestResult): boolean {
  if (h.days_until_expiry !== undefined && h.days_until_expiry <= 7) return true;
  if (probe && (!probe.reachable || Boolean(probe.alert) || probe.disk_pct >= 90 || probe.cpu_pct >= 90)) return true;
  if (testRes && !testRes.reachable) return true;
  return false;
}

export function hostStatusLeds(h: SSHHostView, probe?: SSHHostProbe, probing = false): StatusLedItem[] {
  const latency = probe?.latency_ms;
  const expiry = describeHostExpiry(h);
  return [
    {
      label: t("ssh.v2.ledPower"),
      tone: probe ? (probe.reachable ? "ok" : "off") : probing ? "warn" : "off",
    },
    {
      label: t("ssh.v2.ledNet"),
      tone: !probe?.reachable ? (probe ? "danger" : "off") : latency == null ? "off" : latency > 60 ? "warn" : "ok",
    },
    {
      label: t("ssh.v2.ledAlarm"),
      tone: probe?.alert || (probe?.cpu_pct ?? 0) >= 90 ? "danger" : hostNeedsAttention(h, probe) || expiry?.urgent ? "warn" : "off",
    },
  ];
}

export function hostAddress(h: SSHHostView): string {
  return `${h.user || "root"}@${h.host}:${h.port || 22}`;
}

export function probeHistorySeries(probe: SSHHostProbe | undefined, key: "cpu" | "mem"): number[] {
  const rows = probe?.history ?? [];
  const vals = rows.map((p) => (key === "cpu" ? p.cpu_pct : p.mem_pct)).filter((v) => Number.isFinite(v));
  if (vals.length) return vals.slice(-41);
  const cur = probe ? (key === "cpu" ? probe.cpu_pct : probe.mem_pct) : null;
  return cur != null && Number.isFinite(cur) ? [cur] : [];
}

export function probeRateSeries(probe: SSHHostProbe | undefined, key: "rx" | "tx"): number[] {
  const rows = probe?.history ?? [];
  const raw = rows.map((p) => (key === "rx" ? p.net_rx_bps ?? p.rx_bps ?? 0 : p.net_tx_bps ?? p.tx_bps ?? 0));
  const max = Math.max(...raw, 1);
  return raw.map((v) => (v / max) * 100);
}
