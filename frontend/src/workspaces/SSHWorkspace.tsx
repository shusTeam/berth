import { Suspense, lazy, useEffect, useMemo, useRef, useState, type MouseEvent } from "react";
import { actionApi, berthApi, classifyError, type StructuredUIError } from "../api/client";
import type { ActionRun, ApprovalRequest } from "../api/actions";
import type {
  RemoteRecipeSpec,
  SSHConfigCandidate,
  SSHExecResult,
  SSHHostEntry,
  SSHHostOpsSnapshot,
  SSHHostProbe,
  SSHHostView,
  SSHRemoteDirListing,
  SSHRemoteFileContent,
  SSHRemoteFileEntry,
  SSHRemotePanelDetail,
  SSHTestResult,
} from "../api/types";
import { shortenMiddlePath } from "../api/viewModels";
import { HostNetTrafficChart } from "../charts/HostNetTrafficChart";
import { HostStatusRings } from "../charts/HostStatusRings";
import { HostStatusPill, HostVitalMiniBars, describeHostLiveState } from "../charts/HostVitalMiniBars";
import { useBerthStore } from "../state/BerthStore";
import { AnchoredMenu, menuAnchor, type MenuAnchorPoint } from "../ui/AnchoredMenu";
import { CopyPill } from "../ui/CopyPill";
import { DistroBadge } from "../ui/DistroBadge";
import { MorphIcon } from "../ui/MorphIcon";
import { SSHHostKeyPanel, isHostKeyFailure } from "../ui/SSHHostKeyPanel";
import {
  Checkbox,
  Disclosure,
  FoldCard,
  FoldCardGroup,
  InlineCollapse,
  SearchField,
  Select,
  SettingRow,
  TextAreaField,
  TextField,
} from "../ui/controls";
import {
  ActionButton,
  ConfirmDialog,
  EmptyState,
  FeedbackBanner,
  FilterChipBar,
  IconButton,
  SegmentedPicker,
  SkeletonRows,
  StatusBadge,
  SurfacePanel,
  TagPill,
  Tooltip,
  type TagTone,
} from "../ui/primitives";
import { SSHBackupMigrationView } from "./SSHBackupMigrationView";
import { SSHDualSftpView } from "./SSHDualSftpView";
import { SSHHardeningPanel } from "./SSHHardeningPanel";
import { SSHMonitorView } from "./SSHMonitorView";
import {
  SSHVaultKeychainPanel as RawSSHVaultKeychainPanel,
  SSHVaultTunnelsPanel as RawSSHVaultTunnelsPanel,
} from "./SSHVaultExtrasPanel";
import { SSHWorkbenchView } from "./SSHWorkbenchView";
import { HostCronTab } from "./ssh-tabs/HostCronTab";
import { HostDockerStacksTab } from "./ssh-tabs/HostDockerStacksTab";
import { HostFirewallPortsTab } from "./ssh-tabs/HostFirewallPortsTab";
import { HostProcessesTab } from "./ssh-tabs/HostProcessesTab";
import { HostSitesProxyTab } from "./ssh-tabs/HostSitesProxyTab";
import { formatChineseUptime } from "./sshFormatting";

type HostInnerTab =
  | "overview"
  | "docker"
  | "sites"
  | "services"
  | "processes"
  | "firewall"
  | "cron"
  | "files"
  | "terminal"
  | "recipes";
type HostEnvFilter = "all" | "prod" | "staging" | "dev" | "alert";

const LazySSHTerminal = lazy(() => import("../ui/SSHTerminal"));

export interface ParsedSSHCommand {
  host: string;
  port: number;
  user?: string;
  key_path?: string;
  proxy_jump?: string;
  auth_mode?: "key" | "password" | "agent";
  name: string;
}

function formatRemoteBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "—";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
}

function parentPosixPath(p: string): string {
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
      if (ch === quote) {
        quote = null;
      } else {
        cur += ch;
      }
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

function deriveHostDisplayName(host: string): string {
  const isIP = /^(\d{1,3}\.){3}\d{1,3}$/.test(host) || host.includes(":");
  return isIP ? host : host.split(".")[0] || host;
}

/**
 * 解析一行 ssh 连接命令或目标地址，提取 host / port / user / key_path / auth_mode / 默认 name。
 */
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
  if (/^ssh(\.exe)?$/i.test(tokens[0])) {
    tokens.shift();
  }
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
    if (!targetToken) {
      targetToken = tok;
    } else {
      break;
    }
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

function buildSSHCommand(h: SSHHostView): string {
  const parts = ["ssh"];
  if (h.proxy_jump?.trim()) parts.push("-J", h.proxy_jump.trim());
  if (h.port && h.port !== 22) parts.push("-p", String(h.port));
  if (h.auth_mode === "key" && h.key_path) parts.push("-i", h.key_path);
  parts.push(`${h.user || "root"}@${h.host}`);
  return parts.join(" ");
}

const EMPTY_HOST: SSHHostEntry = {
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

const BILLING_CYCLE_LABELS: Record<string, string> = {
  monthly: "月付",
  quarterly: "季付",
  yearly: "年付",
  "3y": "三年付",
  lifetime: "买断 / 长期",
};

export function describeHostExpiry(h: SSHHostView): {
  label: string;
  tone: "danger" | "warn" | "neutral";
  urgent: boolean;
  tooltip: string;
} | null {
  if (h.days_until_expiry === undefined || h.days_until_expiry === null) return null;
  const days = h.days_until_expiry;
  const daySummary = days < 0 ? `已逾期 ${Math.abs(days)} 天` : days === 0 ? "今日到期" : `剩余 ${days} 天`;
  const tooltip = [
    h.expires_at ? `到期日：${h.expires_at}` : "",
    daySummary,
    h.provider ? `厂商：${h.provider}` : "",
    h.billing_cycle ? BILLING_CYCLE_LABELS[h.billing_cycle] || h.billing_cycle : "",
  ]
    .filter(Boolean)
    .join(" · ");
  if (days < 0) {
    return { label: `已过期 ${Math.abs(days)} 天`, tone: "danger", urgent: true, tooltip };
  }
  if (days === 0) {
    return { label: "今日到期", tone: "danger", urgent: true, tooltip };
  }
  if (days <= 3) {
    return { label: `剩 ${days} 天到期`, tone: "danger", urgent: true, tooltip };
  }
  if (days <= 7) {
    return { label: `剩 ${days} 天到期`, tone: "warn", urgent: true, tooltip };
  }
  return { label: `${days} 天后到期`, tone: "neutral", urgent: false, tooltip };
}

function resolveRecipeParams(
  recipe: RemoteRecipeSpec,
  drafts: Record<string, string> | undefined,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, spec] of Object.entries(recipe.parameters ?? {})) {
    out[k] = drafts?.[k] ?? spec.default ?? spec.choices?.[0] ?? "";
  }
  return out;
}

function failureLabel(failure?: string): string {
  if (failure === "host_key_changed") return "主机密钥已变化";
  if (failure === "host_key_unknown") return "主机密钥未记录";
  if (failure === "host_key_revoked") return "主机密钥已吊销";
  if (failure === "auth") return "认证失败";
  if (failure === "config") return "配置有误";
  return "网络不可达";
}

function envLabel(tag?: string): string {
  if (tag === "prod") return "生产";
  if (tag === "staging") return "测试";
  if (tag === "dev") return "开发";
  return "未分级";
}

function envTagTone(tag?: string): TagTone {
  if (tag === "prod") return "indigo";
  return "neutral";
}

export function describeHostEnvTooltip(tag?: string, requireConfirm?: boolean): string | undefined {
  if (tag === "prod") return "生产环境主机 · 执行写操作前强制二次确认";
  if (tag === "staging") {
    return requireConfirm ? "预发测试主机 · 已开启写操作二次确认" : "预发测试主机 · 用于上线前联调与验证";
  }
  if (tag === "dev") {
    return requireConfirm ? "开发环境主机 · 已开启写操作二次确认" : "开发环境主机 · 日常调试免二次确认";
  }
  return requireConfirm ? "已开启写操作二次确认" : undefined;
}

export function describeHostAuthTooltip(h: SSHHostView): string {
  if (h.auth_mode === "password") {
    return h.has_secret
      ? "密码登录 · 凭据托管于系统钥匙串，建议升级为 ed25519 密钥认证"
      : "密码登录 · 尚未保存登录密码";
  }
  if (h.auth_mode === "agent") {
    return "密钥认证 · 通过本机 ssh-agent 转发完成握手";
  }
  return h.key_path
    ? `密钥认证 · 私钥 ${h.key_path}${h.has_secret ? "（口令已存系统钥匙串）" : ""}`
    : "密钥认证 · 使用默认 SSH 私钥";
}

export function describeHostProbeTooltip(
  h: SSHHostView,
  probe?: SSHHostProbe,
  testRes?: SSHTestResult,
): string {
  const addr = `${h.user || "root"}@${h.host}:${h.port || 22}`;
  const authShort = h.auth_mode === "password" ? "密码登录" : h.auth_mode === "agent" ? "ssh-agent" : "密钥认证";
  if (probe?.reachable) {
    const metrics = [
      probe.os,
      `CPU ${Math.round(probe.cpu_pct)}%`,
      `内存 ${Math.round(probe.mem_pct)}%`,
      `磁盘 ${Math.round(probe.disk_pct)}%`,
      probe.latency_ms ? `${probe.latency_ms} ms` : "",
    ].filter(Boolean);
    return `${addr} (${authShort}) · ${metrics.join(" · ")}${probe.alert ? ` · ${probe.alert}` : ""}`;
  }
  if (probe && !probe.reachable) {
    return `${addr} (${authShort}) · ${probe.alert || failureLabel(probe.failure)}`;
  }
  if (testRes) {
    return `${addr} (${authShort}) · ${
      testRes.reachable ? `连通 ${testRes.latency_ms} ms` : testRes.detail || failureLabel(testRes.failure)
    }`;
  }
  return `${addr} · ${authShort}${h.proxy_jump ? ` · 跳板 ${h.proxy_jump}` : ""}`;
}

