import type {
  ExtPluginMarketOverview,
  PluginState,
  RuntimeSnapshot,
  StatusLayoutConfig,
  TrayPopoverSnapshot,
} from "./types";

export function normalizePlugins(rows: PluginState[] | null): PluginState[] {
  return (rows ?? [])
    .filter((row) => row.status !== "unsupported")
    .map((row) => ({
      ...row,
      installed: row.installed ?? true,
      settings: row.settings ?? [],
      config: row.config ?? {},
    }));
}

const ALL_MONITOR_METRICS = ["cpu", "gpu", "memory", "sensors", "fan", "network", "disk", "ssd", "battery", "services", "wild", "task", "agent"];
const DEFAULT_MONITOR_ROWS = [
  ["cpu", "gpu", "network", "disk", "fan", "services", "task"],
  ["memory", "sensors", "ssd", "battery", "wild", "agent"],
];
const DEFAULT_DARWIN_ORDER = ["cpu", "gpu", "memory", "ssd", "sensors", "fan", "network", "battery", "disk", "services", "wild", "task", "agent"];

function normalizeBarOrder(raw?: string[] | null): string[] {
  const known = new Set(ALL_MONITOR_METRICS);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const key of raw ?? []) {
    if (known.has(key) && !seen.has(key)) {
      seen.add(key);
      out.push(key);
    }
  }
  for (const key of DEFAULT_DARWIN_ORDER) {
    if (known.has(key) && !seen.has(key)) {
      seen.add(key);
      out.push(key);
    }
  }
  return out;
}

export function normalizeStatusLayout(raw: Partial<StatusLayoutConfig> | null | undefined): StatusLayoutConfig {
  return {
    version: raw?.version ?? 3,
    enabled: raw?.enabled ?? true,
    show_while_window_open: raw?.show_while_window_open ?? true,
    show_logo: raw?.show_logo ?? false,
    bar_order: normalizeBarOrder(raw?.bar_order),
    rows: raw?.rows?.length === 2 ? raw.rows : DEFAULT_MONITOR_ROWS.map((r) => [...r]),
    enabled_metrics: raw?.enabled_metrics ?? [...ALL_MONITOR_METRICS],
    float_rows: raw?.float_rows?.length === 2 ? raw.float_rows : DEFAULT_MONITOR_ROWS.map((r) => [...r]),
    float_enabled_metrics: raw?.float_enabled_metrics ?? [...ALL_MONITOR_METRICS],
    compression_mode: raw?.compression_mode ?? "auto",
    label_mode: raw?.label_mode ?? "icon",
    color_mode: raw?.color_mode ?? "anomaly",
    split_items: raw?.split_items ?? false,
    accent: raw?.accent ?? "blue",
    compact: raw?.compact ?? false,
  };
}

export function normalizeExtOverview(res: Partial<ExtPluginMarketOverview> | null | undefined): ExtPluginMarketOverview {
  return {
    market_url: res?.market_url ?? "",
    use_mirror: Boolean(res?.use_mirror),
    plugins: (res?.plugins ?? []).map((p) => ({
      ...p,
      installed: Boolean(p.installed),
      enabled: Boolean(p.enabled && p.installed),
      portable_available: Boolean(p.portable_available),
      permissions: p.permissions ?? [],
      actions: p.actions ?? [],
      tools: p.tools ?? [],
    })),
  };
}

export function normalizeTray(res: Partial<TrayPopoverSnapshot>): TrayPopoverSnapshot {
  return {
    connected: res.connected ?? true,
    cpu_pct: res.cpu_pct ?? 0,
    mem_pct: res.mem_pct ?? 0,
    vmmem_wsl_mb: res.vmmem_wsl_mb ?? 0,
    hot_free_gb: res.hot_free_gb ?? -1,
    running_services: res.running_services ?? [],
    top_unregistered: res.top_unregistered ?? [],
    trends: res.trends ?? [],
    primary_line: res.primary_line ?? "Berth",
    secondary_line: res.secondary_line ?? "",
    health_issues: res.health_issues ?? [],
  };
}

export function normalizeServiceStatus(status: string | undefined): string {
  const raw = (status ?? "").trim().toLowerCase();
  switch (raw) {
    case "running":
      return "Running";
    case "launched":
      return "Launched";
    case "foreground":
      return "Foreground";
    case "launching":
    case "starting":
      return "Launching";
    case "restarting":
      return "Restarting";
    case "pending":
      return "Pending";
    case "terminating":
    case "stopping":
      return "Terminating";
    case "failed":
      return "Failed";
    case "error":
      return "Error";
    case "completed":
      return "Completed";
    case "stopped":
    case "":
      return "Stopped";
    default:
      return status?.trim() || "Stopped";
  }
}

export function normalizeRuntime(res: Partial<RuntimeSnapshot> | null | undefined): RuntimeSnapshot {
  return {
    managed_services: (res?.managed_services ?? []).map((s) => ({
      ...s,
      status: normalizeServiceStatus(s.status),
      depends_on: s.depends_on ?? [],
      sparkline: s.sparkline ?? [],
    })),
    unregistered: (res?.unregistered ?? []).map((u) => ({
      ...u,
      ports: u.ports ?? [],
    })),
    port_bands: (res?.port_bands ?? []).map((b) => ({ band: b.band, slots: b.slots ?? [] })),
    port_listeners: res?.port_listeners ?? undefined,
    conflict_ports: res?.conflict_ports ?? [],
    gate_violations: res?.gate_violations ?? [],
    port_diagnostics: res?.port_diagnostics ?? [],
    running_count: res?.running_count ?? 0,
    sampled_at: res?.sampled_at ?? "",
  };
}
