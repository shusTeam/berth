import { useMemo, useState } from "react";
import { berthApi, classifyError } from "../../../api/client";
import type { PortSlot } from "../../../api/types";
import { useNav } from "../../../state/nav";
import { useMachine } from "../../../state/machine";
import { usePaneVisibleEntities } from "../../../state/paneVisibleEntities";
import { ActionButton, IconButton } from "../../../ui/buttons";
import { DataTable, Toolbar, EdgeView, InfiniteSentinel, ToolbarSpacer, type DataTableColumn } from "../../../ui/data";
import { SearchField, SegmentedPicker, ToolbarToggle } from "../../../ui/form";
import { CopyPill, TagPill } from "../../../ui/readouts";
import { EmptyState, FeedbackBanner, Tooltip } from "../../../ui/overlays";
import type { MachineProcessActions } from "../useMachineProcessActions";
import { useNarrowWorkspace } from "../useNarrowWorkspace";
import { useI18n } from "../../../i18n";
import { PortBandStrip } from "./PortBandStrip";

type PortScope = "all" | "dev" | "unreg" | "risk" | "sys";

function kindLabel(kind: PortSlot["kind"], t: ReturnType<typeof useI18n>["t"]): string {
  switch (kind) {
    case "managed":
      return t("runtime.v2.ports.kindManaged");
    case "starting":
      return t("runtime.v2.ports.kindStarting");
    case "unregistered":
      return t("runtime.common.unregistered");
    case "external":
      return t("runtime.v2.ports.kindExternal");
    case "conflict":
      return t("runtime.ports.badgeConflict");
    default:
      return t("runtime.v2.ports.kindReserved");
  }
}

function kindTone(kind: PortSlot["kind"]): "ok" | "warn" | "danger" | "neutral" {
  if (kind === "conflict") return "danger";
  if (kind === "unregistered" || kind === "starting") return "warn";
  if (kind === "managed") return "ok";
  return "neutral";
}

