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
import { useI18n, t as i18nT } from "../i18n";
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
import {
  buildSSHCommand,
  formatChineseUptime,
  formatRemoteBytes,
  parentPosixPath,
  splitInlineCode,
} from "./sshFormatting";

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

function billingCycleLabel(cycle: string): string {
  if (cycle === "monthly") return i18nT("ssh.billing.monthly");
  if (cycle === "quarterly") return i18nT("ssh.billing.quarterly");
  if (cycle === "yearly") return i18nT("ssh.billing.yearly");
  if (cycle === "3y") return i18nT("ssh.billing.3y");
  if (cycle === "lifetime") return i18nT("ssh.billing.lifetime");
  return cycle;
}

export function describeHostExpiry(h: SSHHostView): {
  label: string;
  tone: "danger" | "warn" | "neutral";
  urgent: boolean;
  tooltip: string;
} | null {
  if (h.days_until_expiry === undefined || h.days_until_expiry === null) return null;
  const days = h.days_until_expiry;
  const daySummary =
    days < 0
      ? i18nT("ssh.expiry.overdue", { days: Math.abs(days) })
      : days === 0
        ? i18nT("ssh.expiry.today")
        : i18nT("ssh.expiry.remaining", { days });
  const tooltip = [
    h.expires_at ? i18nT("ssh.expiry.date", { date: h.expires_at }) : "",
    daySummary,
    h.provider ? i18nT("ssh.expiry.provider", { provider: h.provider }) : "",
    h.billing_cycle ? billingCycleLabel(h.billing_cycle) : "",
  ]
    .filter(Boolean)
    .join(" · ");
  if (days < 0) {
    return { label: i18nT("ssh.expiry.expiredBadge", { days: Math.abs(days) }), tone: "danger", urgent: true, tooltip };
  }
  if (days === 0) {
    return { label: i18nT("ssh.expiry.today"), tone: "danger", urgent: true, tooltip };
  }
  if (days <= 3) {
    return { label: i18nT("ssh.expiry.urgentBadge", { days }), tone: "danger", urgent: true, tooltip };
  }
  if (days <= 7) {
    return { label: i18nT("ssh.expiry.urgentBadge", { days }), tone: "warn", urgent: true, tooltip };
  }
  return { label: i18nT("ssh.expiry.futureBadge", { days }), tone: "neutral", urgent: false, tooltip };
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
  if (failure === "host_key_changed") return i18nT("ssh.failure.hostKeyChanged");
  if (failure === "host_key_unknown") return i18nT("ssh.failure.hostKeyUnknown");
  if (failure === "host_key_revoked") return i18nT("ssh.failure.hostKeyRevoked");
  if (failure === "auth") return i18nT("ssh.failure.auth");
  if (failure === "config") return i18nT("ssh.failure.config");
  return i18nT("ssh.failure.network");
}

function envLabel(tag?: string): string {
  if (tag === "prod") return i18nT("ssh.env.prod");
  if (tag === "staging") return i18nT("ssh.env.staging");
  if (tag === "dev") return i18nT("ssh.env.dev");
  return i18nT("ssh.env.unset");
}

function envTagTone(tag?: string): TagTone {
  if (tag === "prod") return "indigo";
  return "neutral";
}

export function describeHostEnvTooltip(tag?: string, requireConfirm?: boolean): string | undefined {
  if (tag === "prod") return i18nT("ssh.tooltip.envProd");
  if (tag === "staging") {
    return requireConfirm ? i18nT("ssh.tooltip.envStagingConfirm") : i18nT("ssh.tooltip.envStaging");
  }
  if (tag === "dev") {
    return requireConfirm ? i18nT("ssh.tooltip.envDevConfirm") : i18nT("ssh.tooltip.envDev");
  }
  return requireConfirm ? i18nT("ssh.tooltip.requireConfirm") : undefined;
}

export function describeHostAuthTooltip(h: SSHHostView): string {
  if (h.auth_mode === "password") {
    return h.has_secret ? i18nT("ssh.tooltip.authPwdSaved") : i18nT("ssh.tooltip.authPwdUnsaved");
  }
  if (h.auth_mode === "agent") {
    return i18nT("ssh.tooltip.authAgent");
  }
  return h.key_path
    ? i18nT("ssh.tooltip.authKeyPath", {
        path: h.key_path,
        secretSuffix: h.has_secret ? i18nT("ssh.tooltip.keySecretSaved") : "",
      })
    : i18nT("ssh.tooltip.authDefaultKey");
}

