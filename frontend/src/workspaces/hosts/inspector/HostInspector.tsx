import { useEffect, useMemo, useState } from "react";
import { berthApi, classifyError, type StructuredUIError } from "../../../api/client";
import type { SSHTestResult } from "../../../api/types";
import { useFeedback } from "../../../state/feedback";
import { useHosts } from "../../../state/hosts";
import { useNav } from "../../../state/nav";
import { useI18n } from "../../../i18n";
import { ActionButton, IconButton } from "../../../ui/buttons";
import { Toolbar, ToolbarSpacer } from "../../../ui/data";
import { OverflowSegmentedPicker } from "../../../ui/form";
import { InspectorActions, InspectorBody } from "../../../ui/inspector";
import { ConfirmDialog, EmptyState, FeedbackBanner, SkeletonRows } from "../../../ui/overlays";
import { SSHHostKeyPanel, isHostKeyFailure } from "../shared/SSHHostKeyPanel";
import { buildSSHCommand, type HostInnerTab } from "../shared/hostUtils";
import { HostEditPanel } from "./HostEditPanel";
import { HostCronTab } from "./tabs/HostCronTab";
import { HostDockerTab } from "./tabs/HostDockerTab";
import { HostFirewallTab } from "./tabs/HostFirewallTab";
import { HostOverviewTab } from "./tabs/HostOverviewTab";
import { HostProcessesTab } from "./tabs/HostProcessesTab";
import { HostRecipesTab } from "./tabs/HostRecipesTab";
import { HostServicesTab } from "./tabs/HostServicesTab";
import { HostSitesTab } from "./tabs/HostSitesTab";

