import { useState } from "react";
import type { SSHHostView, SSHRemoteServiceItem } from "../../../../api/types";
import { ActionButton, IconButton } from "../../../../ui/buttons";
import { DataTable, Toolbar, ToolbarSpacer, type DataTableColumn } from "../../../../ui/data";
import { SearchField, SegmentedPicker } from "../../../../ui/form";
import type { AnchoredMenuItem } from "../../../../ui/overlays";
import { RelativeTime, StatusBadge } from "../../../../ui/readouts";
import { EmptyState, FeedbackBanner, SkeletonRows } from "../../../../ui/overlays";
import { useHostActionGuard, useHostOps, useUnitControls } from "../hostDetailShared";
import { useI18n } from "../../../../i18n";

function serviceTone(svc: SSHRemoteServiceItem): "neutral" | "warn" | "danger" | "info" {
  if (svc.active === "failed") return "danger";
  if (svc.active === "activating" || svc.active === "reloading" || svc.active === "deactivating") return "info";
  return "neutral";
}

export function HostServicesTab({ host }: { host: SSHHostView }) {
  const { t } = useI18n();
  const { opsSnapshot, opsLoading, refreshOps, error, setError } = useHostOps(host);
  const { busyKey, executeUnitAction, viewUnitLog, unitLogOutput } = useUnitControls(host, refreshOps, setError);
  const { runGuarded, confirmDialog } = useHostActionGuard(host, setError);
  const [serviceScope, setServiceScope] = useState<"active" | "all">("active");
  const [serviceQuery, setServiceQuery] = useState("");

  const triggerUnitAction = (action: "start" | "stop" | "restart" | "reload" | "enable" | "disable", target: string) => {
    runGuarded(`${t("ssh.detail.kindService")} ${action} · ${target}`, `systemctl ${action} ${target}`, () => executeUnitAction("systemd", action, target));
  };

  const allServices = opsSnapshot?.services ?? [];
  const activeServices = allServices.filter((svc) => svc.sub === "running" || svc.active === "failed" || svc.active === "activating" || svc.active === "reloading" || svc.active === "deactivating");
  const svcQuery = serviceQuery.trim().toLowerCase();
  const baseServices = serviceScope === "active" && activeServices.length > 0 ? activeServices : allServices;
  const visibleServices = svcQuery
    ? baseServices.filter((svc) => svc.unit.toLowerCase().includes(svcQuery) || (svc.description ?? "").toLowerCase().includes(svcQuery) || svc.active.toLowerCase().includes(svcQuery) || svc.sub.toLowerCase().includes(svcQuery))
    : baseServices;

  const columns: DataTableColumn<SSHRemoteServiceItem>[] = [
    {
      key: "unit",
      header: t("ssh.detail.colUnit"),
      width: "minmax(171px,1.3fr)",
      sortValue: (svc) => svc.unit,
      render: (svc) => (
        <span className="hs-cell-cluster">
          <strong className="hs-ellipsis" title={svc.unit}>{svc.unit}</strong>
          {svc.enabled === "enabled" ? <span className="slot-role-pill">{t("ssh.detail.enableAutoStart")}</span> : null}
        </span>
      ),
    },
    {
      key: "state",
      header: t("ssh.common.colStatus"),
      width: "91px",
      sortValue: (svc) => `${svc.active}/${svc.sub}`,
      render: (svc) => <StatusBadge tone={serviceTone(svc)} label={`${svc.active}${svc.sub ? `/${svc.sub}` : ""}`} />,
    },
    {
      key: "description",
      header: t("ssh.detail.colDesc"),
      width: "minmax(131px,1fr)",
      render: (svc) => <span className="hs-ellipsis hs-muted-line" title={svc.description ?? ""}>{svc.description || "—"}</span>,
    },
  ];

  const menuItems = (rows: SSHRemoteServiceItem[]): AnchoredMenuItem[] => {
    const svc = rows[0];
    if (!svc) return [];
    const running = svc.sub === "running";
    return [
      { label: t("ssh.common.start"), icon: "play" as const, disabled: running, action: () => triggerUnitAction("start", svc.unit) },
      { label: t("ssh.common.stop"), icon: "stop" as const, disabled: !running, action: () => triggerUnitAction("stop", svc.unit) },
      { label: t("ssh.common.restart"), icon: "refresh" as const, action: () => triggerUnitAction("restart", svc.unit) },
      { label: t("ssh.common.reload"), action: () => triggerUnitAction("reload", svc.unit) },
      { label: svc.enabled === "enabled" ? t("ssh.v2.services.disableAutoStart") : t("ssh.v2.services.enableAutoStart"), dividerBefore: true, action: () => triggerUnitAction(svc.enabled === "enabled" ? "disable" : "enable", svc.unit) },
      { label: t("ssh.detail.viewLogBtn"), icon: "logs" as const, shortcut: "Enter", dividerBefore: true, action: () => void viewUnitLog("systemd", svc.unit) },
    ];
  };

  return (
    <div className="workspace-stack">
      <FeedbackBanner error={error} onDismiss={() => setError(null)} />
      <Toolbar ariaLabel={t("ssh.v2.services.toolbarAria", { name: host.name })}>
        {allServices.length > 0 ? (
          <>
            <SearchField value={serviceQuery} onChange={setServiceQuery} label={t("ssh.detail.searchServicesAria", { name: host.name })} placeholder={t("ssh.detail.searchServicesPlaceholder")} />
            <span data-toolbar-overflow="secondary" data-toolbar-label={t("ssh.v2.services.scopeLabel")} className="hs-toolbar-item">
              <SegmentedPicker
                ariaLabel={t("ssh.detail.serviceScopeAria", { name: host.name })}
                value={serviceScope}
                options={[
                  { value: "active", label: t("ssh.detail.serviceScopeActive", { count: activeServices.length }) },
                  { value: "all", label: t("ssh.detail.serviceScopeAll", { count: allServices.length }) },
                ]}
                onChange={setServiceScope}
              />
            </span>
          </>
        ) : null}
        {opsSnapshot?.sampled_at ? <span className="hs-muted-line">{t("ssh.v2.sampledPrefix")} <RelativeTime iso={opsSnapshot.sampled_at} /></span> : null}
        <ToolbarSpacer />
        <ActionButton size="sm" variant="ghost" icon="refresh" busy={opsLoading} onClick={() => void refreshOps()}>{t("ssh.detail.refreshServicesBtn")}</ActionButton>
      </Toolbar>
      {opsLoading && !opsSnapshot ? (
        <SkeletonRows rows={3} />
      ) : !opsSnapshot || allServices.length === 0 ? (
        <EmptyState summary={opsSnapshot ? t("ssh.detail.noActiveServices") : t("ssh.detail.servicesNotCollected")} actionLabel={t("ssh.detail.collectServicesBtn")} onAction={() => void refreshOps()} />
      ) : visibleServices.length === 0 ? (
        <EmptyState
          summary={serviceScope === "active" && svcQuery ? t("ssh.detail.noMatchActiveServices", { query: serviceQuery.trim() }) : t("ssh.detail.noMatchServices", { query: serviceQuery.trim() })}
          actionLabel={serviceScope === "active" ? t("ssh.detail.searchInAllUnits") : t("ssh.detail.clearSearch")}
          onAction={() => {
            if (serviceScope === "active") setServiceScope("all");
            else setServiceQuery("");
          }}
        />
      ) : (
        <DataTable
          ariaLabel={t("ssh.v2.services.tableAria", { name: host.name })}
          columns={columns}
          rows={visibleServices}
          getRowId={(svc) => svc.unit}
          onActivate={(svc) => void viewUnitLog("systemd", svc.unit)}
          rowActions={(svc) => (
            <>
              {svc.sub === "running" ? (
                <IconButton icon="stop" label={t("ssh.v2.stopTargetAria", { target: svc.unit })} busy={busyKey === `unit:${host.id}:systemd:${svc.unit}:stop`} onClick={() => triggerUnitAction("stop", svc.unit)} />
              ) : (
                <IconButton icon="play" label={t("ssh.v2.startTargetAria", { target: svc.unit })} busy={busyKey === `unit:${host.id}:systemd:${svc.unit}:start`} onClick={() => triggerUnitAction("start", svc.unit)} />
              )}
              <IconButton icon="refresh" label={t("ssh.v2.restartTargetAria", { target: svc.unit })} busy={busyKey === `unit:${host.id}:systemd:${svc.unit}:restart`} onClick={() => triggerUnitAction("restart", svc.unit)} />
              <IconButton icon="logs" label={t("ssh.v2.viewLogTargetAria", { target: svc.unit })} busy={busyKey === `unitlog:${host.id}:${svc.unit}`} onClick={() => void viewUnitLog("systemd", svc.unit)} />
            </>
          )}
          contextMenu={menuItems}
          rowTone={(svc) => (svc.sub === "running" || svc.active === "failed" ? undefined : "off")}
        />
      )}
      {unitLogOutput}
      {confirmDialog}
    </div>
  );
}
