import { useMemo, useState } from "react";
import type { UnregisteredService } from "../../../api/types";
import { groupUnregisteredByProject, translateGateViolationCode } from "../../../api/viewModels";
import { useNav } from "../../../state/nav";
import { useMachine } from "../../../state/machine";
import { useProjects } from "../../../state/projects";
import { usePaneVisibleEntities } from "../../../state/paneVisibleEntities";
import { ActionButton, IconButton } from "../../../ui/buttons";
import { DataTable, Toolbar, EdgeView, ToolbarSpacer, type DataTableColumn } from "../../../ui/data";
import { CopyPill, TagPill } from "../../../ui/readouts";
import { EmptyState, FeedbackBanner, Tooltip } from "../../../ui/overlays";
import { formatMemoryMb, formatPercentValue, PROCESS_TABLE_WIDTHS, resolveAdoptTarget, workloadLabel } from "../processUtils";
import type { MachineProcessActions } from "../useMachineProcessActions";
import { useNarrowWorkspace } from "../useNarrowWorkspace";
import { useI18n } from "../../../i18n";

function adopterProject(
  projects: ReturnType<typeof useProjects>["fleet"],
  activeProjectId: string | null,
) {
  const available = projects?.projects.filter((item) => item.imported && !item.archived) ?? [];
  return available.find((item) => item.id === activeProjectId) ?? available[0] ?? null;
}


