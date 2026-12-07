import { useMemo, useState } from "react";
import { berthApi, classifyError } from "../../../api/client";
import { useMachine } from "../../../state/machine";
import { useProjects } from "../../../state/projects";
import { useFeedback } from "../../../state/feedback";
import { ActionButton } from "../../../ui/buttons";
import { InspectorActions, InspectorBody, InspectorSection, KeyValueRow } from "../../../ui/inspector";
import { EmptyState, FeedbackBanner } from "../../../ui/overlays";
import { CopyPill, StatusLeds } from "../../../ui/readouts";
import { ServiceLogInspector, type LogInspectorTarget } from "../../../features/logs/ServiceLogInspector";
import { formatMemoryMb, formatPercentValue, resolveAdoptTarget, workloadLabel } from "../processUtils";
import { useMachineProcessActions } from "../useMachineProcessActions";
import { useI18n } from "../../../i18n";

function MissingEntity({ text }: { text: string }) {
  const { t } = useI18n();
  return (
    <InspectorBody>
      <EmptyState summary={text} description={t("runtime.v2.inspector.missingDesc")} />
    </InspectorBody>
  );
}

function UnregInspector({ targetId }: { targetId: string }) {
  const { t } = useI18n();
  const machineStore = useMachine();
  const projectsStore = useProjects();
  const actions = useMachineProcessActions();
  const pid = Number(targetId);
  const item = (machineStore.runtime?.unregistered ?? []).find((entry) => entry.identity.pid === pid);
  const [logTarget, setLogTarget] = useState<LogInspectorTarget | null>(null);

  if (!item) return <MissingEntity text={t("runtime.v2.inspector.missingUnreg")} />;
  const fallback = projectsStore.fleet?.projects.find((project) => project.imported && !project.archived) ?? null;
  const adoptTarget = resolveAdoptTarget(item, fallback);
  const canAdopt = Boolean(adoptTarget.name && adoptTarget.dir);
  const svcName = item.short_label.trim().replace(/[^a-zA-Z0-9_-]/g, "-").replace(/^-+|-+$/g, "") || "service";

  return (
    <InspectorBody>
      <FeedbackBanner error={actions.localError} onDismiss={() => actions.setLocalError(null)} />
      <InspectorSection title={t("runtime.v2.inspector.procStatus")} meta={<CopyPill label={`PID ${item.identity.pid}`} value={String(item.identity.pid)} />}>
        <KeyValueRow label={t("runtime.machine.colKind")} value={workloadLabel(item.workload_kind)} />
        <KeyValueRow label="CPU" value={formatPercentValue(item.cpu_percent)} mono tone={item.cpu_percent >= 90 ? "danger" : item.cpu_percent >= 80 ? "warn" : undefined} />
        <KeyValueRow label={t("runtime.common.memory")} value={formatMemoryMb(item.mem_mb)} mono />
        <KeyValueRow label={t("runtime.common.port")} value={item.ports.length ? item.ports.map((port) => `:${port}`).join(t("runtime.v2.common.listSep")) : t("runtime.v2.inspector.none")} mono />
      </InspectorSection>
      <InspectorSection title={t("runtime.v2.inspector.attrClues")}>
        <KeyValueRow label={t("runtime.common.project")} value={item.project_name || t("runtime.v2.gate.pendingAttr")} tone={item.project_name ? undefined : "warn"} />
        <KeyValueRow label={t("runtime.v2.inspector.cwd")} value={item.cwd || t("runtime.common.unknown")} mono copyValue={item.cwd || undefined} />
        <KeyValueRow label={t("runtime.v2.inspector.cmdline")} value={item.cmdline || item.identity.exe || t("runtime.common.unknown")} mono copyValue={item.cmdline || item.identity.exe || undefined} />
      </InspectorSection>
      <InspectorActions
        disabledReason={!canAdopt ? t("runtime.v2.inspector.importOrWaitDir") : undefined}
        trailing={
          <ActionButton size="sm" variant="danger" onClick={() => actions.requestKill(item)}>
            {t("runtime.dialog.killProcTitle")}
          </ActionButton>
        }
      >
        <ActionButton
          size="sm"
          variant="primary"
          disabled={!canAdopt}
          busy={actions.busyKey === `adoptrestart:${item.identity.pid}`}
          onClick={() => actions.requestAdoptRestart(item, adoptTarget.name, adoptTarget.dir)}
        >
          {t("runtime.machine.stopAdoptBtn")}
        </ActionButton>
        <ActionButton
          size="sm"
          variant="secondary"
          disabled={!canAdopt}
          busy={actions.busyKey === `adopt:${item.identity.pid}`}
          onClick={() => void actions.adoptItemsToProject(`adopt:${item.identity.pid}`, adoptTarget.name, adoptTarget.dir, [item])}
        >
          {t("runtime.v2.inspector.adoptOnly")}
        </ActionButton>
        <ActionButton
          size="sm"
          variant="ghost"
          onClick={() => setLogTarget({ project_id: item.project_id || "unregistered", name: svcName })}
        >
          {t("runtime.docker.menuViewLogs")}
        </ActionButton>
      </InspectorActions>
      {logTarget ? (
        <InspectorSection title={t("ssh.detail.serviceLog")}>
          <ServiceLogInspector
            services={[logTarget]}
            target={logTarget}
            visible
            detached
            onSelect={setLogTarget}
            onClose={() => setLogTarget(null)}
          />
        </InspectorSection>
      ) : null}
      {actions.dialogs}
    </InspectorBody>
  );
}

