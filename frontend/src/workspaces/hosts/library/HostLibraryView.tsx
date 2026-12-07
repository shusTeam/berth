import { useEffect, useMemo, useRef, useState } from "react";
import { berthApi, classifyError, type StructuredUIError } from "../../../api/client";
import type { SSHConfigCandidate, SSHHostView, SSHTestResult } from "../../../api/types";
import { usePaneVisibleEntities } from "../../../state/paneVisibleEntities";
import { useFeedback } from "../../../state/feedback";
import { useHosts } from "../../../state/hosts";
import { useNav } from "../../../state/nav";
import { ActionButton, IconButton } from "../../../ui/buttons";
import { ColumnHeader, DataTable, RackCabinet, RackUnit, Toolbar, ToolbarDivider, ToolbarSpacer, useRowContextMenu } from "../../../ui/data";
import { SearchField, SegmentedPicker, ToolbarToggle } from "../../../ui/form";
import { ConfirmDialog, EmptyState, FeedbackBanner } from "../../../ui/overlays";
import { describeHostLiveState } from "../shared/hostLiveState";
import { buildSSHCommand, describeHostExpiry, hostNeedsAttention } from "../shared/hostUtils";
import { AddHostDialog } from "./AddHostDialog";
import { ImportConfigDialog } from "./ImportConfigDialog";
import { HostDueCell, HostLatencyCell, HostLedsCell, HostMetricCell, HostNameCell } from "./hostCells";
import { useI18n } from "../../../i18n";

type ViewMode = "rack" | "list";
type EnvFilter = "all" | "prod" | "staging" | "dev";

const RACK_TEMPLATE = "var(--hs-rack-template)";
const UNGROUPED_KEY = "__ungrouped__";

function groupKey(host: SSHHostView) {
  return (host.group ?? "").trim() || UNGROUPED_KEY;
}

function LibraryEmpty({
  candidates,
  onImport,
  onAdd,
}: {
  candidates: SSHConfigCandidate[];
  onImport: () => void;
  onAdd: () => void;
}) {
  const { t } = useI18n();
  return (
    <div className="hs-empty-rack-wrap">
      <div className="hs-empty-rack" aria-hidden="true">
        {candidates.slice(0, 3).map((cand) => (
          <div className="hs-empty-slot hs-empty-slot-fill" key={`${cand.source_file}:${cand.alias}`}>
            <span className="hs-empty-leds"><i /><i /><i /></span>
            <span><strong>{cand.alias}</strong> <span className="hs-host-address">{cand.user}@{cand.host}</span></span>
            <span className="hs-host-address">{cand.source_file.includes("config.d") ? "config.d" : "~/.ssh/config"}</span>
          </div>
        ))}
        {Array.from({ length: Math.max(2, 5 - Math.min(3, candidates.length)) }).map((_, idx) => (
          <div className="hs-empty-slot" key={idx} />
        ))}
      </div>
      <EmptyState
        summary={t("ssh.v2.lib.emptyRackTitle")}
        description={candidates.length ? t("ssh.v2.lib.emptyFoundDesc", { count: candidates.length }) : t("ssh.v2.lib.emptyDefaultDesc")}
        actions={(
          <>
            <ActionButton variant="primary" onClick={onImport}>{candidates.length ? t("ssh.v2.lib.importCountBtn", { count: candidates.length }) : t("ssh.v2.lib.importConfigShortBtn")}</ActionButton>
            <ActionButton onClick={onAdd}>{t("ssh.v2.lib.manualAddBtn")}</ActionButton>
          </>
        )}
      />
    </div>
  );
}