export function describeHostProbeTooltip(
  h: SSHHostView,
  probe?: SSHHostProbe,
  testRes?: SSHTestResult,
): string {
  const addr = `${h.user || "root"}@${h.host}:${h.port || 22}`;
  const authShort =
    h.auth_mode === "password"
      ? i18nT("ssh.tooltip.authShortPwd")
      : h.auth_mode === "agent"
        ? "ssh-agent"
        : i18nT("ssh.tooltip.authShortKey");
  if (probe?.reachable) {
    const metrics = [
      probe.os,
      `CPU ${Math.round(probe.cpu_pct)}%`,
      i18nT("ssh.tooltip.probeMem", { pct: Math.round(probe.mem_pct) }),
      i18nT("ssh.tooltip.probeDisk", { pct: Math.round(probe.disk_pct) }),
      probe.latency_ms ? `${probe.latency_ms} ms` : "",
    ].filter(Boolean);
    return `${addr} (${authShort}) · ${metrics.join(" · ")}${probe.alert ? ` · ${probe.alert}` : ""}`;
  }
  if (probe && !probe.reachable) {
    return `${addr} (${authShort}) · ${probe.alert || failureLabel(probe.failure)}`;
  }
  if (testRes) {
    return `${addr} (${authShort}) · ${
      testRes.reachable ? i18nT("ssh.tooltip.testOk", { ms: testRes.latency_ms }) : testRes.detail || failureLabel(testRes.failure)
    }`;
  }
  return `${addr} · ${authShort}${h.proxy_jump ? ` · ${i18nT("ssh.tooltip.jump", { jump: h.proxy_jump })}` : ""}`;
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
  const { t, locale } = useI18n();
  return useMemo(() => {
    void locale;
    const seen = new Set<string>();
    const opts: { value: string; label: string }[] = [{ value: "", label: t("ssh.form.projectNone") }];
    for (const p of store.fleet?.projects ?? []) {
      seen.add(p.id);
      opts.push({ value: p.id, label: p.name && p.name !== p.id ? `${p.name} (${p.id})` : p.id });
    }
    if (extraProjectId && !seen.has(extraProjectId)) {
      opts.push({ value: extraProjectId, label: extraProjectId });
    }
    return opts;
  }, [store.fleet, extraProjectId, t, locale]);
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
  const { t } = useI18n();
  const saveBusy = busyKey === (isEdit ? `saveEdit:${draft.id}` : "saveCreate");
  const saveTestBusy = busyKey === (isEdit ? `saveTestEdit:${draft.id}` : "saveTestCreate");
  const keyPickBusy = busyKey === (isEdit ? `pickKey:${draft.id}` : "pickKey:create");
  const keyImportBusy = busyKey === (isEdit ? `importPasteKey:${draft.id}` : "importPasteKey:create");

  return (
    <div className="workspace-stack">
      <div className="host-form-grid">
        <label className="host-form-field">
          <span className="host-form-label">{t("ssh.form.nameLabel")}</span>
          <TextField
            type="text"
            aria-label={t("ssh.form.nameAria")}
            placeholder={t("ssh.form.namePlaceholder")}
            value={draft.name}
            onChange={(e) => onDraftChange({ ...draft, name: e.target.value })}
          />
        </label>
        <label className="host-form-field">
          <span className="host-form-label">{t("ssh.form.hostLabel")}</span>
          <TextField
            type="text"
            aria-label={t("ssh.form.hostLabel")}
            placeholder={t("ssh.form.hostPlaceholder")}
            value={draft.host}
            onChange={(e) => onDraftChange({ ...draft, host: e.target.value })}
          />
        </label>
        <label className="host-form-field">
          <span className="host-form-label">{t("ssh.form.portLabel")}</span>
          <TextField
            type="number"
            className="tabular-nums"
            aria-label={t("ssh.form.portLabel")}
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
          <span className="host-form-label">{t("ssh.form.userLabel")}</span>
          <TextField
            type="text"
            aria-label={t("ssh.form.userLabel")}
            placeholder="root"
            value={draft.user}
            onChange={(e) => onDraftChange({ ...draft, user: e.target.value })}
          />
        </label>

        <div className="host-form-field">
          <span className="host-form-label">{t("ssh.form.envLabel")}</span>
          <SegmentedPicker
            size="sm"
            ariaLabel={t("ssh.form.envAria")}
            value={(draft.env_tag as "dev" | "staging" | "prod") || "dev"}
            onChange={(env_tag) => onDraftChange({ ...draft, env_tag, require_confirm: env_tag === "prod" })}
            options={[
              { value: "dev", label: t("ssh.env.dev") },
              { value: "staging", label: t("ssh.env.staging") },
              { value: "prod", label: t("ssh.env.prod") },
            ]}
          />
        </div>
        <div className="host-form-field">
          <span className="host-form-label">{t("ssh.form.authLabel")}</span>
          <SegmentedPicker
            size="sm"
            ariaLabel={t("ssh.form.authLabel")}
            value={draft.auth_mode}
            onChange={(auth_mode) => onDraftChange({ ...draft, auth_mode })}
            options={[
              { value: "key", label: t("ssh.form.keyFileLabel") },
              { value: "agent", label: "ssh-agent" },
              { value: "password", label: t("ssh.form.keyChainPwdLabel") },
            ]}
          />
        </div>

        {draft.auth_mode === "key" ? (
          <>
            <div className="host-form-field host-form-span">
              <span className="host-form-label">{t("ssh.form.keyFileLabel")}</span>
              <div className="host-form-inline">
                <TextField
                  type="text"
                  aria-label={t("ssh.form.keyPathAria")}
                  placeholder={t("ssh.form.keyPathPlaceholder")}
                  value={draft.key_path ?? ""}
                  onChange={(e) => onDraftChange({ ...draft, key_path: e.target.value })}
                />
                <ActionButton size="sm" variant="ghost" busy={keyPickBusy} onClick={onPickKey}>
                  {t("ssh.form.pickKeyBtn")}
                </ActionButton>
                <ActionButton size="sm" variant="ghost" expanded={pasteKeyOpen} onClick={onTogglePasteKey}>
                  {pasteKeyOpen ? t("ssh.form.collapsePasteKey") : t("ssh.form.pasteKeyBtn")}
                </ActionButton>
              </div>
            </div>
            <div className="host-form-span">
              <InlineCollapse open={pasteKeyOpen}>
                <div className="panel-inset host-form-paste">
                  <div className="host-form-grid">
                    <label className="host-form-field">
                      <span className="host-form-label">{t("ssh.form.keyFileNameLabel")}</span>
                      <TextField
                        type="text"
                        aria-label={t("ssh.form.keyFileNameAria")}
                        placeholder={t("ssh.form.keyFileNamePlaceholder")}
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
                        {t("ssh.form.importPasteKeyBtn")}
                      </ActionButton>
                    </div>
                    <label className="host-form-field host-form-span">
                      <span className="host-form-label">{t("ssh.form.keyContentLabel")}</span>
                      <TextAreaField
                        className="project-config-editor"
                        aria-label={t("ssh.form.keyContentLabel")}
                        placeholder={t("ssh.form.keyContentPlaceholder")}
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
              <span className="host-form-label">
                {draft.auth_mode === "password" ? t("ssh.form.loginPwdLabel") : t("ssh.form.keyPassLabel")}
              </span>
              <TextField
                type="password"
                aria-label={draft.auth_mode === "password" ? t("ssh.form.loginPwdLabel") : t("ssh.form.keyPassLabel")}
                placeholder={
                  draft.auth_mode === "password"
                    ? isEdit && hasExistingSecret
                      ? t("ssh.form.pwdKeepPlaceholder")
                      : t("ssh.form.pwdNewPlaceholder")
                    : isEdit && hasExistingSecret
                      ? t("ssh.form.passKeepPlaceholder")
                      : t("ssh.form.passNewPlaceholder")
                }
                value={secretInput}
                onChange={(e) => onSecretInputChange(e.target.value)}
              />
            </label>
          ) : (
            <span className="collection-note">{t("ssh.form.agentHint")}</span>
          )}
        </div>

        <label className="host-form-field host-form-span">
          <span className="host-form-label">{t("ssh.form.noteLabel")}</span>
          <TextAreaField
            aria-label={t("ssh.form.noteAria")}
            rows={2}
            placeholder={t("ssh.form.notePlaceholder")}
            value={draft.note ?? ""}
            onChange={(e) => onDraftChange({ ...draft, note: e.target.value })}
          />
        </label>
      </div>

      <Disclosure
        title={t("ssh.form.extraSectionTitle")}
        meta={
          [
            draft.group,
            draft.starred ? t("ssh.form.starredMeta") : "",
            draft.proxy_jump ? t("ssh.tooltip.jump", { jump: draft.proxy_jump }) : "",
            draft.provider,
            draft.expires_at,
          ]
            .filter(Boolean)
            .join(" · ") || t("ssh.form.optionalMeta")
        }
      >
        <div className="host-form-grid">
          <label className="host-form-field">
            <span className="host-form-label">{t("ssh.form.groupLabel")}</span>
            <TextField
              type="text"
              aria-label={t("ssh.form.groupAria")}
              placeholder={t("ssh.form.groupPlaceholder")}
              value={draft.group ?? ""}
              onChange={(e) => onDraftChange({ ...draft, group: e.target.value })}
            />
          </label>

          <div className="host-form-field">
            <span className="host-form-label">{t("ssh.form.starLabel")}</span>
            <div className="toolbar-row" style={{ minHeight: "var(--ctrl-md)" }}>
              <Checkbox
                checked={Boolean(draft.starred)}
                onChange={(starred) => onDraftChange({ ...draft, starred })}
                label={t("ssh.form.starCheckbox")}
              />
              <span className="collection-note">{t("ssh.form.starHint")}</span>
            </div>
          </div>

          <div className="host-form-field">
            <span className="host-form-label">{t("ssh.form.projectLabel")}</span>
            <Select
              label={t("ssh.form.projectLabel")}
              value={draft.project_id ?? ""}
              onChange={(val) => onDraftChange({ ...draft, project_id: val })}
              options={projectOptions}
            />
          </div>

          <label className="host-form-field">
            <span className="host-form-label">{t("ssh.form.jumpLabel")}</span>
            <TextField
              type="text"
              aria-label={t("ssh.form.jumpAria")}
              placeholder={t("ssh.form.jumpPlaceholder")}
              value={draft.proxy_jump ?? ""}
              onChange={(e) => onDraftChange({ ...draft, proxy_jump: e.target.value })}
            />
          </label>

          <label className="host-form-field">
            <span className="host-form-label">{t("ssh.form.providerLabel")}</span>
            <TextField
              type="text"
              aria-label={t("ssh.form.providerAria")}
              placeholder={t("ssh.form.providerPlaceholder")}
              value={draft.provider ?? ""}
              onChange={(e) => onDraftChange({ ...draft, provider: e.target.value })}
            />
          </label>

          <label className="host-form-field">
            <span className="host-form-label">{t("ssh.form.expiresLabel")}</span>
            <TextField
              type="text"
              className="tabular-nums"
              aria-label={t("ssh.form.expiresAria")}
              placeholder="YYYY-MM-DD"
              value={draft.expires_at ?? ""}
              onChange={(e) => onDraftChange({ ...draft, expires_at: e.target.value })}
            />
          </label>

          <div className="host-form-field">
            <span className="host-form-label">{t("ssh.form.billingLabel")}</span>
            <Select
              label={t("ssh.form.billingAria")}
              value={draft.billing_cycle ?? ""}
              onChange={(billing_cycle) => onDraftChange({ ...draft, billing_cycle })}
              options={[
                { value: "", label: t("ssh.form.billingUnset") },
                { value: "monthly", label: t("ssh.billing.monthly") },
                { value: "quarterly", label: t("ssh.billing.quarterly") },
                { value: "yearly", label: t("ssh.billing.yearly") },
                { value: "3y", label: t("ssh.billing.3y") },
                { value: "lifetime", label: t("ssh.billing.lifetime") },
              ]}
            />
          </div>

          <label className="host-form-field">
            <span className="host-form-label">{t("ssh.form.renewUrlLabel")}</span>
            <TextField
              type="url"
              aria-label={t("ssh.form.renewUrlAria")}
              placeholder="https://billing.example.com"
              value={draft.renew_url ?? ""}
              onChange={(e) => onDraftChange({ ...draft, renew_url: e.target.value })}
            />
          </label>

          <label className="host-form-field host-form-span">
            <span className="host-form-label">{t("ssh.form.panelUrlLabel")}</span>
            <TextField
              type="url"
              aria-label={t("ssh.form.panelUrlLabel")}
              placeholder="https://panel.example.com"
              value={draft.panel_url ?? ""}
              onChange={(e) => onDraftChange({ ...draft, panel_url: e.target.value })}
            />
          </label>
        </div>
      </Disclosure>

      <div className="host-form-footer">
        <ActionButton size="sm" variant="ghost" onClick={onCancel}>
          {t("ssh.common.cancel")}
        </ActionButton>
        <ActionButton
          size="sm"
          variant="secondary"
          busy={saveTestBusy}
          disabled={!draft.host.trim() || saveBusy}
          onClick={onSaveAndTest}
        >
          {t("ssh.form.saveTestBtn")}
        </ActionButton>
        <ActionButton
          size="sm"
          variant="primary"
          busy={saveBusy}
          disabled={!draft.host.trim() || saveTestBusy}
          onClick={onSave}
        >
          {isEdit ? t("ssh.common.save") : t("ssh.form.saveHostBtn")}
        </ActionButton>
      </div>
    </div>
  );
}

/**
 * Right panel: create SSH host form (supports pasting ssh command, importing key, and save & test).
 */