function PortInspector({ targetId }: { targetId: string }) {
  const { t } = useI18n();
  const machineStore = useMachine();
  const actions = useMachineProcessActions();
  const port = Number(targetId);
  const slots = machineStore.runtime?.port_listeners ?? machineStore.runtime?.port_bands?.flatMap((band) => band.slots) ?? [];
  const slot = slots.find((entry) => entry.port === port);
  const diagnostic = (machineStore.runtime?.port_diagnostics ?? []).filter((entry) => entry.port === port);
  const unreg = slot?.pid ? machineStore.runtime?.unregistered.find((entry) => entry.identity.pid === slot.pid) : undefined;

  if (!slot) return <MissingEntity text={t("runtime.v2.inspector.missingPort")} />;
  const tone = slot.kind === "conflict" ? "danger" : slot.kind === "unregistered" || slot.kind === "starting" ? "warn" : "ok";
  return (
    <InspectorBody>
      <FeedbackBanner error={actions.localError} onDismiss={() => actions.setLocalError(null)} />
      <InspectorSection title={t("runtime.v2.inspector.listenStatus")} meta={<StatusLeds leds={[{ tone, label: slot.kind === "managed" ? t("runtime.v2.ports.kindManaged") : slot.kind === "unregistered" ? t("runtime.common.unregistered") : slot.kind === "conflict" ? t("runtime.ports.badgeConflict") : slot.kind === "external" ? t("runtime.v2.ports.kindExternalShort") : t("runtime.v2.ports.kindStarting") }]} />}>
        <KeyValueRow label={t("runtime.common.port")} value={`:${slot.port}`} mono copyValue={String(slot.port)} />
        <KeyValueRow label={t("runtime.v2.ports.colOwner")} value={slot.owner_label || t("runtime.common.unknown")} copyValue={slot.owner_label || undefined} />
        <KeyValueRow label="PID" value={slot.pid ? String(slot.pid) : t("runtime.common.unknown")} mono copyValue={slot.pid ? String(slot.pid) : undefined} />
        <KeyValueRow label={t("runtime.v2.ports.colAddress")} value={slot.addresses?.join(t("runtime.v2.common.listSep")) || t("runtime.common.unknown")} mono />
      </InspectorSection>
      <InspectorSection title={t("runtime.tasks.attributeBtn")}>
        <KeyValueRow label={t("runtime.common.project")} value={slot.project_id || t("runtime.v2.inspector.unattributed")} tone={slot.project_id ? undefined : slot.kind === "unregistered" ? "warn" : undefined} />
        <KeyValueRow label={t("common.metric.services")} value={slot.service_name || slot.container_name || "—"} />
        <KeyValueRow label={t("runtime.v2.inspector.localUrl")} value={`http://localhost:${slot.port}`} mono copyValue={`http://localhost:${slot.port}`} />
      </InspectorSection>
      {diagnostic.length > 0 ? (
        <InspectorSection title={t("runtime.v2.inspector.portDiag")}>
          {diagnostic.map((entry, index) => (
            <KeyValueRow key={`${entry.kind}:${index}`} label={entry.kind === "wildcard_bind" ? t("runtime.v2.inspector.wildcardBind") : entry.kind} value={entry.message} tone="warn" />
          ))}
        </InspectorSection>
      ) : null}
      <InspectorActions
        trailing={
          unreg ? (
            <ActionButton size="sm" variant="danger" busy={actions.busyKey === `kill:${unreg.identity.pid}`} onClick={() => actions.requestKill(unreg, slot.port)}>
              {t("runtime.v2.ports.killOwner")}
            </ActionButton>
          ) : undefined
        }
      >
        <ActionButton
          size="sm"
          variant="primary"
          onClick={() => void berthApi.openLocalURL(slot.port).catch((err) => actions.setLocalError(classifyError(err as Error)))}
        >
          {t("runtime.v2.ports.openLocalUrl")}
        </ActionButton>
      </InspectorActions>
      {actions.dialogs}
    </InspectorBody>
  );
}