export function HostInspector({
  hostId,
  initialSubTab,
  onTabChange,
  standalone = false,
}: {
  hostId: string;
  initialSubTab?: string;
  onTabChange?: (tab: HostInnerTab) => void;
  standalone?: boolean;
}) {
  const { t } = useI18n();
  const hostsStore = useHosts();
  const navStore = useNav();
  const feedbackStore = useFeedback();

  const hostTabs = useMemo<{ value: HostInnerTab; label: string }[]>(() => [
    { value: "overview", label: t("ssh.detail.tabOverview") },
    { value: "docker", label: t("ssh.detail.tabDocker") },
    { value: "sites", label: t("ssh.detail.tabSites") },
    { value: "services", label: t("ssh.detail.tabServices") },
    { value: "processes", label: t("ssh.detail.tabProcesses") },
    { value: "firewall", label: t("ssh.detail.tabFirewall") },
    { value: "cron", label: t("ssh.detail.tabCron") },
    { value: "recipes", label: t("ssh.detail.tabRecipes") },
  ], [t]);

  const { sshHosts: storeSSHHosts, sshProbes, refreshSSH, updateSSHProbe } = hostsStore;
  const h = (storeSSHHosts ?? []).find((item) => item.id === hostId) ?? null;
  const probe = h ? sshProbes[h.id] : undefined;

  const [curTab, setCurTab] = useState<HostInnerTab>(() =>
    initialSubTab && initialSubTab !== "edit" && hostTabs.some((x) => x.value === initialSubTab)
      ? (initialSubTab as HostInnerTab)
      : "overview",
  );
  const [editing, setEditing] = useState(() => initialSubTab === "edit");
  const [testResult, setTestResult] = useState<SSHTestResult | undefined>(undefined);
  const [deleteConfirmOpen, setDeleteConfirmOpen] = useState(false);
  const [deleteError, setDeleteError] = useState<StructuredUIError | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [localError, setLocalError] = useState<StructuredUIError | null>(null);
  const [historyNonce, setHistoryNonce] = useState(0);

  useEffect(() => {
    if (storeSSHHosts === null) void refreshSSH();
  }, [storeSSHHosts, refreshSSH]);

  useEffect(() => {
    if (!h || probe) return;
    void berthApi
      .probeSSHHost(h.id)
      .then((snap) => {
        if (snap?.host_id) {
          updateSSHProbe(snap);
          setHistoryNonce((n) => n + 1);
        }
      })
      .catch(() => undefined);
  }, [h, probe, updateSSHProbe]);

  useEffect(() => {
    setTestResult(undefined);
    setLocalError(null);
    setDeleteConfirmOpen(false);
    setDeleteError(null);
    setEditing(initialSubTab === "edit");
    if (initialSubTab && initialSubTab !== "edit" && hostTabs.some((x) => x.value === initialSubTab)) {
      setCurTab(initialSubTab as HostInnerTab);
    } else if (initialSubTab === "edit") {
      setCurTab("overview");
    }
  }, [hostId, initialSubTab, hostTabs]);

  if (!h) {
    const emptyContent = (
      <div className="workspace-stack">
        <FeedbackBanner error={localError} onDismiss={() => setLocalError(null)} />
        {storeSSHHosts === null ? <SkeletonRows rows={4} /> : <EmptyState summary={standalone ? t("ssh.detail.notFound", { id: hostId }) : t("ssh.v2.inspector.notFound")} />}
      </div>
    );
    return standalone ? emptyContent : <InspectorBody>{emptyContent}</InspectorBody>;
  }

  const resolvedTab: HostInnerTab = hostTabs.some((tabItem) => tabItem.value === curTab) ? curTab : "overview";
  const isHostProbing = busyKey === `probe:${h.id}` || busyKey === `test:${h.id}`;
  const hostKeyResult: (SSHTestResult & { host_key: NonNullable<SSHTestResult["host_key"]> }) | null =
    isHostKeyFailure(testResult)
      ? testResult
      : probe && !probe.reachable && probe.failure?.startsWith("host_key_") && probe.host_key
        ? { host_id: h.id, reachable: false, latency_ms: probe.latency_ms, failure: probe.failure, detail: probe.alert, host_key: probe.host_key }
        : null;

  const switchTab = (tab: HostInnerTab) => {
    setCurTab(tab);
    onTabChange?.(tab);
  };

  const openSession = () => {
    if (standalone) {
      void berthApi.openSSHWorkbenchWindow(h.id, "sftp").catch((e) => setLocalError(classifyError(e as Error)));
    } else {
      navStore.openHostWorkbench(h.id, "sftp");
    }
  };

  const probeOne = async () => {
    setBusyKey(`probe:${h.id}`);
    setLocalError(null);
    try {
      const snap = await berthApi.probeSSHHost(h.id);
      if (snap?.host_id) {
        updateSSHProbe(snap);
        setHistoryNonce((n) => n + 1);
      }
      await refreshSSH();
    } catch (err) {
      setLocalError(classifyError(err as Error));
    } finally {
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
        feedbackStore.showToast(t("ssh.create.testOkToast", { name: h.name, ms: res.latency_ms, banner: res.banner ? ` · ${res.banner}` : "" }));
      } else if (!isHostKeyFailure(res)) {
        if (res.failure === "auth") {
          setLocalError({ kind: "blocked", message: t("ssh.detail.errAuth", { name: h.name, detail: res.detail ? `（${res.detail}）` : "" }) });
        } else if (res.failure === "config") {
          setLocalError({ kind: "business", message: t("ssh.detail.errConfig", { name: h.name, detail: res.detail || t("ssh.detail.errConfigFallback") }) });
        } else {
          setLocalError({ kind: "network", message: t("ssh.detail.errNetwork", { name: h.name, detail: res.detail || t("ssh.detail.errNetworkFallback") }) });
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
      feedbackStore.showToast(t("ssh.detail.trustedKeyToast", { name: h.name }));
      await testOne();
      await probeOne();
    } catch (err) {
      setLocalError(classifyError(err as Error));
    } finally {
      setBusyKey(null);
    }
  };

  const actionHeader = standalone ? (
    <Toolbar ariaLabel={t("ssh.v2.detail.hostOpsAria", { name: h.name })}>
      <ActionButton size="sm" variant="primary" icon="terminal" onClick={openSession}>
        {t("ssh.v2.inspector.openSessionBtn")}
      </ActionButton>
      <ActionButton size="sm" variant="ghost" busy={busyKey === `test:${h.id}`} onClick={() => void testOne()}>
        {t("ssh.detail.testBtn")}
      </ActionButton>
      <ActionButton size="sm" variant="ghost" busy={busyKey === `probe:${h.id}`} onClick={() => void probeOne()}>
        {t("ssh.common.probe")}
      </ActionButton>
      <ActionButton size="sm" variant={editing ? "secondary" : "ghost"} onClick={() => setEditing((v) => !v)}>
        {editing ? t("ssh.detail.collapseEdit") : t("ssh.common.edit")}
      </ActionButton>
      <ToolbarSpacer />
      <span data-toolbar-overflow="secondary" data-toolbar-label={t("ssh.detail.menuSystemTerminal")}>
        <ActionButton size="sm" variant="ghost" title={t("ssh.v2.detail.sysTermTitle")} onClick={() => void berthApi.openSSHHostSystemTerminal(h.id).catch((e) => setLocalError(classifyError(e as Error)))}>
          {t("ssh.common.systemTerminal")}
        </ActionButton>
      </span>
      <span data-toolbar-overflow="secondary" data-toolbar-label={t("ssh.detail.menuBackupMigrate")}>
        <ActionButton size="sm" variant="ghost" title={t("ssh.detail.menuBackupMigrate")} onClick={() => void berthApi.openSSHBackupWindow(h.id).catch((e) => setLocalError(classifyError(e as Error)))}>
          {t("ssh.v2.detail.backupMigrateShort")}
        </ActionButton>
      </span>
      <span data-toolbar-overflow="secondary" data-toolbar-label={t("ssh.detail.copySshCmd")}>
        <ActionButton
          size="sm"
          variant="ghost"
          icon="copy"
          title={t("ssh.v2.detail.copyCmdTitle", { cmd: buildSSHCommand(h) })}
          onClick={() => {
            const cmd = buildSSHCommand(h);
            void navigator.clipboard.writeText(cmd).then(() => feedbackStore.showToast(t("ssh.detail.copiedToast", { cmd }))).catch(() => undefined);
          }}
        >
          {t("ssh.vault.copyCmdBtn")}
        </ActionButton>
      </span>
      <span data-toolbar-overflow="secondary" data-toolbar-label={t("ssh.detail.deleteHostLabel")}>
        <ActionButton size="sm" variant="ghost" icon="trash" title={t("ssh.v2.detail.deleteHostTitle", { name: h.name })} onClick={() => setDeleteConfirmOpen(true)}>
          {t("ssh.common.delete")}
        </ActionButton>
      </span>
    </Toolbar>
  ) : (
    <InspectorActions>
      <ActionButton variant="primary" icon="terminal" onClick={openSession}>
        {t("ssh.v2.inspector.openSessionBtn")}
      </ActionButton>
      <ActionButton variant="ghost" icon="activity" busy={busyKey === `test:${h.id}`} onClick={() => void testOne()}>
        {t("ssh.v2.testConnBtn")}
      </ActionButton>
      <IconButton icon="refresh" label={t("ssh.detail.reprobeBtn")} spinning={busyKey === `probe:${h.id}`} onClick={() => void probeOne()} />
      <IconButton icon="code" label={t("ssh.v2.editHostAria", { name: h.name })} pressed={editing} onClick={() => setEditing((v) => !v)} />
    </InspectorActions>
  );

  const innerContent = (
    <>
      <FeedbackBanner error={localError} onDismiss={() => setLocalError(null)} />
      {actionHeader}
      {hostKeyResult ? <SSHHostKeyPanel hostName={h.name} result={hostKeyResult} busy={busyKey === `trust:${h.id}`} onTrust={() => void trustHostKey(hostKeyResult)} /> : null}
      <HostEditPanel host={h} open={editing} onClose={() => setEditing(false)} onAfterSaveTest={testOne} />

      <div className={standalone ? "hs-inspector-tabs-bar hs-inspector-tabs-flat" : "hs-inspector-tabs-bar"}>
        <OverflowSegmentedPicker
          size="sm"
          ariaLabel={t("ssh.detail.opsTabsAria", { name: h.name })}
          value={resolvedTab}
          onChange={switchTab}
          options={hostTabs}
        />
      </div>

      <div key={resolvedTab} className="workspace-stack pane-stage-enter">
        {resolvedTab === "overview" ? (
          <HostOverviewTab
            host={h}
            probe={probe}
            testResult={testResult}
            probing={isHostProbing}
            standalone={standalone}
            historyNonce={historyNonce}
            onProbe={probeOne}
            onEdit={() => setEditing(true)}
            onSwitchTab={switchTab}
          />
        ) : null}
        {resolvedTab === "docker" ? <HostDockerTab host={h} /> : null}
        {resolvedTab === "sites" ? <HostSitesTab host={h} /> : null}
        {resolvedTab === "services" ? <HostServicesTab host={h} /> : null}
        {resolvedTab === "processes" ? <HostProcessesTab host={h} /> : null}
        {resolvedTab === "firewall" ? <HostFirewallTab host={h} /> : null}
        {resolvedTab === "cron" ? <HostCronTab host={h} /> : null}
        {resolvedTab === "recipes" ? <HostRecipesTab host={h} probe={probe} /> : null}
      </div>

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
              feedbackStore.showToast(t("ssh.detail.deletedHostToast", { name: h.name }));
              return refreshSSH();
            })
            .catch((e) => setDeleteError(classifyError(e as Error)))
            .finally(() => setBusyKey(null));
        }}
        onCancel={() => {
          setDeleteConfirmOpen(false);
          setDeleteError(null);
        }}
      />
    </>
  );

  return standalone ? <div className="workspace-stack">{innerContent}</div> : <InspectorBody>{innerContent}</InspectorBody>;
}
