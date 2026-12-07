import type { StructuredUIError } from "../../../api/client";
import type { ProjectServiceForm, ServiceSpecInput, ServiceSpecPatch } from "../../../api/types";
import { t, type MessageKey } from "../../../i18n";

export type ProjectWindowTab = "services" | "git" | "actions" | "release" | "config" | "dbview";

export interface ServiceEditorDraft {
  mode: "add" | "edit";
  name: string;
  command: string;
  workingSubdir: string;
  port: string;
  setupCommand: string;
  readyHttp: string;
  readyTcp: boolean;
  noActivate: boolean;
  autoRestart: boolean;
  loadingForm?: boolean;
  form?: ProjectServiceForm;
  formError?: StructuredUIError | null;
}

export function getServiceFieldLabels(translate: (key: MessageKey) => string = t): Record<string, string> {
  return {
    disabled: "disabled",
    command: translate("projects.window.startCommandLabel"),
    setup_command: translate("projects.v2.svcFieldSetupCmd"),
    working_subdir: translate("projects.window.subdirAria"),
    port: translate("projects.common.port"),
    fixed_port: translate("projects.v2.svcFieldFixedPort"),
    port_band: translate("projects.v2.svcFieldPortBand"),
    port_env: translate("projects.v2.svcFieldPortEnv"),
    depends_on: translate("projects.v2.svcFieldDependsOn"),
    ready_http: translate("projects.v2.svcFieldReadyHttp"),
    ready_tcp: translate("projects.window.readyTcpTitle"),
    no_activate: translate("projects.window.noActivateTitle"),
    auto_restart: translate("projects.window.autoRestartTitle"),
    autostart: translate("projects.v2.svcFieldAutostart"),
    shutdown_command: translate("projects.v2.svcFieldStopCmd"),
    shutdown_timeout: translate("projects.v2.svcFieldStopTimeout"),
    env: translate("projects.v2.svcFieldEnv"),
    secret_refs: translate("projects.v2.svcFieldSecretRefs"),
  };
}