function normalizeHostEntry(raw: SSHHostEntry): SSHHostEntry {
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

function isCandidateExisting(hosts: SSHHostView[], cand: SSHConfigCandidate): boolean {
  return hosts.some(
    (h) =>
      (h.host === cand.host && (h.port || 22) === (cand.port || 22) && (h.user || "root") === (cand.user || "root")) ||
      (cand.alias && h.name === cand.alias),
  );
}

function candidateKey(cand: SSHConfigCandidate): string {
  return `${cand.source_file}:${cand.alias}:${cand.host}:${cand.port}`;
}

function useProjectOptions(extraProjectId?: string) {
  const store = useBerthStore();
  return useMemo(() => {
    const seen = new Set<string>();
    const opts: { value: string; label: string }[] = [{ value: "", label: "不绑定项目" }];
    for (const p of store.fleet?.projects ?? []) {
      seen.add(p.id);
      opts.push({ value: p.id, label: p.name && p.name !== p.id ? `${p.name} (${p.id})` : p.id });
    }
    if (extraProjectId && !seen.has(extraProjectId)) {
      opts.push({ value: extraProjectId, label: extraProjectId });
    }
    return opts;
  }, [store.fleet, extraProjectId]);
}

function HostFormFields({
  draft,
  onDraftChange,
  projectOptions,
  secretInput,
  onSecretInputChange,
  hasExistingSecret,
  isEdit,
  pasteKeyOpen,
  onTogglePasteKey,
  pasteKeyName,
  onPasteKeyNameChange,
  pasteKeyContent,
  onPasteKeyContentChange,
  busyKey,
  onPickKey,
  onImportPasteKey,
  onCancel,
  onSave,
  onSaveAndTest,
}: {
  draft: SSHHostEntry;
  onDraftChange: (next: SSHHostEntry) => void;
  projectOptions: { value: string; label: string }[];
  secretInput: string;
  onSecretInputChange: (next: string) => void;
  hasExistingSecret: boolean;
  isEdit: boolean;
  pasteKeyOpen: boolean;
  onTogglePasteKey: () => void;
  pasteKeyName: string;
  onPasteKeyNameChange: (next: string) => void;
  pasteKeyContent: string;
  onPasteKeyContentChange: (next: string) => void;
  busyKey: string | null;
  onPickKey: () => void;
  onImportPasteKey: () => void;
  onCancel: () => void;
  onSave: () => void;
  onSaveAndTest: () => void;
}) {
  const saveBusy = busyKey === (isEdit ? `saveEdit:${draft.id}` : "saveCreate");
  const saveTestBusy = busyKey === (isEdit ? `saveTestEdit:${draft.id}` : "saveTestCreate");
  const keyPickBusy = busyKey === (isEdit ? `pickKey:${draft.id}` : "pickKey:create");
  const keyImportBusy = busyKey === (isEdit ? `importPasteKey:${draft.id}` : "importPasteKey:create");

  return (
    <div className="workspace-stack">
      <div className="host-form-grid">
        <label className="host-form-field">
          <span className="host-form-label">名称</span>
          <TextField
            type="text"
            aria-label="主机显示名称"
            placeholder="如 prod-web"
            value={draft.name}
            onChange={(e) => onDraftChange({ ...draft, name: e.target.value })}
          />
        </label>
        <label className="host-form-field">
          <span className="host-form-label">主机地址</span>
          <TextField
            type="text"
            aria-label="主机地址"
            placeholder="IP 或域名（如 10.0.3.11）"
            value={draft.host}
            onChange={(e) => onDraftChange({ ...draft, host: e.target.value })}
          />
        </label>
        <label className="host-form-field">
          <span className="host-form-label">SSH 端口</span>
          <TextField
            type="number"
            className="tabular-nums"
            aria-label="SSH 端口"
            placeholder="22"
            min={1}
            max={65535}
            value={draft.port}
            onChange={(e) => {
              const parsed = Number.parseInt(e.target.value, 10);
              onDraftChange({ ...draft, port: Number.isFinite(parsed) ? parsed : 22 });
            }}
          />
        </label>
        <label className="host-form-field">
          <span className="host-form-label">登录用户名</span>
          <TextField
            type="text"
            aria-label="登录用户名"
            placeholder="root"
            value={draft.user}
            onChange={(e) => onDraftChange({ ...draft, user: e.target.value })}
          />
        </label>

        <div className="host-form-field">
          <span className="host-form-label">环境分级</span>
          <SegmentedPicker
            size="sm"
            ariaLabel="主机环境分级"
            value={(draft.env_tag as "dev" | "staging" | "prod") || "dev"}
            onChange={(env_tag) => onDraftChange({ ...draft, env_tag, require_confirm: env_tag === "prod" })}
            options={[
              { value: "dev", label: "开发" },
              { value: "staging", label: "测试" },
              { value: "prod", label: "生产" },
            ]}
          />
        </div>
        <div className="host-form-field">
          <span className="host-form-label">认证模式</span>
          <SegmentedPicker
            size="sm"
            ariaLabel="认证模式"
            value={draft.auth_mode}
            onChange={(auth_mode) => onDraftChange({ ...draft, auth_mode })}
            options={[
              { value: "key", label: "私钥文件" },
              { value: "agent", label: "ssh-agent" },
              { value: "password", label: "钥匙串密码" },
            ]}
          />
        </div>

        {draft.auth_mode === "key" ? (
          <>
            <div className="host-form-field host-form-span">
              <span className="host-form-label">私钥文件</span>
              <div className="host-form-inline">
                <TextField
                  type="text"
                  aria-label="私钥文件路径"
                  placeholder="如 ~/.ssh/id_ed25519"
                  value={draft.key_path ?? ""}
                  onChange={(e) => onDraftChange({ ...draft, key_path: e.target.value })}
                />
                <ActionButton size="sm" variant="ghost" busy={keyPickBusy} onClick={onPickKey}>
                  选文件导入
                </ActionButton>
                <ActionButton size="sm" variant="ghost" expanded={pasteKeyOpen} onClick={onTogglePasteKey}>
                  {pasteKeyOpen ? "收起粘贴区" : "粘贴私钥"}
                </ActionButton>
              </div>
            </div>
            <div className="host-form-span">
              <InlineCollapse open={pasteKeyOpen}>
                <div className="panel-inset host-form-paste">
                  <div className="host-form-grid">
                    <label className="host-form-field">
                      <span className="host-form-label">密钥文件名</span>
                      <TextField
                        type="text"
                        aria-label="托管密钥文件名"
                        placeholder="如 prod_ed25519.pem"
                        value={pasteKeyName}
                        onChange={(e) => onPasteKeyNameChange(e.target.value)}
                      />
                    </label>
                    <div className="host-form-field host-form-action">
                      <ActionButton
                        size="sm"
                        variant="secondary"
                        busy={keyImportBusy}
                        disabled={!pasteKeyContent.trim()}
                        onClick={onImportPasteKey}
                      >
                        导入托管密钥
                      </ActionButton>
                    </div>
                    <label className="host-form-field host-form-span">
                      <span className="host-form-label">私钥内容</span>
                      <TextAreaField
                        className="project-config-editor"
                        aria-label="私钥内容"
                        placeholder="粘贴 -----BEGIN OPENSSH PRIVATE KEY----- 完整内容…"
                        value={pasteKeyContent}
                        onChange={(e) => onPasteKeyContentChange(e.target.value)}
                        spellCheck={false}
                      />
                    </label>
                  </div>
                </div>
              </InlineCollapse>
            </div>
          </>
        ) : null}

        <div className="host-form-field host-form-span">
          {draft.auth_mode === "password" || draft.auth_mode === "key" ? (
            <label className="host-form-field">
              <span className="host-form-label">{draft.auth_mode === "password" ? "登录密码" : "私钥口令"}</span>
              <TextField
                type="password"
                aria-label={draft.auth_mode === "password" ? "登录密码" : "私钥口令"}
                placeholder={
                  draft.auth_mode === "password"
                    ? isEdit && hasExistingSecret
                      ? "已存密码，留空则保留原密码"
                      : "登录密码（存入系统钥匙串）"
                    : isEdit && hasExistingSecret
                      ? "已存私钥口令，留空则保留原口令"
                      : "可选：加密私钥口令"
                }
                value={secretInput}
                onChange={(e) => onSecretInputChange(e.target.value)}
              />
            </label>
          ) : (
            <span className="collection-note">使用本机 ssh-agent 凭证握手</span>
          )}
        </div>

        <label className="host-form-field host-form-span">
          <span className="host-form-label">运维备注</span>
          <TextAreaField
            aria-label="主机备注"
            rows={2}
            placeholder="部署目录、固定端口或禁区约定"
            value={draft.note ?? ""}
            onChange={(e) => onDraftChange({ ...draft, note: e.target.value })}
          />
        </label>
      </div>

      <Disclosure
        title="分组、跳板与到期续费"
        meta={
          [
            draft.group,
            draft.starred ? "星标" : "",
            draft.proxy_jump ? `跳板 ${draft.proxy_jump}` : "",
            draft.provider,
            draft.expires_at,
          ]
            .filter(Boolean)
            .join(" · ") || "可选"
        }
      >
        <div className="host-form-grid">
          <label className="host-form-field">
            <span className="host-form-label">分组标签</span>
            <TextField
              type="text"
              aria-label="主机分组"
              placeholder="如 腾讯云广州 / 海外节点"
              value={draft.group ?? ""}
              onChange={(e) => onDraftChange({ ...draft, group: e.target.value })}
            />
          </label>

          <div className="host-form-field">
            <span className="host-form-label">星标置顶</span>
            <div className="toolbar-row" style={{ minHeight: "var(--ctrl-md)" }}>
              <Checkbox
                checked={Boolean(draft.starred)}
                onChange={(starred) => onDraftChange({ ...draft, starred })}
                label="星标置顶该主机"
              />
              <span className="collection-note">列表中优先置顶</span>
            </div>
          </div>

          <div className="host-form-field">
            <span className="host-form-label">关联本地项目</span>
            <Select
              label="关联本地项目"
              value={draft.project_id ?? ""}
              onChange={(val) => onDraftChange({ ...draft, project_id: val })}
              options={projectOptions}
            />
          </div>

          <label className="host-form-field">
            <span className="host-form-label">跳板机 (ProxyJump)</span>
            <TextField
              type="text"
              aria-label="跳板机"
              placeholder="bastion 或 user@jump:22"
              value={draft.proxy_jump ?? ""}
              onChange={(e) => onDraftChange({ ...draft, proxy_jump: e.target.value })}
            />
          </label>

          <label className="host-form-field">
            <span className="host-form-label">云厂商 / 机房</span>
            <TextField
              type="text"
              aria-label="云厂商或机房"
              placeholder="如 Bandwagon / RackNerd / 腾讯云"
              value={draft.provider ?? ""}
              onChange={(e) => onDraftChange({ ...draft, provider: e.target.value })}
            />
          </label>

          <label className="host-form-field">
            <span className="host-form-label">到期日期</span>
            <TextField
              type="text"
              className="tabular-nums"
              aria-label="VPS 到期日期"
              placeholder="YYYY-MM-DD"
              value={draft.expires_at ?? ""}
              onChange={(e) => onDraftChange({ ...draft, expires_at: e.target.value })}
            />
          </label>

          <div className="host-form-field">
            <span className="host-form-label">计费周期</span>
            <Select
              label="VPS 计费周期"
              value={draft.billing_cycle ?? ""}
              onChange={(billing_cycle) => onDraftChange({ ...draft, billing_cycle })}
              options={[
                { value: "", label: "未设置" },
                { value: "monthly", label: "月付" },
                { value: "quarterly", label: "季付" },
                { value: "yearly", label: "年付" },
                { value: "3y", label: "三年付" },
                { value: "lifetime", label: "买断 / 长期" },
              ]}
            />
          </div>

          <label className="host-form-field">
            <span className="host-form-label">续费直达链接</span>
            <TextField
              type="url"
              aria-label="VPS 续费链接"
              placeholder="https://billing.example.com"
              value={draft.renew_url ?? ""}
              onChange={(e) => onDraftChange({ ...draft, renew_url: e.target.value })}
            />
          </label>

          <label className="host-form-field host-form-span">
            <span className="host-form-label">已有面板链接</span>
            <TextField
              type="url"
              aria-label="已有面板链接"
              placeholder="https://panel.example.com"
              value={draft.panel_url ?? ""}
              onChange={(e) => onDraftChange({ ...draft, panel_url: e.target.value })}
            />
          </label>
        </div>
      </Disclosure>

      <div className="host-form-footer">
        <ActionButton size="sm" variant="ghost" onClick={onCancel}>
          取消
        </ActionButton>
        <ActionButton
          size="sm"
          variant="secondary"
          busy={saveTestBusy}
          disabled={!draft.host.trim() || saveBusy}
          onClick={onSaveAndTest}
        >
          保存并测连
        </ActionButton>
        <ActionButton
          size="sm"
          variant="primary"
          busy={saveBusy}
          disabled={!draft.host.trim() || saveTestBusy}
          onClick={onSave}
        >
          {isEdit ? "保存" : "保存主机"}
        </ActionButton>
      </div>
    </div>
  );
}

/**
 * 右侧面板：新建 SSH 主机表单（支持粘贴 ssh 命令快速解析、私钥导入与保存测连）。
 */
export function HostCreatePane({
  onSaved,
  onCancel,
}: {
  onSaved?: (hostId: string) => void;
  onCancel?: () => void;
}) {
  const store = useBerthStore();
  const [smartInput, setSmartInput] = useState("");
  const [smartParseNote, setSmartParseNote] = useState<string | null>(null);
  const [draft, setDraft] = useState<SSHHostEntry>(EMPTY_HOST);
  const [secretInput, setSecretInput] = useState("");
  const [pasteKeyOpen, setPasteKeyOpen] = useState(false);
  const [pasteKeyName, setPasteKeyName] = useState("id_ed25519");
  const [pasteKeyContent, setPasteKeyContent] = useState("");
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [error, setError] = useState<StructuredUIError | null>(null);

  const { fleet: storeFleet, refreshFleet } = store;
  useEffect(() => {
    if (!storeFleet) void refreshFleet(false);
  }, [storeFleet, refreshFleet]);

  const projectOptions = useProjectOptions(draft.project_id);

  const applySmartInput = (raw: string, explicitClick = false) => {
    const parsed = parseSSHCommandInput(raw);
    if (!parsed) {
      if (explicitClick && raw.trim()) {
        setSmartParseNote("未能识别主机地址，请检查格式（如 ssh -p 2222 root@host）");
      } else {
        setSmartParseNote(null);
      }
      return;
    }
    setDraft((cur) => ({
      ...cur,
      host: parsed.host,
      port: parsed.port,
      user: parsed.user ?? (cur.user || "root"),
      auth_mode: parsed.auth_mode ?? cur.auth_mode,
      key_path: parsed.key_path ?? cur.key_path,
      proxy_jump: parsed.proxy_jump ?? cur.proxy_jump,
      name: cur.name.trim() && !explicitClick ? cur.name : parsed.name,
    }));
    setSmartParseNote(
      `已填入 ${parsed.user || "root"}@${parsed.host}:${parsed.port}${parsed.proxy_jump ? ` · 跳板 ${parsed.proxy_jump}` : ""}${parsed.key_path ? ` · 密钥 ${parsed.key_path}` : ""}`,
    );
  };

  const resetForm = () => {
    setDraft(EMPTY_HOST);
    setSecretInput("");
    setSmartInput("");
    setSmartParseNote(null);
    setPasteKeyOpen(false);
    setPasteKeyContent("");
    setError(null);
  };

  const saveCreateHost = async (testAfter: boolean) => {
    setBusyKey(testAfter ? "saveTestCreate" : "saveCreate");
    setError(null);
    try {
      const saved = await berthApi.saveSSHHost(normalizeHostEntry({ ...draft, id: "" }), secretInput);
      resetForm();
      await store.refreshSSH();
      if (testAfter) {
        const res = await berthApi.testSSHHost(saved.id);
        if (res.reachable) {
          store.showToast(`${saved.name} 连通正常 · ${res.latency_ms} ms${res.banner ? ` · ${res.banner}` : ""}`);
        } else if (isHostKeyFailure(res)) {
          store.showToast(`已保存 ${saved.name}，请在主机概览中核验主机密钥指纹`, "info");
        } else {
          store.showToast(`${saved.name} 已保存，测连失败：${res.detail || failureLabel(res.failure)}`, "info");
        }
      } else {
        store.showToast(`已添加主机 ${saved.name}`);
      }
      onSaved?.(saved.id);
    } catch (err) {
      setError(classifyError(err as Error));
    } finally {
      setBusyKey(null);
    }
  };

  return (
    <div className="workspace-stack">
      <FeedbackBanner error={error} onDismiss={() => setError(null)} />
      <SurfacePanel title="添加远程主机" meta="支持直接粘贴 ssh 命令自动识别地址、端口、跳板与私钥">
        <div className="workspace-stack">
          <div className="toolbar-row">
            <TextField
              type="text"
              className="tabular-nums"
              style={{ flex: 1 }}
              aria-label="粘贴 ssh 连接串自动识别"
              placeholder="粘贴 ssh -p 2222 root@host -i ~/.ssh/id_ed25519 或 user@host:port"
              value={smartInput}
              onChange={(e) => {
                const next = e.target.value;
                setSmartInput(next);
                applySmartInput(next, false);
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  applySmartInput(smartInput, true);
                }
              }}
            />
            <ActionButton
              size="sm"
              variant="secondary"
              disabled={!smartInput.trim()}
              onClick={() => applySmartInput(smartInput, true)}
            >
              识别填入
            </ActionButton>
          </div>
          {smartParseNote ? <div className="collection-note tabular-nums">{smartParseNote}</div> : null}

          <HostFormFields
            draft={draft}
            onDraftChange={setDraft}
            projectOptions={projectOptions}
            secretInput={secretInput}
            onSecretInputChange={setSecretInput}
            hasExistingSecret={false}
            isEdit={false}
            pasteKeyOpen={pasteKeyOpen}
            onTogglePasteKey={() => setPasteKeyOpen((v) => !v)}
            pasteKeyName={pasteKeyName}
            onPasteKeyNameChange={setPasteKeyName}
            pasteKeyContent={pasteKeyContent}
            onPasteKeyContentChange={setPasteKeyContent}
            busyKey={busyKey}
            onPickKey={() => {
              setBusyKey("pickKey:create");
              setError(null);
              void berthApi
                .pickAndImportSSHKey(draft.name.trim() || draft.host.trim())
                .then((res) => {
                  if (!res) return;
                  setDraft((cur) => ({
                    ...cur,
                    key_path: res.key_path,
                    name: cur.name || res.suggested_name || cur.name,
                  }));
                  store.showToast(
                    res.encrypted
                      ? `已导入加密私钥 ${res.file_name}，请填写口令`
                      : `已导入托管私钥 ${res.file_name}`,
                  );
                })
                .catch((e) => setError(classifyError(e as Error)))
                .finally(() => setBusyKey(null));
            }}
            onImportPasteKey={() => {
              setBusyKey("importPasteKey:create");
              setError(null);
              void berthApi
                .importSSHKeyContent(
                  pasteKeyName.trim() || "imported_key",
                  pasteKeyContent,
                  draft.name.trim() || draft.host.trim(),
                )
                .then((res) => {
                  setDraft((cur) => ({ ...cur, key_path: res.key_path }));
                  setPasteKeyContent("");
                  setPasteKeyOpen(false);
                  store.showToast(
                    res.encrypted
                      ? `已导入加密私钥 ${res.file_name}，请填写口令`
                      : `已导入托管私钥 ${res.file_name}`,
                  );
                })
                .catch((e) => setError(classifyError(e as Error)))
                .finally(() => setBusyKey(null));
            }}
            onCancel={() => {
              resetForm();
              if (onCancel) onCancel();
              else store.clearRightDockFocus();
            }}
            onSave={() => void saveCreateHost(false)}
            onSaveAndTest={() => void saveCreateHost(true)}
          />
        </div>
      </SurfacePanel>
    </div>
  );
}

/**
 * 右侧面板：扫描并勾选导入 ~/.ssh/config 候选主机。
 */