export function HostCreatePane({
  onSaved,
  onCancel,
}: {
  onSaved?: (hostId: string) => void;
  onCancel?: () => void;
}) {
  const { t } = useI18n();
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
        setSmartParseNote(t("ssh.create.parseError"));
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
      t("ssh.create.parsedPrefix", {
        user: parsed.user || "root",
        host: parsed.host,
        port: parsed.port,
        jump: parsed.proxy_jump ? ` · ${t("ssh.tooltip.jump", { jump: parsed.proxy_jump })}` : "",
        key: parsed.key_path ? t("ssh.create.parsedKey", { path: parsed.key_path }) : "",
      }),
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
          store.showToast(
            t("ssh.create.testOkToast", {
              name: saved.name,
              ms: res.latency_ms,
              banner: res.banner ? ` · ${res.banner}` : "",
            }),
          );
        } else if (isHostKeyFailure(res)) {
          store.showToast(t("ssh.create.savedVerifyKeyToast", { name: saved.name }), "info");
        } else {
          store.showToast(
            t("ssh.create.savedTestFailToast", {
              name: saved.name,
              reason: res.detail || failureLabel(res.failure),
            }),
            "info",
          );
        }
      } else {
        store.showToast(t("ssh.create.addedToast", { name: saved.name }));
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
      <SurfacePanel title={t("ssh.create.panelTitle")} meta={t("ssh.create.panelMeta")}>
        <div className="workspace-stack">
          <div className="toolbar-row">
            <TextField
              type="text"
              className="tabular-nums"
              style={{ flex: 1 }}
              aria-label={t("ssh.create.smartInputAria")}
              placeholder={t("ssh.create.smartInputPlaceholder")}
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
              {t("ssh.create.parseBtn")}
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
                      ? t("ssh.create.importedEncryptedKey", { name: res.file_name })
                      : t("ssh.create.importedKey", { name: res.file_name }),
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
                      ? t("ssh.create.importedEncryptedKey", { name: res.file_name })
                      : t("ssh.create.importedKey", { name: res.file_name }),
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
 * Right panel: scan and import candidate hosts from ~/.ssh/config.
 */
export function HostImportConfigPane({
  onImported,
}: {
  onImported?: () => void;
}) {
  const { t } = useI18n();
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
      store.showToast(t("ssh.import.importedOneToast", { name: entry.name }));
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
      store.showToast(t("ssh.import.importedManyToast", { count: selectedUnimported.length }));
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
        title={t("ssh.import.panelTitle")}
        meta={candidates.length > 0 ? t("ssh.import.foundMeta", { count: candidates.length }) : undefined}
        actions={
          <>
            <IconButton
              icon="refresh"
              label={t("ssh.import.rescanAria")}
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
                  {selectedUnimported.length === unimportedCandidates.length
                    ? t("ssh.import.unselectAll")
                    : t("ssh.import.selectAll")}
                </ActionButton>
                <ActionButton
                  size="sm"
                  variant="primary"
                  busy={busyKey === "importSelectedConfig"}
                  disabled={selectedUnimported.length === 0}
                  onClick={() => void importSelected()}
                >
                  {t("ssh.import.importSelected", { count: selectedUnimported.length })}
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
          <EmptyState summary={t("ssh.import.empty")} actionLabel={t("ssh.import.rescanBtn")} onAction={() => void scanConfig()} />
        ) : (
          <div className="table-scroll">
            <table className="data-table">
              <thead>
                <tr>
                  <th>{t("ssh.import.colSelect")}</th>
                  <th>{t("ssh.import.colAlias")}</th>
                  <th>{t("ssh.import.colAddress")}</th>
                  <th>{t("ssh.import.colKeyJump")}</th>
                  <th className="col-actions">{t("ssh.import.colStateAction")}</th>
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
                          label={t("ssh.import.selectAliasAria", { alias: cand.alias })}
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
                            <Tooltip label={t("ssh.import.keyPathTooltip", { path: cand.identity_file })}>
                              <span className="slot-role-pill">{shortenMiddlePath(cand.identity_file, 26)}</span>
                            </Tooltip>
                          ) : (
                            <span className="collection-note">{t("ssh.import.agentDefault")}</span>
                          )}
                          {cand.proxy_jump ? (
                            <Tooltip label={t("ssh.import.jumpTooltip", { jump: cand.proxy_jump })}>
                              <span className="slot-role-pill">{t("ssh.tooltip.jump", { jump: cand.proxy_jump })}</span>
                            </Tooltip>
                          ) : null}
                        </div>
                      </td>
                      <td className="col-actions">
                        {exists ? (
                          <StatusBadge tone="neutral" label={t("ssh.import.existsBadge")} />
                        ) : (
                          <ActionButton
                            size="sm"
                            variant="secondary"
                            busy={busyKey === candKey}
                            onClick={() => void importCandidate(cand)}
                          >
                            {t("ssh.import.importBtn")}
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
 * Right panel: multi-host selection and batch remote ops recipe execution.
 */
export function HostBatchRecipePane() {
  const { t } = useI18n();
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
          ? t("ssh.batch.dispatchedApprovedToast", { minutes: grantSessionMinutes, count: hostIds.length })
          : t("ssh.batch.dispatchedToast", { count: hostIds.length }),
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
        <EmptyState summary={t("ssh.batch.noHosts")} />
      ) : recipes.length === 0 || !selectedRecipe ? (
        <EmptyState summary={t("ssh.batch.noRecipes")} />
      ) : (
        <SurfacePanel
          title={t("ssh.batch.panelTitle", { count: selectedIds.size })}
          meta={t("ssh.batch.panelMeta")}
        >
          <div className="workspace-stack">
            <div className="host-form-grid">
              <div className="host-form-field">
                <span className="host-form-label">{t("ssh.batch.recipeLabel")}</span>
                <Select
                  label={t("ssh.batch.recipeSelectAria")}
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
                  <span className="host-form-label">{t("ssh.batch.paramLabel", { name: pName })}</span>
                  {pSpec.choices && pSpec.choices.length > 0 ? (
                    <Select
                      label={t("ssh.batch.paramAria", { name: pName })}
                      value={resolvedParams[pName] ?? ""}
                      onChange={(val) => setParamDrafts((cur) => ({ ...cur, [pName]: val }))}
                      options={pSpec.choices.map((c) => ({ value: c, label: c }))}
                    />
                  ) : (
                    <TextField
                      type="text"
                      aria-label={t("ssh.batch.paramAria", { name: pName })}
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
              <SearchField
                value={query}
                onChange={setQuery}
                label={t("ssh.batch.searchAria")}
                placeholder={t("ssh.batch.searchPlaceholder")}
              />
              <span className="toolbar-spacer" />
              <ActionButton
                size="sm"
                variant="ghost"
                onClick={() => setSelectedIds(new Set(filteredHosts.map((h) => h.id)))}
              >
                {t("ssh.batch.selectAll", { count: filteredHosts.length })}
              </ActionButton>
              <ActionButton size="sm" variant="ghost" onClick={() => setSelectedIds(new Set())}>
                {t("ssh.batch.clear")}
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
                {t("ssh.batch.dispatchBtn", { count: selectedIds.size })}
              </ActionButton>
            </div>
          </div>
        </SurfacePanel>
      )}

      <ConfirmDialog
        open={Boolean(pendingBatchProd)}
        danger
        title={t("ssh.batch.prodDialogTitle")}
        items={pendingBatchProd?.prodNames ?? []}
        consequence={
          pendingBatchProd
            ? t("ssh.batch.prodDialogConsequence", {
                count: pendingBatchProd.prodNames.length,
                title: pendingBatchProd.recipe.title,
              })
            : null
        }
        confirmLabel={t("ssh.batch.prodConfirmOnce")}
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
            {t("ssh.batch.prodApprove30")}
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
  const { t } = useI18n();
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
        {store.sshHosts === null ? (
          <SkeletonRows rows={4} />
        ) : (
          <EmptyState summary={t("ssh.detail.notFound", { id: hostId })} />
        )}
      </div>
    );
  }

  const probe = probes[h.id];
  const capabilityList = probe?.capabilities ?? [];
  const caps = new Set(capabilityList);
  const dynamicTabs: { value: HostInnerTab; label: string }[] = [
    { value: "overview", label: t("ssh.detail.tabOverview") },
    { value: "docker", label: t("ssh.detail.tabDocker") },
    { value: "sites", label: t("ssh.detail.tabSites") },
    { value: "services", label: t("ssh.detail.tabServices") },
    { value: "processes", label: t("ssh.detail.tabProcesses") },
    { value: "firewall", label: t("ssh.detail.tabFirewall") },
    { value: "cron", label: t("ssh.detail.tabCron") },
    { value: "files", label: t("ssh.detail.tabFiles") },
    { value: "terminal", label: t("ssh.detail.tabTerminal") },
    { value: "recipes", label: t("ssh.detail.tabRecipes") },
  ];
  const resolvedTab: HostInnerTab = dynamicTabs.some((tabItem) => tabItem.value === curTab) ? curTab : "overview";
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
        ? t("ssh.detail.credPwdSaved")
        : t("ssh.detail.credPwdUnsaved")
      : h.auth_mode === "key"
        ? h.key_path
          ? t("ssh.detail.credKeyPath", {
              path: shortenMiddlePath(h.key_path, 32),
              secret: h.has_secret ? t("ssh.detail.credKeySecret") : "",
            })
          : t("ssh.detail.credDefaultKey")
        : t("ssh.detail.credAgent");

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
        store.showToast(
          t("ssh.create.testOkToast", {
            name: h.name,
            ms: res.latency_ms,
            banner: res.banner ? ` · ${res.banner}` : "",
          }),
        );
      } else if (!isHostKeyFailure(res)) {
        if (res.failure === "auth") {
          setLocalError({
            kind: "blocked",
            message: t("ssh.detail.errAuth", {
              name: h.name,
              detail: res.detail ? ` (${res.detail})` : "",
            }),
          });
        } else if (res.failure === "config") {
          setLocalError({
            kind: "business",
            message: t("ssh.detail.errConfig", {
              name: h.name,
              detail: res.detail || t("ssh.detail.errConfigFallback"),
            }),
          });
        } else {
          setLocalError({
            kind: "network",
            message: t("ssh.detail.errNetwork", {
              name: h.name,
              detail: res.detail || t("ssh.detail.errNetworkFallback"),
            }),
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
      store.showToast(t("ssh.detail.trustedKeyToast", { name: h.name }));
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
        store.showToast(t("ssh.detail.savedHostToast", { name: saved.name }));
      }
    } catch (err) {
      setEditError(classifyError(err as Error));
    } finally {
      setBusyKey(null);
    }
  };

  const switchTab = (tab: HostInnerTab) => {
    setCurTab(tab);
    onTabChange?.(tab);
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
        res.backup_path
          ? t("ssh.detail.wroteFileBackupToast", { path: res.remote_path, backup: res.backup_path })
          : t("ssh.detail.wroteFileToast", { path: res.remote_path }),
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
        title: t("ssh.detail.writeFileTitle", { path: remotePath }),
        command: t("ssh.detail.writeFileCmd", { path: remotePath }),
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
      store.showToast(t("ssh.detail.startedTaskToast", { title: run.title }));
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
      store.showToast(t("ssh.detail.startedRollbackToast", { title: run.title }));
      await Promise.all([store.refreshActivityData(), store.refreshSSH()]);
    } catch (err) {
      setLocalError(classifyError(err as Error));
    } finally {
      setBusyKey(null);
    }
  };

  const triggerRollbackRecipe = async (rc: RemoteRecipeSpec, params: Record<string, string>) => {
    const cmdDesc =
      rc.rollback_command ||
      t("ssh.detail.rollbackCmdFallback", { paths: (rc.backup_paths ?? []).join(", ") });
    if (isProdHost && !isSessionApproved) {
      setPendingProdExec({
        mode: "recipe_rollback",
        title: t("ssh.detail.rollbackRecipeTitle", { title: rc.title }),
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
      setPendingProdExec({ mode: "exec", title: t("ssh.detail.quickExecTitle"), command: trimmed });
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
      setUnitLog({
        title: t("ssh.detail.unitActionTitle", {
          kind: t(kind === "systemd" ? "ssh.detail.kindService" : "ssh.detail.kindContainer"),
          action,
          target,
        }),
        result: res,
      });
      store.showToast(t("ssh.detail.unitActionDoneToast", { target, action, code: res.exit_code }));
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
    const title = t("ssh.detail.unitActionTitle", {
      kind: t(kind === "systemd" ? "ssh.detail.kindService" : "ssh.detail.kindContainer"),
      action,
      target,
    });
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
      setUnitLog({
        title: `${t(kind === "systemd" ? "ssh.detail.serviceLog" : "ssh.detail.containerLog")} · ${target}`,
        result: res,
      });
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
          title={t("ssh.detail.lastTaskTitle", { title: liveRun.title })}
          description={
            liveRun.error
              ? liveRun.error
              : liveRun.stage
                ? t("ssh.detail.lastTaskStage", {
                    stage: liveRun.stage,
                    ms: liveRun.duration_ms ? ` · ${liveRun.duration_ms} ms` : "",
                  })
                : t("ssh.detail.lastTaskId", { id: liveRun.run_id })
          }
        >
          <StatusBadge tone={tone} label={liveRun.status} />
          <ActionButton size="sm" variant="secondary" onClick={() => void actionApi.show(liveRun.run_id)}>
            {t("ssh.detail.viewLiveStream")}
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
              label={t("ssh.common.exitCode", { code: unitLog.result.exit_code })}
            />
            <span className="collection-note tabular-nums">{unitLog.result.duration_ms} ms</span>
            <span className="toolbar-spacer" />
            <ActionButton size="sm" variant="ghost" onClick={() => setUnitLog(undefined)}>
              {t("ssh.common.collapse")}
            </ActionButton>
          </div>
          <pre className="log-terminal">{unitLog.result.output || t("ssh.common.noOutput")}</pre>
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
                    label={t("ssh.detail.approvedPill", { mins: Math.max(1, Math.ceil(hostApprovedSec / 60)) })}
                    title={t("ssh.detail.approvedTooltip", { mins: Math.max(1, Math.ceil(hostApprovedSec / 60)) })}
                  />
                ) : null}
                <HostStatusPill host={h} probe={probe} testRes={testResult} probing={isHostProbing} />
              </div>
              <div className="collection-note tabular-nums">
                {addrText}
                {h.group ? ` · ${h.group}` : ""}
                {probe?.os ? ` · ${probe.os}` : ""}
                {linkedProject ? t("ssh.detail.projectPrefix", { name: linkedProject.name || linkedProject.id }) : ""}
              </div>
            </div>
          </div>

          <div className="toolbar-row">
            <ActionButton size="sm" variant="ghost" busy={busyKey === `test:${h.id}`} onClick={() => void testOne()}>
              {t("ssh.detail.testBtn")}
            </ActionButton>
            <ActionButton size="sm" variant="ghost" busy={isHostProbing} onClick={() => void probeOne()}>
              {t("ssh.common.probe")}
            </ActionButton>
            <ActionButton
              size="sm"
              variant={editing ? "secondary" : "ghost"}
              onClick={() => (editing ? setEditing(false) : startEdit(h))}
            >
              {editing ? t("ssh.detail.collapseEdit") : t("ssh.common.edit")}
            </ActionButton>
            <ActionButton size="sm" variant="secondary" onClick={() => store.openHostWorkbench(h.id)}>
              {t("ssh.detail.terminalBtn")}
            </ActionButton>
            <IconButton
              icon="menu"
              label={t("ssh.detail.moreActionsAria", { name: h.name })}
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
          title={t("ssh.detail.editPanelTitle")}
          actions={<CopyPill label={t("ssh.detail.copySshCmd")} value={buildSSHCommand(h)} />}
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
                        ? t("ssh.create.importedEncryptedKey", { name: res.file_name })
                        : t("ssh.create.importedKey", { name: res.file_name }),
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
                        ? t("ssh.create.importedEncryptedKey", { name: res.file_name })
                        : t("ssh.create.importedKey", { name: res.file_name }),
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
        ariaLabel={t("ssh.detail.opsTabsAria", { name: h.name })}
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
                title={t("ssh.detail.expiryAlertTitle", { name: h.name, label: expiryInfo.label })}
                description={[
                  h.provider ? t("ssh.detail.providerPrefix", { provider: h.provider }) : "",
                  h.expires_at ? t("ssh.detail.expiresPrefix", { date: h.expires_at }) : "",
                  t("ssh.detail.expiryAlertDesc"),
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
                    {t("ssh.detail.renewNow")}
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
                  {t("ssh.detail.migrateOut")}
                </ActionButton>
              </SettingRow>
            </div>
          ) : null}

          {probe?.reachable ? (
            <>
              <HostStatusRings probe={probe} hostName={h.name} />

              <div className="ssh-jump-pills" role="group" aria-label={t("ssh.detail.quickJumpAria", { name: h.name })}>
                <button type="button" className="ssh-jump-pill ctrl-focus" onClick={() => switchTab("docker")}>
                  <span>{t("ssh.detail.tabDocker")}</span>
                  <StatusBadge
                    tone="info"
                    label={t("ssh.detail.runningCount", {
                      count: probe.running_containers ?? opsSnapshot?.containers.filter((c) => c.state === "running").length ?? 0,
                    })}
                  />
                </button>
                <button type="button" className="ssh-jump-pill ctrl-focus" onClick={() => switchTab("sites")}>
                  <span>{t("ssh.detail.tabSites")}</span>
                  <StatusBadge
                    tone={caps.has("caddy") || caps.has("nginx") ? "ok" : "neutral"}
                    label={
                      caps.has("caddy")
                        ? "Caddy"
                        : caps.has("nginx")
                          ? "Nginx"
                          : probe.panel?.label || t("ssh.detail.panelReadyFallback")
                    }
                  />
                </button>
                <button type="button" className="ssh-jump-pill ctrl-focus" onClick={() => switchTab("services")}>
                  <span>{t("ssh.detail.sysServices")}</span>
                  <StatusBadge
                    tone="ok"
                    label={t("ssh.detail.activeCount", {
                      count: probe.running_services ?? opsSnapshot?.services.filter((s) => s.sub === "running").length ?? 0,
                    })}
                  />
                </button>
                <button type="button" className="ssh-jump-pill ctrl-focus" onClick={() => switchTab("firewall")}>
                  <span>{t("ssh.detail.tabFirewall")}</span>
                  <StatusBadge
                    tone="neutral"
                    label={t("ssh.detail.listeningCount", {
                      count: probe.listening_ports ?? opsSnapshot?.ports.length ?? 0,
                    })}
                  />
                </button>
              </div>

              <div className="ssh-sys-matrix">
                <SurfacePanel
                  title={t("ssh.detail.sysInfoTitle")}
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
                              store.showToast(t("ssh.detail.cleanedCacheToast"));
                              return probeOne();
                            })
                            .catch((e) => setLocalError(classifyError(e as Error)))
                            .finally(() => setBusyKey(null));
                        }}
                      >
                        {t("ssh.detail.cleanCacheBtn")}
                      </ActionButton>
                      <ActionButton size="sm" variant="ghost" busy={isHostProbing} onClick={() => void probeOne()}>
                        {t("ssh.detail.reprobeBtn")}
                      </ActionButton>
                    </>
                  }
                >
                  <div className="ssh-kv-grid">
                    <span className="ssh-kv-label">{t("ssh.detail.kvHostname")}</span>
                    <span className="ssh-kv-value tabular-nums">{probe.hostname || h.name}</span>

                    <span className="ssh-kv-label">{t("ssh.detail.kvOsKernel")}</span>
                    <span className="ssh-kv-value tabular-nums">
                      {[probe.os, probe.kernel, probe.arch].filter(Boolean).join(" · ") || "Linux"}
                    </span>

                    <span className="ssh-kv-label">{t("ssh.detail.kvCpuArch")}</span>
                    <span className="ssh-kv-value tabular-nums">
                      {probe.cpu_model
                        ? `${probe.cpu_model}${probe.cpu_cores ? t("ssh.detail.coresSuffix", { count: probe.cpu_cores }) : ""}`
                        : t("ssh.detail.coresOnly", { count: probe.cpu_cores ?? 1 })}
                    </span>

                    <span className="ssh-kv-label">{t("ssh.detail.kvNetLatency")}</span>
                    <span className="ssh-kv-value tabular-nums">
                      {probe.primary_ip || h.host} · {probe.latency_ms} ms
                      {uptimeZh ? t("ssh.detail.onlineUptime", { uptime: uptimeZh }) : ""}
                    </span>

                    <span className="ssh-kv-label">{t("ssh.detail.kvTcpCc")}</span>
                    <span className="toolbar-row">
                      <StatusBadge
                        tone={probe.tcp_congestion === "bbr" ? "ok" : "neutral"}
                        label={probe.tcp_congestion || t("ssh.detail.defaultLabel")}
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
                                store.showToast(t("ssh.detail.bbrEnabledToast"));
                                return probeOne();
                              })
                              .catch((e) => setLocalError(classifyError(e as Error)))
                              .finally(() => setBusyKey(null));
                          }}
                        >
                          {t("ssh.detail.enableBbrBtn")}
                        </ActionButton>
                      ) : null}
                    </span>

                    <span className="ssh-kv-label">{t("ssh.detail.kvSwap")}</span>
                    <span className="toolbar-row">
                      <span className="ssh-kv-value tabular-nums">
                        {probe.swap_total_mb && probe.swap_total_mb > 0
                          ? `${probe.swap_used_mb ?? 0} / ${probe.swap_total_mb} MB`
                          : t("ssh.detail.swapUnconfigured")}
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
                                store.showToast(t("ssh.detail.swapConfiguredToast"));
                                return probeOne();
                              })
                              .catch((e) => setLocalError(classifyError(e as Error)))
                              .finally(() => setBusyKey(null));
                          }}
                        >
                          {t("ssh.detail.configureSwapBtn")}
                        </ActionButton>
                      ) : null}
                    </span>
                  </div>
                </SurfacePanel>

                <SurfacePanel
                  title={t("ssh.detail.panelTitle")}
                  actions={
                    <ActionButton
                      size="sm"
                      variant="secondary"
                      onClick={() => {
                        store.setActiveSSHHostId(h.id);
                        store.setHostsTab("sftp");
                      }}
                    >
                      {t("ssh.common.dualSftp")}
                    </ActionButton>
                  }
                >
                  <div className="workspace-stack" style={{ gap: "var(--space-3)" }}>
                    {probe.panel || panelDetails[h.id]?.detected
                      ? (() => {
                          const pInfo = panelDetails[h.id];
                          const pLabel = pInfo?.label || probe.panel?.label || t("ssh.detail.remotePanelFallback");
                          const pActive = pInfo ? pInfo.active : Boolean(probe.panel?.active);
                          const pBase = pInfo?.base_dir || probe.panel?.base_dir || "";
                          const pPort = pInfo?.port || probe.panel?.port;
                          return (
                            <div className="panel-inset">
                              <div className="workspace-stack" style={{ gap: "var(--space-2)" }}>
                                <div className="toolbar-row">
                                  <strong>{pLabel}</strong>
                                  <StatusBadge
                                    tone={pActive ? "ok" : "info"}
                                    label={t(pActive ? "ssh.detail.panelRunning" : "ssh.detail.panelStopped")}
                                  />
                                  {pPort ? <span className="collection-note tabular-nums">:{pPort}</span> : null}
                                  {pBase ? (
                                    <Tooltip label={t("ssh.detail.panelBaseDirTooltip", { dir: pBase })}>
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
                                            store.showToast(t("ssh.detail.panelTunnelToast", { url: det.tunnel_url }));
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
                                    {t("ssh.detail.openPanelTunnelBtn")}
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
                                    {t("ssh.detail.panelEntryBtn")}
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
                                            t(pActive ? "ssh.detail.panelStoppedToast" : "ssh.detail.panelStartedToast"),
                                          );
                                          return probeOne();
                                        })
                                        .catch((e) => setLocalError(classifyError(e as Error)))
                                        .finally(() => setBusyKey(null));
                                    }}
                                  >
                                    {t(pActive ? "ssh.detail.stopPanelOnly" : "ssh.detail.startPanel")}
                                  </ActionButton>
                                </div>
                              </div>
                            </div>
                          );
                        })()
                      : (
                        <div className="collection-note">
                          {t("ssh.detail.noPanelNote", {
                            caps: capabilityList.length > 0 ? capabilityList.join(" · ") : t("ssh.detail.basicShell"),
                          })}
                        </div>
                      )}

                    <div className="panel-inset">
                      <div className="workspace-stack" style={{ gap: "var(--space-2)" }}>
                        <strong>{t("ssh.detail.customAssetsTitle")}</strong>
                        <span className="collection-note">{t("ssh.detail.customAssetsDesc")}</span>
                        <div className="toolbar-row">
                          <Select
                            label={t("ssh.detail.selectAgentAria")}
                            value={selectedAgent || store.detectedAgents?.find((a) => a.installed)?.id || "claude"}
                            options={
                              store.detectedAgents && store.detectedAgents.length > 0
                                ? store.detectedAgents.map((a) => ({
                                    value: a.id,
                                    label: `${a.label}${a.installed ? "" : t("ssh.detail.agentNotInstalled")}`,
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
                                  store.showToast(t("ssh.detail.agentStartedToast", { title: run.title }));
                                  return store.refreshActivityData();
                                })
                                .catch((e) => setLocalError(classifyError(e as Error)))
                                .finally(() => setBusyKey(null));
                            }}
                          >
                            {t("ssh.detail.agentDiscoverBtn")}
                          </ActionButton>
                          <ActionButton
                            size="sm"
                            variant="ghost"
                            onClick={() => {
                              store.setActiveSSHHostId(h.id);
                              store.setHostsTab("backup");
                            }}
                          >
                            {t("ssh.detail.backupMigrateBtn")}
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
              summary={
                probe && !probe.reachable
                  ? probe.alert || t("ssh.detail.probeUnreachable")
                  : t("ssh.detail.probeEmpty")
              }
              actionLabel={probe ? t("ssh.detail.reprobeBtn") : t("ssh.common.probeNow")}
              onAction={() => void probeOne()}
            />
          )}

          <SSHHardeningPanel host={h} probe={probe} compact />

          {h.note ? (
            <div className="panel-inset">
              <div className="workspace-stack" style={{ gap: "var(--space-1)" }}>
                <div className="toolbar-row">
                  <strong>{t("ssh.detail.opsNoteTitle")}</strong>
                  <span className="toolbar-spacer" />
                  <ActionButton size="sm" variant="ghost" onClick={() => startEdit(h)}>
                    {t("ssh.detail.editNoteBtn")}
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
                title={t("ssh.detail.lastTestTitle")}
                description={testResult.banner || testResult.detail || `${h.host}:${h.port}`}
              >
                <StatusBadge
                  tone={testResult.reachable ? "ok" : "danger"}
                  label={
                    testResult.reachable
                      ? t("ssh.detail.testConnected", { ms: testResult.latency_ms })
                      : failureLabel(testResult.failure)
                  }
                  tooltip={`${addrText}${testResult.banner ? ` · ${testResult.banner}` : testResult.detail ? ` · ${testResult.detail}` : ""}`}
                />
              </SettingRow>
            </div>
          ) : null}

          <div className="panel-inset">
            <SettingRow title={t("ssh.detail.authCardTitle")} description={credentialHint}>
              <CopyPill label={t("ssh.detail.copyCmdLabel")} value={buildSSHCommand(h)} />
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
                        .then(() => store.showToast(t("ssh.detail.revokedHostToast", { name: h.name })))
                        .catch((e) => setLocalError(classifyError(e as Error)))
                        .finally(() => setBusyKey(null));
                    }}
                  >
                    {t("ssh.detail.revokeHostBtn")}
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
                        .then(() => store.showToast(t("ssh.detail.grantedHostToast", { name: h.name })))
                        .catch((e) => setLocalError(classifyError(e as Error)))
                        .finally(() => setBusyKey(null));
                    }}
                  >
                    {t("ssh.detail.grantHostBtn")}
                  </ActionButton>
                ) : null
              ) : null}
              {h.auth_mode === "password" ? (
                <ActionButton
                  size="sm"
                  variant="secondary"
                  title={t("ssh.detail.deployKeyTooltip")}
                  busy={busyKey === `ed25519:${h.id}`}
                  onClick={() => setDeployKeyOpen(true)}
                >
                  {t("ssh.detail.deployKeyBtn")}
                </ActionButton>
              ) : (
                <StatusBadge tone="ok" label={t("ssh.detail.authReadyBadge")} tooltip={describeHostAuthTooltip(h)} />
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
              aria-label={t("ssh.detail.cmdInputAria")}
              placeholder={t("ssh.detail.cmdInputPlaceholder")}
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
              {t("ssh.detail.quickExecBtn")}
            </ActionButton>
            <ActionButton
              size="sm"
              variant="secondary"
              onClick={() =>
                void berthApi.openSSHTerminalWindow(h.id).catch((e) => setLocalError(classifyError(e as Error)))
              }
            >
              {t("ssh.common.standaloneWindow")}
            </ActionButton>
            <ActionButton
              size="sm"
              variant="ghost"
              onClick={() =>
                void berthApi.openSSHHostSystemTerminal(h.id).catch((e) => setLocalError(classifyError(e as Error)))
              }
            >
              {t("ssh.common.systemTerminal")}
            </ActionButton>
          </div>

          {execResult ? (
            <div className="panel-inset">
              <div className="workspace-stack">
                <div className="toolbar-row">
                  <CopyPill label={`$ ${execResult.command}`} value={execResult.command} />
                  <StatusBadge
                    tone={execResult.exit_code === 0 ? "ok" : "danger"}
                    label={t("ssh.common.exitCode", { code: execResult.exit_code })}
                  />
                  <span className="collection-note tabular-nums">{execResult.duration_ms} ms</span>
                  <span className="toolbar-spacer" />
                  <ActionButton size="sm" variant="ghost" onClick={() => setExecResult(undefined)}>
                    {t("ssh.detail.clearOutputBtn")}
                  </ActionButton>
                </div>
                <pre className="log-terminal">{execResult.output || t("ssh.common.noOutput")}</pre>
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
                title={t("ssh.detail.prodConfirmTitle", { name: h.name })}
                description={t("ssh.detail.prodConfirmDesc")}
              >
                <ActionButton size="sm" variant="danger" onClick={() => setTerminalConfirmed(true)}>
                  {t("ssh.detail.openPtyConfirmBtn")}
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
                  {t("ssh.detail.grantHostBtn")}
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
              aria-label={t("ssh.detail.sftpPathAria")}
              placeholder={t("ssh.detail.sftpPathPlaceholder")}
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
              {t("ssh.detail.goBtn")}
            </ActionButton>
            <ActionButton
              size="sm"
              variant="ghost"
              disabled={sftpLoading}
              onClick={() => void loadRemoteDir(h.id, parentPosixPath(remoteDir?.path ?? "/"))}
            >
              {t("ssh.detail.upDirBtn")}
            </ActionButton>
            <ActionButton size="sm" variant="secondary" onClick={() => setMkdirOpen((v) => !v)}>
              {t("ssh.detail.newDirBtn")}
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
                      store.showToast(
                        t("ssh.detail.uploadedBytesToast", {
                          path: res.remote_path,
                          size: formatRemoteBytes(res.bytes),
                        }),
                      );
                      return loadRemoteDir(h.id, targetDir);
                    }
                    return undefined;
                  })
                  .catch((err) => setLocalError(classifyError(err as Error)))
                  .finally(() => setBusyKey(null));
              }}
            >
              {t("ssh.detail.uploadFileBtn")}
            </ActionButton>
          </div>

          <InlineCollapse open={mkdirOpen}>
            <div className="panel-inset">
              <div className="toolbar-row">
                <TextField
                  type="text"
                  style={{ flex: 1 }}
                  aria-label={t("ssh.detail.mkdirAria")}
                  placeholder={t("ssh.detail.mkdirPlaceholder")}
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
                        store.showToast(t("ssh.detail.mkdirToast", { path: fullPath }));
                        return loadRemoteDir(h.id, baseDir);
                      })
                      .catch((e) => setLocalError(classifyError(e as Error)))
                      .finally(() => setBusyKey(null));
                  }}
                >
                  {t("ssh.common.create")}
                </ActionButton>
              </div>
            </div>
          </InlineCollapse>

          {renameTarget ? (
            <div className="panel-inset">
              <div className="toolbar-row">
                <strong>{t("ssh.detail.renamePromptLabel")}</strong>
                <TextField
                  type="text"
                  style={{ flex: 1 }}
                  aria-label={t("ssh.detail.renameNewPathAria")}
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
                        store.showToast(t("ssh.detail.renamedToast"));
                        return loadRemoteDir(h.id, remoteDir?.path || ".");
                      })
                      .catch((e) => setLocalError(classifyError(e as Error)))
                      .finally(() => setBusyKey(null));
                  }}
                >
                  {t("ssh.detail.confirmRenameBtn")}
                </ActionButton>
                <ActionButton size="sm" variant="ghost" onClick={() => setRenameTarget(null)}>
                  {t("ssh.common.cancel")}
                </ActionButton>
              </div>
            </div>
          ) : null}

          {chmodTarget ? (
            <div className="panel-inset">
              <div className="toolbar-row">
                <Tooltip label={chmodTarget.path}>
                  <strong>{t("ssh.detail.chmodPromptLabel", { path: chmodTarget.path })}</strong>
                </Tooltip>
                <TextField
                  type="text"
                  className="tabular-nums"
                  aria-label={t("ssh.detail.chmodModeAria")}
                  placeholder={t("ssh.detail.chmodPlaceholder")}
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
                        store.showToast(t("ssh.detail.chmodToast"));
                        return loadRemoteDir(h.id, remoteDir?.path || ".");
                      })
                      .catch((e) => setLocalError(classifyError(e as Error)))
                      .finally(() => setBusyKey(null));
                  }}
                >
                  {t("ssh.common.applyPerms")}
                </ActionButton>
                <ActionButton size="sm" variant="ghost" onClick={() => setChmodTarget(null)}>
                  {t("ssh.common.cancel")}
                </ActionButton>
              </div>
            </div>
          ) : null}

          <div className="toolbar-row">
            <span className="collection-note">{t("ssh.detail.quickDirsLabel")}</span>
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
                {quickDir === "." ? t("ssh.detail.homeDirLabel") : quickDir}
              </ActionButton>
            ))}
            <span className="toolbar-spacer" />
            <SearchField
              value={fileSearchKeyword}
              onChange={setFileSearchKeyword}
              label={t("ssh.detail.fileSearchAria", { name: h.name })}
              placeholder={t("ssh.detail.fileSearchPlaceholder")}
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
              {t("ssh.detail.searchBtn")}
            </ActionButton>
            {fileSearchResults ? (
              <ActionButton size="sm" variant="ghost" onClick={() => setFileSearchResults(null)}>
                {t("ssh.detail.exitSearchBtn", { count: fileSearchResults.length })}
              </ActionButton>
            ) : null}
          </div>

          <InlineCollapse open={Boolean(editingRemoteFile)}>
            {editingRemoteFile ? (
              <SurfacePanel
                title={t("ssh.detail.editFileTitle", { path: editingRemoteFile.path })}
                meta={t("ssh.detail.editFileMeta", { size: formatRemoteBytes(editingRemoteFile.size) })}
                actions={
                  <>
                    <ActionButton size="sm" variant="ghost" onClick={() => setEditingRemoteFile(undefined)}>
                      {t("ssh.detail.closeEditorBtn")}
                    </ActionButton>
                    <ActionButton
                      size="sm"
                      variant="primary"
                      disabled={Boolean(editingRemoteFile.binary) || editingRemoteFile.draft === editingRemoteFile.content}
                      disabledReason={
                        editingRemoteFile.binary
                          ? t("ssh.detail.binaryDisabledReason")
                          : editingRemoteFile.draft === editingRemoteFile.content
                            ? t("ssh.detail.unchangedReason")
                            : undefined
                      }
                      busy={busyKey === `sftpwrite:${h.id}`}
                      onClick={() => void triggerSaveRemoteFile(editingRemoteFile.path, editingRemoteFile.draft)}
                    >
                      {t("ssh.common.backupAndSave")}
                    </ActionButton>
                  </>
                }
              >
                {editingRemoteFile.binary ? (
                  <EmptyState summary={t("ssh.detail.binaryEmpty")} />
                ) : (
                  <TextAreaField
                    rows={12}
                    className="tabular-nums"
                    aria-label={t("ssh.detail.fileEditorAria")}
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
              summary={t("ssh.detail.sftpInitialEmpty")}
              actionLabel={t("ssh.detail.loadCurrentDirBtn")}
              onAction={() => void loadRemoteDir(h.id, ".")}
            />
          ) : remoteDir.entries.length === 0 ? (
            <EmptyState summary={t("ssh.detail.dirEmpty", { path: remoteDir.path })} />
          ) : (
            <div className="surface-card">
              <div className="table-scroll">
                <table className="data-table">
                  <thead>
                    <tr>
                      <th>{t("ssh.detail.colFileName")}</th>
                      <th className="col-center">{t("ssh.common.perms")}</th>
                      <th className="col-num">{t("ssh.detail.colSize")}</th>
                      <th>{t("ssh.detail.colModTime")}</th>
                      <th className="col-actions">{t("ssh.common.colActions")}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {(fileSearchResults ?? remoteDir.entries).map((entry) => (
                      <tr key={entry.path}>
                        <td>
                          <div className="toolbar-row">
                            <TagPill
                              tone={entry.is_dir ? "accent" : "neutral"}
                              label={
                                entry.is_dir
                                  ? t("ssh.common.directory")
                                  : entry.is_symlink
                                    ? t("ssh.detail.tagSymlink")
                                    : t("ssh.detail.tagFile")
                              }
                            />
                            <Tooltip
                              label={`${entry.path}${entry.mode ? t("ssh.detail.permTooltipSuffix", { mode: entry.mode }) : ""}`}
                            >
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
                                {t("ssh.common.enter")}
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
                                    {t("ssh.common.edit")}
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
                                          store.showToast(
                                            t("ssh.detail.downloadedBytesToast", {
                                              path: res.local_path ?? "",
                                              size: formatRemoteBytes(res.bytes),
                                            }),
                                          );
                                          return store.refreshActivityData();
                                        }
                                        return undefined;
                                      })
                                      .catch((err) => setLocalError(classifyError(err as Error)))
                                      .finally(() => setBusyKey(null));
                                  }}
                                >
                                  {t("ssh.detail.downloadBtn")}
                                </ActionButton>
                              </>
                            )}
                            <ActionButton
                              size="sm"
                              variant="ghost"
                              onClick={() => setRenameTarget({ oldPath: entry.path, draft: entry.path })}
                            >
                              {t("ssh.common.rename")}
                            </ActionButton>
                            <ActionButton
                              size="sm"
                              variant="ghost"
                              onClick={() => setChmodTarget({ path: entry.path, draft: "0644" })}
                            >
                              {t("ssh.common.perms")}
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
                                    store.showToast(t("ssh.detail.removedEntryToast", { name: entry.name }));
                                    return loadRemoteDir(h.id, remoteDir?.path || ".");
                                  })
                                  .catch((e) => setLocalError(classifyError(e as Error)))
                                  .finally(() => setBusyKey(null));
                              }}
                            >
                              {t("ssh.common.delete")}
                            </ActionButton>
                            <CopyPill label={t("ssh.detail.copyPathBtn")} value={entry.path} />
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
            <EmptyState summary={t("ssh.detail.recipesEmpty")} />
          ) : (
            <div className="surface-card">
              <div className="table-scroll">
                <table className="data-table">
                  <thead>
                    <tr>
                      <th>{t("ssh.detail.colRecipe")}</th>
                      <th>{t("ssh.detail.colCommand")}</th>
                      <th>{t("ssh.detail.colParams")}</th>
                      <th className="col-center">{t("ssh.detail.colApplicable")}</th>
                      <th className="col-actions">{t("ssh.common.colActions")}</th>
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
                                      aria-label={t("ssh.detail.recipeParamAria", { title: rc.title, param: pName })}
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
                              label={t(applicable ? "ssh.detail.capMatched" : "ssh.detail.capUnprobed")}
                              tooltip={
                                rc.capabilities?.length
                                  ? t("ssh.detail.capTooltip", {
                                      caps: rc.capabilities.join(", "),
                                      suffix: t(
                                        applicable ? "ssh.detail.capReadySuffix" : "ssh.detail.capMissingSuffix",
                                      ),
                                    })
                                  : t("ssh.detail.capGenericTooltip")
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
                                  {t("ssh.detail.rollbackBtn")}
                                </ActionButton>
                              ) : null}
                              <ActionButton
                                size="sm"
                                variant="ghost"
                                busy={busyKey === `exec:${h.id}`}
                                onClick={() => void triggerHostRun(rc.title, rc.command, rc.id, currentParams)}
                              >
                                {t("ssh.detail.executeBtn")}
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
                  <strong>{t("ssh.detail.servicesTitle")}</strong>
                  {opsSnapshot?.sampled_at ? (
                    <span className="collection-note">{t("ssh.detail.sampledAt", { time: opsSnapshot.sampled_at })}</span>
                  ) : null}
                  <span className="toolbar-spacer" />
                  {allServices.length > 0 ? (
                    <>
                      <SearchField
                        value={serviceQuery}
                        onChange={setServiceQuery}
                        label={t("ssh.detail.searchServicesAria", { name: h.name })}
                        placeholder={t("ssh.detail.searchServicesPlaceholder")}
                      />
                      <SegmentedPicker
                        ariaLabel={t("ssh.detail.serviceScopeAria", { name: h.name })}
                        value={serviceScope}
                        options={[
                          { value: "active", label: t("ssh.detail.serviceScopeActive", { count: activeServices.length }) },
                          { value: "all", label: t("ssh.detail.serviceScopeAll", { count: allServices.length }) },
                        ]}
                        onChange={setServiceScope}
                      />
                    </>
                  ) : null}
                  <ActionButton size="sm" variant="ghost" busy={opsLoading} onClick={() => void loadHostOps(h.id)}>
                    {t("ssh.detail.refreshServicesBtn")}
                  </ActionButton>
                </div>
                {opsLoading && !opsSnapshot ? (
                  <SkeletonRows rows={3} />
                ) : !opsSnapshot || allServices.length === 0 ? (
                  <EmptyState
                    summary={opsSnapshot ? t("ssh.detail.noActiveServices") : t("ssh.detail.servicesNotCollected")}
                    actionLabel={t("ssh.detail.collectServicesBtn")}
                    onAction={() => void loadHostOps(h.id)}
                  />
                ) : visibleServices.length === 0 ? (
                  <EmptyState
                    summary={
                      serviceScope === "active" && svcQuery
                        ? t("ssh.detail.noMatchActiveServices", { query: serviceQuery.trim() })
                        : t("ssh.detail.noMatchServices", { query: serviceQuery.trim() })
                    }
                    actionLabel={serviceScope === "active" ? t("ssh.detail.searchInAllUnits") : t("ssh.detail.clearSearch")}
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
                            <th>{t("ssh.detail.colUnit")}</th>
                            <th className="col-center">{t("ssh.common.colStatus")}</th>
                            <th>{t("ssh.detail.colDesc")}</th>
                            <th className="col-actions">{t("ssh.common.colActions")}</th>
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
                                      label={svc.enabled === "enabled" ? t("ssh.detail.autoStartBadge") : svc.enabled}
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
                                    {t("ssh.common.start")}
                                  </ActionButton>
                                  <ActionButton
                                    size="sm"
                                    variant="ghost"
                                    busy={busyKey === `unit:${h.id}:systemd:${svc.unit}:restart`}
                                    onClick={() => void triggerUnitAction("systemd", "restart", svc.unit)}
                                  >
                                    {t("ssh.common.restart")}
                                  </ActionButton>
                                  <ActionButton
                                    size="sm"
                                    variant="ghost"
                                    busy={busyKey === `unit:${h.id}:systemd:${svc.unit}:reload`}
                                    onClick={() => void triggerUnitAction("systemd", "reload", svc.unit)}
                                  >
                                    {t("ssh.common.reload")}
                                  </ActionButton>
                                  <ActionButton
                                    size="sm"
                                    variant="ghost"
                                    busy={busyKey === `unit:${h.id}:systemd:${svc.unit}:stop`}
                                    onClick={() => void triggerUnitAction("systemd", "stop", svc.unit)}
                                  >
                                    {t("ssh.common.stop")}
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
                                    {t(svc.enabled === "enabled" ? "ssh.detail.disableAutoStart" : "ssh.detail.enableAutoStart")}
                                  </ActionButton>
                                  <ActionButton
                                    size="sm"
                                    variant="secondary"
                                    busy={busyKey === `unitlog:${h.id}:${svc.unit}`}
                                    onClick={() => void viewUnitLog("systemd", svc.unit)}
                                  >
                                    {t("ssh.detail.viewLogBtn")}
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
          label={t("ssh.detail.hostMenuAria", { name: h.name })}
          onClose={() => setHostMenu(null)}
          items={[
            ...(embeddedInPane
              ? [
                  {
                    label: t("ssh.detail.menuOpenHostWindow"),
                    action: () =>
                      void berthApi
                        .openSSHHostWindow(h.id, h.name, resolvedTab)
                        .catch((e) => setLocalError(classifyError(e as Error))),
                  },
                ]
              : []),
            {
              label: t("ssh.detail.menuOpenDualSftp"),
              action: () => {
                store.setActiveSSHHostId(h.id);
                store.setHostsTab("sftp");
              },
            },
            {
              label: t("ssh.detail.menuBackupMigrate"),
              action: () => {
                store.setActiveSSHHostId(h.id);
                store.setHostsTab("backup");
              },
            },
            {
              label: t("ssh.detail.menuOpenTerminalWindow"),
              action: () =>
                void berthApi.openSSHTerminalWindow(h.id).catch((e) => setLocalError(classifyError(e as Error))),
            },
            {
              label: t("ssh.detail.menuSystemTerminal"),
              action: () =>
                void berthApi.openSSHHostSystemTerminal(h.id).catch((e) => setLocalError(classifyError(e as Error))),
            },
            {
              label: t("ssh.detail.copySshCmd"),
              action: () => {
                const cmd = buildSSHCommand(h);
                void navigator.clipboard
                  .writeText(cmd)
                  .then(() => store.showToast(t("ssh.detail.copiedToast", { cmd })))
                  .catch(() => undefined);
              },
            },
            {
              label: t("ssh.detail.deleteHostLabel"),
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
        title={t("ssh.detail.deleteHostTitle")}
        items={[`${h.name} · ${h.user}@${h.host}:${h.port}`]}
        consequence={t("ssh.detail.deleteHostConsequence")}
        confirmLabel={t("ssh.detail.deleteHostLabel")}
        busy={busyKey === `delhost:${h.id}`}
        error={deleteError}
        onConfirm={() => {
          setBusyKey(`delhost:${h.id}`);
          setDeleteError(null);
          void berthApi
            .deleteSSHHost(h.id)
            .then(() => {
              setDeleteConfirmOpen(false);
              store.showToast(t("ssh.detail.deletedHostToast", { name: h.name }));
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
        title={t("ssh.detail.prodExecTitle")}
        items={pendingProdExec ? [pendingProdExec.command] : []}
        consequence={
          pendingProdExec
            ? t("ssh.detail.prodExecConsequence", { name: h.name, title: pendingProdExec.title })
            : null
        }
        confirmLabel={t("ssh.detail.confirmOnceBtn")}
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
            {t("ssh.detail.grantHostBtn")}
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
        title={t("ssh.detail.deployKeyTitle")}
        items={[`${h.name} · ${h.user}@${h.host}:${h.port}`]}
        consequence={
          <>
            {splitInlineCode(t("ssh.detail.deployKeyConsequence")).map((seg, i) =>
              seg.code ? <code key={i}>{seg.text}</code> : <span key={i}>{seg.text}</span>,
            )}
          </>
        }
        confirmLabel={t("ssh.detail.deployKeyConfirm")}
        onConfirm={() => {
          setDeployKeyOpen(false);
          setBusyKey(`ed25519:${h.id}`);
          void berthApi
            .deploySSHManagedKey(h.id)
            .then(() => store.refreshSSH())
            .then(() => store.showToast(t("ssh.detail.deployKeyToast")))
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
  const { t, locale } = useI18n();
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
    const testRes = testResults[h.id];
    if (h.days_until_expiry !== undefined && h.days_until_expiry <= 7) return true;
    if (p && (!p.reachable || Boolean(p.alert) || p.disk_pct >= 90)) return true;
    if (testRes && !testRes.reachable) return true;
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
      .sort((a, b) => a.name.localeCompare(b.name, locale));
  }, [hosts, locale]);

  const filteredHosts = useMemo(() => {
    const q = vaultQuery.trim().toLowerCase();
    return [...hosts]
      .sort((a, b) => {
        if (Boolean(a.starred) !== Boolean(b.starred)) return a.starred ? -1 : 1;
        return a.name.localeCompare(b.name, locale);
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
  }, [hosts, envFilter, groupFilter, vaultQuery, probes, testResults, locale]);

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
      return a[0].localeCompare(b[0], locale);
    });
  }, [filteredHosts, locale]);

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
      store.showToast(t("ssh.vault.probedAllToast", { count: hosts.length }));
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
        store.showToast(
          t("ssh.create.testOkToast", {
            name: h.name,
            ms: res.latency_ms,
            banner: res.banner ? ` · ${res.banner}` : "",
          }),
        );
      } else if (isHostKeyFailure(res)) {
        store.focusRightDock({ entityType: "host", entityId: h.id, workspace: "hosts", forceOpen: true });
      } else if (res.failure === "auth") {
        setLocalError({
          kind: "blocked",
          message: t("ssh.detail.errAuth", {
            name: h.name,
            detail: res.detail ? ` (${res.detail})` : "",
          }),
        });
      } else if (res.failure === "config") {
        setLocalError({
          kind: "business",
          message: t("ssh.detail.errConfig", {
            name: h.name,
            detail: res.detail || t("ssh.detail.errConfigFallback"),
          }),
        });
      } else {
        setLocalError({
          kind: "network",
          message: t("ssh.detail.errNetwork", {
            name: h.name,
            detail: res.detail || t("ssh.detail.errNetworkFallback"),
          }),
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
            ? t("ssh.vault.approvalGrantedToast", { minutes: sessionMinutes })
            : t("ssh.vault.approvalOnceToast")
          : t("ssh.vault.approvalRejectedToast"),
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
      probe?.os ||
        (h.auth_mode === "key"
          ? t("ssh.vault.authKeyShort")
          : h.auth_mode === "agent"
            ? "ssh-agent"
            : t("ssh.vault.authPwdShort")),
      h.project_id ? t("ssh.vault.subtitleProject", { name: linkedProject?.name || h.project_id }) : undefined,
      h.proxy_jump ? t("ssh.vault.jumpPrefix", { jump: h.proxy_jump }) : undefined,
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
            title={t("ssh.vault.termBtnTooltip")}
            shortcut={store.middleClickNewWindow ? t("ssh.vault.middleClickShortcut") : undefined}
            onClick={() => store.openHostWorkbench(h.id)}
          >
            {t("ssh.detail.terminalBtn")}
          </ActionButton>
        </span>
        <IconButton
          icon="menu"
          label={t("ssh.detail.moreActionsAria", { name: h.name })}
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
                  shortcut={store.middleClickNewWindow ? t("ssh.vault.middleClickShortcut") : undefined}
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
              <span className="ssh-tile-diag">{t("ssh.vault.probingMetrics")}</span>
            ) : (probe && !probe.reachable) || (testRes && !testRes.reachable) ? (
              <>
                <Tooltip label={liveState.detail}>
                  <span className="ssh-tile-diag" data-tone={liveState.tone === "danger" ? "danger" : "warn"}>
                    {liveState.detail}
                  </span>
                </Tooltip>
                <ActionButton size="sm" variant="ghost" onClick={() => void probeOne(h.id)}>
                  {t("ssh.vault.retryBtn")}
                </ActionButton>
              </>
            ) : (
              <>
                <span className="ssh-tile-diag">{t("ssh.vault.notProbedYet")}</span>
                <ActionButton size="sm" variant="ghost" onClick={() => void probeOne(h.id)}>
                  {t("ssh.common.probe")}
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
              {h.group ? (
                <TagPill tone="muted" label={h.group} title={t("ssh.vault.groupBadgeTooltip", { group: h.group })} />
              ) : null}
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
                label={t("ssh.detail.approvedPill", { mins: Math.max(1, Math.ceil(hostApprovedSec / 60)) })}
                title={t("ssh.detail.approvedTooltip", { mins: Math.max(1, Math.ceil(hostApprovedSec / 60)) })}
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
            label={t("ssh.vault.searchAria")}
            placeholder={t("ssh.vault.searchPlaceholder")}
          />
          <FilterChipBar<HostEnvFilter>
            ariaLabel={t("ssh.vault.envFilterAria")}
            value={envFilter}
            onChange={setEnvFilter}
            items={[
              { value: "all", label: t("ssh.env.all"), count: hosts.length },
              { value: "prod", label: t("ssh.env.prod"), count: hosts.filter((h) => h.env_tag === "prod").length },
              { value: "staging", label: t("ssh.env.staging"), count: hosts.filter((h) => h.env_tag === "staging").length },
              { value: "dev", label: t("ssh.env.dev"), count: hosts.filter((h) => h.env_tag === "dev").length },
              { value: "alert", label: t("ssh.env.alert"), count: alertCount },
            ]}
          />
        </div>

        <div className="desktop-toolbar-actions">
          {pool?.prod_approved ? (
            <>
              <StatusBadge
                tone="danger"
                label={t("ssh.vault.prodApprovedBadge", {
                  mins: Math.max(1, Math.ceil(pool.approval_remain_sec / 60)),
                })}
                tooltip={t("ssh.vault.prodApprovedTooltip", { secs: pool.approval_remain_sec })}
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
                    .then(() => store.showToast(t("ssh.vault.revokedProdToast")))
                    .catch((e) => setLocalError(classifyError(e as Error)))
                    .finally(() => setBusyKey(null));
                }}
              >
                {t("ssh.vault.revokeBtn")}
              </ActionButton>
            </>
          ) : null}
          <IconButton
            icon="refresh"
            label={t("ssh.vault.refreshAllAria")}
            spinning={probingAll}
            disabled={hosts.length === 0}
            onClick={() => void probeAllHosts()}
          />
          <SegmentedPicker
            size="sm"
            ariaLabel={t("ssh.vault.viewModeAria")}
            value={viewMode}
            onChange={setViewMode}
            options={[
              { value: "list", label: t("ssh.vault.viewList") },
              { value: "grid", label: t("ssh.vault.viewGrid") },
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
            {t("ssh.vault.keysTunnelsBtn")}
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
            {t("ssh.vault.importConfigBtn")}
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
            {t("ssh.vault.batchExecBtn")}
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
            {t("ssh.vault.addHostBtn")}
          </ActionButton>
        </div>
      </div>

      {hosts.length > 0 ? (
        <Disclosure
          title={t("ssh.vault.summaryTitle")}
          meta={[
            t("ssh.vault.summaryOnline", { online: onlineCount, total: hosts.length }),
            alertCount > 0 ? t("ssh.vault.summaryAlerts", { count: alertCount }) : "",
            pool
              ? t("ssh.vault.summaryPool", {
                  active: pool.active_connections,
                  max: pool.max_connections,
                  reuses: pool.reuses,
                })
              : "",
          ]
            .filter(Boolean)
            .join(" · ")}
        >
          {focusedHost && summaryProbe?.reachable ? (
            <HostStatusRings probe={summaryProbe} hostName={focusedHost.name} />
          ) : (
            <div className="collection-note">{t("ssh.vault.summaryPlaceholder")}</div>
          )}
        </Disclosure>
      ) : null}

      {pendingHostApprovals.length > 0 ? (
        <SurfacePanel
          title={t("ssh.vault.pendingApprovalsTitle")}
          meta={t("ssh.vault.pendingApprovalsMeta", { count: pendingHostApprovals.length })}
        >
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
                    <CopyPill label={t("ssh.vault.copyCmdBtn")} value={req.command} />
                    <ActionButton
                      size="sm"
                      variant="ghost"
                      disabled={isBusy}
                      onClick={() => void resolveAgentApproval(req, false, 0)}
                    >
                      {t("ssh.vault.rejectBtn")}
                    </ActionButton>
                    <ActionButton
                      size="sm"
                      variant="secondary"
                      busy={isBusy}
                      onClick={() => void resolveAgentApproval(req, true, 30)}
                    >
                      {t("ssh.vault.approve30Btn")}
                    </ActionButton>
                    <ActionButton
                      size="sm"
                      variant="primary"
                      busy={isBusy}
                      onClick={() => void resolveAgentApproval(req, true, 0)}
                    >
                      {t("ssh.vault.approveOnceBtn")}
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
            ariaLabel={t("ssh.vault.groupFilterAria")}
            value={groupFilter}
            onChange={setGroupFilter}
            items={[
              { value: "all", label: t("ssh.vault.allGroups"), count: hosts.length },
              ...hostGroups.map((g) => ({ value: g.name, label: g.name, count: g.count })),
              ...(hosts.some((h) => !(h.group ?? "").trim())
                ? [
                    {
                      value: "__ungrouped__",
                      label: t("ssh.vault.ungrouped"),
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
                aria-label={t("ssh.vault.renameGroupAria")}
                placeholder={t("ssh.vault.renameGroupPlaceholder")}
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
                      store.showToast(t("ssh.vault.renamedGroupToast", { count: cnt }));
                      return store.refreshSSH();
                    })
                    .catch((e) => setLocalError(classifyError(e as Error)))
                    .finally(() => setBusyKey(null));
                }}
              >
                {t("ssh.vault.saveGroupBtn")}
              </ActionButton>
              <ActionButton size="sm" variant="ghost" onClick={() => setRenamingGroup(null)}>
                {t("ssh.common.cancel")}
              </ActionButton>
            </span>
          ) : null}
        </div>
      ) : null}

      {filteredHosts.length === 0 ? (
        <div className="workspace-stack">
          <EmptyState
            summary={hosts.length === 0 ? t("ssh.vault.emptyHosts") : t("ssh.vault.emptyFiltered")}
            actionLabel={hosts.length === 0 ? t("ssh.vault.addFirstHost") : t("ssh.vault.showAllHosts")}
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
                {t("ssh.vault.importSshConfigBtn")}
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
                    <strong>{groupName || t("ssh.vault.ungroupedSection")}</strong>
                  </button>
                  <StatusBadge tone="neutral" label={t("ssh.vault.groupCount", { count: groupItems.length })} />
                  {groupName ? (
                    <ActionButton
                      size="sm"
                      variant="ghost"
                      onClick={() => setRenamingGroup({ oldName: groupName, draft: groupName })}
                    >
                      {t("ssh.vault.renameGroupBtn")}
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
          label={t("ssh.detail.hostMenuAria", { name: hostMenu.host.name })}
          onClose={() => setHostMenu(null)}
          items={[
            {
              label: t("ssh.vault.menuOpenRightPane"),
              action: () => selectHostInRightPane(hostMenu.host),
            },
            {
              label: t("ssh.vault.menuEditHost"),
              action: () => selectHostInRightPane(hostMenu.host, "edit"),
            },
            {
              label: t("ssh.vault.menuOpenSftp"),
              action: () => {
                store.setActiveSSHHostId(hostMenu.host.id);
                store.setHostsTab("sftp");
              },
            },
            {
              label: t("ssh.vault.menuOpenDetached"),
              action: () =>
                void berthApi
                  .openSSHHostWindow(hostMenu.host.id, hostMenu.host.name)
                  .catch((e) => setLocalError(classifyError(e as Error))),
            },
            {
              label: t("ssh.vault.menuProbeNow"),
              action: () => void probeOne(hostMenu.host.id),
            },
            {
              label: t("ssh.vault.menuTestConn"),
              action: () => void testOne(hostMenu.host),
            },
            {
              label: t("ssh.detail.menuBackupMigrate"),
              action: () => {
                store.setActiveSSHHostId(hostMenu.host.id);
                store.setHostsTab("backup");
              },
            },
            {
              label: t("ssh.detail.copySshCmd"),
              action: () => {
                const cmd = buildSSHCommand(hostMenu.host);
                void navigator.clipboard
                  .writeText(cmd)
                  .then(() => store.showToast(t("ssh.detail.copiedToast", { cmd })))
                  .catch(() => undefined);
              },
            },
            {
              label: t("ssh.detail.deleteHostLabel"),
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
        title={t("ssh.detail.deleteHostTitle")}
        items={deleteHost ? [`${deleteHost.name} · ${deleteHost.user}@${deleteHost.host}:${deleteHost.port}`] : []}
        consequence={t("ssh.detail.deleteHostConsequence")}
        confirmLabel={t("ssh.detail.deleteHostLabel")}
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
              store.showToast(t("ssh.detail.deletedHostToast", { name: target.name }));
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