export function stringListsEqual(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export function buildServicePatch(draft: ServiceEditorDraft, eff: ServiceSpecInput): ServiceSpecPatch {
  const patch: ServiceSpecPatch = {};
  const cmd = draft.command.trim();
  if (cmd !== (eff.command ?? "")) patch.command = cmd;

  const wd = draft.workingSubdir.trim();
  if (wd !== (eff.working_subdir ?? "")) patch.working_subdir = wd;

  const portNum = draft.port.trim() ? Number.parseInt(draft.port.trim(), 10) : 0;
  if (portNum !== (eff.port ?? 0)) patch.port = portNum;

  const setup = parseSetupCommand(draft.setupCommand) ?? [];
  const effSetup = eff.setup_command ?? [];
  if (!stringListsEqual(setup, effSetup)) patch.setup_command = setup;

  const readyHttp = draft.readyHttp.trim();
  if (readyHttp !== (eff.ready_http ?? "")) patch.ready_http = readyHttp;

  if (draft.readyTcp !== Boolean(eff.ready_tcp)) patch.ready_tcp = draft.readyTcp;
  if (draft.noActivate !== Boolean(eff.no_activate)) patch.no_activate = draft.noActivate;
  if (draft.autoRestart !== Boolean(eff.auto_restart)) patch.auto_restart = draft.autoRestart;
  return patch;
}

export function buildResetManagedOverridesPatch(form: ProjectServiceForm): ServiceSpecPatch {
  const base = form.lower_baseline;
  if (!form.has_lower_layer || !base) return {};
  const patch: ServiceSpecPatch = {};
  for (const field of form.managed_overrides ?? []) {
    switch (field) {
      case "command":
        patch.command = base.command ?? "";
        break;
      case "setup_command":
        patch.setup_command = base.setup_command ? [...base.setup_command] : [];
        break;
      case "working_subdir":
        patch.working_subdir = base.working_subdir ?? "";
        break;
      case "port":
        patch.port = base.port ?? 0;
        break;
      case "fixed_port":
        patch.fixed_port = Boolean(base.fixed_port);
        break;
      case "port_band":
        patch.port_band = base.port_band ?? "";
        break;
      case "port_env":
        patch.port_env = base.port_env ?? "";
        break;
      case "depends_on":
        patch.depends_on = base.depends_on ? [...base.depends_on] : [];
        break;
      case "ready_http":
        patch.ready_http = base.ready_http ?? "";
        break;
      case "ready_tcp":
        patch.ready_tcp = Boolean(base.ready_tcp);
        break;
      case "no_activate":
        patch.no_activate = Boolean(base.no_activate);
        break;
      case "auto_restart":
        patch.auto_restart = Boolean(base.auto_restart);
        break;
      case "autostart":
        patch.autostart = Boolean(base.autostart);
        break;
      case "shutdown_command":
        patch.shutdown_command = base.shutdown_command ?? "";
        break;
      case "shutdown_timeout":
        patch.shutdown_timeout = base.shutdown_timeout ?? 0;
        break;
      case "env":
        patch.env = base.env ? { ...base.env } : {};
        break;
      case "secret_refs":
        patch.secret_refs = base.secret_refs ? { ...base.secret_refs } : {};
        break;
      case "disabled":
        break;
    }
  }
  return patch;
}

export function describeLowerBaselineExtras(
  base?: ServiceSpecInput,
  translate: (key: MessageKey, params?: Record<string, string | number>) => string = t,
): string[] {
  if (!base) return [];
  const items: string[] = [];
  if (base.disabled) items.push("disabled=true");
  if ((base.depends_on ?? []).length > 0) items.push(`depends_on: ${base.depends_on!.join(", ")}`);
  if (base.fixed_port) items.push("fixed_port=true");
  if (base.port_band) items.push(`port_band=${base.port_band}`);
  if (base.port_env) items.push(`port_env=${base.port_env}`);
  if (base.autostart) items.push("autostart=true");
  if (base.shutdown_command) items.push(`shutdown=${base.shutdown_command}`);
  if ((base.shutdown_timeout ?? 0) > 0) items.push(`shutdown_timeout=${base.shutdown_timeout}s`);
  const envKeys = Object.keys(base.env ?? {});
  if (envKeys.length > 0) items.push(translate("projects.v2.envKeysCount", { count: envKeys.length }));
  const secKeys = Object.keys(base.secret_refs ?? {});
  if (secKeys.length > 0) items.push(translate("projects.v2.secretRefsCount", { count: secKeys.length }));
  return items;
}

export function normalizeTab(raw?: string | null): ProjectWindowTab | null {
  if (raw === "services" || raw === "git" || raw === "actions" || raw === "release" || raw === "config" || raw === "dbview") {
    return raw;
  }
  if (raw === "worktrees") return "git";
  if (raw === "gate") return "config";
  if (raw === "db") return "dbview";
  return null;
}

export function parseFixedPorts(raw: string): number[] {
  return raw
    .split(/[,，\s]+/)
    .map((part) => Number.parseInt(part.trim(), 10))
    .filter((port) => Number.isInteger(port) && port > 0 && port <= 65535);
}

export function parseSetupCommand(raw: string): string[] | undefined {
  const parts = raw
    .split(/[;\n]+/)
    .map((item) => item.trim())
    .filter(Boolean);
  return parts.length > 0 ? parts : undefined;
}

export function deriveWorkingSubdir(projectPath: string, workingDir?: string): string {
  if (!workingDir) return "";
  const normProj = projectPath.replace(/[\\/]+$/, "");
  if (workingDir.toLowerCase().startsWith(normProj.toLowerCase())) {
    return workingDir.slice(normProj.length).replace(/^[\\/]+/, "");
  }
  return "";
}

export function sanitizeServiceName(raw: string): string {
  const cleaned = raw.trim().replace(/[^a-zA-Z0-9_-]/g, "-").replace(/^-+|-+$/g, "");
  return cleaned || "service";
}

export function isReservedPortError(err?: StructuredUIError | null): boolean {
  if (!err) return false;
  return /reserved|保留端口|excludedportrange/i.test(`${err.message} ${err.detail ?? ""}`);
}

export function suggestOverridePort(basePort?: number): string {
  if (!basePort || basePort <= 0) return "15173";
  return String(basePort < 20000 ? basePort + 10000 : basePort + 100);
}

export function translateWorkloadKind(kind?: string, translate: (key: MessageKey) => string = t): string {
  switch (kind) {
    case "listener":
      return translate("projects.window.workloadListener");
    case "worker":
      return translate("projects.window.workloadWorker");
    case "test":
      return translate("projects.window.workloadTest");
    case "build":
      return translate("projects.window.workloadBuild");
    default:
      return translate("projects.window.workloadDev");
  }
}
