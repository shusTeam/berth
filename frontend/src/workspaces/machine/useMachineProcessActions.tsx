import { useEffect, useState, type ReactNode } from "react";
import { berthApi, classifyError, type StructuredUIError } from "../../api/client";
import type { UnregisteredService } from "../../api/types";
import { useFeedback } from "../../state/feedback";
import { useMachine } from "../../state/machine";
import { useProjects } from "../../state/projects";
import { useSettingsStore } from "../../state/settings";
import { ConfirmDialog } from "../../ui/overlays";
import { isSameProcessIdentity } from "./processUtils";
import { useI18n } from "../../i18n";

export interface MachineProcessActions {
  busyKey: string | null;
  localError: StructuredUIError | null;
  setLocalError: (error: StructuredUIError | null) => void;
  copyText: (text: string, toastText: string) => void;
  adoptItemsToProject: (busyKey: string, projName: string, projDir: string, items: UnregisteredService[]) => Promise<void>;
  ignoreProcessLabel: (label: string) => Promise<void>;
  requestKill: (u: UnregisteredService, port?: number) => void;
  requestAdoptRestart: (u: UnregisteredService, projectName: string, projectDir: string) => void;
  dialogs: ReactNode;
}

/** 门禁与端口页共用的进程收编、忽略、停止与接管确认流；确认凭证仍由后端库层核验。 */
export function useMachineProcessActions(): MachineProcessActions {
  const { t } = useI18n();
  const projectsStore = useProjects();
  const machineStore = useMachine();
  const settingsStore = useSettingsStore();
  const feedbackStore = useFeedback();
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [localError, setLocalError] = useState<StructuredUIError | null>(null);
  const [killTarget, setKillTarget] = useState<{ u: UnregisteredService; port?: number } | null>(null);
  const [killError, setKillError] = useState<StructuredUIError | null>(null);
  const [adoptRestartTarget, setAdoptRestartTarget] = useState<{
    u: UnregisteredService;
    projectName: string;
    projectDir: string;
  } | null>(null);
  const [adoptRestartError, setAdoptRestartError] = useState<StructuredUIError | null>(null);

  const unregList = machineStore.runtime?.unregistered ?? [];

  useEffect(() => {
    if (!killTarget) return;
    const match = unregList.find((item) => item.identity.pid === killTarget.u.identity.pid);
    if (!match || !isSameProcessIdentity(match.identity, killTarget.u.identity)) {
      setKillTarget(null);
      setKillError(null);
      setLocalError({
        kind: "blocked",
        message: t("runtime.v2.actions.processIdentityChanged", { pid: killTarget.u.identity.pid }),
      });
    }
  }, [killTarget, unregList, t]);

  const copyText = (text: string, toastText: string) => {
    void navigator.clipboard
      .writeText(text)
      .then(() => feedbackStore.showToast(toastText))
      .catch(() => undefined);
  };

  const adoptItemsToProject = async (
    key: string,
    projName: string,
    projDir: string,
    items: UnregisteredService[],
  ) => {
    setBusyKey(key);
    setLocalError(null);
    try {
      for (const u of items) {
        await berthApi.adoptUnregistered(
          projName,
          projDir,
          u.short_label,
          u.cmdline || u.short_label,
          u.ports[0] ?? 0,
        );
      }
      await machineStore.refreshRuntime(true);
      await projectsStore.refreshFleet(true);
      feedbackStore.showToast(
        items.length > 1
          ? t("runtime.machine.toastAdoptedMulti", { count: items.length, project: projName })
          : t("runtime.machine.toastAdoptedOne", { label: items[0]?.short_label ?? t("runtime.common.process"), project: projName }),
      );
    } catch (err) {
      setLocalError(classifyError(err as Error));
    } finally {
      setBusyKey(null);
    }
  };

  const ignoreProcessLabel = async (label: string) => {
    setLocalError(null);
    try {
      const next = Array.from(new Set([...settingsStore.ignoredPatterns, label]));
      await berthApi.setIgnoredPatterns(next);
      await machineStore.refreshRuntime(true);
      await settingsStore.refreshSync(false);
      feedbackStore.showToast(t("runtime.common.toastIgnoredRule", { label }));
    } catch (err) {
      setLocalError(classifyError(err as Error));
    }
  };

  const stopProcess = async (u: UnregisteredService) => {
    setBusyKey(`kill:${u.identity.pid}`);
    setKillError(null);
    try {
      const snap = await berthApi.stopUnregistered(u.identity);
      setKillTarget(null);
      await machineStore.refreshRuntime(false, snap);
      feedbackStore.showToast(t("runtime.machine.toastStoppedProc", { label: u.short_label, pid: u.identity.pid }));
    } catch (err) {
      setKillError(classifyError(err as Error));
    } finally {
      setBusyKey(null);
    }
  };

  const confirmAdoptRestart = (target: NonNullable<typeof adoptRestartTarget>) => {
    const svcName =
      target.u.short_label.trim().replace(/[^a-zA-Z0-9_-]/g, "-").replace(/^-+|-+$/g, "") || "service";
    setBusyKey(`adoptrestart:${target.u.identity.pid}`);
    setAdoptRestartError(null);
    void berthApi
      .adoptAndRestartService(
        target.u.identity,
        target.projectName,
        target.projectDir,
        svcName,
        target.u.cmdline || target.u.identity.exe || target.u.short_label,
        target.u.ports[0] ?? 0,
        true,
      )
      .then((snap) => {
        setAdoptRestartTarget(null);
        return Promise.all([machineStore.refreshRuntime(false, snap), projectsStore.refreshFleet(true)]);
      })
      .then(() => feedbackStore.showToast(t("runtime.dialog.toastAdoptRestarted", { service: svcName, project: target.projectName })))
      .catch((err) => setAdoptRestartError(classifyError(err as Error)))
      .finally(() => setBusyKey(null));
  };

  const dialogs = (
    <>
      <ConfirmDialog
        open={Boolean(killTarget)}
        danger
        title={killTarget?.port ? t("runtime.dialog.releasePortTitle", { port: killTarget.port }) : t("runtime.dialog.killProcTitle")}
        items={killTarget ? [`${killTarget.u.short_label} (PID ${killTarget.u.identity.pid})`] : []}
        consequence={
          killTarget?.port
            ? t("runtime.dialog.killPortConsequence")
            : t("runtime.dialog.killProcConsequence")
        }
        confirmLabel={t("runtime.dialog.killProcTitle")}
        busy={Boolean(killTarget) && busyKey === `kill:${killTarget?.u.identity.pid}`}
        error={killError}
        onConfirm={() => {
          if (killTarget) void stopProcess(killTarget.u);
        }}
        onCancel={() => {
          setKillTarget(null);
          setKillError(null);
        }}
      />
      <ConfirmDialog
        open={Boolean(adoptRestartTarget)}
        title={t("runtime.dialog.adoptRestartTitle")}
        items={
          adoptRestartTarget
            ? [
                `${adoptRestartTarget.u.short_label} (PID ${adoptRestartTarget.u.identity.pid})`,
                t("runtime.dialog.adoptRestartProject", { name: adoptRestartTarget.projectName }),
                ...(adoptRestartTarget.u.ports.length > 0 ? [t("runtime.dialog.adoptRestartPort", { port: adoptRestartTarget.u.ports[0] })] : []),
              ]
            : []
        }
        consequence={t("runtime.dialog.adoptRestartConsequence")}
        confirmLabel={t("runtime.machine.stopAdoptBtn")}
        busy={Boolean(adoptRestartTarget) && busyKey === `adoptrestart:${adoptRestartTarget?.u.identity.pid}`}
        error={adoptRestartError}
        onCancel={() => {
          setAdoptRestartTarget(null);
          setAdoptRestartError(null);
        }}
        onConfirm={() => {
          if (adoptRestartTarget) confirmAdoptRestart(adoptRestartTarget);
        }}
      />
    </>
  );

  return {
    busyKey,
    localError,
    setLocalError,
    copyText,
    adoptItemsToProject,
    ignoreProcessLabel,
    requestKill: (u, port) => setKillTarget({ u, port }),
    requestAdoptRestart: (u, projectName, projectDir) => {
      setAdoptRestartError(null);
      setAdoptRestartTarget({ u, projectName, projectDir });
    },
    dialogs,
  };
}