function ContainerInspector({ targetId }: { targetId: string }) {
  const { t } = useI18n();
  const machineStore = useMachine();
  const feedbackStore = useFeedback();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ReturnType<typeof classifyError> | null>(null);
  const [logOpen, setLogOpen] = useState(true);
  const container = machineStore.docker?.containers.find((entry) => entry.id === targetId || entry.id.startsWith(targetId));
  const logTarget = useMemo<LogInspectorTarget | null>(() => {
    if (!container) return null;
    return { project_id: container.project || "docker", name: container.name, container_ref: container.id, since_start: true };
  }, [container]);

  if (!container || !logTarget) return <MissingEntity text={t("runtime.v2.inspector.missingContainer")} />;
  const control = (action: "start" | "stop" | "restart") => {
    setBusy(true);
    setError(null);
    void berthApi
      .controlDockerContainer(container.id, action)
      .then(() => machineStore.refreshMachine(true))
      .then(() => feedbackStore.showToast(action === "stop" ? t("runtime.docker.toastStopped", { name: container.name }) : action === "restart" ? t("runtime.docker.toastRestarted", { name: container.name }) : t("runtime.docker.toastStarted", { name: container.name })))
      .catch((err) => setError(classifyError(err as Error)))
      .finally(() => setBusy(false));
  };

  return (
    <InspectorBody>
      <FeedbackBanner error={error} onDismiss={() => setError(null)} />
      <InspectorSection title={t("runtime.v2.inspector.containerStatus")} meta={<StatusLeds leds={[{ tone: container.running ? "ok" : "off", label: container.running ? t("runtime.common.running") : t("runtime.common.stopped") }]} />}>
        <KeyValueRow label={t("runtime.v2.inspector.containerId")} value={container.id.slice(0, 12)} mono copyValue={container.id} />
        <KeyValueRow label={t("runtime.docker.colImage")} value={container.image_name} mono copyValue={container.image_name} />
        <KeyValueRow label={t("runtime.common.project")} value={container.project || t("runtime.v2.inspector.unattributed")} />
        <KeyValueRow label={t("runtime.v2.inspector.rawStatus")} value={container.status || t("runtime.common.unknown")} mono />
      </InspectorSection>
      <InspectorActions>
        <ActionButton size="sm" variant="primary" busy={busy} onClick={() => control("restart")}>
          {t("runtime.docker.menuRestart")}
        </ActionButton>
        <ActionButton size="sm" variant={container.running ? "danger" : "secondary"} busy={busy} onClick={() => control(container.running ? "stop" : "start")}>
          {container.running ? t("runtime.common.stop") : t("runtime.common.start")}
        </ActionButton>
        <ActionButton size="sm" variant="ghost" onClick={() => setLogOpen((value) => !value)}>
          {logOpen ? t("common.log.collapse") : t("runtime.docker.menuViewLogs")}
        </ActionButton>
      </InspectorActions>
      {logOpen ? (
        <InspectorSection title={t("ssh.detail.containerLog")}>
          <ServiceLogInspector services={[logTarget]} target={logTarget} visible detached onSelect={() => undefined} onClose={() => setLogOpen(false)} />
        </InspectorSection>
      ) : null}
    </InspectorBody>
  );
}

export function MachineRightPane({ mode, targetId }: { mode: "unreg" | "port" | "container"; targetId: string }) {
  if (mode === "unreg") return <UnregInspector targetId={targetId} />;
  if (mode === "port") return <PortInspector targetId={targetId} />;
  return <ContainerInspector targetId={targetId} />;
}
