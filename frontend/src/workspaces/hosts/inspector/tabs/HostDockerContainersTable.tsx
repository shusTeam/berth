import type { SSHRemoteContainerItem, SSHHostView } from "../../../../api/types";
import { useNav } from "../../../../state/nav";
import { IconButton } from "../../../../ui/buttons";
import { DataTable, type DataTableColumn } from "../../../../ui/data";
import type { AnchoredMenuItem } from "../../../../ui/overlays";
import { StatusBadge } from "../../../../ui/readouts";
import { useI18n } from "../../../../i18n";

function containerStateTone(state: string): "neutral" | "warn" | "danger" {
  if (state === "restarting" || state === "paused") return "warn";
  if (state === "dead") return "danger";
  return "neutral";
}

export function HostDockerContainersTable({
  host,
  containers,
  onTriggerUnitAction,
  onViewUnitLog,
  onRemove,
}: {
  host: SSHHostView;
  containers: SSHRemoteContainerItem[];
  onTriggerUnitAction: (kind: "systemd" | "docker", action: "start" | "stop" | "restart" | "reload", target: string) => void;
  onViewUnitLog: (kind: "systemd" | "docker", target: string) => void;
  onRemove: (target: string) => void;
}) {
  const { t } = useI18n();
  const navStore = useNav();

  const targetOf = (c: SSHRemoteContainerItem) => c.name || c.id;
  const openTerminal = (c: SSHRemoteContainerItem) => navStore.openContainerWorkbench(host.id, targetOf(c));

  const columns: DataTableColumn<SSHRemoteContainerItem>[] = [
    {
      key: "name",
      header: t("ssh.detail.kindContainer"),
      width: "minmax(141px,1.2fr)",
      sortValue: (c) => targetOf(c),
      render: (c) => <strong>{targetOf(c)}</strong>,
    },
    {
      key: "image",
      header: t("ssh.docker.colImageStack"),
      width: "minmax(131px,1fr)",
      render: (c) => (
        <span className="hs-cell-cluster">
          <span className="hs-ellipsis hs-muted-line" title={c.image || t("common.unknown")}>{c.image || t("common.unknown")}</span>
          {c.stack ? <span className="slot-role-pill">{c.stack}</span> : null}
        </span>
      ),
    },
    {
      key: "state",
      header: t("ssh.common.colStatus"),
      width: "81px",
      render: (c) => <StatusBadge tone={containerStateTone(c.state)} label={c.state || t("common.unknown")} />,
    },
    {
      key: "resources",
      header: t("ssh.docker.colCpuMem"),
      width: "111px",
      align: "right",
      mono: true,
      sortValue: (c) => Number.parseFloat(c.cpu_pct ?? "") || 0,
      render: (c) => (
        <span className="hs-cell-num-stack">
          <span>{c.cpu_pct || "—"}</span>
          <span className="hs-muted-line">{c.mem_usage || ""}</span>
        </span>
      ),
    },
    {
      key: "ports",
      header: t("ssh.docker.colPorts"),
      width: "minmax(91px,0.8fr)",
      mono: true,
      render: (c) => <span className="hs-ellipsis hs-muted-line" title={c.ports || ""}>{c.ports || "—"}</span>,
    },
  ];

  const menuItems = (rows: SSHRemoteContainerItem[]): AnchoredMenuItem[] => {
    const c = rows[0];
    if (!c) return [];
    const target = targetOf(c);
    const running = c.state === "running";
    return [
      ...(running ? [{ label: t("ssh.v2.docker.enterShell"), icon: "terminal" as const, shortcut: "Enter", action: () => openTerminal(c) }] : []),
      ...(!running ? [{ label: t("ssh.common.start"), icon: "play" as const, action: () => onTriggerUnitAction("docker", "start", target) }] : []),
      { label: t("ssh.common.restart"), icon: "refresh" as const, disabled: !running, action: () => onTriggerUnitAction("docker", "restart", target) },
      { label: t("ssh.common.stop"), icon: "stop" as const, disabled: !running, action: () => onTriggerUnitAction("docker", "stop", target) },
      { label: t("ssh.detail.viewLogBtn"), icon: "logs" as const, dividerBefore: true, action: () => onViewUnitLog("docker", target) },
      { label: t("ssh.v2.docker.removeDots"), icon: "trash" as const, danger: true, dividerBefore: true, disabled: running, action: () => onRemove(target) },
    ];
  };

  return (
    <DataTable
      ariaLabel={t("ssh.v2.docker.containersTableAria", { name: host.name })}
      columns={columns}
      rows={containers}
      getRowId={(c) => c.id || c.name}
      onActivate={(c) => {
        if (c.state === "running") openTerminal(c);
      }}
      rowActions={(c) => {
        const target = targetOf(c);
        return (
          <>
            {c.state === "running" ? (
              <IconButton icon="terminal" label={t("ssh.v2.docker.enterTermAria", { target })} onClick={() => openTerminal(c)} />
            ) : (
              <IconButton icon="play" label={t("ssh.v2.startTargetAria", { target })} onClick={() => onTriggerUnitAction("docker", "start", target)} />
            )}
            <IconButton icon="logs" label={t("ssh.v2.viewLogTargetAria", { target })} onClick={() => onViewUnitLog("docker", target)} />
          </>
        );
      }}
      contextMenu={menuItems}
      rowTone={(c) => (c.state === "exited" ? "off" : undefined)}
    />
  );
}