export function HostImportConfigPane({
  onImported,
}: {
  onImported?: () => void;
}) {
  const store = useBerthStore();
  const hosts = store.sshHosts ?? [];
  const [candidates, setCandidates] = useState<SSHConfigCandidate[]>([]);
  const [selectedKeys, setSelectedKeys] = useState<Set<string>>(() => new Set());
  const [loading, setLoading] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [error, setError] = useState<StructuredUIError | null>(null);

  const scanConfig = async () => {
    setLoading(true);
    setError(null);
    try {
      const list = await berthApi.discoverSSHConfigHosts();
      setCandidates(list);
      const nextSelected = new Set<string>();
      for (const c of list) {
        if (!isCandidateExisting(hosts, c)) {
          nextSelected.add(candidateKey(c));
        }
      }
      setSelectedKeys(nextSelected);
    } catch (err) {
      setError(classifyError(err as Error));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void scanConfig();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const unimportedCandidates = useMemo(
    () => candidates.filter((c) => !isCandidateExisting(hosts, c)),
    [candidates, hosts],
  );

  const selectedUnimported = useMemo(
    () => unimportedCandidates.filter((c) => selectedKeys.has(candidateKey(c))),
    [unimportedCandidates, selectedKeys],
  );

  const toHostEntry = (cand: SSHConfigCandidate): SSHHostEntry => ({
    id: "",
    name: cand.alias || deriveHostDisplayName(cand.host),
    host: cand.host,
    port: cand.port || 22,
    user: cand.user || "root",
    auth_mode: cand.identity_file ? "key" : "agent",
    key_path: cand.identity_file ?? "",
    proxy_jump: cand.proxy_jump ?? "",
    env_tag: "dev",
    require_confirm: false,
    note: "",
  });

  const importCandidate = async (cand: SSHConfigCandidate) => {
    const key = `importCand:${cand.alias}:${cand.host}`;
    setBusyKey(key);
    setError(null);
    try {
      const entry = toHostEntry(cand);
      await berthApi.saveSSHHost(entry, "");
      await store.refreshSSH();
      store.showToast(`已导入主机 ${entry.name}`);
      onImported?.();
    } catch (err) {
      setError(classifyError(err as Error));
    } finally {
      setBusyKey(null);
    }
  };

  const importSelected = async () => {
    if (selectedUnimported.length === 0) return;
    setBusyKey("importSelectedConfig");
    setError(null);
    try {
      for (const cand of selectedUnimported) {
        await berthApi.saveSSHHost(toHostEntry(cand), "");
      }
      await store.refreshSSH();
      store.showToast(`已导入 ${selectedUnimported.length} 台主机`);
      onImported?.();
    } catch (err) {
      setError(classifyError(err as Error));
    } finally {
      setBusyKey(null);
    }
  };

  return (
    <div className="workspace-stack">
      <FeedbackBanner error={error} onDismiss={() => setError(null)} />
      <SurfacePanel
        title="从 ~/.ssh/config 导入"
        meta={candidates.length > 0 ? `发现 ${candidates.length} 条记录` : undefined}
        actions={
          <>
            <IconButton
              icon="refresh"
              label="重新扫描 ~/.ssh/config"
              spinning={loading}
              onClick={() => void scanConfig()}
            />
            {unimportedCandidates.length > 0 ? (
              <>
                <ActionButton
                  size="sm"
                  variant="ghost"
                  onClick={() => {
                    if (selectedUnimported.length === unimportedCandidates.length) {
                      setSelectedKeys(new Set());
                    } else {
                      setSelectedKeys(new Set(unimportedCandidates.map(candidateKey)));
                    }
                  }}
                >
                  {selectedUnimported.length === unimportedCandidates.length ? "取消全选" : "全选"}
                </ActionButton>
                <ActionButton
                  size="sm"
                  variant="primary"
                  busy={busyKey === "importSelectedConfig"}
                  disabled={selectedUnimported.length === 0}
                  onClick={() => void importSelected()}
                >
                  导入所选 ({selectedUnimported.length})
                </ActionButton>
              </>
            ) : null}
          </>
        }
        flush
      >
        {loading ? (
          <SkeletonRows rows={3} />
        ) : candidates.length === 0 ? (
          <EmptyState summary="未在 ~/.ssh/config 中发现可导入的主机" actionLabel="重新扫描" onAction={() => void scanConfig()} />
        ) : (
          <div className="table-scroll">
            <table className="data-table">
              <thead>
                <tr>
                  <th>选择</th>
                  <th>别名</th>
                  <th>地址</th>
                  <th>私钥 / 跳板</th>
                  <th className="col-actions">状态 / 操作</th>
                </tr>
              </thead>
              <tbody>
                {candidates.map((cand) => {
                  const exists = isCandidateExisting(hosts, cand);
                  const key = candidateKey(cand);
                  const candAddr = `${cand.user || "root"}@${cand.host}:${cand.port || 22}`;
                  const candKey = `importCand:${cand.alias}:${cand.host}`;
                  return (
                    <tr key={key}>
                      <td>
                        <Checkbox
                          label={`选择 ${cand.alias}`}
                          checked={!exists && selectedKeys.has(key)}
                          disabled={exists}
                          onChange={(checked) => {
                            setSelectedKeys((prev) => {
                              const next = new Set(prev);
                              if (checked) next.add(key);
                              else next.delete(key);
                              return next;
                            });
                          }}
                        />
                      </td>
                      <td>
                        <strong>{cand.alias}</strong>
                      </td>
                      <td>
                        <CopyPill value={candAddr} />
                      </td>
                      <td>
                        <div className="toolbar-row">
                          {cand.identity_file ? (
                            <Tooltip label={`私钥路径：${cand.identity_file}`}>
                              <span className="slot-role-pill">{shortenMiddlePath(cand.identity_file, 26)}</span>
                            </Tooltip>
                          ) : (
                            <span className="collection-note">ssh-agent / 默认</span>
                          )}
                          {cand.proxy_jump ? (
                            <Tooltip label={`通过跳板机 ProxyJump ${cand.proxy_jump} 中转连接`}>
                              <span className="slot-role-pill">跳板 {cand.proxy_jump}</span>
                            </Tooltip>
                          ) : null}
                        </div>
                      </td>
                      <td className="col-actions">
                        {exists ? (
                          <StatusBadge tone="neutral" label="已存在" />
                        ) : (
                          <ActionButton
                            size="sm"
                            variant="secondary"
                            busy={busyKey === candKey}
                            onClick={() => void importCandidate(cand)}
                          >
                            导入
                          </ActionButton>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </SurfacePanel>
    </div>
  );
}

/**
 * 右侧面板：多机勾选与批量远端运维配方执行。
 */
export function HostBatchRecipePane() {
  const store = useBerthStore();
  const hosts = store.sshHosts ?? [];
  const recipes = store.remoteRecipes;
  const pool = store.sshPoolStats;

  const [query, setQuery] = useState("");
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [recipeId, setRecipeId] = useState("");
  const [paramDrafts, setParamDrafts] = useState<Record<string, string>>({});
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [localError, setLocalError] = useState<StructuredUIError | null>(null);
  const [batchError, setBatchError] = useState<StructuredUIError | null>(null);
  const [pendingBatchProd, setPendingBatchProd] = useState<{
    hostIds: string[];
    prodNames: string[];
    recipe: RemoteRecipeSpec;
    params: Record<string, string>;
  } | null>(null);

  const selectedRecipe = recipes.find((r) => r.id === (recipeId || recipes[0]?.id)) ?? recipes[0];
  const paramSpecs = Object.entries(selectedRecipe?.parameters ?? {});
  const resolvedParams = selectedRecipe ? resolveRecipeParams(selectedRecipe, paramDrafts) : {};

  const filteredHosts = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return hosts;
    return hosts.filter(
      (h) =>
        h.name.toLowerCase().includes(q) ||
        h.host.toLowerCase().includes(q) ||
        (h.group ?? "").toLowerCase().includes(q),
    );
  }, [hosts, query]);

  const dispatchBatch = async (
    hostIds: string[],
    recipe: RemoteRecipeSpec,
    params: Record<string, string>,
    grantSessionMinutes = 0,
  ) => {
    const fromDialog = Boolean(pendingBatchProd);
    let dispatched = false;
    setBusyKey("batchDispatch");
    setLocalError(null);
    setBatchError(null);
    try {
      if (grantSessionMinutes > 0) {
        await berthApi.grantSSHSessionApproval(grantSessionMinutes);
      }
      await Promise.all(hostIds.map((hid) => berthApi.runRemoteRecipe(hid, recipe.id, recipe.command, params, true)));
      dispatched = true;
      setPendingBatchProd(null);
      store.showToast(
        grantSessionMinutes > 0
          ? `已授予 ${grantSessionMinutes} 分钟会话批准并向 ${hostIds.length} 台主机派发任务`
          : `已向 ${hostIds.length} 台主机派发配方任务`,
      );
      await Promise.all([store.refreshActivityData(), store.refreshSSH()]);
    } catch (err) {
      const failure = classifyError(err as Error);
      if (fromDialog && !dispatched) setBatchError(failure);
      else setLocalError(failure);
    } finally {
      setBusyKey(null);
    }
  };

  return (
    <div className="workspace-stack">
      <FeedbackBanner error={localError} onDismiss={() => setLocalError(null)} />

      {hosts.length === 0 ? (
        <EmptyState summary="尚未登记远程主机，请先添加主机后再执行批量配方" />
      ) : recipes.length === 0 || !selectedRecipe ? (
        <EmptyState summary="尚未配置远端运维配方" />
      ) : (
        <SurfacePanel
          title={`批量执行运维配方 · 已选 ${selectedIds.size} 台`}
          meta="勾选目标主机与运维配方后一次性派发到全部选中机器"
        >
          <div className="workspace-stack">
            <div className="host-form-grid">
              <div className="host-form-field">
                <span className="host-form-label">运维配方</span>
                <Select
                  label="选择批量配方"
                  value={selectedRecipe.id}
                  onChange={(nextId) => {
                    setRecipeId(nextId);
                    setParamDrafts({});
                    setPendingBatchProd(null);
                  }}
                  options={recipes.map((r) => ({ value: r.id, label: r.title }))}
                />
              </div>
              {paramSpecs.map(([pName, pSpec]) => (
                <div key={pName} className="host-form-field">
                  <span className="host-form-label">参数：{pName}</span>
                  {pSpec.choices && pSpec.choices.length > 0 ? (
                    <Select
                      label={`批量参数 ${pName}`}
                      value={resolvedParams[pName] ?? ""}
                      onChange={(val) => setParamDrafts((cur) => ({ ...cur, [pName]: val }))}
                      options={pSpec.choices.map((c) => ({ value: c, label: c }))}
                    />
                  ) : (
                    <TextField
                      type="text"
                      aria-label={`批量参数 ${pName}`}
                      placeholder={`${pName}${pSpec.default ? ` (${pSpec.default})` : ""}`}
                      value={resolvedParams[pName] ?? ""}
                      onChange={(e) => {
                        const nextVal = e.target.value;
                        setParamDrafts((cur) => ({ ...cur, [pName]: nextVal }));
                      }}
                    />
                  )}
                </div>
              ))}
            </div>

            {selectedRecipe.summary ? <div className="collection-note">{selectedRecipe.summary}</div> : null}

            <div className="toolbar-row">
              <SearchField value={query} onChange={setQuery} label="筛选批量目标主机" placeholder="过滤主机名称、IP 或分组…" />
              <span className="toolbar-spacer" />
              <ActionButton
                size="sm"
                variant="ghost"
                onClick={() => setSelectedIds(new Set(filteredHosts.map((h) => h.id)))}
              >
                全选 ({filteredHosts.length})
              </ActionButton>
              <ActionButton size="sm" variant="ghost" onClick={() => setSelectedIds(new Set())}>
                清空
              </ActionButton>
            </div>

            <div className="panel-inset">
              <div className="workspace-stack" style={{ gap: "var(--space-1)" }}>
                {filteredHosts.map((h) => (
                  <div key={h.id} className="toolbar-row" style={{ justifyContent: "space-between" }}>
                    <Checkbox
                      checked={selectedIds.has(h.id)}
                      onChange={(checked) => {
                        setSelectedIds((prev) => {
                          const next = new Set(prev);
                          if (checked) next.add(h.id);
                          else next.delete(h.id);
                          return next;
                        });
                      }}
                      label={`${h.name} (${h.user}@${h.host}:${h.port})`}
                    />
                    <TagPill tone={envTagTone(h.env_tag)} label={envLabel(h.env_tag)} />
                  </div>
                ))}
              </div>
            </div>

            <div className="host-form-footer">
              <ActionButton
                size="sm"
                variant="primary"
                disabled={selectedIds.size === 0}
                busy={busyKey === "batchDispatch"}
                onClick={() => {
                  const hostIds = [...selectedIds];
                  const selectedHostObjs = hostIds
                    .map((id) => hosts.find((x) => x.id === id))
                    .filter((x): x is SSHHostView => Boolean(x));
                  const prodHosts = selectedHostObjs.filter((x) => x.env_tag === "prod" || x.require_confirm);
                  if (prodHosts.length > 0 && !pool?.prod_approved) {
                    setBatchError(null);
                    setPendingBatchProd({
                      hostIds,
                      prodNames: prodHosts.map((x) => x.name),
                      recipe: selectedRecipe,
                      params: resolvedParams,
                    });
                    return;
                  }
                  void dispatchBatch(hostIds, selectedRecipe, resolvedParams, 0);
                }}
              >
                派发批量任务 ({selectedIds.size})
              </ActionButton>
            </div>
          </div>
        </SurfacePanel>
      )}

      <ConfirmDialog
        open={Boolean(pendingBatchProd)}
        danger
        title="批量派发到生产主机"
        items={pendingBatchProd?.prodNames ?? []}
        consequence={
          pendingBatchProd
            ? `所选主机包含 ${pendingBatchProd.prodNames.length} 台生产主机，将执行「${pendingBatchProd.recipe.title}」。`
            : null
        }
        confirmLabel="仅本次确认并派发"
        busy={busyKey === "batchDispatch"}
        error={batchError}
        secondary={
          <ActionButton
            disabled={busyKey === "batchDispatch"}
            onClick={() => {
              if (pendingBatchProd) {
                void dispatchBatch(pendingBatchProd.hostIds, pendingBatchProd.recipe, pendingBatchProd.params, 30);
              }
            }}
          >
            本会话批准 30 分钟并派发
          </ActionButton>
        }
        onConfirm={() => {
          if (pendingBatchProd) {
            void dispatchBatch(pendingBatchProd.hostIds, pendingBatchProd.recipe, pendingBatchProd.params, 0);
          }
        }}
        onCancel={() => {
          setPendingBatchProd(null);
          setBatchError(null);
        }}
      />
    </div>
  );
}

export function SSHVaultKeychainPanel(props: { hosts?: SSHHostView[]; onClose?: () => void }) {
  const store = useBerthStore();
  return <RawSSHVaultKeychainPanel onClose={props.onClose ?? (() => store.clearRightDockFocus())} />;
}

export function SSHVaultTunnelsPanel(props: { hosts?: SSHHostView[]; onClose?: () => void }) {
  const store = useBerthStore();
  return <RawSSHVaultTunnelsPanel onClose={props.onClose ?? (() => store.clearRightDockFocus())} />;
}

/**
 * 单主机完整 10 页签操作台（供独立窗口 HostWindowApp 与主窗口右侧操作面板复用）。
 */
function StandaloneHostDetail({
  hostId,
  initialSubTab,
  embeddedInPane = false,
  onTabChange,
}: {
  hostId: string;
  initialSubTab?: string;
  embeddedInPane?: boolean;
  onTabChange?: (tab: string) => void;
}) {
  const store = useBerthStore();
  const hosts = store.sshHosts ?? [];
  const probes: Record<string, SSHHostProbe> = store.sshProbes;
  const pool = store.sshPoolStats;
  const recipes = store.remoteRecipes;

  const { sshHosts: storeSSHHosts, refreshSSH } = store;
  useEffect(() => {
    if (storeSSHHosts === null) void refreshSSH();
  }, [storeSSHHosts, refreshSSH]);

  const h = hosts.find((item) => item.id === hostId) ?? null;

  const [curTab, setCurTab] = useState<HostInnerTab>(() =>
    initialSubTab && initialSubTab !== "edit" ? (initialSubTab as HostInnerTab) : "overview",
  );
  const [editing, setEditing] = useState(false);
  const [editDraft, setEditDraft] = useState<SSHHostEntry>(EMPTY_HOST);
  const [editSecret, setEditSecret] = useState("");
  const [editPasteKeyOpen, setEditPasteKeyOpen] = useState(false);
  const [editPasteKeyName, setEditPasteKeyName] = useState("id_ed25519");
  const [editPasteKeyContent, setEditPasteKeyContent] = useState("");
  const [editError, setEditError] = useState<StructuredUIError | null>(null);

  const [panelDetails, setPanelDetails] = useState<Record<string, SSHRemotePanelDetail>>({});
  const [selectedAgent, setSelectedAgent] = useState<string>("");
  const [fileSearchKeyword, setFileSearchKeyword] = useState("");
  const [fileSearchResults, setFileSearchResults] = useState<SSHRemoteFileEntry[] | null>(null);
  const [mkdirDraft, setMkdirDraft] = useState("");
  const [mkdirOpen, setMkdirOpen] = useState(false);
  const [renameTarget, setRenameTarget] = useState<{ oldPath: string; draft: string } | null>(null);
  const [chmodTarget, setChmodTarget] = useState<{ path: string; draft: string } | null>(null);

  const [testResult, setTestResult] = useState<SSHTestResult | undefined>(undefined);
  const [cmdDraft, setCmdDraft] = useState("");
  const [recipeParamDrafts, setRecipeParamDrafts] = useState<Record<string, Record<string, string>>>({});
  const [remoteDir, setRemoteDir] = useState<SSHRemoteDirListing | undefined>(undefined);
  const [dirPathDraft, setDirPathDraft] = useState(".");
  const [sftpLoading, setSftpLoading] = useState(false);
  const [editingRemoteFile, setEditingRemoteFile] = useState<(SSHRemoteFileContent & { draft: string }) | undefined>(
    undefined,
  );
  const [deleteConfirmOpen, setDeleteConfirmOpen] = useState(false);
  const [deleteError, setDeleteError] = useState<StructuredUIError | null>(null);
  const [deployKeyOpen, setDeployKeyOpen] = useState(false);
  const [hostMenu, setHostMenu] = useState<MenuAnchorPoint | null>(null);
  const [opsSnapshot, setOpsSnapshot] = useState<SSHHostOpsSnapshot | undefined>(undefined);
  const [opsLoading, setOpsLoading] = useState(false);
  const [serviceScope, setServiceScope] = useState<"active" | "all">("active");
  const [serviceQuery, setServiceQuery] = useState("");
  const [execResult, setExecResult] = useState<SSHExecResult | undefined>(undefined);
  const [unitLog, setUnitLog] = useState<{ title: string; result: SSHExecResult } | undefined>(undefined);
  const [terminalConfirmed, setTerminalConfirmed] = useState(false);
  const [lastRun, setLastRun] = useState<ActionRun | undefined>(undefined);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [probing, setProbing] = useState(false);
  const [localError, setLocalError] = useState<StructuredUIError | null>(null);
  const [pendingProdExec, setPendingProdExec] = useState<
    | { mode: "recipe"; title: string; command: string; recipeId: string; params: Record<string, string> }
    | { mode: "recipe_rollback"; title: string; command: string; recipeId: string; params: Record<string, string> }
    | { mode: "exec"; title: string; command: string }
    | {
        mode: "unit";
        title: string;
        command: string;
        unitKind: "systemd" | "docker";
        unitAction: "start" | "stop" | "restart" | "reload" | "enable" | "disable";
        target: string;
      }
    | { mode: "write_file"; title: string; command: string; remotePath: string; content: string }
    | null
  >(null);

  const projectOptions = useProjectOptions(editDraft.project_id);
  const autoProbedHostRef = useRef<string>("");
  const appliedSubTabKeyRef = useRef<string>("");

  const startEdit = (target: SSHHostView) => {
    if (!store.fleet) void store.refreshFleet(false);
    setEditDraft({
      id: target.id,
      name: target.name,
      group: target.group ?? "",
      starred: Boolean(target.starred),
      host: target.host,
      port: target.port || 22,
      user: target.user || "root",
      auth_mode: target.auth_mode,
      key_path: target.key_path ?? "",
      proxy_jump: target.proxy_jump ?? "",
      project_id: target.project_id ?? "",
      panel_url: target.panel_url ?? "",
      provider: target.provider ?? "",
      expires_at: target.expires_at ?? "",
      billing_cycle: target.billing_cycle ?? "",
      renew_url: target.renew_url ?? "",
      env_tag: target.env_tag || "dev",
      require_confirm: target.require_confirm,
      note: target.note ?? "",
    });
    setEditSecret("");
    setEditError(null);
    setEditPasteKeyOpen(false);
    setEditPasteKeyContent("");
    setEditing(true);
  };

  // 切换目标主机时清理旧主机局部缓冲
  useEffect(() => {
    setTestResult(undefined);
    setOpsSnapshot(undefined);
    setRemoteDir(undefined);
    setDirPathDraft(".");
    setEditingRemoteFile(undefined);
    setExecResult(undefined);
    setUnitLog(undefined);
    setTerminalConfirmed(false);
    setLastRun(undefined);
    setFileSearchResults(null);
    setRenameTarget(null);
    setChmodTarget(null);
    setLocalError(null);
  }, [hostId]);

  // 响应 initialSubTab（含 "edit" 直达编辑）与 rightDockFocus.nonce 变化
  useEffect(() => {
    if (!h) return;
    const nonce =
      store.rightDockFocus?.entityType === "host" && store.rightDockFocus.entityId === h.id
        ? store.rightDockFocus.nonce
        : 0;
    const key = `${h.id}:${initialSubTab ?? ""}:${nonce}`;
    if (appliedSubTabKeyRef.current === key) return;
    appliedSubTabKeyRef.current = key;

    if (initialSubTab === "edit") {
      startEdit(h);
    } else {
      setEditing(false);
      if (initialSubTab) {
        setCurTab(initialSubTab as HostInnerTab);
      } else {
        setCurTab("overview");
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [h, initialSubTab, store.rightDockFocus]);

  // 静默探测一次当前主机
  useEffect(() => {
    if (!h) return;
    if (probes[h.id] || autoProbedHostRef.current === h.id) return;
    autoProbedHostRef.current = h.id;
    setProbing(true);
    void berthApi
      .probeSSHHost(h.id)
      .then((snap) => {
        if (snap && typeof snap.host_id === "string" && snap.host_id) {
          store.updateSSHProbe(snap);
        }
      })
      .catch(() => undefined)
      .finally(() => setProbing(false));
  }, [h, probes, store]);

  const loadHostOps = async (targetId: string) => {
    setOpsLoading(true);
    setLocalError(null);
    try {
      const snap = await berthApi.inspectSSHHostOps(targetId);
      setOpsSnapshot(snap);
    } catch (err) {
      setLocalError(classifyError(err as Error));
    } finally {
      setOpsLoading(false);
    }
  };

  const loadRemoteDir = async (targetId: string, targetPath = ".") => {
    setSftpLoading(true);
    setLocalError(null);
    try {
      const listing = await berthApi.listSSHRemoteDir(targetId, targetPath);
      setRemoteDir(listing);
      setDirPathDraft(listing.path);
    } catch (err) {
      setLocalError(classifyError(err as Error));
    } finally {
      setSftpLoading(false);
    }
  };

  useEffect(() => {
    if (!h) return;
    if ((curTab === "services" || curTab === "docker" || curTab === "firewall") && !opsSnapshot && !opsLoading) {
      void loadHostOps(h.id);
    }
    if (curTab === "files" && !remoteDir && !sftpLoading) {
      void loadRemoteDir(h.id, ".");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [curTab, h?.id]);

  if (!h) {
    return (
      <div className="workspace-stack">
        <FeedbackBanner error={localError} onDismiss={() => setLocalError(null)} />
        {store.sshHosts === null ? <SkeletonRows rows={4} /> : <EmptyState summary={`未找到主机 ${hostId}`} />}
      </div>
    );
  }

  const probe = probes[h.id];
  const capabilityList = probe?.capabilities ?? [];
  const caps = new Set(capabilityList);
  const dynamicTabs: { value: HostInnerTab; label: string }[] = [
    { value: "overview", label: "概况" },
    { value: "docker", label: "容器与编排" },
    { value: "sites", label: "站点与反代" },
    { value: "services", label: "服务" },
    { value: "processes", label: "进程" },
    { value: "firewall", label: "防火墙与端口" },
    { value: "cron", label: "计划任务" },
    { value: "files", label: "文件与配置" },
    { value: "terminal", label: "命令与终端" },
    { value: "recipes", label: "运维配方" },
  ];
  const resolvedTab: HostInnerTab = dynamicTabs.some((t) => t.value === curTab) ? curTab : "overview";
  const expiryInfo = describeHostExpiry(h);
  const isHostProbing = probing || busyKey === `probe:${h.id}` || busyKey === `test:${h.id}`;
  const liveState = describeHostLiveState(h, probe, testResult, isHostProbing);
  const addrText = `${h.user}@${h.host}:${h.port}`;
  const uptimeZh = formatChineseUptime(probe?.uptime);
  const isProdHost = h.env_tag === "prod" || h.require_confirm;
  const isSessionApproved = Boolean(pool?.prod_approved) || (pool?.approved_hosts?.[h.id] ?? 0) > 0;
  const hostApprovedSec = pool?.approved_hosts?.[h.id] ?? 0;
  const canMountTerminal = !isProdHost || isSessionApproved || terminalConfirmed;
  const linkedProject = h.project_id ? store.fleet?.projects.find((p) => p.id === h.project_id) : undefined;

  const credentialHint =
    h.auth_mode === "password"
      ? h.has_secret
        ? "钥匙串密码已托管"
        : "尚未保存登录密码"
      : h.auth_mode === "key"
        ? h.key_path
          ? `密钥 ${shortenMiddlePath(h.key_path, 32)}${h.has_secret ? " · 口令已托管" : ""}`
          : "默认 SSH 密钥"
        : "本机 ssh-agent 认证";

  const hostKeyResult: (SSHTestResult & { host_key: NonNullable<SSHTestResult["host_key"]> }) | null =
    isHostKeyFailure(testResult)
      ? testResult
      : probe && !probe.reachable && probe.failure?.startsWith("host_key_") && probe.host_key
        ? {
            host_id: h.id,
            reachable: false,
            latency_ms: probe.latency_ms,
            failure: probe.failure,
            detail: probe.alert,
            host_key: probe.host_key,
          }
        : null;

  const probeOne = async () => {
    setBusyKey(`probe:${h.id}`);
    setProbing(true);
    setLocalError(null);
    try {
      const snap = await berthApi.probeSSHHost(h.id);
      if (snap && typeof snap.host_id === "string" && snap.host_id) {
        store.updateSSHProbe(snap);
      }
      await store.refreshSSH();
    } catch (err) {
      setLocalError(classifyError(err as Error));
    } finally {
      setProbing(false);
      setBusyKey(null);
    }
  };

  const testOne = async () => {
    setBusyKey(`test:${h.id}`);
    setLocalError(null);
    try {
      const res = await berthApi.testSSHHost(h.id);
      setTestResult(res);
      if (res.reachable) {
        store.showToast(`${h.name} 连通正常 · ${res.latency_ms} ms${res.banner ? ` · ${res.banner}` : ""}`);
      } else if (!isHostKeyFailure(res)) {
        if (res.failure === "auth") {
          setLocalError({
            kind: "blocked",
            message: `${h.name} 认证失败：主机密钥已通过校验，请检查密码、私钥或口令。${res.detail ? `（${res.detail}）` : ""}`,
          });
        } else if (res.failure === "config") {
          setLocalError({ kind: "business", message: `${h.name} 配置有误：${res.detail || "请检查主机配置"}` });
        } else {
          setLocalError({
            kind: "network",
            message: `${h.name} 网络不可达：${res.detail || "无法连接到目标主机"}`,
          });
        }
      }
    } catch (err) {
      setLocalError(classifyError(err as Error));
    } finally {
      setBusyKey(null);
    }
  };

  const trustHostKey = async (res: SSHTestResult) => {
    const hk = res.host_key;
    if (!hk?.plan_id || !hk.plan_digest) return;
    setBusyKey(`trust:${h.id}`);
    setLocalError(null);
    try {
      await berthApi.trustSSHHostKey(h.id, hk.plan_id, hk.plan_digest);
      store.showToast(`已信任 ${h.name} 的新主机指纹`);
      await testOne();
      await probeOne();
    } catch (err) {
      setLocalError(classifyError(err as Error));
    } finally {
      setBusyKey(null);
    }
  };

  const saveEditHost = async (testAfter: boolean) => {
    setBusyKey(testAfter ? `saveTestEdit:${h.id}` : `saveEdit:${h.id}`);
    setEditError(null);
    try {
      const saved = await berthApi.saveSSHHost(normalizeHostEntry(editDraft), editSecret);
      setEditing(false);
      setEditSecret("");
      setEditPasteKeyOpen(false);
      setEditPasteKeyContent("");
      await store.refreshSSH();
      if (testAfter) {
        await testOne();
      } else {
        store.showToast(`已保存 ${saved.name}`);
      }
    } catch (err) {
      setEditError(classifyError(err as Error));
    } finally {
      setBusyKey(null);
    }
  };

  const switchTab = (t: HostInnerTab) => {
    setCurTab(t);
    onTabChange?.(t);
  };

  const openRemoteFile = async (remotePath: string) => {
    setBusyKey(`sftpread:${h.id}:${remotePath}`);
    setLocalError(null);
    try {
      const file = await berthApi.readSSHRemoteFile(h.id, remotePath);
      setEditingRemoteFile({ ...file, draft: file.content });
    } catch (err) {
      setLocalError(classifyError(err as Error));
    } finally {
      setBusyKey(null);
    }
  };

  const executeSaveRemoteFile = async (remotePath: string, content: string) => {
    setBusyKey(`sftpwrite:${h.id}`);
    setLocalError(null);
    try {
      const res = await berthApi.writeSSHRemoteFile(h.id, remotePath, content, true, true);
      setEditingRemoteFile((cur) => (cur ? { ...cur, content, draft: content } : undefined));
      store.showToast(
        res.backup_path ? `已写入 ${res.remote_path}（备份 ${res.backup_path}）` : `已写入 ${res.remote_path}`,
      );
      const curDir = remoteDir?.path || parentPosixPath(remotePath);
      await loadRemoteDir(h.id, curDir);
    } catch (err) {
      setLocalError(classifyError(err as Error));
    } finally {
      setBusyKey(null);
    }
  };

  const triggerSaveRemoteFile = async (remotePath: string, content: string) => {
    if (isProdHost && !isSessionApproved) {
      setPendingProdExec({
        mode: "write_file",
        title: `修改远端文件 ${remotePath}`,
        command: `SFTP write ${remotePath} (自动备份 .berth-bak)`,
        remotePath,
        content,
      });
      return;
    }
    await executeSaveRemoteFile(remotePath, content);
  };

  const executeHostRun = async (command: string, recipeId = "", params: Record<string, string> = {}) => {
    setBusyKey(`exec:${h.id}`);
    setLocalError(null);
    try {
      const run = await berthApi.runRemoteRecipe(h.id, recipeId, command, params, true);
      setLastRun(run);
      store.showToast(`已启动远程任务：${run.title}`);
      await Promise.all([store.refreshActivityData(), store.refreshSSH()]);
    } catch (err) {
      setLocalError(classifyError(err as Error));
    } finally {
      setBusyKey(null);
    }
  };

  const triggerHostRun = async (title: string, command: string, recipeId = "", params: Record<string, string> = {}) => {
    if (isProdHost && !isSessionApproved) {
      setPendingProdExec({ mode: "recipe", title, command, recipeId, params });
      return;
    }
    await executeHostRun(command, recipeId, params);
  };

  const executeRollbackRecipe = async (recipeId: string, params: Record<string, string>) => {
    setBusyKey(`rollback:${h.id}:${recipeId}`);
    setLocalError(null);
    try {
      const run = await berthApi.rollbackRemoteRecipe(h.id, recipeId, params, true);
      setLastRun(run);
      store.showToast(`已启动配方回滚：${run.title}`);
      await Promise.all([store.refreshActivityData(), store.refreshSSH()]);
    } catch (err) {
      setLocalError(classifyError(err as Error));
    } finally {
      setBusyKey(null);
    }
  };

  const triggerRollbackRecipe = async (rc: RemoteRecipeSpec, params: Record<string, string>) => {
    const cmdDesc = rc.rollback_command || `恢复 .berth-bak 备份 (${(rc.backup_paths ?? []).join(", ")})`;
    if (isProdHost && !isSessionApproved) {
      setPendingProdExec({
        mode: "recipe_rollback",
        title: `回滚配方 · ${rc.title}`,
        command: cmdDesc,
        recipeId: rc.id,
        params,
      });
      return;
    }
    await executeRollbackRecipe(rc.id, params);
  };

  const executeQuickExec = async (command: string) => {
    setBusyKey(`quick:${h.id}`);
    setLocalError(null);
    try {
      const res = await berthApi.execSSHHost(h.id, command, true);
      setExecResult(res);
    } catch (err) {
      setLocalError(classifyError(err as Error));
    } finally {
      setBusyKey(null);
    }
  };

  const triggerQuickExec = async (command: string) => {
    const trimmed = command.trim();
    if (!trimmed) return;
    if (isProdHost && !isSessionApproved) {
      setPendingProdExec({ mode: "exec", title: "快速执行", command: trimmed });
      return;
    }
    await executeQuickExec(trimmed);
  };

  const executeUnitAction = async (
    kind: "systemd" | "docker",
    action: "start" | "stop" | "restart" | "reload" | "enable" | "disable",
    target: string,
  ) => {
    setBusyKey(`unit:${h.id}:${kind}:${target}:${action}`);
    setLocalError(null);
    try {
      const res = await berthApi.controlSSHHostUnit(h.id, kind, action, target, true);
      setUnitLog({ title: `${kind === "systemd" ? "服务" : "容器"} ${action} · ${target}`, result: res });
      store.showToast(`${target} ${action} 完成（退出码 ${res.exit_code}）`);
      await loadHostOps(h.id);
    } catch (err) {
      setLocalError(classifyError(err as Error));
    } finally {
      setBusyKey(null);
    }
  };

  const triggerUnitAction = async (
    kind: "systemd" | "docker",
    action: "start" | "stop" | "restart" | "reload" | "enable" | "disable",
    target: string,
  ) => {
    const command = kind === "systemd" ? `systemctl ${action} ${target}` : `docker ${action} ${target}`;
    const title = `${kind === "systemd" ? "服务" : "容器"} ${action} · ${target}`;
    if (isProdHost && !isSessionApproved) {
      setPendingProdExec({ mode: "unit", title, command, unitKind: kind, unitAction: action, target });
      return;
    }
    await executeUnitAction(kind, action, target);
  };

  const viewUnitLog = async (kind: "systemd" | "docker", target: string) => {
    const command =
      kind === "systemd" ? `journalctl -u ${target} -n 60 --no-pager` : `docker logs --tail 60 ${target}`;
    setBusyKey(`unitlog:${h.id}:${target}`);
    setLocalError(null);
    try {
      const res = await berthApi.execSSHHost(h.id, command, true);
      setUnitLog({ title: `${kind === "systemd" ? "服务日志" : "容器日志"} · ${target}`, result: res });
    } catch (err) {
      setLocalError(classifyError(err as Error));
    } finally {
      setBusyKey(null);
    }
  };

  const renderLastRunSummary = () => {
    if (!lastRun) return null;
    const liveRun = store.runs.find((r) => r.run_id === lastRun.run_id) ?? lastRun;
    const tone =
      liveRun.status === "succeeded"
        ? "ok"
        : liveRun.status === "failed" || liveRun.status === "interrupted"
          ? "danger"
          : liveRun.status === "running"
            ? "info"
            : "neutral";
    return (
      <div className="panel-inset">
        <SettingRow
          title={`最近任务：${liveRun.title}`}
          description={
            liveRun.error
              ? liveRun.error
              : liveRun.stage
                ? `阶段：${liveRun.stage}${liveRun.duration_ms ? ` · ${liveRun.duration_ms} ms` : ""}`
                : `任务 ID：${liveRun.run_id}`
          }
        >
          <StatusBadge tone={tone} label={liveRun.status} />
          <ActionButton size="sm" variant="secondary" onClick={() => void actionApi.show(liveRun.run_id)}>
            在活动窗口查看实时流
          </ActionButton>
        </SettingRow>
      </div>
    );
  };

  const renderUnitLogOutput = () => {
    if (!unitLog) return null;
    return (
      <div className="panel-inset">
        <div className="workspace-stack">
          <div className="toolbar-row">
            <strong>{unitLog.title}</strong>
            <StatusBadge
              tone={unitLog.result.exit_code === 0 ? "ok" : "danger"}
              label={`退出码 ${unitLog.result.exit_code}`}
            />
            <span className="collection-note tabular-nums">{unitLog.result.duration_ms} ms</span>
            <span className="toolbar-spacer" />
            <ActionButton size="sm" variant="ghost" onClick={() => setUnitLog(undefined)}>
              收起
            </ActionButton>
          </div>
          <pre className="log-terminal">{unitLog.result.output || "(无输出)"}</pre>
        </div>
      </div>
    );
  };

  return (
    <div className="workspace-stack">
      <FeedbackBanner error={localError} onDismiss={() => setLocalError(null)} />

      {/* 顶栏：主机身份与显式操作（含显式「编辑」按钮） */}
      <SurfacePanel>
        <div className="toolbar-row" style={{ justifyContent: "space-between" }}>
          <div className="toolbar-row" style={{ minWidth: 0, flex: 1 }}>
            <DistroBadge distroId={probe?.distro_id} osText={probe?.os} dotTone={liveState.tone} />
            <div style={{ minWidth: 0 }}>
              <div className="toolbar-row">
                <strong>{h.name}</strong>
                <TagPill
                  tone={envTagTone(h.env_tag)}
                  label={envLabel(h.env_tag)}
                  title={describeHostEnvTooltip(h.env_tag, h.require_confirm)}
                />
                {expiryInfo?.urgent ? (
                  <StatusBadge tone={expiryInfo.tone} label={expiryInfo.label} tooltip={expiryInfo.tooltip} />
                ) : null}
                {hostApprovedSec > 0 ? (
                  <TagPill
                    tone="accent"
                    label={`免审 ${Math.max(1, Math.ceil(hostApprovedSec / 60))}m`}
                    title={`当前会话已临时批准该主机免二次确认（剩余约 ${Math.max(1, Math.ceil(hostApprovedSec / 60))} 分钟）`}
                  />
                ) : null}
                <HostStatusPill host={h} probe={probe} testRes={testResult} probing={isHostProbing} />
              </div>
              <div className="collection-note tabular-nums">
                {addrText}
                {h.group ? ` · ${h.group}` : ""}
                {probe?.os ? ` · ${probe.os}` : ""}
                {linkedProject ? ` · 项目 ${linkedProject.name || linkedProject.id}` : ""}
              </div>
            </div>
          </div>

          <div className="toolbar-row">
            <ActionButton size="sm" variant="ghost" busy={busyKey === `test:${h.id}`} onClick={() => void testOne()}>
              测连
            </ActionButton>
            <ActionButton size="sm" variant="ghost" busy={isHostProbing} onClick={() => void probeOne()}>
              探测
            </ActionButton>
            <ActionButton
              size="sm"
              variant={editing ? "secondary" : "ghost"}
              onClick={() => (editing ? setEditing(false) : startEdit(h))}
            >
              {editing ? "收起编辑" : "编辑"}
            </ActionButton>
            <ActionButton size="sm" variant="secondary" onClick={() => store.openHostWorkbench(h.id)}>
              终端
            </ActionButton>
            <IconButton
              icon="menu"
              label={`更多操作 · ${h.name}`}
              expanded={Boolean(hostMenu)}
              onClick={(e) => {
                e.preventDefault();
                e.stopPropagation();
                setHostMenu(menuAnchor(e));
              }}
            />
          </div>
        </div>
      </SurfacePanel>

      {hostKeyResult ? (
        <SSHHostKeyPanel
          hostName={h.name}
          result={hostKeyResult}
          busy={busyKey === `trust:${h.id}`}
          onTrust={() => void trustHostKey(hostKeyResult)}
        />
      ) : null}

      <InlineCollapse open={editing}>
        <SurfacePanel
          title="编辑主机配置"
          actions={<CopyPill label="复制 ssh 命令" value={buildSSHCommand(h)} />}
        >
          <div className="workspace-stack">
            <div className="toolbar-row">
              <Tooltip label={describeHostAuthTooltip(h)}>
                <span className="slot-role-pill">{credentialHint}</span>
              </Tooltip>
            </div>
            <FeedbackBanner error={editError} onDismiss={() => setEditError(null)} />
            <HostFormFields
              draft={editDraft}
              onDraftChange={setEditDraft}
              projectOptions={projectOptions}
              secretInput={editSecret}
              onSecretInputChange={setEditSecret}
              hasExistingSecret={h.has_secret}
              isEdit
              pasteKeyOpen={editPasteKeyOpen}
              onTogglePasteKey={() => setEditPasteKeyOpen((v) => !v)}
              pasteKeyName={editPasteKeyName}
              onPasteKeyNameChange={setEditPasteKeyName}
              pasteKeyContent={editPasteKeyContent}
              onPasteKeyContentChange={setEditPasteKeyContent}
              busyKey={busyKey}
              onPickKey={() => {
                setBusyKey(`pickKey:${h.id}`);
                setEditError(null);
                void berthApi
                  .pickAndImportSSHKey(editDraft.name.trim() || editDraft.host.trim())
                  .then((res) => {
                    if (!res) return;
                    setEditDraft((cur) => ({ ...cur, key_path: res.key_path }));
                    store.showToast(
                      res.encrypted
                        ? `已导入加密私钥 ${res.file_name}，请填写口令`
                        : `已导入托管私钥 ${res.file_name}`,
                    );
                  })
                  .catch((e) => setEditError(classifyError(e as Error)))
                  .finally(() => setBusyKey(null));
              }}
              onImportPasteKey={() => {
                setBusyKey(`importPasteKey:${h.id}`);
                setEditError(null);
                void berthApi
                  .importSSHKeyContent(
                    editPasteKeyName.trim() || "imported_key",
                    editPasteKeyContent,
                    editDraft.name.trim() || editDraft.host.trim(),
                  )
                  .then((res) => {
                    setEditDraft((cur) => ({ ...cur, key_path: res.key_path }));
                    setEditPasteKeyContent("");
                    setEditPasteKeyOpen(false);
                    store.showToast(
                      res.encrypted
                        ? `已导入加密私钥 ${res.file_name}，请填写口令`
                        : `已导入托管私钥 ${res.file_name}`,
                    );
                  })
                  .catch((e) => setEditError(classifyError(e as Error)))
                  .finally(() => setBusyKey(null));
              }}
              onCancel={() => {
                setEditing(false);
                setEditSecret("");
                setEditError(null);
              }}
              onSave={() => void saveEditHost(false)}
              onSaveAndTest={() => void saveEditHost(true)}
            />
          </div>
        </SurfacePanel>
      </InlineCollapse>

      <SegmentedPicker
        size="sm"
        ariaLabel={`${h.name} 运维页签`}
        value={resolvedTab}
        onChange={switchTab}
        options={dynamicTabs}
      />

      <div key={resolvedTab} className="workspace-stack pane-stage-enter">
      {resolvedTab === "overview" ? (
        <div className="workspace-stack">
          {expiryInfo?.urgent ? (
            <div className="panel-inset">
              <SettingRow
                title={`VPS 生命周期提醒：${h.name}（${expiryInfo.label}）`}
                description={[
                  h.provider ? `厂商：${h.provider}` : "",
                  h.expires_at ? `到期日：${h.expires_at}` : "",
                  "可一键前往续费，或使用零停机流式迁移将整机 Compose 与反代站点热迁至新服务器",
                ]
                  .filter(Boolean)
                  .join(" · ")}
              >
                {h.renew_url ? (
                  <ActionButton
                    size="sm"
                    variant="primary"
                    onClick={() =>
                      void berthApi
                        .launchOpener("system", h.project_id ?? "", "", 0, h.id, h.renew_url)
                        .catch((e) => setLocalError(classifyError(e as Error)))
                    }
                  >
                    立即续费
                  </ActionButton>
                ) : null}
                <ActionButton
                  size="sm"
                  variant="secondary"
                  onClick={() => {
                    store.setActiveSSHHostId(h.id);
                    store.setHostsTab("backup");
                  }}
                >
                  零停机迁出
                </ActionButton>
              </SettingRow>
            </div>
          ) : null}

          {probe?.reachable ? (
            <>
              <HostStatusRings probe={probe} hostName={h.name} />

              <div className="ssh-jump-pills" role="group" aria-label={`${h.name} 运维模块快捷直达`}>
                <button type="button" className="ssh-jump-pill ctrl-focus" onClick={() => switchTab("docker")}>
                  <span>容器与编排</span>
                  <StatusBadge
                    tone="info"
                    label={`${probe.running_containers ?? opsSnapshot?.containers.filter((c) => c.state === "running").length ?? 0} 运行中`}
                  />
                </button>
                <button type="button" className="ssh-jump-pill ctrl-focus" onClick={() => switchTab("sites")}>
                  <span>站点与反代</span>
                  <StatusBadge
                    tone={caps.has("caddy") || caps.has("nginx") ? "ok" : "neutral"}
                    label={
                      caps.has("caddy")
                        ? "Caddy"
                        : caps.has("nginx")
                          ? "Nginx"
                          : probe.panel?.label || "免面板就绪"
                    }
                  />
                </button>
                <button type="button" className="ssh-jump-pill ctrl-focus" onClick={() => switchTab("services")}>
                  <span>系统服务</span>
                  <StatusBadge
                    tone="ok"
                    label={`${probe.running_services ?? opsSnapshot?.services.filter((s) => s.sub === "running").length ?? 0} 活跃`}
                  />
                </button>
                <button type="button" className="ssh-jump-pill ctrl-focus" onClick={() => switchTab("firewall")}>
                  <span>防火墙与端口</span>
                  <StatusBadge tone="neutral" label={`${probe.listening_ports ?? opsSnapshot?.ports.length ?? 0} 监听`} />
                </button>
              </div>

              <div className="ssh-sys-matrix">
                <SurfacePanel
                  title="系统信息与内核调优"
                  actions={
                    <>
                      <ActionButton
                        size="sm"
                        variant="ghost"
                        busy={busyKey === `tune:${h.id}:clean`}
                        onClick={() => {
                          setBusyKey(`tune:${h.id}:clean`);
                          void berthApi
                            .applySSHSystemTuning(h.id, "clean_system", "", true)
                            .then(() => {
                              store.showToast("已清理远端系统日志与包缓存");
                              return probeOne();
                            })
                            .catch((e) => setLocalError(classifyError(e as Error)))
                            .finally(() => setBusyKey(null));
                        }}
                      >
                        清理系统缓存
                      </ActionButton>
                      <ActionButton size="sm" variant="ghost" busy={isHostProbing} onClick={() => void probeOne()}>
                        重新探测
                      </ActionButton>
                    </>
                  }
                >
                  <div className="ssh-kv-grid">
                    <span className="ssh-kv-label">主机名</span>
                    <span className="ssh-kv-value tabular-nums">{probe.hostname || h.name}</span>

                    <span className="ssh-kv-label">发行版与内核</span>
                    <span className="ssh-kv-value tabular-nums">
                      {[probe.os, probe.kernel, probe.arch].filter(Boolean).join(" · ") || "Linux"}
                    </span>

                    <span className="ssh-kv-label">CPU 架构</span>
                    <span className="ssh-kv-value tabular-nums">
                      {probe.cpu_model
                        ? `${probe.cpu_model}${probe.cpu_cores ? ` (${probe.cpu_cores} 核)` : ""}`
                        : `${probe.cpu_cores ?? 1} 核`}
                    </span>

                    <span className="ssh-kv-label">主网卡与延迟</span>
                    <span className="ssh-kv-value tabular-nums">
                      {probe.primary_ip || h.host} · {probe.latency_ms} ms
                      {uptimeZh ? ` · 在线 ${uptimeZh}` : ""}
                    </span>

                    <span className="ssh-kv-label">TCP 拥塞控制</span>
                    <span className="toolbar-row">
                      <StatusBadge
                        tone={probe.tcp_congestion === "bbr" ? "ok" : "neutral"}
                        label={probe.tcp_congestion || "默认"}
                      />
                      {probe.tcp_congestion !== "bbr" ? (
                        <ActionButton
                          size="sm"
                          variant="secondary"
                          busy={busyKey === `tune:${h.id}:bbr`}
                          onClick={() => {
                            setBusyKey(`tune:${h.id}:bbr`);
                            void berthApi
                              .applySSHSystemTuning(h.id, "enable_bbr", "", true)
                              .then(() => {
                                store.showToast("已开启 TCP BBR 拥塞控制");
                                return probeOne();
                              })
                              .catch((e) => setLocalError(classifyError(e as Error)))
                              .finally(() => setBusyKey(null));
                          }}
                        >
                          一键开启 BBR
                        </ActionButton>
                      ) : null}
                    </span>

                    <span className="ssh-kv-label">Swap 交换分区</span>
                    <span className="toolbar-row">
                      <span className="ssh-kv-value tabular-nums">
                        {probe.swap_total_mb && probe.swap_total_mb > 0
                          ? `${probe.swap_used_mb ?? 0} / ${probe.swap_total_mb} MB`
                          : "未配置"}
                      </span>
                      {!probe.swap_total_mb || probe.swap_total_mb <= 0 ? (
                        <ActionButton
                          size="sm"
                          variant="secondary"
                          busy={busyKey === `tune:${h.id}:swap`}
                          onClick={() => {
                            setBusyKey(`tune:${h.id}:swap`);
                            void berthApi
                              .applySSHSystemTuning(h.id, "configure_swap", "2048", true)
                              .then(() => {
                                store.showToast("已创建并挂载 2 GB Swap 交换文件");
                                return probeOne();
                              })
                              .catch((e) => setLocalError(classifyError(e as Error)))
                              .finally(() => setBusyKey(null));
                          }}
                        >
                          配置 2G Swap
                        </ActionButton>
                      ) : null}
                    </span>
                  </div>
                </SurfacePanel>

                <SurfacePanel
                  title="面板接管与目录识别"
                  actions={
                    <ActionButton
                      size="sm"
                      variant="secondary"
                      onClick={() => {
                        store.setActiveSSHHostId(h.id);
                        store.setHostsTab("sftp");
                      }}
                    >
                      双栏 SFTP
                    </ActionButton>
                  }
                >
                  <div className="workspace-stack" style={{ gap: "var(--space-3)" }}>
                    {probe.panel || panelDetails[h.id]?.detected
                      ? (() => {
                          const pInfo = panelDetails[h.id];
                          const pLabel = pInfo?.label || probe.panel?.label || "远程面板";
                          const pActive = pInfo ? pInfo.active : Boolean(probe.panel?.active);
                          const pBase = pInfo?.base_dir || probe.panel?.base_dir || "";
                          const pPort = pInfo?.port || probe.panel?.port;
                          return (
                            <div className="panel-inset">
                              <div className="workspace-stack" style={{ gap: "var(--space-2)" }}>
                                <div className="toolbar-row">
                                  <strong>{pLabel}</strong>
                                  <StatusBadge tone={pActive ? "ok" : "info"} label={pActive ? "面板运行中" : "面板已停用"} />
                                  {pPort ? <span className="collection-note tabular-nums">:{pPort}</span> : null}
                                  {pBase ? (
                                    <Tooltip label={`面板安装目录：${pBase}`}>
                                      <code className="collection-note">{pBase}</code>
                                    </Tooltip>
                                  ) : null}
                                </div>
                                {pInfo?.entry_note ? (
                                  <pre className="log-terminal" style={{ maxHeight: "var(--chart-h-sm)" }}>
                                    {pInfo.entry_note}
                                  </pre>
                                ) : null}
                                <div className="toolbar-row">
                                  <ActionButton
                                    size="sm"
                                    variant="primary"
                                    busy={busyKey === `panel:${h.id}:tunnel`}
                                    onClick={() => {
                                      setBusyKey(`panel:${h.id}:tunnel`);
                                      void berthApi
                                        .controlSSHRemotePanel(h.id, "tunnel_open", true)
                                        .then((det) => {
                                          setPanelDetails((cur) => ({ ...cur, [h.id]: det }));
                                          if (det.tunnel_url) {
                                            store.showToast(`已建立面板安全隧道 ${det.tunnel_url}`);
                                            return berthApi.launchOpener(
                                              "system",
                                              h.project_id ?? "",
                                              "",
                                              0,
                                              h.id,
                                              det.tunnel_url,
                                            );
                                          }
                                          return undefined;
                                        })
                                        .catch((e) => setLocalError(classifyError(e as Error)))
                                        .finally(() => setBusyKey(null));
                                    }}
                                  >
                                    隧道打开面板
                                  </ActionButton>
                                  <ActionButton
                                    size="sm"
                                    variant="ghost"
                                    busy={busyKey === `panel:${h.id}:entry`}
                                    onClick={() => {
                                      setBusyKey(`panel:${h.id}:entry`);
                                      void berthApi
                                        .controlSSHRemotePanel(h.id, "inspect_entry", true)
                                        .then((det) => setPanelDetails((cur) => ({ ...cur, [h.id]: det })))
                                        .catch((e) => setLocalError(classifyError(e as Error)))
                                        .finally(() => setBusyKey(null));
                                    }}
                                  >
                                    入口信息
                                  </ActionButton>
                                  <ActionButton
                                    size="sm"
                                    variant="secondary"
                                    busy={busyKey === `panel:${h.id}:toggle`}
                                    onClick={() => {
                                      setBusyKey(`panel:${h.id}:toggle`);
                                      const act = pActive ? "stop_panel_only" : "start_panel";
                                      void berthApi
                                        .controlSSHRemotePanel(h.id, act, true)
                                        .then((det) => {
                                          setPanelDetails((cur) => ({ ...cur, [h.id]: det }));
                                          store.showToast(
                                            pActive
                                              ? "已停用面板守护进程（底层容器与网站不受影响）"
                                              : "已重新启动远程面板服务",
                                          );
                                          return probeOne();
                                        })
                                        .catch((e) => setLocalError(classifyError(e as Error)))
                                        .finally(() => setBusyKey(null));
                                    }}
                                  >
                                    {pActive ? "仅停面板" : "启动面板"}
                                  </ActionButton>
                                </div>
                              </div>
                            </div>
                          );
                        })()
                      : (
                        <div className="collection-note">
                          免面板运行 · 已识别：{capabilityList.length > 0 ? capabilityList.join(" · ") : "基础 Shell"}
                        </div>
                      )}

                    <div className="panel-inset">
                      <div className="workspace-stack" style={{ gap: "var(--space-2)" }}>
                        <strong>非标目录与资产识别</strong>
                        <span className="collection-note">
                          自编译网关、自定义编排目录或数据库脚本可由外部 Agent 只读扫描并保存规则。
                        </span>
                        <div className="toolbar-row">
                          <Select
                            label="选择勘察 Agent"
                            value={selectedAgent || store.detectedAgents?.find((a) => a.installed)?.id || "claude"}
                            options={
                              store.detectedAgents && store.detectedAgents.length > 0
                                ? store.detectedAgents.map((a) => ({
                                    value: a.id,
                                    label: `${a.label}${a.installed ? "" : " (未安装)"}`,
                                  }))
                                : [
                                    { value: "claude", label: "Claude Code" },
                                    { value: "codex", label: "Codex CLI" },
                                    { value: "gemini", label: "Gemini CLI" },
                                  ]
                            }
                            onChange={setSelectedAgent}
                          />
                          <ActionButton
                            size="sm"
                            variant="secondary"
                            busy={busyKey === `agentdiscover:${h.id}`}
                            onClick={() => {
                              const aid =
                                selectedAgent || store.detectedAgents?.find((a) => a.installed)?.id || "claude";
                              setBusyKey(`agentdiscover:${h.id}`);
                              void berthApi
                                .discoverSSHAssetsWithAgent(aid, h.id, true)
                                .then((run) => {
                                  setLastRun(run);
                                  store.showToast(`已启动 Agent 资产勘察：${run.title}`);
                                  return store.refreshActivityData();
                                })
                                .catch((e) => setLocalError(classifyError(e as Error)))
                                .finally(() => setBusyKey(null));
                            }}
                          >
                            Agent 识别目录
                          </ActionButton>
                          <ActionButton
                            size="sm"
                            variant="ghost"
                            onClick={() => {
                              store.setActiveSSHHostId(h.id);
                              store.setHostsTab("backup");
                            }}
                          >
                            备份与迁移
                          </ActionButton>
                        </div>
                      </div>
                    </div>
                  </div>
                </SurfacePanel>
              </div>

              <HostNetTrafficChart probe={probe} hostName={h.name} />
            </>
          ) : (
            <EmptyState
              summary={probe && !probe.reachable ? probe.alert || "探测不可达，请核对凭据或主机指纹" : "尚未探测主机负载"}
              actionLabel={probe ? "重新探测" : "立即探测"}
              onAction={() => void probeOne()}
            />
          )}

          <SSHHardeningPanel host={h} probe={probe} compact />

          {h.note ? (
            <div className="panel-inset">
              <div className="workspace-stack" style={{ gap: "var(--space-1)" }}>
                <div className="toolbar-row">
                  <strong>运维说明 · Agent 上下文</strong>
                  <span className="toolbar-spacer" />
                  <ActionButton size="sm" variant="ghost" onClick={() => startEdit(h)}>
                    编辑说明
                  </ActionButton>
                </div>
                <pre
                  className="collection-note"
                  style={{
                    margin: 0,
                    whiteSpace: "pre-wrap",
                    maxHeight: "var(--ssh-note-max-h)",
                    overflowY: "auto",
                  }}
                >
                  {h.note}
                </pre>
              </div>
            </div>
          ) : null}

          {testResult ? (
            <div className="panel-inset">
              <SettingRow
                title="最近测连"
                description={testResult.banner || testResult.detail || `${h.host}:${h.port}`}
              >
                <StatusBadge
                  tone={testResult.reachable ? "ok" : "danger"}
                  label={testResult.reachable ? `连通 · ${testResult.latency_ms} ms` : failureLabel(testResult.failure)}
                  tooltip={`${addrText}${testResult.banner ? ` · ${testResult.banner}` : testResult.detail ? ` · ${testResult.detail}` : ""}`}
                />
              </SettingRow>
            </div>
          ) : null}

          <div className="panel-inset">
            <SettingRow title="SSH 认证与 Agent 免审" description={credentialHint}>
              <CopyPill label="ssh 命令" value={buildSSHCommand(h)} />
              {isProdHost ? (
                hostApprovedSec > 0 ? (
                  <ActionButton
                    size="sm"
                    variant="ghost"
                    busy={busyKey === `revokeHost:${h.id}`}
                    onClick={() => {
                      setBusyKey(`revokeHost:${h.id}`);
                      void berthApi
                        .revokeSSHSessionApproval(`host:${h.id}`)
                        .then(() => store.refreshSSH())
                        .then(() => store.showToast(`已收回 ${h.name} 的免审批准`))
                        .catch((e) => setLocalError(classifyError(e as Error)))
                        .finally(() => setBusyKey(null));
                    }}
                  >
                    收回本机免审
                  </ActionButton>
                ) : !pool?.prod_approved ? (
                  <ActionButton
                    size="sm"
                    variant="secondary"
                    busy={busyKey === `grantHost:${h.id}`}
                    onClick={() => {
                      setBusyKey(`grantHost:${h.id}`);
                      void berthApi
                        .grantSSHSessionApproval(30, `host:${h.id}`)
                        .then(() => store.refreshSSH())
                        .then(() => store.showToast(`已批准 ${h.name} 30 分钟免审`))
                        .catch((e) => setLocalError(classifyError(e as Error)))
                        .finally(() => setBusyKey(null));
                    }}
                  >
                    批准该机 30 分钟
                  </ActionButton>
                ) : null
              ) : null}
              {h.auth_mode === "password" ? (
                <ActionButton
                  size="sm"
                  variant="secondary"
                  title="生成 ed25519 密钥并追加到远端 authorized_keys，升级为免密密钥登录"
                  busy={busyKey === `ed25519:${h.id}`}
                  onClick={() => setDeployKeyOpen(true)}
                >
                  部署托管密钥
                </ActionButton>
              ) : (
                <StatusBadge tone="ok" label="密钥 / Agent 就绪" tooltip={describeHostAuthTooltip(h)} />
              )}
            </SettingRow>
          </div>
        </div>
      ) : null}

      {resolvedTab === "terminal" ? (
        <div className="workspace-stack">
          <div className="toolbar-row">
            <TextField
              type="text"
              style={{ flex: 1 }}
              aria-label="远程执行命令"
              placeholder="输入单条命令（如 df -h 或 docker ps）就地查看输出…"
              value={cmdDraft}
              onChange={(e) => setCmdDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && cmdDraft.trim()) {
                  e.preventDefault();
                  void triggerQuickExec(cmdDraft);
                }
              }}
            />
            <ActionButton
              size="sm"
              variant="primary"
              disabled={!cmdDraft.trim()}
              busy={busyKey === `quick:${h.id}`}
              onClick={() => void triggerQuickExec(cmdDraft)}
            >
              快速执行
            </ActionButton>
            <ActionButton
              size="sm"
              variant="secondary"
              onClick={() =>
                void berthApi.openSSHTerminalWindow(h.id).catch((e) => setLocalError(classifyError(e as Error)))
              }
            >
              独立窗口
            </ActionButton>
            <ActionButton
              size="sm"
              variant="ghost"
              onClick={() =>
                void berthApi.openSSHHostSystemTerminal(h.id).catch((e) => setLocalError(classifyError(e as Error)))
              }
            >
              系统终端
            </ActionButton>
          </div>

          {execResult ? (
            <div className="panel-inset">
              <div className="workspace-stack">
                <div className="toolbar-row">
                  <CopyPill label={`$ ${execResult.command}`} value={execResult.command} />
                  <StatusBadge
                    tone={execResult.exit_code === 0 ? "ok" : "danger"}
                    label={`退出码 ${execResult.exit_code}`}
                  />
                  <span className="collection-note tabular-nums">{execResult.duration_ms} ms</span>
                  <span className="toolbar-spacer" />
                  <ActionButton size="sm" variant="ghost" onClick={() => setExecResult(undefined)}>
                    清除输出
                  </ActionButton>
                </div>
                <pre className="log-terminal">{execResult.output || "(无输出)"}</pre>
              </div>
            </div>
          ) : null}

          {canMountTerminal ? (
            <Suspense fallback={<SkeletonRows rows={4} />}>
              <LazySSHTerminal
                hostId={h.id}
                hostName={h.name}
                confirmed
                onPopout={() =>
                  void berthApi.openSSHTerminalWindow(h.id).catch((e) => setLocalError(classifyError(e as Error)))
                }
              />
            </Suspense>
          ) : (
            <div className="panel-inset">
              <SettingRow
                title={`生产主机确认：${h.name}`}
                description="该主机标记为生产环境或需强制确认，打开交互式 PTY 终端前请先核对目标主机。"
              >
                <ActionButton size="sm" variant="danger" onClick={() => setTerminalConfirmed(true)}>
                  确认打开交互终端
                </ActionButton>
                <ActionButton
                  size="sm"
                  variant="secondary"
                  onClick={() => {
                    void berthApi
                      .grantSSHSessionApproval(30, `host:${h.id}`)
                      .then(() => {
                        setTerminalConfirmed(true);
                        return store.refreshSSH();
                      })
                      .catch((e) => setLocalError(classifyError(e as Error)));
                  }}
                >
                  批准该机 30 分钟
                </ActionButton>
              </SettingRow>
            </div>
          )}
        </div>
      ) : null}

      {resolvedTab === "files" ? (
        <div className="workspace-stack">
          <div className="toolbar-row">
            <TextField
              type="text"
              className="tabular-nums"
              style={{ flex: 1 }}
              aria-label="远端目录路径"
              placeholder="输入远端目录路径（如 /etc/nginx 或 /opt）"
              value={dirPathDraft}
              onChange={(e) => setDirPathDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  void loadRemoteDir(h.id, dirPathDraft.trim() || ".");
                }
              }}
            />
            <ActionButton
              size="sm"
              variant="secondary"
              busy={sftpLoading}
              onClick={() => void loadRemoteDir(h.id, dirPathDraft.trim() || ".")}
            >
              前往
            </ActionButton>
            <ActionButton
              size="sm"
              variant="ghost"
              disabled={sftpLoading}
              onClick={() => void loadRemoteDir(h.id, parentPosixPath(remoteDir?.path ?? "/"))}
            >
              上级目录
            </ActionButton>
            <ActionButton size="sm" variant="secondary" onClick={() => setMkdirOpen((v) => !v)}>
              新建目录
            </ActionButton>
            <ActionButton
              size="sm"
              variant="primary"
              busy={busyKey === `sftpupload:${h.id}`}
              onClick={() => {
                const targetDir = remoteDir?.path || ".";
                setBusyKey(`sftpupload:${h.id}`);
                setLocalError(null);
                void berthApi
                  .pickAndUploadSSHFile(h.id, targetDir, true)
                  .then((res) => {
                    if (res) {
                      store.showToast(`已上传至 ${res.remote_path}（${formatRemoteBytes(res.bytes)}）`);
                      return loadRemoteDir(h.id, targetDir);
                    }
                    return undefined;
                  })
                  .catch((err) => setLocalError(classifyError(err as Error)))
                  .finally(() => setBusyKey(null));
              }}
            >
              上传文件
            </ActionButton>
          </div>

          <InlineCollapse open={mkdirOpen}>
            <div className="panel-inset">
              <div className="toolbar-row">
                <TextField
                  type="text"
                  style={{ flex: 1 }}
                  aria-label="新建远端目录名"
                  placeholder="输入新目录名或绝对路径（如 releases）"
                  value={mkdirDraft}
                  onChange={(e) => setMkdirDraft(e.target.value)}
                />
                <ActionButton
                  size="sm"
                  variant="primary"
                  disabled={!mkdirDraft.trim()}
                  busy={busyKey === `mkdir:${h.id}`}
                  onClick={() => {
                    const rawName = mkdirDraft.trim();
                    if (!rawName) return;
                    const baseDir = remoteDir?.path || ".";
                    const fullPath = rawName.startsWith("/") ? rawName : `${baseDir.replace(/\/+$/, "")}/${rawName}`;
                    setBusyKey(`mkdir:${h.id}`);
                    void berthApi
                      .mkdirSSHRemote(h.id, fullPath, true)
                      .then(() => {
                        setMkdirDraft("");
                        setMkdirOpen(false);
                        store.showToast(`已创建目录 ${fullPath}`);
                        return loadRemoteDir(h.id, baseDir);
                      })
                      .catch((e) => setLocalError(classifyError(e as Error)))
                      .finally(() => setBusyKey(null));
                  }}
                >
                  创建
                </ActionButton>
              </div>
            </div>
          </InlineCollapse>

          {renameTarget ? (
            <div className="panel-inset">
              <div className="toolbar-row">
                <strong>重命名远端路径：</strong>
                <TextField
                  type="text"
                  style={{ flex: 1 }}
                  aria-label="远端新路径"
                  value={renameTarget.draft}
                  onChange={(e) => setRenameTarget({ ...renameTarget, draft: e.target.value })}
                />
                <ActionButton
                  size="sm"
                  variant="primary"
                  busy={busyKey === "sftprename"}
                  onClick={() => {
                    setBusyKey("sftprename");
                    void berthApi
                      .renameSSHRemote(h.id, renameTarget.oldPath, renameTarget.draft.trim(), true)
                      .then(() => {
                        setRenameTarget(null);
                        store.showToast("已完成重命名");
                        return loadRemoteDir(h.id, remoteDir?.path || ".");
                      })
                      .catch((e) => setLocalError(classifyError(e as Error)))
                      .finally(() => setBusyKey(null));
                  }}
                >
                  确认重命名
                </ActionButton>
                <ActionButton size="sm" variant="ghost" onClick={() => setRenameTarget(null)}>
                  取消
                </ActionButton>
              </div>
            </div>
          ) : null}

          {chmodTarget ? (
            <div className="panel-inset">
              <div className="toolbar-row">
                <Tooltip label={chmodTarget.path}>
                  <strong>修改权限 ({chmodTarget.path})：</strong>
                </Tooltip>
                <TextField
                  type="text"
                  className="tabular-nums"
                  aria-label="八进制权限模式"
                  placeholder="如 0644 或 0755"
                  value={chmodTarget.draft}
                  onChange={(e) => setChmodTarget({ ...chmodTarget, draft: e.target.value })}
                />
                <ActionButton
                  size="sm"
                  variant="primary"
                  busy={busyKey === "sftpchmod"}
                  onClick={() => {
                    setBusyKey("sftpchmod");
                    void berthApi
                      .chmodSSHRemote(h.id, chmodTarget.path, chmodTarget.draft.trim(), true)
                      .then(() => {
                        setChmodTarget(null);
                        store.showToast("已更新远端文件权限");
                        return loadRemoteDir(h.id, remoteDir?.path || ".");
                      })
                      .catch((e) => setLocalError(classifyError(e as Error)))
                      .finally(() => setBusyKey(null));
                  }}
                >
                  应用权限
                </ActionButton>
                <ActionButton size="sm" variant="ghost" onClick={() => setChmodTarget(null)}>
                  取消
                </ActionButton>
              </div>
            </div>
          ) : null}

          <div className="toolbar-row">
            <span className="collection-note">快捷目录：</span>
            {[".", "/etc", "/etc/caddy", "/etc/nginx", "/opt", "/www/wwwroot", "/var/log"].map((quickDir) => (
              <ActionButton
                key={quickDir}
                size="sm"
                variant="ghost"
                onClick={() => {
                  setFileSearchResults(null);
                  void loadRemoteDir(h.id, quickDir);
                }}
              >
                {quickDir === "." ? "主目录" : quickDir}
              </ActionButton>
            ))}
            <span className="toolbar-spacer" />
            <SearchField
              value={fileSearchKeyword}
              onChange={setFileSearchKeyword}
              label={`在 ${h.name} 当前目录搜索文件`}
              placeholder="按文件名深度搜索…"
            />
            <ActionButton
              size="sm"
              variant="ghost"
              disabled={!fileSearchKeyword.trim()}
              busy={busyKey === `fsearch:${h.id}`}
              onClick={() => {
                const kw = fileSearchKeyword.trim();
                if (!kw) return;
                setBusyKey(`fsearch:${h.id}`);
                void berthApi
                  .searchSSHRemoteFiles(h.id, remoteDir?.path || ".", kw)
                  .then((list) => setFileSearchResults(list))
                  .catch((e) => setLocalError(classifyError(e as Error)))
                  .finally(() => setBusyKey(null));
              }}
            >
              搜索
            </ActionButton>
            {fileSearchResults ? (
              <ActionButton size="sm" variant="ghost" onClick={() => setFileSearchResults(null)}>
                退出搜索 ({fileSearchResults.length})
              </ActionButton>
            ) : null}
          </div>

          <InlineCollapse open={Boolean(editingRemoteFile)}>
            {editingRemoteFile ? (
              <SurfacePanel
                title={`编辑远端文件 · ${editingRemoteFile.path}`}
                meta={`${formatRemoteBytes(editingRemoteFile.size)} · 保存自动备份 .berth-bak`}
                actions={
                  <>
                    <ActionButton size="sm" variant="ghost" onClick={() => setEditingRemoteFile(undefined)}>
                      关闭编辑器
                    </ActionButton>
                    <ActionButton
                      size="sm"
                      variant="primary"
                      disabled={Boolean(editingRemoteFile.binary) || editingRemoteFile.draft === editingRemoteFile.content}
                      disabledReason={
                        editingRemoteFile.binary
                          ? "二进制文件不支持文本编辑，请使用下载或上传替换"
                          : editingRemoteFile.draft === editingRemoteFile.content
                            ? "文件内容尚未修改"
                            : undefined
                      }
                      busy={busyKey === `sftpwrite:${h.id}`}
                      onClick={() => void triggerSaveRemoteFile(editingRemoteFile.path, editingRemoteFile.draft)}
                    >
                      备份并保存
                    </ActionButton>
                  </>
                }
              >
                {editingRemoteFile.binary ? (
                  <EmptyState summary="检测到二进制文件，为避免损坏已禁用文本编辑，请使用下载或上传替换。" />
                ) : (
                  <TextAreaField
                    rows={12}
                    className="tabular-nums"
                    aria-label="远端文件内容编辑"
                    value={editingRemoteFile.draft}
                    onChange={(e) =>
                      setEditingRemoteFile((cur) => (cur ? { ...cur, draft: e.target.value } : undefined))
                    }
                  />
                )}
              </SurfacePanel>
            ) : null}
          </InlineCollapse>

          {sftpLoading && !remoteDir ? (
            <SkeletonRows rows={4} />
          ) : !remoteDir ? (
            <EmptyState
              summary="通过 SFTP 浏览远端目录、上传下载产物或备份编辑配置文件"
              actionLabel="加载当前目录"
              onAction={() => void loadRemoteDir(h.id, ".")}
            />
          ) : remoteDir.entries.length === 0 ? (
            <EmptyState summary={`目录 ${remoteDir.path} 为空`} />
          ) : (
            <div className="surface-card">
              <div className="table-scroll">
                <table className="data-table">
                  <thead>
                    <tr>
                      <th>名称</th>
                      <th className="col-center">权限</th>
                      <th className="col-num">大小</th>
                      <th>修改时间</th>
                      <th className="col-actions">操作</th>
                    </tr>
                  </thead>
                  <tbody>
                    {(fileSearchResults ?? remoteDir.entries).map((entry) => (
                      <tr key={entry.path}>
                        <td>
                          <div className="toolbar-row">
                            <TagPill
                              tone={entry.is_dir ? "accent" : "neutral"}
                              label={entry.is_dir ? "目录" : entry.is_symlink ? "链接" : "文件"}
                            />
                            <Tooltip label={`${entry.path}${entry.mode ? ` · 权限 ${entry.mode}` : ""}`}>
                              <strong>{fileSearchResults ? entry.path : entry.name}</strong>
                            </Tooltip>
                          </div>
                        </td>
                        <td className="col-center tabular-nums">
                          <span className="collection-note">{entry.mode || "—"}</span>
                        </td>
                        <td className="col-num tabular-nums">
                          <span className="collection-note">{entry.is_dir ? "—" : formatRemoteBytes(entry.size)}</span>
                        </td>
                        <td className="tabular-nums">
                          <span className="collection-note">{entry.mod_time || "—"}</span>
                        </td>
                        <td className="col-actions">
                          <span className="table-row-actions">
                            {entry.is_dir ? (
                              <ActionButton
                                size="sm"
                                variant="secondary"
                                onClick={() => {
                                  setFileSearchResults(null);
                                  void loadRemoteDir(h.id, entry.path);
                                }}
                              >
                                进入
                              </ActionButton>
                            ) : (
                              <>
                                {entry.size <= 2 * 1024 * 1024 ? (
                                  <ActionButton
                                    size="sm"
                                    variant="ghost"
                                    busy={busyKey === `sftpread:${h.id}:${entry.path}`}
                                    onClick={() => void openRemoteFile(entry.path)}
                                  >
                                    编辑
                                  </ActionButton>
                                ) : null}
                                <ActionButton
                                  size="sm"
                                  variant="secondary"
                                  busy={busyKey === `sftpdownload:${h.id}:${entry.path}`}
                                  onClick={() => {
                                    setBusyKey(`sftpdownload:${h.id}:${entry.path}`);
                                    setLocalError(null);
                                    void berthApi
                                      .pickAndDownloadSSHFile(h.id, entry.path)
                                      .then((res) => {
                                        if (res) {
                                          store.showToast(`已下载至 ${res.local_path}（${formatRemoteBytes(res.bytes)}）`);
                                          return store.refreshActivityData();
                                        }
                                        return undefined;
                                      })
                                      .catch((err) => setLocalError(classifyError(err as Error)))
                                      .finally(() => setBusyKey(null));
                                  }}
                                >
                                  下载
                                </ActionButton>
                              </>
                            )}
                            <ActionButton
                              size="sm"
                              variant="ghost"
                              onClick={() => setRenameTarget({ oldPath: entry.path, draft: entry.path })}
                            >
                              重命名
                            </ActionButton>
                            <ActionButton
                              size="sm"
                              variant="ghost"
                              onClick={() => setChmodTarget({ path: entry.path, draft: "0644" })}
                            >
                              权限
                            </ActionButton>
                            <ActionButton
                              size="sm"
                              variant="ghost"
                              busy={busyKey === `sftprm:${h.id}:${entry.path}`}
                              onClick={() => {
                                setBusyKey(`sftprm:${h.id}:${entry.path}`);
                                void berthApi
                                  .removeSSHRemote(h.id, entry.path, true)
                                  .then(() => {
                                    store.showToast(`已移除 ${entry.name}`);
                                    return loadRemoteDir(h.id, remoteDir?.path || ".");
                                  })
                                  .catch((e) => setLocalError(classifyError(e as Error)))
                                  .finally(() => setBusyKey(null));
                              }}
                            >
                              删除
                            </ActionButton>
                            <CopyPill label="路径" value={entry.path} />
                          </span>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>
      ) : null}

      {resolvedTab === "recipes" ? (
        <div className="workspace-stack">
          {recipes.length === 0 ? (
            <EmptyState summary="尚未配置运维配方" />
          ) : (
            <div className="surface-card">
              <div className="table-scroll">
                <table className="data-table">
                  <thead>
                    <tr>
                      <th>配方</th>
                      <th>命令</th>
                      <th>参数</th>
                      <th className="col-center">适用</th>
                      <th className="col-actions">操作</th>
                    </tr>
                  </thead>
                  <tbody>
                    {recipes.map((rc) => {
                      const applicable = !rc.capabilities?.length || rc.capabilities.every((c) => caps.has(c));
                      const paramKey = `${h.id}:${rc.id}`;
                      const paramSpecs = Object.entries(rc.parameters ?? {});
                      const currentParams = resolveRecipeParams(rc, recipeParamDrafts[paramKey]);
                      return (
                        <tr key={rc.id}>
                          <td>
                            <strong>{rc.title}</strong>
                            {rc.summary ? <div className="collection-note">{rc.summary}</div> : null}
                          </td>
                          <td>
                            <CopyPill
                              label={rc.command.length > 38 ? `${rc.command.slice(0, 38)}…` : rc.command}
                              value={rc.command}
                            />
                          </td>
                          <td>
                            {paramSpecs.length > 0 ? (
                              <div className="toolbar-row">
                                {paramSpecs.map(([pName, pSpec]) =>
                                  pSpec.choices && pSpec.choices.length > 0 ? (
                                    <Select
                                      key={pName}
                                      label={pName}
                                      value={currentParams[pName] ?? ""}
                                      onChange={(val) =>
                                        setRecipeParamDrafts((prev) => ({
                                          ...prev,
                                          [paramKey]: { ...(prev[paramKey] ?? {}), [pName]: val },
                                        }))
                                      }
                                      options={pSpec.choices.map((c) => ({ value: c, label: c }))}
                                    />
                                  ) : (
                                    <TextField
                                      key={pName}
                                      type="text"
                                      aria-label={`${rc.title} 参数 ${pName}`}
                                      placeholder={pSpec.default || pName}
                                      value={currentParams[pName] ?? ""}
                                      onChange={(e) => {
                                        const nextVal = e.target.value;
                                        setRecipeParamDrafts((prev) => ({
                                          ...prev,
                                          [paramKey]: { ...(prev[paramKey] ?? {}), [pName]: nextVal },
                                        }));
                                      }}
                                    />
                                  ),
                                )}
                              </div>
                            ) : (
                              <span className="collection-note">—</span>
                            )}
                          </td>
                          <td className="col-center">
                            <StatusBadge
                              tone={applicable ? "ok" : "neutral"}
                              label={applicable ? "匹配" : "未探测"}
                              tooltip={
                                rc.capabilities?.length
                                  ? `依赖远端能力：${rc.capabilities.join("、")}${applicable ? "（已就绪）" : "（未探测到或尚未采样）"}`
                                  : "通用 Shell 配方，全部主机均可执行"
                              }
                            />
                          </td>
                          <td className="col-actions">
                            <span className="table-row-actions">
                              {rc.rollback_command || (rc.backup_paths && rc.backup_paths.length > 0) ? (
                                <ActionButton
                                  size="sm"
                                  variant="ghost"
                                  busy={busyKey === `rollback:${h.id}:${rc.id}`}
                                  onClick={() => void triggerRollbackRecipe(rc, currentParams)}
                                >
                                  回滚
                                </ActionButton>
                              ) : null}
                              <ActionButton
                                size="sm"
                                variant="ghost"
                                busy={busyKey === `exec:${h.id}`}
                                onClick={() => void triggerHostRun(rc.title, rc.command, rc.id, currentParams)}
                              >
                                执行
                              </ActionButton>
                            </span>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          )}
          {renderLastRunSummary()}
        </div>
      ) : null}

      {resolvedTab === "services"
        ? (() => {
            const allServices = opsSnapshot?.services ?? [];
            const activeServices = allServices.filter(
              (svc) =>
                svc.sub === "running" ||
                svc.active === "failed" ||
                svc.active === "activating" ||
                svc.active === "reloading" ||
                svc.active === "deactivating",
            );
            const svcQuery = serviceQuery.trim().toLowerCase();
            const baseServices = serviceScope === "active" && activeServices.length > 0 ? activeServices : allServices;
            const visibleServices = svcQuery
              ? baseServices.filter(
                  (svc) =>
                    svc.unit.toLowerCase().includes(svcQuery) ||
                    (svc.description ?? "").toLowerCase().includes(svcQuery) ||
                    svc.active.toLowerCase().includes(svcQuery) ||
                    svc.sub.toLowerCase().includes(svcQuery),
                )
              : baseServices;
            return (
              <div className="workspace-stack">
                <div className="toolbar-row">
                  <strong>远端 systemd 服务</strong>
                  {opsSnapshot?.sampled_at ? <span className="collection-note">采样于 {opsSnapshot.sampled_at}</span> : null}
                  <span className="toolbar-spacer" />
                  {allServices.length > 0 ? (
                    <>
                      <SearchField
                        value={serviceQuery}
                        onChange={setServiceQuery}
                        label={`搜索 ${h.name} 服务`}
                        placeholder="搜索单元或描述…"
                      />
                      <SegmentedPicker
                        ariaLabel={`${h.name} 服务范围`}
                        value={serviceScope}
                        options={[
                          { value: "active", label: `运行与异常 ${activeServices.length}` },
                          { value: "all", label: `全部 ${allServices.length}` },
                        ]}
                        onChange={setServiceScope}
                      />
                    </>
                  ) : null}
                  <ActionButton size="sm" variant="ghost" busy={opsLoading} onClick={() => void loadHostOps(h.id)}>
                    刷新服务
                  </ActionButton>
                </div>
                {opsLoading && !opsSnapshot ? (
                  <SkeletonRows rows={3} />
                ) : !opsSnapshot || allServices.length === 0 ? (
                  <EmptyState
                    summary={opsSnapshot ? "未检测到活跃 systemd 服务" : "尚未采集远端服务"}
                    actionLabel="采集服务列表"
                    onAction={() => void loadHostOps(h.id)}
                  />
                ) : visibleServices.length === 0 ? (
                  <EmptyState
                    summary={
                      serviceScope === "active" && svcQuery
                        ? `运行与异常服务中未匹配“${serviceQuery.trim()}”`
                        : `未匹配“${serviceQuery.trim()}”`
                    }
                    actionLabel={serviceScope === "active" ? "在全部单元中搜索" : "清空搜索"}
                    onAction={() => {
                      if (serviceScope === "active") setServiceScope("all");
                      else setServiceQuery("");
                    }}
                  />
                ) : (
                  <div className="surface-card">
                    <div className="table-scroll">
                      <table className="data-table">
                        <thead>
                          <tr>
                            <th>单元</th>
                            <th className="col-center">状态</th>
                            <th>描述</th>
                            <th className="col-actions">操作</th>
                          </tr>
                        </thead>
                        <tbody>
                          {visibleServices.map((svc) => (
                            <tr key={svc.unit}>
                              <td>
                                <div className="toolbar-row">
                                  <strong>{svc.unit}</strong>
                                  {svc.enabled ? (
                                    <StatusBadge
                                      tone={svc.enabled === "enabled" ? "ok" : "neutral"}
                                      label={svc.enabled === "enabled" ? "开机自启" : svc.enabled}
                                    />
                                  ) : null}
                                </div>
                              </td>
                              <td className="col-center">
                                <StatusBadge
                                  tone={
                                    svc.sub === "running"
                                      ? "ok"
                                      : svc.active === "failed"
                                        ? "danger"
                                        : svc.active === "active"
                                          ? "info"
                                          : "neutral"
                                  }
                                  label={`${svc.active}${svc.sub ? `/${svc.sub}` : ""}`}
                                />
                              </td>
                              <td>
                                <span className="collection-note">{svc.description || "—"}</span>
                              </td>
                              <td className="col-actions">
                                <span className="table-row-actions">
                                  <ActionButton
                                    size="sm"
                                    variant="ghost"
                                    busy={busyKey === `unit:${h.id}:systemd:${svc.unit}:start`}
                                    onClick={() => void triggerUnitAction("systemd", "start", svc.unit)}
                                  >
                                    启动
                                  </ActionButton>
                                  <ActionButton
                                    size="sm"
                                    variant="ghost"
                                    busy={busyKey === `unit:${h.id}:systemd:${svc.unit}:restart`}
                                    onClick={() => void triggerUnitAction("systemd", "restart", svc.unit)}
                                  >
                                    重启
                                  </ActionButton>
                                  <ActionButton
                                    size="sm"
                                    variant="ghost"
                                    busy={busyKey === `unit:${h.id}:systemd:${svc.unit}:reload`}
                                    onClick={() => void triggerUnitAction("systemd", "reload", svc.unit)}
                                  >
                                    重载
                                  </ActionButton>
                                  <ActionButton
                                    size="sm"
                                    variant="ghost"
                                    busy={busyKey === `unit:${h.id}:systemd:${svc.unit}:stop`}
                                    onClick={() => void triggerUnitAction("systemd", "stop", svc.unit)}
                                  >
                                    停止
                                  </ActionButton>
                                  <ActionButton
                                    size="sm"
                                    variant="ghost"
                                    busy={
                                      busyKey ===
                                      `unit:${h.id}:systemd:${svc.unit}:${svc.enabled === "enabled" ? "disable" : "enable"}`
                                    }
                                    onClick={() =>
                                      void triggerUnitAction(
                                        "systemd",
                                        svc.enabled === "enabled" ? "disable" : "enable",
                                        svc.unit,
                                      )
                                    }
                                  >
                                    {svc.enabled === "enabled" ? "禁自启" : "自启"}
                                  </ActionButton>
                                  <ActionButton
                                    size="sm"
                                    variant="secondary"
                                    busy={busyKey === `unitlog:${h.id}:${svc.unit}`}
                                    onClick={() => void viewUnitLog("systemd", svc.unit)}
                                  >
                                    查看日志
                                  </ActionButton>
                                </span>
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                )}
                {renderUnitLogOutput()}
              </div>
            );
          })()
        : null}

      {resolvedTab === "docker" ? (
        <div className="workspace-stack">
          <HostDockerStacksTab
            host={h}
            ops={opsSnapshot}
            opsLoading={opsLoading}
            onRefreshOps={() => void loadHostOps(h.id)}
            onTriggerUnitAction={(kind, action, target) => void triggerUnitAction(kind, action, target)}
            onViewUnitLog={(kind, target) => void viewUnitLog(kind, target)}
          />
          {renderUnitLogOutput()}
        </div>
      ) : null}

      {resolvedTab === "sites" ? <HostSitesProxyTab host={h} /> : null}

      {resolvedTab === "processes" ? <HostProcessesTab host={h} /> : null}

      {resolvedTab === "firewall" ? (
        <HostFirewallPortsTab
          host={h}
          ops={opsSnapshot}
          opsLoading={opsLoading}
          onRefreshOps={() => void loadHostOps(h.id)}
        />
      ) : null}

      {resolvedTab === "cron" ? <HostCronTab host={h} /> : null}
      </div>

      {hostMenu ? (
        <AnchoredMenu
          anchor={hostMenu}
          label={`主机 ${h.name} 操作`}
          onClose={() => setHostMenu(null)}
          items={[
            ...(embeddedInPane
              ? [
                  {
                    label: "在独立主机窗口打开",
                    action: () =>
                      void berthApi
                        .openSSHHostWindow(h.id, h.name, resolvedTab)
                        .catch((e) => setLocalError(classifyError(e as Error))),
                  },
                ]
              : []),
            {
              label: "打开本地↔远端双栏 SFTP",
              action: () => {
                store.setActiveSSHHostId(h.id);
                store.setHostsTab("sftp");
              },
            },
            {
              label: "定时备份与零停机迁出",
              action: () => {
                store.setActiveSSHHostId(h.id);
                store.setHostsTab("backup");
              },
            },
            {
              label: "弹出独立终端窗口",
              action: () =>
                void berthApi.openSSHTerminalWindow(h.id).catch((e) => setLocalError(classifyError(e as Error))),
            },
            {
              label: "使用系统外部终端连接",
              action: () =>
                void berthApi.openSSHHostSystemTerminal(h.id).catch((e) => setLocalError(classifyError(e as Error))),
            },
            {
              label: "复制 ssh 命令",
              action: () => {
                const cmd = buildSSHCommand(h);
                void navigator.clipboard
                  .writeText(cmd)
                  .then(() => store.showToast(`已复制：${cmd}`))
                  .catch(() => undefined);
              },
            },
            {
              label: "删除主机",
              danger: true,
              dividerBefore: true,
              action: () => setDeleteConfirmOpen(true),
            },
          ]}
        />
      ) : null}

      <ConfirmDialog
        open={deleteConfirmOpen}
        danger
        title="删除远程主机"
        items={[`${h.name} · ${h.user}@${h.host}:${h.port}`]}
        consequence="将驱逐连接池会话并清理托管钥匙串凭据。删除后无法撤回，需要重新添加主机和凭据。"
        confirmLabel="删除主机"
        busy={busyKey === `delhost:${h.id}`}
        error={deleteError}
        onConfirm={() => {
          setBusyKey(`delhost:${h.id}`);
          setDeleteError(null);
          void berthApi
            .deleteSSHHost(h.id)
            .then(() => {
              setDeleteConfirmOpen(false);
              store.showToast(`已删除远程主机 ${h.name}`);
              if (embeddedInPane && store.rightDockFocus?.entityType === "host" && store.rightDockFocus?.entityId === h.id) {
                store.clearRightDockFocus();
              }
              return store.refreshSSH();
            })
            .catch((e) => setDeleteError(classifyError(e as Error)))
            .finally(() => setBusyKey(null));
        }}
        onCancel={() => {
          setDeleteConfirmOpen(false);
          setDeleteError(null);
        }}
      />

      <ConfirmDialog
        open={Boolean(pendingProdExec)}
        danger
        title="在生产主机执行"
        items={pendingProdExec ? [pendingProdExec.command] : []}
        consequence={
          pendingProdExec ? (
            <>
              将在生产主机 <strong>{h.name}</strong> 上执行「{pendingProdExec.title}」。
            </>
          ) : null
        }
        confirmLabel="只这一次"
        secondary={
          <ActionButton
            onClick={() => {
              const run = pendingProdExec;
              if (!run) return;
              setPendingProdExec(null);
              void berthApi
                .grantSSHSessionApproval(30, `host:${h.id}`)
                .then(async () => {
                  await store.refreshSSH();
                  if (run.mode === "exec") await executeQuickExec(run.command);
                  else if (run.mode === "unit") await executeUnitAction(run.unitKind, run.unitAction, run.target);
                  else if (run.mode === "recipe_rollback") await executeRollbackRecipe(run.recipeId, run.params);
                  else if (run.mode === "write_file") await executeSaveRemoteFile(run.remotePath, run.content);
                  else await executeHostRun(run.command, run.recipeId, run.params);
                })
                .catch((e) => setLocalError(classifyError(e as Error)));
            }}
          >
            批准该机 30 分钟
          </ActionButton>
        }
        onConfirm={() => {
          const run = pendingProdExec;
          if (!run) return;
          setPendingProdExec(null);
          if (run.mode === "exec") void executeQuickExec(run.command);
          else if (run.mode === "unit") void executeUnitAction(run.unitKind, run.unitAction, run.target);
          else if (run.mode === "recipe_rollback") void executeRollbackRecipe(run.recipeId, run.params);
          else if (run.mode === "write_file") void executeSaveRemoteFile(run.remotePath, run.content);
          else void executeHostRun(run.command, run.recipeId, run.params);
        }}
        onCancel={() => setPendingProdExec(null)}
      />

      <ConfirmDialog
        open={deployKeyOpen}
        title="改用 ed25519 密钥"
        items={[`${h.name} · ${h.user}@${h.host}:${h.port}`]}
        consequence={
          <>
            公钥将追加到远端 <code>~/.ssh/authorized_keys</code>，之后改用密钥认证，原密码不受影响。
          </>
        }
        confirmLabel="生成并部署"
        onConfirm={() => {
          setDeployKeyOpen(false);
          setBusyKey(`ed25519:${h.id}`);
          void berthApi
            .deploySSHManagedKey(h.id)
            .then(() => store.refreshSSH())
            .then(() => store.showToast("已生成 ed25519 密钥并部署至远端 authorized_keys"))
            .catch((e) => setLocalError(classifyError(e as Error)))
            .finally(() => setBusyKey(null));
        }}
        onCancel={() => setDeployKeyOpen(false)}
      />
    </div>
  );
}

/**
 * 主机库一级极简列表/宫格视图：无列表上方叠放折叠区、无行内 10 页签展开体。
 * 点击主机或顶栏动作联动右侧上下文操作面板。
 */
function HostsVaultListView() {
  const store = useBerthStore();
  const [viewMode, setViewMode] = useState<"list" | "grid">("list");
  const [envFilter, setEnvFilter] = useState<HostEnvFilter>("all");
  const [groupFilter, setGroupFilter] = useState<string>("all");
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({});
  const [renamingGroup, setRenamingGroup] = useState<{ oldName: string; draft: string } | null>(null);
  const [vaultQuery, setVaultQuery] = useState("");
  const [testResults, setTestResults] = useState<Record<string, SSHTestResult>>({});
  const [deleteHost, setDeleteHost] = useState<SSHHostView | null>(null);
  const [deleteHostError, setDeleteHostError] = useState<StructuredUIError | null>(null);
  const [hostMenu, setHostMenu] = useState<{ host: SSHHostView; anchor: MenuAnchorPoint } | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [probingIds, setProbingIds] = useState<Set<string>>(() => new Set());
  const [probingAll, setProbingAll] = useState(false);
  const autoProbedRef = useRef<Set<string>>(new Set());
  const [localError, setLocalError] = useState<StructuredUIError | null>(null);

  const hosts = store.sshHosts ?? [];
  const probes: Record<string, SSHHostProbe> = store.sshProbes;
  const pool = store.sshPoolStats;

  // 进入主机库时，对尚未采样的主机静默执行一次初始连通与负载探测
  useEffect(() => {
    if (hosts.length === 0) return;
    const unprobed = hosts.filter((h) => !probes[h.id] && !autoProbedRef.current.has(h.id));
    if (unprobed.length === 0) return;
    for (const h of unprobed) autoProbedRef.current.add(h.id);
    setProbingIds((prev) => {
      const next = new Set(prev);
      for (const h of unprobed) next.add(h.id);
      return next;
    });
    void Promise.all(
      unprobed.map(async (h) => {
        const snap = await berthApi.probeSSHHost(h.id).catch(() => null);
        if (snap && typeof snap.host_id === "string" && snap.host_id) {
          store.updateSSHProbe(snap);
        }
        setProbingIds((prev) => {
          if (!prev.has(h.id)) return prev;
          const next = new Set(prev);
          next.delete(h.id);
          return next;
        });
      }),
    );
  }, [hosts, probes, store]);

  const pendingHostApprovals = useMemo(
    () => store.approvals.filter((a) => Boolean(a.host_id)),
    [store.approvals],
  );

  const hasHostAlert = (h: SSHHostView) => {
    const p = probes[h.id];
    const t = testResults[h.id];
    if (h.days_until_expiry !== undefined && h.days_until_expiry <= 7) return true;
    if (p && (!p.reachable || Boolean(p.alert) || p.disk_pct >= 90)) return true;
    if (t && !t.reachable) return true;
    return false;
  };

  const hostGroups = useMemo(() => {
    const counts = new Map<string, number>();
    for (const h of hosts) {
      const g = (h.group ?? "").trim();
      if (g) counts.set(g, (counts.get(g) ?? 0) + 1);
    }
    return [...counts.entries()]
      .map(([name, count]) => ({ name, count }))
      .sort((a, b) => a.name.localeCompare(b.name, "zh-CN"));
  }, [hosts]);

  const filteredHosts = useMemo(() => {
    const q = vaultQuery.trim().toLowerCase();
    return [...hosts]
      .sort((a, b) => {
        if (Boolean(a.starred) !== Boolean(b.starred)) return a.starred ? -1 : 1;
        return a.name.localeCompare(b.name, "zh-CN");
      })
      .filter((h) => {
        if (envFilter === "alert" && !hasHostAlert(h)) return false;
        if (envFilter !== "all" && envFilter !== "alert" && h.env_tag !== envFilter) return false;
        if (groupFilter === "__ungrouped__" && (h.group ?? "").trim() !== "") return false;
        if (groupFilter !== "all" && groupFilter !== "__ungrouped__" && (h.group ?? "").trim() !== groupFilter) {
          return false;
        }
        if (!q) return true;
        return (
          h.name.toLowerCase().includes(q) ||
          h.host.toLowerCase().includes(q) ||
          h.user.toLowerCase().includes(q) ||
          (h.group ?? "").toLowerCase().includes(q) ||
          (h.provider ?? "").toLowerCase().includes(q) ||
          (h.note ?? "").toLowerCase().includes(q)
        );
      });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hosts, envFilter, groupFilter, vaultQuery, probes, testResults]);

  const groupedHostSections = useMemo(() => {
    const map = new Map<string, SSHHostView[]>();
    for (const h of filteredHosts) {
      const g = (h.group ?? "").trim();
      const key = g || "";
      const bucket = map.get(key) ?? [];
      bucket.push(h);
      map.set(key, bucket);
    }
    return [...map.entries()].sort((a, b) => {
      if (!a[0]) return 1;
      if (!b[0]) return -1;
      return a[0].localeCompare(b[0], "zh-CN");
    });
  }, [filteredHosts]);

  const probeOne = async (id: string) => {
    setBusyKey(`probe:${id}`);
    setProbingIds((prev) => new Set(prev).add(id));
    setLocalError(null);
    try {
      const snap = await berthApi.probeSSHHost(id);
      if (snap && typeof snap.host_id === "string" && snap.host_id) {
        store.updateSSHProbe(snap);
      }
      await store.refreshSSH();
    } catch (err) {
      setLocalError(classifyError(err as Error));
    } finally {
      setProbingIds((prev) => {
        const next = new Set(prev);
        next.delete(id);
        return next;
      });
      setBusyKey(null);
    }
  };

  const probeAllHosts = async () => {
    if (hosts.length === 0 || probingAll) return;
    setProbingAll(true);
    setProbingIds(new Set(hosts.map((h) => h.id)));
    setLocalError(null);
    try {
      await Promise.all(
        hosts.map(async (h) => {
          const snap = await berthApi.probeSSHHost(h.id).catch(() => null);
          if (snap && typeof snap.host_id === "string" && snap.host_id) {
            store.updateSSHProbe(snap);
          }
        }),
      );
      await store.refreshSSH();
      store.showToast(`已刷新 ${hosts.length} 台主机状态`);
    } finally {
      setProbingIds(new Set());
      setProbingAll(false);
    }
  };

  const testOne = async (h: SSHHostView) => {
    setBusyKey(`test:${h.id}`);
    setLocalError(null);
    try {
      const res = await berthApi.testSSHHost(h.id);
      setTestResults((cur) => ({ ...cur, [h.id]: res }));
      if (res.reachable) {
        store.showToast(`${h.name} 连通正常 · ${res.latency_ms} ms${res.banner ? ` · ${res.banner}` : ""}`);
      } else if (isHostKeyFailure(res)) {
        store.focusRightDock({ entityType: "host", entityId: h.id, workspace: "hosts", forceOpen: true });
      } else if (res.failure === "auth") {
        setLocalError({
          kind: "blocked",
          message: `${h.name} 认证失败：主机密钥已通过校验，请检查密码、私钥或口令。${res.detail ? `（${res.detail}）` : ""}`,
        });
      } else if (res.failure === "config") {
        setLocalError({ kind: "business", message: `${h.name} 配置有误：${res.detail || "请检查主机配置"}` });
      } else {
        setLocalError({
          kind: "network",
          message: `${h.name} 网络不可达：${res.detail || "无法连接到目标主机"}`,
        });
      }
    } catch (err) {
      setLocalError(classifyError(err as Error));
    } finally {
      setBusyKey(null);
    }
  };

  const resolveAgentApproval = async (req: ApprovalRequest, approved: boolean, sessionMinutes = 0) => {
    setBusyKey(`approval:${req.id}`);
    setLocalError(null);
    try {
      await actionApi.resolveApproval(req.id, approved, sessionMinutes);
      await Promise.all([store.refreshActivityData(), store.refreshSSH()]);
      store.showToast(
        approved
          ? sessionMinutes > 0
            ? `已批准执行并开启该主机 ${sessionMinutes} 分钟免审`
            : "已批准 Agent 执行该命令"
          : "已拒绝该远程执行请求",
        approved ? "ok" : "info",
      );
    } catch (err) {
      setLocalError(classifyError(err as Error));
    } finally {
      setBusyKey(null);
    }
  };

  const selectHostInRightPane = (h: SSHHostView, tab?: string) => {
    store.focusRightDock({
      entityType: "host",
      entityId: h.id,
      ...(tab ? { tab } : {}),
      workspace: "hosts",
      forceOpen: true,
    });
    if (!probes[h.id]) void probeOne(h.id);
  };

  const openHostMenu = (host: SSHHostView, event: MouseEvent<HTMLElement>) => {
    event.preventDefault();
    event.stopPropagation();
    setHostMenu({ host, anchor: menuAnchor(event) });
  };

  const renderHostRowOrTile = (h: SSHHostView) => {
    const probe = probes[h.id];
    const testRes = testResults[h.id];
    const expiryInfo = describeHostExpiry(h);
    const isHostProbing = probingIds.has(h.id) || busyKey === `probe:${h.id}` || busyKey === `test:${h.id}`;
    const liveState = describeHostLiveState(h, probe, testRes, isHostProbing);
    const addrText = `${h.user}@${h.host}:${h.port}`;
    const firstNoteLine = h.note ? h.note.split(/\r?\n/)[0]?.trim() : "";
    const hostApprovedSec = pool?.approved_hosts?.[h.id] ?? 0;
    const linkedProject = h.project_id ? store.fleet?.projects.find((p) => p.id === h.project_id) : undefined;
    const isSelected = store.rightDockFocus?.entityType === "host" && store.rightDockFocus?.entityId === h.id;

    const subtitleMeta = [
      addrText,
      h.group ? h.group : undefined,
      h.provider ? h.provider : undefined,
      probe?.os || (h.auth_mode === "key" ? "密钥" : h.auth_mode === "agent" ? "ssh-agent" : "密码"),
      h.project_id ? `项目 ${linkedProject?.name || h.project_id}` : undefined,
      h.proxy_jump ? `跳板 ${h.proxy_jump}` : undefined,
      firstNoteLine || undefined,
    ]
      .filter(Boolean)
      .join(" · ");

    const rowActions = (
      <div className="toolbar-row" onClick={(e) => e.stopPropagation()}>
        <span
          onAuxClick={(e) => {
            if (e.button === 1 && store.middleClickNewWindow) {
              e.preventDefault();
              e.stopPropagation();
              void berthApi
                .openSSHTerminalWindow(h.id)
                .catch((err) => setLocalError(classifyError(err as Error)));
            }
          }}
        >
          <ActionButton
            size="sm"
            variant="secondary"
            title="打开多标签终端工作台；中键新开独立终端窗口"
            shortcut={store.middleClickNewWindow ? "中键新窗" : undefined}
            onClick={() => store.openHostWorkbench(h.id)}
          >
            终端
          </ActionButton>
        </span>
        <IconButton
          icon="menu"
          label={`更多操作 · ${h.name}`}
          expanded={hostMenu?.host.id === h.id}
          onClick={(e) => openHostMenu(h, e)}
        />
      </div>
    );

    if (viewMode === "grid") {
      return (
        <article
          key={h.id}
          className="ssh-instrument-tile"
          data-state={liveState.state}
          data-selected={isSelected ? "true" : undefined}
          onContextMenu={(e) => openHostMenu(h, e)}
          onDoubleClick={() =>
            void berthApi.openSSHHostWindow(h.id, h.name).catch((err) => setLocalError(classifyError(err as Error)))
          }
        >
          <div className="ssh-tile-head">
            <button
              type="button"
              className="ssh-tile-main ctrl-focus"
              onClick={() => selectHostInRightPane(h)}
              onAuxClick={(e) => {
                if (e.button === 1 && store.middleClickNewWindow) {
                  e.preventDefault();
                  void berthApi
                    .openSSHHostWindow(h.id, h.name)
                    .catch((err) => setLocalError(classifyError(err as Error)));
                }
              }}
            >
              <DistroBadge distroId={probe?.distro_id} osText={probe?.os} dotTone={liveState.tone} />
              <span className="ssh-vault-card-titles">
                <span className="ssh-vault-card-title-row">
                  <strong className="ssh-vault-card-name">{h.name}</strong>
                </span>
                <Tooltip
                  label={probe?.os ? `${addrText} · ${probe.os}` : addrText}
                  shortcut={store.middleClickNewWindow ? "中键新窗" : undefined}
                >
                  <span className="ssh-vault-card-sub tabular-nums">{addrText}</span>
                </Tooltip>
              </span>
            </button>
            <Tooltip label={describeHostProbeTooltip(h, probe, testRes)}>
              <span style={{ display: "inline-flex" }}>
                <HostStatusPill host={h} probe={probe} testRes={testRes} probing={isHostProbing} />
              </span>
            </Tooltip>
          </div>

          <div className="ssh-tile-groove">
            {probe?.reachable ? (
              <HostVitalMiniBars variant="tile" cpu={probe.cpu_pct} mem={probe.mem_pct} disk={probe.disk_pct} />
            ) : isHostProbing ? (
              <span className="ssh-tile-diag">正在采集连通性与系统负载…</span>
            ) : (probe && !probe.reachable) || (testRes && !testRes.reachable) ? (
              <>
                <Tooltip label={liveState.detail}>
                  <span className="ssh-tile-diag" data-tone={liveState.tone === "danger" ? "danger" : "warn"}>
                    {liveState.detail}
                  </span>
                </Tooltip>
                <ActionButton size="sm" variant="ghost" onClick={() => void probeOne(h.id)}>
                  重试
                </ActionButton>
              </>
            ) : (
              <>
                <span className="ssh-tile-diag">尚未采集负载指标</span>
                <ActionButton size="sm" variant="ghost" onClick={() => void probeOne(h.id)}>
                  探测
                </ActionButton>
              </>
            )}
          </div>

          <div className="ssh-tile-foot">
            <div className="ssh-tile-tags">
              <TagPill
                tone={envTagTone(h.env_tag)}
                label={envLabel(h.env_tag)}
                title={describeHostEnvTooltip(h.env_tag, h.require_confirm)}
              />
              {h.group ? <TagPill tone="muted" label={h.group} title={`主机分组：${h.group}`} /> : null}
              {expiryInfo?.urgent ? (
                <StatusBadge tone={expiryInfo.tone} label={expiryInfo.label} tooltip={expiryInfo.tooltip} />
              ) : null}
            </div>
            <div className="ssh-vault-card-actions">{rowActions}</div>
          </div>
        </article>
      );
    }

    return (
      <FoldCard
        key={h.id}
        selected={isSelected}
        onSelect={() => selectHostInRightPane(h)}
        onMiddleClick={
          store.middleClickNewWindow
            ? () => {
                void berthApi
                  .openSSHHostWindow(h.id, h.name)
                  .catch((err) => setLocalError(classifyError(err as Error)));
              }
            : undefined
        }
        onContextMenu={(e) => openHostMenu(h, e)}
        alertTone={liveState.state === "danger" ? "drift" : undefined}
        icon="server"
        dotTone={liveState.tone}
        title={h.name}
        subtitle={subtitleMeta}
        badges={
          <div className="toolbar-row">
            <TagPill
              tone={envTagTone(h.env_tag)}
              label={envLabel(h.env_tag)}
              title={describeHostEnvTooltip(h.env_tag, h.require_confirm)}
            />
            {expiryInfo?.urgent ? (
              <StatusBadge tone={expiryInfo.tone} label={expiryInfo.label} tooltip={expiryInfo.tooltip} />
            ) : null}
            {hostApprovedSec > 0 ? (
              <TagPill
                tone="accent"
                label={`免审 ${Math.max(1, Math.ceil(hostApprovedSec / 60))}m`}
                title={`当前会话已临时批准该主机免二次确认（剩余约 ${Math.max(1, Math.ceil(hostApprovedSec / 60))} 分钟）`}
              />
            ) : null}
          </div>
        }
        summaryRight={
          <div className="toolbar-row">
            {probe?.reachable ? (
              <HostVitalMiniBars variant="inline" cpu={probe.cpu_pct} mem={probe.mem_pct} disk={probe.disk_pct} />
            ) : null}
            <Tooltip label={describeHostProbeTooltip(h, probe, testRes)}>
              <span style={{ display: "inline-flex" }}>
                <HostStatusPill host={h} probe={probe} testRes={testRes} probing={isHostProbing} />
              </span>
            </Tooltip>
          </div>
        }
        actions={rowActions}
      />
    );
  };

  const focusedHost =
    store.rightDockFocus?.entityType === "host"
      ? hosts.find((x) => x.id === store.rightDockFocus?.entityId) ?? hosts[0]
      : hosts[0];
  const summaryProbe = focusedHost ? probes[focusedHost.id] : undefined;
  const onlineCount = hosts.filter((x) => probes[x.id]?.reachable).length;
  const alertCount = hosts.filter(hasHostAlert).length;

  return (
    <div className="workspace-stack">
      <FeedbackBanner error={localError} onDismiss={() => setLocalError(null)} />

      {/* 极简一级顶栏：搜索 + 环境筛选 + 视图切换 + 右侧操作面板入口 + 刷新 */}
      <div className="desktop-toolbar">
        <div className="desktop-toolbar-lead">
          <SearchField
            value={vaultQuery}
            onChange={setVaultQuery}
            label="搜索远程主机"
            placeholder="搜索名称、IP、分组…"
          />
          <FilterChipBar<HostEnvFilter>
            ariaLabel="筛选主机环境"
            value={envFilter}
            onChange={setEnvFilter}
            items={[
              { value: "all", label: "全部", count: hosts.length },
              { value: "prod", label: "生产", count: hosts.filter((h) => h.env_tag === "prod").length },
              { value: "staging", label: "测试", count: hosts.filter((h) => h.env_tag === "staging").length },
              { value: "dev", label: "开发", count: hosts.filter((h) => h.env_tag === "dev").length },
              { value: "alert", label: "有告警", count: alertCount },
            ]}
          />
        </div>

        <div className="desktop-toolbar-actions">
          {pool?.prod_approved ? (
            <>
              <StatusBadge
                tone="danger"
                label={`生产免审 ${Math.max(1, Math.ceil(pool.approval_remain_sec / 60))}m`}
                tooltip={`全局生产主机临时免审生效中（剩余 ${pool.approval_remain_sec} 秒），期满自动恢复强制确认`}
              />
              <ActionButton
                size="sm"
                variant="ghost"
                busy={busyKey === "revokeProd"}
                onClick={() => {
                  setBusyKey("revokeProd");
                  void berthApi
                    .revokeSSHSessionApproval()
                    .then(() => store.refreshSSH())
                    .then(() => store.showToast("已收回生产主机免审批准"))
                    .catch((e) => setLocalError(classifyError(e as Error)))
                    .finally(() => setBusyKey(null));
                }}
              >
                收回
              </ActionButton>
            </>
          ) : null}
          <IconButton
            icon="refresh"
            label="刷新全部主机状态"
            spinning={probingAll}
            disabled={hosts.length === 0}
            onClick={() => void probeAllHosts()}
          />
          <SegmentedPicker
            size="sm"
            ariaLabel="主机视图切换"
            value={viewMode}
            onChange={setViewMode}
            options={[
              { value: "list", label: "列表" },
              { value: "grid", label: "宫格" },
            ]}
          />
          <span className="desktop-toolbar-sep" aria-hidden="true" />
          <ActionButton
            size="sm"
            variant={store.rightDockFocus?.entityType === "host-vault-extras" ? "secondary" : "ghost"}
            onClick={() =>
              store.focusRightDock({
                entityType: "host-vault-extras",
                entityId: "vault-extras",
                workspace: "hosts",
                forceOpen: true,
              })
            }
          >
            密钥与隧道
          </ActionButton>
          <ActionButton
            size="sm"
            variant={store.rightDockFocus?.entityType === "host-import-config" ? "secondary" : "ghost"}
            onClick={() =>
              store.focusRightDock({
                entityType: "host-import-config",
                entityId: "import",
                workspace: "hosts",
                forceOpen: true,
              })
            }
          >
            导入配置
          </ActionButton>
          <ActionButton
            size="sm"
            variant={store.rightDockFocus?.entityType === "host-batch" ? "secondary" : "ghost"}
            onClick={() =>
              store.focusRightDock({
                entityType: "host-batch",
                entityId: "batch",
                workspace: "hosts",
                forceOpen: true,
              })
            }
          >
            批量执行
          </ActionButton>
          <ActionButton
            size="sm"
            variant="primary"
            onClick={() =>
              store.focusRightDock({
                entityType: "host-create",
                entityId: "new",
                workspace: "hosts",
                forceOpen: true,
              })
            }
          >
            + 添加主机
          </ActionButton>
        </div>
      </div>

      {hosts.length > 0 ? (
        <Disclosure
          title="主机态势与连接池摘要"
          meta={[
            `在线 ${onlineCount}/${hosts.length}`,
            alertCount > 0 ? `告警 ${alertCount}` : "",
            pool ? `连接池 ${pool.active_connections}/${pool.max_connections} · 复用 ${pool.reuses} 次` : "",
          ]
            .filter(Boolean)
            .join(" · ")}
        >
          {focusedHost && summaryProbe?.reachable ? (
            <HostStatusRings probe={summaryProbe} hostName={focusedHost.name} />
          ) : (
            <div className="collection-note">选中主机完成连通探测后可在此查看资源态势环。</div>
          )}
        </Disclosure>
      ) : null}

      {pendingHostApprovals.length > 0 ? (
        <SurfacePanel title="待确认远程执行请求" meta={`${pendingHostApprovals.length} 条来自 Agent / CLI`}>
          <div className="workspace-stack">
            {pendingHostApprovals.map((req) => {
              const targetHost = hosts.find((x) => x.id === req.host_id);
              const hostTitle = targetHost ? `${targetHost.name} (${targetHost.host})` : req.host_id;
              const isBusy = busyKey === `approval:${req.id}`;
              return (
                <div key={req.id} className="panel-inset">
                  <SettingRow
                    title={`${hostTitle} · ${req.who || "cli"}`}
                    description={req.reason ? `${req.command} · ${req.reason}` : req.command}
                  >
                    <CopyPill label="复制命令" value={req.command} />
                    <ActionButton
                      size="sm"
                      variant="ghost"
                      disabled={isBusy}
                      onClick={() => void resolveAgentApproval(req, false, 0)}
                    >
                      拒绝
                    </ActionButton>
                    <ActionButton
                      size="sm"
                      variant="secondary"
                      busy={isBusy}
                      onClick={() => void resolveAgentApproval(req, true, 30)}
                    >
                      批准并免审 30 分钟
                    </ActionButton>
                    <ActionButton
                      size="sm"
                      variant="primary"
                      busy={isBusy}
                      onClick={() => void resolveAgentApproval(req, true, 0)}
                    >
                      只批准这一次
                    </ActionButton>
                  </SettingRow>
                </div>
              );
            })}
          </div>
        </SurfacePanel>
      ) : null}

      {hostGroups.length > 0 ? (
        <div className="toolbar-row">
          <FilterChipBar<string>
            ariaLabel="按分组筛选远程主机"
            value={groupFilter}
            onChange={setGroupFilter}
            items={[
              { value: "all", label: "全部分组", count: hosts.length },
              ...hostGroups.map((g) => ({ value: g.name, label: g.name, count: g.count })),
              ...(hosts.some((h) => !(h.group ?? "").trim())
                ? [
                    {
                      value: "__ungrouped__",
                      label: "未分组",
                      count: hosts.filter((h) => !(h.group ?? "").trim()).length,
                    },
                  ]
                : []),
            ]}
          />
          {renamingGroup ? (
            <span className="toolbar-row">
              <TextField
                type="text"
                aria-label="重命名分组"
                placeholder="输入新分组名称（留空移出分组）"
                value={renamingGroup.draft}
                onChange={(e) => setRenamingGroup({ ...renamingGroup, draft: e.target.value })}
              />
              <ActionButton
                size="sm"
                variant="primary"
                busy={busyKey === "renameGroup"}
                onClick={() => {
                  setBusyKey("renameGroup");
                  void berthApi
                    .renameSSHGroup(renamingGroup.oldName, renamingGroup.draft.trim(), true)
                    .then((cnt) => {
                      setRenamingGroup(null);
                      setGroupFilter("all");
                      store.showToast(`已批量更新 ${cnt} 台主机的分组`);
                      return store.refreshSSH();
                    })
                    .catch((e) => setLocalError(classifyError(e as Error)))
                    .finally(() => setBusyKey(null));
                }}
              >
                保存组名
              </ActionButton>
              <ActionButton size="sm" variant="ghost" onClick={() => setRenamingGroup(null)}>
                取消
              </ActionButton>
            </span>
          ) : null}
        </div>
      ) : null}

      {filteredHosts.length === 0 ? (
        <div className="workspace-stack">
          <EmptyState
            summary={hosts.length === 0 ? "尚未登记远程主机" : "没有匹配当前筛选条件的远程主机"}
            actionLabel={hosts.length === 0 ? "+ 添加第一台主机" : "显示全部主机"}
            onAction={
              hosts.length === 0
                ? () =>
                    store.focusRightDock({
                      entityType: "host-create",
                      entityId: "new",
                      workspace: "hosts",
                      forceOpen: true,
                    })
                : () => {
                    setEnvFilter("all");
                    setGroupFilter("all");
                  }
            }
          />
          {hosts.length === 0 ? (
            <div className="toolbar-row" style={{ justifyContent: "center" }}>
              <ActionButton
                size="sm"
                variant="secondary"
                onClick={() =>
                  store.focusRightDock({
                    entityType: "host-import-config",
                    entityId: "import",
                    workspace: "hosts",
                    forceOpen: true,
                  })
                }
              >
                从 ~/.ssh/config 一键导入
              </ActionButton>
            </div>
          ) : null}
        </div>
      ) : hostGroups.length > 0 && groupFilter === "all" ? (
        <div className="workspace-stack">
          {groupedHostSections.map(([groupName, groupItems]) => {
            const groupKey = groupName || "__ungrouped__";
            const isCollapsed = Boolean(collapsedGroups[groupKey]);
            return (
              <section key={groupKey} className="ssh-group-section">
                <div className="ssh-group-header">
                  <button
                    type="button"
                    className="btn btn-sm btn-ghost ctrl-focus"
                    aria-expanded={!isCollapsed}
                    onClick={() => setCollapsedGroups((cur) => ({ ...cur, [groupKey]: !cur[groupKey] }))}
                  >
                    <MorphIcon name={isCollapsed ? "chevron-right" : "chevron-down"} size={15} />
                    <strong>{groupName || "未分组主机"}</strong>
                  </button>
                  <StatusBadge tone="neutral" label={`${groupItems.length} 台`} />
                  {groupName ? (
                    <ActionButton
                      size="sm"
                      variant="ghost"
                      onClick={() => setRenamingGroup({ oldName: groupName, draft: groupName })}
                    >
                      重命名组
                    </ActionButton>
                  ) : null}
                </div>
                <InlineCollapse open={!isCollapsed}>
                  {viewMode === "grid" ? (
                    <div className="ssh-vault-grid">{groupItems.map(renderHostRowOrTile)}</div>
                  ) : (
                    <FoldCardGroup>{groupItems.map(renderHostRowOrTile)}</FoldCardGroup>
                  )}
                </InlineCollapse>
              </section>
            );
          })}
        </div>
      ) : viewMode === "grid" ? (
        <div className="ssh-vault-grid">{filteredHosts.map(renderHostRowOrTile)}</div>
      ) : (
        <FoldCardGroup>{filteredHosts.map(renderHostRowOrTile)}</FoldCardGroup>
      )}

      {hostMenu ? (
        <AnchoredMenu
          anchor={hostMenu.anchor}
          label={`主机 ${hostMenu.host.name} 操作`}
          onClose={() => setHostMenu(null)}
          items={[
            {
              label: "在右侧打开详情",
              action: () => selectHostInRightPane(hostMenu.host),
            },
            {
              label: "编辑主机",
              action: () => selectHostInRightPane(hostMenu.host, "edit"),
            },
            {
              label: "打开双栏 SFTP",
              action: () => {
                store.setActiveSSHHostId(hostMenu.host.id);
                store.setHostsTab("sftp");
              },
            },
            {
              label: "在独立窗口打开",
              action: () =>
                void berthApi
                  .openSSHHostWindow(hostMenu.host.id, hostMenu.host.name)
                  .catch((e) => setLocalError(classifyError(e as Error))),
            },
            {
              label: "立即探测",
              action: () => void probeOne(hostMenu.host.id),
            },
            {
              label: "测试连接",
              action: () => void testOne(hostMenu.host),
            },
            {
              label: "定时备份与零停机迁出",
              action: () => {
                store.setActiveSSHHostId(hostMenu.host.id);
                store.setHostsTab("backup");
              },
            },
            {
              label: "复制 ssh 命令",
              action: () => {
                const cmd = buildSSHCommand(hostMenu.host);
                void navigator.clipboard
                  .writeText(cmd)
                  .then(() => store.showToast(`已复制：${cmd}`))
                  .catch(() => undefined);
              },
            },
            {
              label: "删除主机",
              danger: true,
              dividerBefore: true,
              action: () => setDeleteHost(hostMenu.host),
            },
          ]}
        />
      ) : null}

      <ConfirmDialog
        open={Boolean(deleteHost)}
        danger
        title="删除远程主机"
        items={deleteHost ? [`${deleteHost.name} · ${deleteHost.user}@${deleteHost.host}:${deleteHost.port}`] : []}
        consequence="将驱逐连接池会话并清理托管钥匙串凭据。删除后无法撤回，需要重新添加主机和凭据。"
        confirmLabel="删除主机"
        busy={Boolean(deleteHost) && busyKey === `delhost:${deleteHost?.id}`}
        error={deleteHostError}
        onConfirm={() => {
          const target = deleteHost;
          if (!target) return;
          setBusyKey(`delhost:${target.id}`);
          setDeleteHostError(null);
          void berthApi
            .deleteSSHHost(target.id)
            .then(() => {
              setDeleteHost(null);
              if (store.rightDockFocus?.entityType === "host" && store.rightDockFocus?.entityId === target.id) {
                store.clearRightDockFocus();
              }
              store.showToast(`已删除远程主机 ${target.name}`);
              return store.refreshSSH();
            })
            .catch((e) => setDeleteHostError(classifyError(e as Error)))
            .finally(() => setBusyKey(null));
        }}
        onCancel={() => {
          setDeleteHost(null);
          setDeleteHostError(null);
        }}
      />
    </div>
  );
}

/**
 * 一级菜单「设备 · 远程主机」工作区：
 * 支持单机独立/右栏嵌入详情模式（10 页签 + 编辑）与主机库极简一级列表/宫格模式。
 */
export function HostsWorkspace({
  workbenchKeepAlive = false,
  standaloneHostId,
  standaloneTab,
  initialHostSubTab,
  embeddedInPane = false,
  onStandaloneTabChange,
}: {
  workbenchKeepAlive?: boolean;
  standaloneHostId?: string;
  standaloneTab?: string;
  initialHostSubTab?: string;
  embeddedInPane?: boolean;
  onStandaloneTabChange?: (tab: string) => void;
} = {}) {
  const store = useBerthStore();

  if (!standaloneHostId) {
    if (store.hostsTab === "workbench") {
      return workbenchKeepAlive ? null : <SSHWorkbenchView />;
    }
    if (store.hostsTab === "monitor") {
      return <SSHMonitorView />;
    }
    if (store.hostsTab === "sftp") {
      return <SSHDualSftpView />;
    }
    if (store.hostsTab === "backup") {
      return <SSHBackupMigrationView />;
    }
    return <HostsVaultListView />;
  }

  return (
    <StandaloneHostDetail
      hostId={standaloneHostId}
      initialSubTab={initialHostSubTab ?? standaloneTab}
      embeddedInPane={embeddedInPane}
      onTabChange={onStandaloneTabChange}
    />
  );
}