export function HostLibraryView() {
  const { t, locale } = useI18n();
  const navStore = useNav();
  const hostsStore = useHosts();
  const feedbackStore = useFeedback();
  const hosts = hostsStore.sshHosts ?? [];
  const probes = hostsStore.sshProbes;
  const [query, setQuery] = useState("");
  const [envFilter, setEnvFilter] = useState<EnvFilter>("all");
  const [needsOnly, setNeedsOnly] = useState(false);
  const [viewMode, setViewMode] = useState<ViewMode>("rack");
  const [testResults, setTestResults] = useState<Record<string, SSHTestResult>>({});
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [probingIds, setProbingIds] = useState<Set<string>>(() => new Set());
  const [probingAll, setProbingAll] = useState(false);
  const [deleteHosts, setDeleteHosts] = useState<SSHHostView[]>([]);
  const [deleteError, setDeleteError] = useState<StructuredUIError | null>(null);
  const [localError, setLocalError] = useState<StructuredUIError | null>(null);
  const [addOpen, setAddOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [configCandidates, setConfigCandidates] = useState<SSHConfigCandidate[]>([]);
  const autoProbedRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    if (hostsStore.sshHosts === null) void hostsStore.refreshSSH();
  }, [hostsStore]);

  useEffect(() => {
    if (hosts.length !== 0) return;
    void berthApi.discoverSSHConfigHosts().then(setConfigCandidates).catch(() => undefined);
  }, [hosts.length]);

  useEffect(() => {
    const unprobed = hosts.filter((h) => !probes[h.id] && !autoProbedRef.current.has(h.id));
    if (!unprobed.length) return;
    unprobed.forEach((h) => autoProbedRef.current.add(h.id));
    setProbingIds((prev) => new Set([...prev, ...unprobed.map((h) => h.id)]));
    void Promise.all(unprobed.map(async (h) => {
      const snap = await berthApi.probeSSHHost(h.id).catch(() => null);
      if (snap?.host_id) hostsStore.updateSSHProbe(snap);
      setProbingIds((prev) => {
        const next = new Set(prev);
        next.delete(h.id);
        return next;
      });
    }));
  }, [hosts, probes, hostsStore]);

  const alertCount = useMemo(() => hosts.filter((h) => hostNeedsAttention(h, probes[h.id], testResults[h.id])).length, [hosts, probes, testResults]);

  const filteredHosts = useMemo(() => {
    const q = query.trim().toLowerCase();
    const cmpLocale = locale === "en-US" ? "en-US" : "zh-CN";
    return [...hosts]
      .sort((a, b) => {
        if (Boolean(a.starred) !== Boolean(b.starred)) return a.starred ? -1 : 1;
        return a.name.localeCompare(b.name, cmpLocale);
      })
      .filter((h) => {
        if (envFilter !== "all" && h.env_tag !== envFilter) return false;
        if (needsOnly && !hostNeedsAttention(h, probes[h.id], testResults[h.id])) return false;
        if (!q) return true;
        return [h.name, h.host, h.user, h.group, h.provider, h.note].filter(Boolean).join("\n").toLowerCase().includes(q);
      });
  }, [hosts, query, envFilter, needsOnly, probes, testResults, locale]);

  usePaneVisibleEntities("hosts:host", filteredHosts.map((h) => h.id));

  const groups = useMemo(() => {
    const map = new Map<string, SSHHostView[]>();
    const cmpLocale = locale === "en-US" ? "en-US" : "zh-CN";
    filteredHosts.forEach((host) => {
      const key = groupKey(host);
      map.set(key, [...(map.get(key) ?? []), host]);
    });
    return [...map.entries()].sort((a, b) => {
      if (a[0] === UNGROUPED_KEY) return 1;
      if (b[0] === UNGROUPED_KEY) return -1;
      return a[0].localeCompare(b[0], cmpLocale);
    });
  }, [filteredHosts, locale]);

  const focusHost = (host: SSHHostView, tab = "overview") => {
    navStore.focusRightDock({ entityType: "host", entityId: host.id, tab, workspace: "hosts", forceOpen: true });
  };
  const connectHosts = (rows: SSHHostView[]) => rows.forEach((host) => navStore.openHostWorkbench(host.id));
  const openFiles = (host: SSHHostView) => {
    navStore.openHostWorkbench(host.id, "dual-sftp");
  };
  const testOne = async (host: SSHHostView) => {
    setBusyKey(`test:${host.id}`);
    setLocalError(null);
    try {
      const res = await berthApi.testSSHHost(host.id);
      setTestResults((cur) => ({ ...cur, [host.id]: res }));
      if (res.reachable) feedbackStore.showToast(t("ssh.create.testOkToast", { name: host.name, ms: res.latency_ms, banner: "" }));
      else setLocalError({ kind: "network", message: t("ssh.v2.testFailMsg", { name: host.name, reason: res.detail || t("ssh.failure.network") }) });
    } catch (err) {
      setLocalError(classifyError(err as Error));
    } finally {
      setBusyKey(null);
    }
  };
  const probeAll = async () => {
    if (!hosts.length || probingAll) return;
    setProbingAll(true);
    setProbingIds(new Set(hosts.map((h) => h.id)));
    await Promise.all(hosts.map(async (h) => {
      const snap = await berthApi.probeSSHHost(h.id).catch(() => null);
      if (snap?.host_id) hostsStore.updateSSHProbe(snap);
    }));
    await hostsStore.refreshSSH();
    setProbingIds(new Set());
    setProbingAll(false);
    feedbackStore.showToast(t("ssh.vault.probedAllToast", { count: hosts.length }));
  };
  const copyCommand = (host: SSHHostView) => {
    const cmd = buildSSHCommand(host);
    void navigator.clipboard.writeText(cmd).then(() => feedbackStore.showToast(t("ssh.detail.copiedToast", { cmd }))).catch(() => undefined);
  };
  const openBatch = () => navStore.setHostsTab("batch");
  const openSystemTerminal = (host: SSHHostView) => void berthApi.openSSHHostSystemTerminal(host.id).catch((e) => setLocalError(classifyError(e as Error)));
  const openDetached = (host: SSHHostView) => void berthApi.openSSHTerminalWindow(host.id).catch((e) => setLocalError(classifyError(e as Error)));

  const menuItems = (rows: SSHHostView[]) => {
    const first = rows[0];
    const multi = rows.length > 1;
    return [
      { label: multi ? t("ssh.v2.lib.connectCount", { count: rows.length }) : t("ssh.v2.connectBtn"), icon: "terminal" as const, shortcut: "Enter", action: () => connectHosts(rows) },
      { label: t("ssh.v2.lib.menuDetachedConnect"), icon: "external" as const, disabled: multi, action: () => first && openDetached(first) },
      { label: t("ssh.v2.lib.menuOpenFiles"), icon: "folder" as const, disabled: multi, action: () => first && openFiles(first) },
      { label: t("ssh.v2.testConnBtn"), icon: "activity" as const, action: () => rows.forEach((host) => void testOne(host)) },
      ...(multi ? [{ label: t("ssh.v2.lib.menuBatchRecipe"), icon: "play" as const, dividerBefore: true, action: openBatch }] : []),
      { label: t("ssh.detail.copySshCmd"), icon: "copy" as const, shortcut: "Ctrl C", dividerBefore: !multi, disabled: multi, action: () => first && copyCommand(first) },
      { label: t("ssh.v2.lib.menuSystemTerminal"), icon: "terminal" as const, action: () => rows.forEach(openSystemTerminal) },
      { label: t("ssh.v2.lib.menuEdit"), icon: "code" as const, shortcut: "F2", dividerBefore: true, disabled: multi, action: () => first && focusHost(first, "edit") },
      { label: multi ? t("ssh.v2.lib.menuDeleteMany", { count: rows.length }) : t("ssh.v2.lib.menuDeleteOne"), icon: "trash" as const, danger: true, shortcut: "Del", action: () => setDeleteHosts(rows) },
    ];
  };

  const rowSelection = useRowContextMenu({
    rows: filteredHosts,
    getRowId: (h) => h.id,
    onActivate: (h) => navStore.openHostWorkbench(h.id),
    contextMenu: menuItems,
    menuLabel: t("ssh.v2.lib.menuLabel"),
  });

  const rowState = (host: SSHHostView) => {
    const probe = probes[host.id];
    const probing = probingIds.has(host.id) || busyKey === `test:${host.id}`;
    return { probe, probing, live: describeHostLiveState(host, probe, testResults[host.id], probing) };
  };

  const hostRowProps = (host: SSHHostView) => {
    const base = rowSelection.getRowProps(host);
    return {
      ...base,
      tabIndex: 0,
      onClick: (event: React.MouseEvent<HTMLElement>) => {
        base.onClick(event);
        if (!event.ctrlKey && !event.metaKey && !event.shiftKey) focusHost(host);
      },
      onKeyDown: (event: React.KeyboardEvent<HTMLElement>) => {
        if (event.key === "Enter") {
          event.preventDefault();
          navStore.openHostWorkbench(host.id);
        }
      },
    };
  };

  const renderRackRow = (host: SSHHostView) => {
    const { probe, probing, live } = rowState(host);
    return (
      <RackUnit
        key={host.id}
        columns={RACK_TEMPLATE}
        selected={rowSelection.selectedSet.has(host.id)}
        tone={live.state === "danger" ? "off" : undefined}
        rowProps={hostRowProps(host)}
        actions={(
          <>
            <IconButton icon="terminal" label={t("ssh.workbench.connectHost", { name: host.name })} onClick={() => navStore.openHostWorkbench(host.id)} />
            <IconButton icon="folder" label={t("ssh.v2.lib.openHostFilesAria", { name: host.name })} onClick={() => openFiles(host)} />
          </>
        )}
      >
        <HostLedsCell host={host} probe={probe} probing={probing} />
        <HostNameCell host={host} />
        <HostMetricCell probe={probe} metric="cpu" />
        <HostMetricCell probe={probe} metric="mem" />
        <HostMetricCell probe={probe} metric="disk" />
        <HostLatencyCell probe={probe} />
        <HostDueCell host={host} />
      </RackUnit>
    );
  };

  const rackColumns = useMemo(() => [
    { key: "leds", header: "", width: "var(--hs-rack-led-w)" },
    { key: "host", header: t("ssh.monitor.colHost"), width: "minmax(var(--hs-rack-host-full-w),1fr)" },
    { key: "cpu", header: "CPU", width: "var(--hs-rack-metric-w)", align: "right" as const },
    { key: "mem", header: t("ssh.monitor.memTitle"), width: "var(--hs-rack-metric-w)", align: "right" as const },
    { key: "disk", header: t("common.host.vitals.diskShort"), width: "var(--hs-rack-metric-w)", align: "right" as const },
    { key: "latency", header: t("ssh.monitor.colLatency"), width: "var(--hs-rack-latency-w)", align: "right" as const },
    { key: "due", header: t("ssh.v2.colRenewal"), width: "var(--hs-rack-metric-w)", align: "right" as const },
  ], [t]);

  const tableColumns = [
    { key: "leds", header: "", width: "51px", render: (h: SSHHostView) => <HostLedsCell host={h} probe={probes[h.id]} probing={probingIds.has(h.id)} /> },
    { key: "host", header: t("ssh.monitor.colHost"), width: "minmax(181px,1.4fr)", render: (h: SSHHostView) => <HostNameCell host={h} />, sortValue: (h: SSHHostView) => h.name },
    { key: "cpu", header: "CPU", width: "81px", align: "right" as const, render: (h: SSHHostView) => <HostMetricCell probe={probes[h.id]} metric="cpu" />, sortValue: (h: SSHHostView) => probes[h.id]?.cpu_pct ?? -1 },
    { key: "mem", header: t("ssh.monitor.memTitle"), width: "81px", align: "right" as const, render: (h: SSHHostView) => <HostMetricCell probe={probes[h.id]} metric="mem" />, sortValue: (h: SSHHostView) => probes[h.id]?.mem_pct ?? -1 },
    { key: "disk", header: t("common.host.vitals.diskShort"), width: "81px", align: "right" as const, render: (h: SSHHostView) => <HostMetricCell probe={probes[h.id]} metric="disk" />, sortValue: (h: SSHHostView) => probes[h.id]?.disk_pct ?? -1 },
    { key: "latency", header: t("ssh.monitor.colLatency"), width: "61px", align: "right" as const, mono: true, render: (h: SSHHostView) => <HostLatencyCell probe={probes[h.id]} /> },
    { key: "due", header: t("ssh.v2.colRenewal"), width: "81px", align: "right" as const, render: (h: SSHHostView) => <HostDueCell host={h} />, sortValue: (h: SSHHostView) => describeHostExpiry(h)?.days ?? 99999 },
  ];

  const emptyMode = hosts.length === 0;

  return (
    <div className="hs-library hs-view-fill">
      <FeedbackBanner error={localError} onDismiss={() => setLocalError(null)} />
      <Toolbar ariaLabel={t("ssh.v2.lib.toolbarAria")}>
        <SearchField value={query} onChange={setQuery} label={t("ssh.vault.searchAria")} placeholder={t("ssh.v2.searchNameAddrGroup")} />
        {!emptyMode ? (
          <>
            <span data-toolbar-overflow="secondary" data-toolbar-label={t("ssh.monitor.envFilterAria")} className="hs-toolbar-item">
            <SegmentedPicker
              size="sm"
              ariaLabel={t("ssh.vault.envFilterAria")}
              value={envFilter}
              onChange={setEnvFilter}
              options={[
                { value: "all", label: t("ssh.env.all"), count: hosts.length },
                { value: "prod", label: t("ssh.env.prod"), count: hosts.filter((h) => h.env_tag === "prod").length },
                { value: "staging", label: t("ssh.env.staging"), count: hosts.filter((h) => h.env_tag === "staging").length },
                { value: "dev", label: t("ssh.env.dev"), count: hosts.filter((h) => h.env_tag === "dev").length },
              ]}
            />
            </span>
            <span data-toolbar-overflow="secondary" data-toolbar-label={t("ssh.v2.actionNeeded")} className="hs-toolbar-item">
            <ToolbarToggle pressed={needsOnly} onPressedChange={setNeedsOnly} icon="activity" label={t("ssh.v2.actionNeeded")} count={alertCount} />
            </span>
          </>
        ) : null}
        <ToolbarSpacer />
        {!emptyMode ? (
          <span data-toolbar-overflow="secondary" data-toolbar-label={t("ssh.vault.viewModeAria")} className="hs-toolbar-item">
          <SegmentedPicker
            size="sm"
            ariaLabel={t("ssh.vault.viewModeAria")}
            value={viewMode}
            onChange={setViewMode}
            options={[
              { value: "rack", label: t("ssh.v2.rackLabel") },
              { value: "list", label: t("ssh.vault.viewList") },
            ]}
          />
          </span>
        ) : null}
        <span data-toolbar-overflow="secondary" data-toolbar-label={t("ssh.vault.refreshAllAria")} className="hs-toolbar-item">
        <IconButton icon="refresh" label={t("ssh.vault.refreshAllAria")} spinning={probingAll} disabled={!hosts.length} onClick={() => void probeAll()} />
        </span>
        <span data-toolbar-overflow="secondary" data-toolbar-label={t("ssh.v2.lib.importConfigAria")} className="hs-toolbar-item">
          <ActionButton size="sm" variant="ghost" icon="transfer" onClick={() => setImportOpen(true)}>{t("ssh.import.importBtn")}</ActionButton>
        </span>
        <ToolbarDivider />
        <ActionButton size="sm" variant={emptyMode ? "secondary" : "primary"} icon="plus" onClick={() => setAddOpen(true)}>
          {t("ssh.v2.lib.addHostBtn")}
        </ActionButton>
      </Toolbar>

      {emptyMode ? (
        <LibraryEmpty candidates={configCandidates} onImport={() => setImportOpen(true)} onAdd={() => setAddOpen(true)} />
      ) : filteredHosts.length === 0 ? (
        <EmptyState
          summary={t("ssh.vault.emptyFiltered")}
          actionLabel={t("ssh.vault.showAllHosts")}
          onAction={() => {
            setQuery("");
            setEnvFilter("all");
            setNeedsOnly(false);
          }}
        />
      ) : viewMode === "rack" ? (
        <div className="hs-racks inner-scroll">
          <ColumnHeader columns={rackColumns} template={RACK_TEMPLATE} ariaLabel={t("ssh.v2.lib.columnHeaderAria")} />
          {groups.map(([key, rows]) => {
            const groupLabel = key === UNGROUPED_KEY ? t("ssh.vault.ungrouped") : key;
            const warn = rows.filter((h) => hostNeedsAttention(h, probes[h.id], testResults[h.id])).length;
            return (
              <RackCabinet
                key={key}
                icon={<span className="hs-rack-icon" aria-hidden="true" />}
                title={groupLabel}
                count={t("ssh.v2.lib.hostCount", { count: rows.length })}
                warn={warn ? t("ssh.v2.lib.warnCount", { count: warn }) : undefined}
                columns={RACK_TEMPLATE}
              >
                {rows.map(renderRackRow)}
              </RackCabinet>
            );
          })}
          {rowSelection.menuElement}
        </div>
      ) : (
        <div className="hs-table-wrap">
          <DataTable
            ariaLabel={t("ssh.v2.lib.tableAria")}
            columns={tableColumns}
            rows={filteredHosts}
            getRowId={(h) => h.id}
            groups={groups.map(([key, rows]) => ({ key, label: key === UNGROUPED_KEY ? t("ssh.vault.ungrouped") : key, rowIds: rows.map((h) => h.id) }))}
            onActivate={(h) => navStore.openHostWorkbench(h.id)}
            rowActions={(h) => (
              <>
                <IconButton icon="terminal" label={t("ssh.workbench.connectHost", { name: h.name })} onClick={() => navStore.openHostWorkbench(h.id)} />
                <IconButton icon="folder" label={t("ssh.v2.lib.openHostFilesAria", { name: h.name })} onClick={() => openFiles(h)} />
              </>
            )}
            contextMenu={menuItems}
            rowTone={(h) => (probes[h.id] && !probes[h.id].reachable ? "off" : undefined)}
          />
        </div>
      )}

      <AddHostDialog open={addOpen} onClose={() => setAddOpen(false)} onSaved={(id) => focusHost(hosts.find((h) => h.id === id) ?? ({ id } as SSHHostView))} />
      <ImportConfigDialog open={importOpen} onClose={() => setImportOpen(false)} onImported={() => void hostsStore.refreshSSH()} />

      <ConfirmDialog
        open={deleteHosts.length > 0}
        danger
        title={deleteHosts.length > 1 ? t("ssh.v2.lib.deleteManyTitle", { count: deleteHosts.length }) : t("ssh.detail.deleteHostTitle")}
        items={deleteHosts.map((h) => `${h.name} · ${h.user}@${h.host}:${h.port}`)}
        consequence={t("ssh.detail.deleteHostConsequence")}
        confirmLabel={t("ssh.detail.deleteHostLabel")}
        busy={busyKey === "deleteHosts"}
        error={deleteError}
        onConfirm={() => {
          setBusyKey("deleteHosts");
          setDeleteError(null);
          void (async () => {
            for (const host of deleteHosts) await berthApi.deleteSSHHost(host.id);
          })()
            .then(() => {
              feedbackStore.showToast(t("ssh.v2.lib.deletedManyToast", { count: deleteHosts.length }));
              setDeleteHosts([]);
              return hostsStore.refreshSSH();
            })
            .catch((e) => setDeleteError(classifyError(e as Error)))
            .finally(() => setBusyKey(null));
        }}
        onCancel={() => {
          setDeleteHosts([]);
          setDeleteError(null);
        }}
      />
    </div>
  );
}