export function PortsView({ actions }: { actions: MachineProcessActions }) {
  const { t } = useI18n();
  const navStore = useNav();
  const machineStore = useMachine();
  const [scope, setScope] = useState<PortScope>("dev");
  const [query, setQuery] = useState(navStore.searchQuery);
  const [selectedPort, setSelectedPort] = useState<string | null>(null);
  const [showBand, setShowBand] = useState(true);
  const [showAll, setShowAll] = useState(false);
  const [limit, setLimit] = useState(60);
  const narrow = useNarrowWorkspace();

  const runtime = machineStore.runtime;
  const allSlots = useMemo(() => {
    const raw = runtime?.port_listeners ?? runtime?.port_bands?.flatMap((band) => band.slots) ?? [];
    return raw.filter((slot) => slot.kind !== "reserved");
  }, [runtime?.port_listeners, runtime?.port_bands]);

  const diagnosticPorts = useMemo(
    () => new Set((runtime?.port_diagnostics ?? []).map((item) => item.port)),
    [runtime?.port_diagnostics],
  );
  const driftPorts = useMemo(() => {
    const set = new Set<number>();
    for (const violation of runtime?.gate_violations ?? []) {
      if (violation.port && violation.port > 0 && violation.code.includes("drift")) set.add(violation.port);
    }
    return set;
  }, [runtime?.gate_violations]);

  const counts = useMemo(
    () => ({
      all: allSlots.length,
      dev: allSlots.filter((slot) => slot.kind !== "external").length,
      unreg: allSlots.filter((slot) => slot.kind === "unregistered").length,
      risk: allSlots.filter((slot) => slot.kind === "conflict" || diagnosticPorts.has(slot.port)).length,
      sys: allSlots.filter((slot) => slot.kind === "external").length,
    }),
    [allSlots, diagnosticPorts],
  );

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return allSlots.filter((slot) => {
      if (scope === "dev" && slot.kind === "external") return false;
      if (scope === "unreg" && slot.kind !== "unregistered") return false;
      if (scope === "risk" && slot.kind !== "conflict" && !diagnosticPorts.has(slot.port)) return false;
      if (scope === "sys" && slot.kind !== "external") return false;
      if (!q) return true;
      return `${slot.port} ${slot.owner_label} ${slot.project_id ?? ""} ${slot.container_name ?? ""} ${slot.service_name ?? ""}`
        .toLowerCase()
        .includes(q);
    });
  }, [allSlots, diagnosticPorts, query, scope]);

  usePaneVisibleEntities("machine:ports", filtered.map((slot) => String(slot.port)));
  const visible = showAll ? filtered.slice(0, limit) : filtered.slice(0, 30);
  const unregByPid = useMemo(
    () => new Map((runtime?.unregistered ?? []).map((item) => [item.identity.pid, item])),
    [runtime?.unregistered],
  );

  const focusPort = (slot: PortSlot) => {
    navStore.focusRightDock({
      entityType: "machine-port",
      entityId: String(slot.port),
      title: t("runtime.env.portTitle", { port: slot.port }),
      workspace: "machine",
      forceOpen: true,
      extra: { subtitle: slot.owner_label || t("runtime.v2.ports.localListener") },
    });
  };

  const openPort = (slot: PortSlot) => {
    void berthApi.openLocalURL(slot.port).catch((err) => actions.setLocalError(classifyError(err as Error)));
  };

  const columns: DataTableColumn<PortSlot>[] = [
    {
      key: "port",
      header: t("runtime.common.port"),
      width: "87px",
      align: "right",
      mono: true,
      sortValue: (slot) => slot.port,
      render: (slot) => <CopyPill label={`:${slot.port}`} value={String(slot.port)} onActivate={() => openPort(slot)} />,
    },
    { key: "pid", header: "PID", width: "71px", align: "right", mono: true, sortValue: (slot) => slot.pid, render: (slot) => String(slot.pid || "—") },
    {
      key: "owner",
      header: t("runtime.v2.ports.colOwner"),
      width: "minmax(151px,1.3fr)",
      sortValue: (slot) => slot.owner_label,
      render: (slot) => (
        <Tooltip label={slot.owner_label || t("runtime.common.unknown")} details={[`PID ${slot.pid || t("runtime.common.unknown")}`, slot.addresses?.join(t("runtime.v2.common.listSep")) || ""].filter(Boolean)}>
          <span className="mc-cell-main">{slot.owner_label || t("runtime.common.unknown")}</span>
        </Tooltip>
      ),
    },
    {
      key: "kind",
      header: t("runtime.common.status"),
      width: "91px",
      sortValue: (slot) => slot.kind,
      render: (slot) => (
        <span className="mc-port-status">
          <TagPill label={kindLabel(slot.kind, t)} tone={kindTone(slot.kind)} />
          {driftPorts.has(slot.port) ? <TagPill label={t("runtime.v2.ports.badgeDrift")} tone="danger" /> : null}
        </span>
      ),
    },
    {
      key: "project",
      header: t("runtime.v2.ports.colProjectService"),
      width: "minmax(131px,1fr)",
      render: (slot) => slot.project_id || slot.service_name || slot.container_name || "—",
    },
    {
      key: "address",
      header: t("runtime.v2.ports.colAddress"),
      width: "minmax(121px,0.9fr)",
      mono: true,
      render: (slot) => slot.addresses?.join(t("runtime.v2.common.listSep")) || "—",
    },
    { key: "actions", header: "", width: "91px", render: () => null },
  ];

  const tableColumns = narrow
    ? columns
        .filter((column) => ["port", "owner", "kind", "actions"].includes(column.key))
        .map((column) => ({
          ...column,
          width: column.key === "port" ? "81px" : column.key === "owner" ? "minmax(121px,1fr)" : column.key === "kind" ? "91px" : "71px",
        }))
    : columns;

  const contextMenu = (rows: PortSlot[]) => {
    const slot = rows[0];
    if (!slot) return [];
    const unreg = unregByPid.get(slot.pid);
    return [
      { label: t("runtime.v2.common.viewDetails"), action: () => focusPort(slot) },
      { label: t("runtime.v2.ports.openLocalUrl"), action: () => openPort(slot) },
      {
        label: t("runtime.v2.ports.menuCopyColonPort", { port: slot.port }),
        dividerBefore: true,
        action: () => actions.copyText(String(slot.port), t("runtime.v2.ports.toastCopiedColonPort", { port: slot.port })),
      },
      { label: t("runtime.ports.menuCopyUrl"), action: () => actions.copyText(`http://localhost:${slot.port}`, t("runtime.v2.ports.toastCopiedUrl")) },
      ...(unreg
        ? [
            { label: t("runtime.v2.ports.adoptOwner"), action: () => navStore.navigate({ workspace: "machine", machineTab: "gate" }) },
            { label: t("runtime.v2.ports.killOwner"), danger: true as const, dividerBefore: true, action: () => actions.requestKill(unreg, slot.port) },
          ]
        : []),
    ];
  };

  return (
    <EdgeView
      toolbar={
        <Toolbar ariaLabel={t("runtime.v2.ports.toolbarAria")}>
          <SegmentedPicker
            ariaLabel={t("runtime.v2.ports.scopeAria")}
            size="sm"
            value={scope}
            onChange={(next) => {
              setScope(next);
              setShowAll(false);
            }}
            options={[
              { value: "dev", label: t("runtime.overview.metricDevPorts"), count: counts.dev },
              { value: "unreg", label: t("runtime.common.unregistered"), count: counts.unreg },
              { value: "risk", label: t("runtime.v2.ports.scopeRisk"), count: counts.risk },
              { value: "sys", label: t("runtime.v2.ports.kindExternal"), count: counts.sys },
              { value: "all", label: t("runtime.common.all"), count: counts.all },
            ]}
          />
          <SearchField label={t("runtime.v2.ports.searchLabel")} value={query} onChange={setQuery} placeholder={t("runtime.v2.ports.searchPlaceholder")} />
          <ToolbarSpacer />
          <span className="mc-port-strip-toggle"><ToolbarToggle pressed={showBand} onPressedChange={setShowBand} icon="layers" label={t("runtime.v2.ports.bandStripToggle")} tone="accent" /></span>
        </Toolbar>
      }
    >
      <FeedbackBanner error={actions.localError ?? machineStore.runtimeReadError} onDismiss={() => actions.setLocalError(null)} />
      {showBand ? (
        <div className="mc-port-strip-wrap">
          <PortBandStrip slots={filtered} selectedPort={selectedPort ? Number(selectedPort) : null} onSelect={(slot) => {
            setSelectedPort(String(slot.port));
            focusPort(slot);
          }} />
        </div>
      ) : null}
      <DataTable
        columns={tableColumns}
        rows={visible}
        getRowId={(slot) => String(slot.port)}
        selectedIds={selectedPort ? [selectedPort] : []}
        onSelectionChange={(ids) => setSelectedPort(ids[ids.length - 1] ?? null)}
        onActivate={focusPort}
        rowTone={(slot) => slot.kind === "conflict" || diagnosticPorts.has(slot.port) || slot.kind === "unregistered" ? "off" : undefined}
        rowActions={(slot) => {
          const unreg = unregByPid.get(slot.pid);
          return (
            <>
              <IconButton icon="external" label={t("runtime.v2.ports.openPortLabel", { port: slot.port })} onClick={() => openPort(slot)} />
              {unreg ? (
                <IconButton
                  icon="stop"
                  label={t("runtime.v2.ports.killOwnerPid", { pid: slot.pid })}
                  busy={actions.busyKey === `kill:${slot.pid}`}
                  onClick={() => actions.requestKill(unreg, slot.port)}
                />
              ) : null}
            </>
          );
        }}
        contextMenu={contextMenu}
        selectionMode="single"
        compact
        empty={<EmptyState summary={t("runtime.ports.empty")} description={t("runtime.v2.ports.emptyDesc")} />}
        ariaLabel={t("runtime.v2.ports.tableAria")}
      />
      {showAll ? (
        <InfiniteSentinel hasMore={filtered.length > limit} onLoadMore={() => setLimit((n) => n + 60)} label={t("runtime.v2.ports.loadMore")} />
      ) : null}
      {filtered.length > 30 ? (
        <div className="mc-table-foot">
          <span className="mc-table-count tabular-nums">{t("runtime.v2.ports.shownCount", { shown: visible.length, total: filtered.length })}</span>
          <ActionButton size="sm" variant="ghost" onClick={() => {
            setShowAll((value) => !value);
            setLimit(60);
          }}>
            {showAll ? t("runtime.v2.ports.showTop30") : t("runtime.v2.ports.expandAllCount", { count: filtered.length })}
          </ActionButton>
        </div>
      ) : null}
    </EdgeView>
  );
}