export function GateView({ actions }: { actions: MachineProcessActions }) {
  const { t, locale } = useI18n();
  const navStore = useNav();
  const machineStore = useMachine();
  const projectsStore = useProjects();
  const [selectedPid, setSelectedPid] = useState<string | null>(null);
  const narrow = useNarrowWorkspace();
  const unregistered = machineStore.runtime?.unregistered ?? [];
  const violations = machineStore.runtime?.gate_violations ?? [];
  usePaneVisibleEntities("machine:gate", unregistered.map((item) => String(item.identity.pid)));

  const fallbackProject = adopterProject(projectsStore.fleet, navStore.activeProjectId);
  const groups = useMemo(
    () => groupUnregisteredByProject(unregistered).filter((group) => group.projectId).slice(0, 2),
    [unregistered, locale],
  );

  const focusInspector = (item: UnregisteredService) => {
    navStore.focusRightDock({
      entityType: "machine-unreg",
      entityId: String(item.identity.pid),
      title: item.short_label,
      workspace: "machine",
      forceOpen: true,
    });
  };

  const adoptOne = (item: UnregisteredService) => {
    const target = resolveAdoptTarget(item, fallbackProject);
    if (!target.name || !target.dir) {
      actions.setLocalError({ kind: "blocked", message: t("runtime.v2.gate.importProjectFirst") });
      return;
    }
    void actions.adoptItemsToProject(`adopt:${item.identity.pid}`, target.name, target.dir, [item]);
  };

  const columns: DataTableColumn<UnregisteredService>[] = [
    { key: "pid", header: "PID", width: PROCESS_TABLE_WIDTHS.pid, align: "right", mono: true, render: (item) => String(item.identity.pid) },
    {
      key: "name",
      header: t("runtime.tasks.colName"),
      width: PROCESS_TABLE_WIDTHS.name,
      render: (item) => (
        <Tooltip label={item.short_label} details={[item.cmdline, item.cwd].filter(Boolean)}>
          <span className="mc-cell-main">{item.short_label}</span>
        </Tooltip>
      ),
    },
    { key: "cpu", header: "CPU", width: PROCESS_TABLE_WIDTHS.cpu, align: "right", mono: true, render: (item) => formatPercentValue(item.cpu_percent) },
    { key: "memory", header: t("runtime.common.memory"), width: PROCESS_TABLE_WIDTHS.memory, align: "right", mono: true, render: (item) => formatMemoryMb(item.mem_mb) },
    {
      key: "ports",
      header: t("runtime.common.port"),
      width: PROCESS_TABLE_WIDTHS.ports,
      align: "right",
      mono: true,
      render: (item) =>
        item.ports.length > 0 ? (
          <CopyPill label={`:${item.ports[0]}${item.ports.length > 1 ? ` +${item.ports.length - 1}` : ""}`} value={String(item.ports[0])} />
        ) : (
          "—"
        ),
    },
    {
      key: "owner",
      header: t("runtime.tasks.colProject"),
      width: PROCESS_TABLE_WIDTHS.owner,
      render: (item) => item.project_name ? <span className="mc-cell-sub">{item.project_name}</span> : <TagPill label={t("runtime.v2.gate.pendingAttr")} tone="warn" />,
    },
    { key: "kind", header: t("runtime.machine.colKind"), width: PROCESS_TABLE_WIDTHS.extra, render: (item) => workloadLabel(item.workload_kind) },
    { key: "actions", header: "", width: PROCESS_TABLE_WIDTHS.actions, render: () => null },
  ];

  const processColumns = narrow
    ? columns
        .filter((column) => ["pid", "name", "cpu", "memory", "ports", "actions"].includes(column.key))
        .map((column) => ({ ...column, width: column.key === "name" ? "181px" : column.key === "actions" ? "71px" : column.width }))
    : columns;

  const violationColumns: DataTableColumn<(typeof violations)[number]>[] = [
    { key: "project", header: t("runtime.common.project"), width: "minmax(111px,1fr)", render: (v) => v.project_name || v.project_id },
    { key: "problem", header: t("runtime.machine.colIssue"), width: "minmax(191px,1.4fr)", render: (v) => v.summary || translateGateViolationCode(v.code) },
    { key: "fix", header: t("runtime.v2.gate.colSuggestion"), width: "minmax(191px,1.4fr)", render: (v) => v.remediation || t("runtime.v2.gate.defaultRemediation") },
    {
      key: "level",
      header: t("runtime.machine.colSeverity"),
      width: "81px",
      render: (v) => <TagPill label={v.severity === "blocked" ? t("runtime.v2.gate.severityBlocked") : t("runtime.common.warn")} tone={v.severity === "blocked" ? "danger" : "warn"} />,
    },
  ];

  const gateContextMenu = (rows: UnregisteredService[]) => {
    const item = rows[0];
    if (!item) return [];
    return [
      { label: t("runtime.v2.common.viewDetails"), action: () => focusInspector(item) },
      { label: t("runtime.v2.gate.menuAdopt"), action: () => adoptOne(item) },
      {
        label: t("runtime.machine.menuIgnoreProc"),
        action: () => void actions.ignoreProcessLabel(item.short_label),
      },
      {
        label: t("runtime.common.copyPidLabel", { pid: item.identity.pid }),
        dividerBefore: true,
        action: () => actions.copyText(String(item.identity.pid), t("runtime.common.toastCopiedPid", { pid: item.identity.pid })),
      },
      { label: t("runtime.machine.menuCopyCmd"), action: () => actions.copyText(item.cmdline || item.short_label, t("runtime.machine.toastCopiedCmd")) },
      {
        label: t("runtime.dialog.killProcTitle"),
        danger: true,
        dividerBefore: true,
        action: () => actions.requestKill(item),
      },
    ];
  };

  return (
    <EdgeView
      toolbar={
        <Toolbar ariaLabel={t("runtime.v2.gate.toolbarAria")}>
          <span className="mc-toolbar-summary">
            {t("runtime.common.unregistered")} <strong className="tabular-nums">{unregistered.length}</strong> · {t("runtime.v2.gate.severityBlocked")} <strong className="tabular-nums">{violations.filter((v) => v.severity === "blocked").length}</strong>
          </span>
          <ToolbarSpacer />
          {groups.map((group, index) => {
            const projectName = group.items[0]?.project_name || group.label;
            const projectDir = group.items[0]?.project_dir || "";
            return (
              <ActionButton
                key={group.key}
                size="sm"
                variant={index === 0 ? "primary" : "secondary"}
                disabled={!projectDir || actions.busyKey === `adoptgroup:${group.key}`}
                busy={actions.busyKey === `adoptgroup:${group.key}`}
                onClick={() => void actions.adoptItemsToProject(`adoptgroup:${group.key}`, projectName, projectDir, group.items)}
              >
                {t("settings.overview.hotUnregStat")} {group.label} ({group.items.length})
              </ActionButton>
            );
          })}
        </Toolbar>
      }
    >
      <FeedbackBanner error={actions.localError ?? machineStore.runtimeReadError} onDismiss={() => actions.setLocalError(null)} />
      {violations.length > 0 ? (
        <section className="mc-table-section" aria-label={t("runtime.v2.gate.violationsHeading")}>
          <h2 className="mc-table-section-title">{t("runtime.v2.gate.violationsHeading")}</h2>
          <DataTable
            columns={violationColumns}
            rows={violations}
            getRowId={(item) => `${item.code}:${item.project_id}:${item.port ?? ""}:${item.pid ?? ""}:${item.container_id ?? ""}`}
            compact
            ariaLabel={t("runtime.v2.gate.violationsTableAria")}
          />
        </section>
      ) : null}
      <section className="mc-table-section" aria-label={t("runtime.v2.gate.unregHeading")}>
        <h2 className="mc-table-section-title">{t("runtime.v2.gate.unregHeading")}</h2>
        <DataTable
          columns={processColumns}
          rows={unregistered}
          getRowId={(item) => String(item.identity.pid)}
          selectedIds={selectedPid ? [selectedPid] : []}
          onSelectionChange={(ids) => setSelectedPid(ids[ids.length - 1] ?? null)}
          onActivate={focusInspector}
          rowActions={(item) => (
            <>
              <IconButton
                icon="link"
                label={t("runtime.v2.gate.adoptNamed", { label: item.short_label })}
                busy={actions.busyKey === `adopt:${item.identity.pid}`}
                onClick={() => adoptOne(item)}
              />
              <IconButton
                icon="stop"
                label={t("runtime.v2.gate.killNamed", { label: item.short_label })}
                busy={actions.busyKey === `kill:${item.identity.pid}`}
                onClick={() => actions.requestKill(item)}
              />
            </>
          )}
          contextMenu={gateContextMenu}
          selectionMode="single"
          compact
          empty={<EmptyState summary={t("runtime.v2.gate.emptySummary")} description={t("runtime.v2.gate.emptyDesc")} />}
          ariaLabel={t("runtime.v2.gate.unregTableAria")}
        />
      </section>
    </EdgeView>
  );
}
