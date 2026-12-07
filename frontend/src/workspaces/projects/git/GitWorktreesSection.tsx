import { useCallback, useEffect, useMemo, useState } from "react";
import { berthApi, classifyError } from "../../../api/client";
import type { WorktreeInfo } from "../../../api/types";
import type { core_WorktreeLeasesView, core_WorktreeSpotlightStatus, safety_ProcessIdentity } from "../../../api/types.gen";
import { useI18n } from "../../../i18n";
import { useProjects } from "../../../state/projects";
import { PluginActionSlot } from "../../../features/plugins/PluginActionSlot";
import { ActionButton, Pressable } from "../../../ui/buttons";
import { DataTable, InlineCollapse, MetricStrip } from "../../../ui/data";
import { Checkbox, TextField } from "../../../ui/form";
import { ConfirmDialog, EmptyState, SkeletonPanel, Tooltip } from "../../../ui/overlays";
import { PathChip, StatusBadge, StatusLeds, TagPill } from "../../../ui/readouts";
import type { GitPanelController } from "./types";
import {
  chooseDefaultSpotlightListenAddr,
  groupLeasesByWorktree,
  isSpotlightOnWorktree,
  normalizeLoopbackListenAddr,
  normalizeWorktreePath,
  parseListenPort,
  parsePortFromUrl,
  resolveWorktreePreviewPort,
} from "./worktreeCarbonModel";
import { WorktreeReaperDialog } from "./WorktreeReaperDialog";
import { WorktreeStateForkDialog } from "./WorktreeStateForkDialog";

export function GitWorktreesSection({ ctl }: { ctl: GitPanelController }) {
  const { t } = useI18n();
  const projectsStore = useProjects();
  const [newWtBranch, setNewWtBranch] = useState("");
  const [newWtSlug, setNewWtSlug] = useState("");
  const [newWtCreateBranch, setNewWtCreateBranch] = useState(true);
  const [removeWtTarget, setRemoveWtTarget] = useState<WorktreeInfo | null>(null);
  const [removeWtDeleteBranch, setRemoveWtDeleteBranch] = useState(false);
  const [removeWtForce, setRemoveWtForce] = useState(false);
  const [cleanupOrphanTarget, setCleanupOrphanTarget] = useState<{
    wtPath: string;
    wtLabel: string;
    process: safety_ProcessIdentity;
  } | null>(null);

  const [leasesView, setLeasesView] = useState<core_WorktreeLeasesView | null>(null);
  const [spotlight, setSpotlight] = useState<core_WorktreeSpotlightStatus | null>(null);
  const [listenAddr, setListenAddr] = useState("127.0.0.1:3000");
  const [listenAddrDirty, setListenAddrDirty] = useState(false);
  const [overlapOpen, setOverlapOpen] = useState(false);
  const [reaperOpen, setReaperOpen] = useState(false);
  const [stateForkWt, setStateForkWt] = useState<WorktreeInfo | null>(null);

  const loadCarbon = useCallback(async () => {
    if (!ctl.worktreeKey) return;
    const [leasesRes, spotRes] = await Promise.allSettled([
      berthApi.getWorktreeLeases(ctl.worktreeKey),
      berthApi.getWorktreeSpotlight(ctl.worktreeKey),
    ]);
    if (leasesRes.status === "fulfilled") {
      setLeasesView(leasesRes.value);
    } else {
      ctl.setReadError(classifyError(leasesRes.reason as Error));
    }
    if (spotRes.status === "fulfilled") {
      setSpotlight(spotRes.value);
      if (spotRes.value.listen_addr) setListenAddr(spotRes.value.listen_addr);
    } else if (leasesRes.status === "fulfilled") {
      ctl.setReadError(classifyError(spotRes.reason as Error));
    }
  }, [ctl.worktreeKey, ctl.setReadError]);

  useEffect(() => {
    setListenAddrDirty(false);
  }, [ctl.worktreeKey]);

  useEffect(() => {
    void loadCarbon();
  }, [loadCarbon, ctl.worktrees.length]);

  const leaseMap = useMemo(() => groupLeasesByWorktree(leasesView?.leases), [leasesView?.leases]);
  const overlaps = useMemo(() => leasesView?.overlaps ?? [], [leasesView?.overlaps]);
  const allLeases = useMemo(() => leasesView?.leases ?? [], [leasesView?.leases]);
  const activeAgentCount = allLeases.filter((l) => !l.orphan).length;
  const orphanAgentCount = allLeases.filter((l) => l.orphan).length;

  const previewBasePort = useMemo(() => {
    const targetPath = normalizeWorktreePath(ctl.path);
    const matched = (projectsStore.fleet?.projects ?? []).find(
      (p) => (ctl.projectId && p.id === ctl.projectId) || (targetPath && normalizeWorktreePath(p.local_path) === targetPath),
    );
    return parsePortFromUrl(matched?.preview_url) ?? 3000;
  }, [projectsStore.fleet?.projects, ctl.projectId, ctl.path]);

  const recommendedListenAddr = useMemo(
    () => chooseDefaultSpotlightListenAddr(ctl.worktrees, previewBasePort),
    [ctl.worktrees, previewBasePort],
  );

  useEffect(() => {
    if (!spotlight?.running && !listenAddrDirty) {
      setListenAddr(recommendedListenAddr);
    }
  }, [spotlight?.running, listenAddrDirty, recommendedListenAddr]);

  const activeListenPort = useMemo(
    () => parseListenPort(spotlight?.running && spotlight.listen_addr ? spotlight.listen_addr : listenAddr),
    [spotlight?.running, spotlight?.listen_addr, listenAddr],
  );

  const preferredSpotlightTree = useMemo(
    () => ctl.worktrees.find((w) => !w.is_main) ?? ctl.worktrees[0],
    [ctl.worktrees],
  );
  const preferredSpotlightPort = preferredSpotlightTree ? resolveWorktreePreviewPort(preferredSpotlightTree, previewBasePort) : null;
  const preferredSpotlightCollides = Boolean(
    !spotlight?.running &&
    preferredSpotlightPort !== null &&
    activeListenPort !== null &&
    preferredSpotlightPort === activeListenPort,
  );

  const switchSpotlight = (wt: WorktreeInfo) => {
    const port = resolveWorktreePreviewPort(wt, previewBasePort);
    if (activeListenPort !== null && port === activeListenPort) return;
    const target = {
      slug: wt.slug || (wt.is_main ? "main" : wt.branch || "HEAD"),
      branch: wt.branch || "HEAD",
      target_url: `http://127.0.0.1:${port}`,
      port,
    };
    if (spotlight?.running) {
      void ctl.run("spotlight", async () => {
        const next = await berthApi.switchWorktreeSpotlight(ctl.worktreeKey, target);
        setSpotlight(next);
        return t("projects.v2.carbon.spotlightSwitchedToast", { slug: target.slug });
      });
    } else {
      const addr = normalizeLoopbackListenAddr(listenAddr);
      void ctl.run("spotlight", async () => {
        const next = await berthApi.startWorktreeSpotlight(ctl.worktreeKey, addr, target);
        setSpotlight(next);
        return t("projects.v2.carbon.spotlightStartedToast", { addr: next.listen_addr || addr });
      });
    }
  };

  const toggleSpotlightServer = () => {
    if (spotlight?.running) {
      void ctl.run("spotlight", async () => {
        await berthApi.stopWorktreeSpotlight(ctl.worktreeKey);
        setSpotlight({ running: false, listen_addr: listenAddr });
        return t("projects.v2.carbon.spotlightStoppedToast");
      });
      return;
    }
    if (preferredSpotlightTree) switchSpotlight(preferredSpotlightTree);
  };

  const managedCount = ctl.worktrees.filter((w) => w.managed).length;

  return (
    <div className="pj-git-section-scroll">
      <MetricStrip
        items={[
          {
            key: "wt-count",
            label: t("projects.v2.carbon.metricWorktrees"),
            value: String(managedCount),
            sub: `${ctl.worktrees.length} / ${ctl.projectName || "repo"}`,
            tone: managedCount > 0 ? "ok" : "neutral",
          },
          {
            key: "wt-leases",
            label: t("projects.v2.carbon.metricAgents"),
            value: String(activeAgentCount),
            sub: t("projects.v2.carbon.metricActiveSub", { orphans: orphanAgentCount }),
            tone: orphanAgentCount > 0 ? "warn" : activeAgentCount > 0 ? "ok" : "neutral",
          },
          {
            key: "wt-overlaps",
            label: t("projects.v2.carbon.metricOverlaps"),
            value: String(overlaps.length),
            sub: overlaps.length > 0 ? t("projects.v2.carbon.overlapsClickSub") : t("projects.v2.carbon.overlapsCleanSub"),
            tone: overlaps.length > 0 ? "warn" : "ok",
            onClick: overlaps.length > 0 ? () => setOverlapOpen((open) => !open) : undefined,
          },
          {
            key: "wt-spotlight",
            label: t("projects.v2.carbon.metricSpotlight"),
            value: spotlight?.running ? (spotlight.target?.slug || ":3000") : t("projects.v2.carbon.spotlightInactive"),
            sub: spotlight?.running && spotlight.target
              ? t("projects.v2.carbon.spotlightTargetSub", { port: spotlight.target.port })
              : listenAddr,
            tone: spotlight?.running ? "ok" : "neutral",
          },
        ]}
      />

      <InlineCollapse open={overlapOpen && overlaps.length > 0} variant="sunken">
        <div className="pj-carbon-overlap-box">
          <div className="pj-carbon-overlap-head">
            <strong>{t("projects.v2.carbon.overlapRadarTitle", { count: overlaps.length })}</strong>
            <TagPill tone="warn" label={t("projects.v2.carbon.overlapFilesCount", { count: overlaps.length })} />
          </div>
          {overlaps.map((item) => (
            <div key={item.path} className="pj-carbon-overlap-row">
              <PathChip path={item.path} maxChars={49} />
              <div className="pj-carbon-overlap-trees">
                {(item.worktrees ?? []).map((slug) => (
                  <TagPill key={slug} tone="warn" label={slug} />
                ))}
              </div>
            </div>
          ))}
        </div>
      </InlineCollapse>

      <section className="pj-git-subsection">
        <div className="pj-git-subsection-head">
          <h3>{t("projects.git.newManagedWtPanel")}</h3>
          <div className="pj-carbon-toolbar">
            <TextField
              className="pj-carbon-listen"
              mono
              aria-label={t("projects.v2.carbon.spotlightListenAria")}
              placeholder={t("projects.v2.carbon.spotlightListenPlaceholder")}
              disabled={Boolean(spotlight?.running) || Boolean(ctl.pending("spotlight"))}
              value={listenAddr}
              onChange={(e) => {
                setListenAddrDirty(true);
                setListenAddr(e.target.value);
              }}
            />
            <ActionButton
              size="sm"
              variant={spotlight?.running ? "secondary" : "ghost"}
              icon={spotlight?.running ? "stop" : "play"}
              busy={ctl.pending("spotlight")}
              disabled={
                ctl.worktrees.length === 0 ||
                preferredSpotlightCollides ||
                (ctl.busy && !ctl.pending("spotlight"))
              }
              disabledReason={
                preferredSpotlightCollides && preferredSpotlightPort !== null
                  ? t("projects.v2.carbon.spotlightPortCollisionReason", { port: preferredSpotlightPort })
                  : undefined
              }
              onClick={toggleSpotlightServer}
            >
              {spotlight?.running ? t("projects.v2.carbon.spotlightStopBtn") : t("projects.v2.carbon.spotlightStartBtn")}
            </ActionButton>
            <ActionButton size="sm" variant="ghost" icon="trash" onClick={() => setReaperOpen(true)}>
              {t("projects.v2.carbon.reaperBtn")}
            </ActionButton>
            <ActionButton
              size="sm"
              variant="ghost"
              busy={ctl.pending("pruneWt")}
              onClick={() =>
                void ctl.run("pruneWt", async () => {
                  await berthApi.pruneProjectWorktrees(ctl.worktreeKey);
                  await ctl.loadWorktrees();
                  await loadCarbon();
                  return t("projects.git.toastPrunedWt");
                })
              }
            >
              {t("projects.git.pruneWtBtn")}
            </ActionButton>
            <ActionButton size="sm" variant="ghost" icon="refresh" onClick={() => void Promise.all([ctl.loadWorktrees(), loadCarbon()])}>
              {t("projects.common.refresh")}
            </ActionButton>
          </div>
        </div>
        <div className="pj-form-inline">
          <TextField aria-label={t("projects.git.wtBranchAria")} placeholder={t("projects.git.wtBranchPlaceholder")} value={newWtBranch} onChange={(event) => setNewWtBranch(event.target.value)} />
          <TextField aria-label={t("projects.git.wtSlugPlaceholder")} placeholder={t("projects.git.wtSlugPlaceholder")} value={newWtSlug} onChange={(event) => setNewWtSlug(event.target.value)} />
          <Checkbox label={t("projects.git.wtCreateBranchLabel")} checked={newWtCreateBranch} onChange={setNewWtCreateBranch} />
          <ActionButton
            size="sm"
            variant="primary"
            busy={ctl.pending("createWt")}
            disabled={!newWtBranch.trim() || (ctl.busy && !ctl.pending("createWt"))}
            disabledReason={
              ctl.busy && !ctl.pending("createWt")
                ? t("projects.git.busyReason")
                : !newWtBranch.trim()
                  ? t("projects.git.wtNeedBranchReason")
                  : undefined
            }
            onClick={() =>
              void ctl.run("createWt", async () => {
                const wt = await berthApi.createProjectWorktree(ctl.worktreeKey, {
                  branch: newWtBranch.trim(),
                  slug: newWtSlug.trim(),
                  create_branch: newWtCreateBranch,
                });
                setNewWtBranch("");
                setNewWtSlug("");
                await ctl.onChanged();
                await loadCarbon();
                return t("projects.git.toastCreatedWt", { slug: wt.slug, slot: wt.slot });
              })
            }
          >
            {t("projects.git.createWtBtn")}
          </ActionButton>
        </div>
      </section>

      {ctl.outcome("createWt")}
      {ctl.outcome("removeWt")}
      {ctl.outcome("pruneWt")}
      {ctl.outcome("spotlight")}
      {ctl.outcome("cleanupOrphan")}

      <section className="pj-git-subsection">
        <div className="pj-git-subsection-head">
          <h3>{t("projects.git.allWorktreesTitle", { count: ctl.worktrees.length })}</h3>
        </div>
        {ctl.wtLoading && ctl.worktrees.length === 0 ? (
          <SkeletonPanel variant="table" rows={2} />
        ) : (
          <DataTable<WorktreeInfo>
            ariaLabel={t("projects.v2.gitWorktreesAria")}
            rows={ctl.worktrees}
            getRowId={(wt) => wt.path}
            compact
            empty={<EmptyState summary={t("projects.git.emptyWorktrees")} />}
            columns={[
              {
                key: "name",
                header: t("projects.actions.worktreeFallback"),
                width: "minmax(135px, 1.1fr)",
                render: (wt) => (
                  <Tooltip label={t("projects.git.wtTooltip", { label: wt.is_main ? t("projects.git.mainWorkspace") : wt.slug, branch: wt.branch || "HEAD", path: wt.path })}>
                    <span className="pj-cell-main">
                      <strong>{wt.is_main ? t("projects.git.mainWorkspace") : wt.slug}</strong>
                      <span className="pj-note">{wt.branch || "HEAD"}</span>
                    </span>
                  </Tooltip>
                ),
              },
              {
                key: "spotlight",
                header: t("projects.v2.carbon.colSpotlight"),
                width: "var(--col-status)",
                render: (wt) => {
                  const active = isSpotlightOnWorktree(spotlight, wt);
                  const port = resolveWorktreePreviewPort(wt, previewBasePort);
                  const collides = activeListenPort !== null && port === activeListenPort;
                  const toggleEl = (
                    <Pressable
                      className="pj-patch-toggle"
                      data-active={active ? "true" : undefined}
                      disabled={collides || Boolean(ctl.pending("spotlight"))}
                      onClick={() => switchSpotlight(wt)}
                    >
                      <StatusLeds size="sm" leds={[{ tone: active ? "ok" : "off", label: wt.slug || wt.branch }]} />
                      <span className="tabular-nums">{t("projects.v2.carbon.spotlightSwitchLabel", { port })}</span>
                    </Pressable>
                  );
                  return collides ? (
                    <Tooltip label={t("projects.v2.carbon.spotlightPortCollisionReason", { port })} className="ui-btn-disabled-tip-wrap">
                      {toggleEl}
                    </Tooltip>
                  ) : toggleEl;
                },
              },
              {
                key: "state",
                header: t("projects.common.status"),
                width: "var(--col-status)",
                render: (wt) => (
                  <StatusBadge
                    tone={wt.is_main ? "info" : wt.managed ? (wt.dirty_count > 0 || wt.unpushed_count > 0 ? "warn" : "ok") : "warn"}
                    label={wt.is_main ? t("projects.git.wtMainRepo") : wt.managed ? t("projects.v2.wtManagedShort", { slot: wt.slot }) : t("projects.git.wtUnmanaged")}
                    tooltip={wt.dirty_count > 0 || wt.unpushed_count > 0 ? t("projects.v2.wtChangesTip", { dirty: wt.dirty_count, unpushed: wt.unpushed_count }) : t("projects.v2.wtCleanTip")}
                  />
                ),
              },
              {
                key: "lease",
                header: t("projects.v2.carbon.colLease"),
                width: "minmax(105px, 0.9fr)",
                render: (wt) => {
                  const bucket = leaseMap.get(normalizeWorktreePath(wt.path));
                  if (!bucket || (bucket.active.length === 0 && bucket.orphans.length === 0)) {
                    return <span className="pj-note">{t("projects.v2.carbon.leaseIdle")}</span>;
                  }
                  return (
                    <div className="pj-carbon-lease-cell">
                      {bucket.active.map((l) => (
                        <TagPill key={l.process.pid} tone="ok" label={`${l.preset_id || "agent"} #${l.process.pid}`} />
                      ))}
                      {bucket.orphans.map((orphan) => (
                        <span key={orphan.process.pid} className="pj-cell-inline">
                          <TagPill
                            tone="warn"
                            label={t("projects.v2.carbon.leaseOrphanBadge", { pid: orphan.process.pid })}
                          />
                          <ActionButton
                            size="sm"
                            variant="ghost"
                            busy={ctl.pending("cleanupOrphan")}
                            onClick={() =>
                              setCleanupOrphanTarget({
                                wtPath: wt.path,
                                wtLabel: wt.is_main ? t("projects.git.mainWorkspace") : wt.slug,
                                process: orphan.process,
                              })
                            }
                          >
                            {t("projects.v2.carbon.leaseCleanupBtn")}
                          </ActionButton>
                        </span>
                      ))}
                    </div>
                  );
                },
              },
              {
                key: "changes",
                header: t("projects.v2.colChanges"),
                width: "var(--table-num-w)",
                align: "right",
                mono: true,
                sortValue: (wt) => wt.dirty_count + wt.unpushed_count,
                render: (wt) => (wt.dirty_count > 0 || wt.unpushed_count > 0 ? `${wt.dirty_count}/${wt.unpushed_count}` : "—"),
              },
              {
                key: "path",
                header: t("projects.v2.colPath"),
                width: "minmax(125px, 1fr)",
                render: (wt) => <PathChip path={wt.path} maxChars={37} />,
              },
              {
                key: "actions",
                header: t("projects.common.actions"),
                width: "var(--col-actions)",
                align: "right",
                render: () => null,
              },
            ]}
            rowActions={(wt) => (
              <>
                <PluginActionSlot
                  menu="worktree"
                  args={{ path: wt.path, branch: wt.branch ?? "", slug: wt.slug ?? "", project_id: ctl.projectId ?? "" }}
                  onError={ctl.setReadError}
                />
                <ActionButton
                  size="sm"
                  variant="ghost"
                  icon="layers"
                  disabled={wt.is_main || !wt.managed}
                  disabledReason={wt.is_main || !wt.managed ? t("projects.v2.carbon.stateForkManagedOnlyReason") : undefined}
                  onClick={() => setStateForkWt(wt)}
                >
                  {t("projects.v2.carbon.stateForkBtn")}
                </ActionButton>
                <ActionButton
                  size="sm"
                  variant="ghost"
                  title={t("projects.git.openInExplorerTip", { path: wt.path })}
                  onClick={() => void berthApi.openDirectory(wt.path).catch((e) => ctl.setReadError(classifyError(e as Error)))}
                >
                  {t("projects.actions.colDirectory")}
                </ActionButton>
                {wt.is_main ? (
                  <ActionButton size="sm" variant="ghost" disabled disabledReason={t("projects.git.wtMainCannotDelete")}>
                    {t("projects.common.delete")}
                  </ActionButton>
                ) : (
                  <ActionButton
                    size="sm"
                    variant="danger"
                    disabled={ctl.busy && !ctl.pending("removeWt")}
                    disabledReason={ctl.busy && !ctl.pending("removeWt") ? t("projects.git.busyReason") : undefined}
                    title={wt.dirty_count > 0 || wt.unpushed_count > 0 ? t("projects.git.wtProtectedTip") : t("projects.git.wtSafeRemoveTip", { slug: wt.slug })}
                    onClick={() => {
                      setRemoveWtTarget(wt);
                      setRemoveWtDeleteBranch(false);
                      setRemoveWtForce(false);
                    }}
                  >
                    {t("projects.common.delete")}
                  </ActionButton>
                )}
              </>
            )}
          />
        )}
      </section>

      <ConfirmDialog
        open={Boolean(removeWtTarget)}
        danger
        title={t("projects.git.removeWtDialogTitle")}
        items={removeWtTarget ? [`${removeWtTarget.slug} (${removeWtTarget.branch})`, removeWtTarget.path] : []}
        consequence={t("projects.git.removeWtDialogConsequence")}
        confirmLabel={t("projects.git.removeWtDialogConfirm")}
        onCancel={() => setRemoveWtTarget(null)}
        onConfirm={() => {
          if (!removeWtTarget) return;
          const target = removeWtTarget;
          setRemoveWtTarget(null);
          void ctl.run("removeWt", async () => {
            await berthApi.removeProjectWorktree(ctl.worktreeKey, target.path, removeWtDeleteBranch, removeWtForce);
            await ctl.loadWorktrees();
            await ctl.onChanged();
            await loadCarbon();
            return t("projects.git.toastRemovedWt", { slug: target.slug });
          });
        }}
      >
        <div className="pj-stack">
          <Checkbox label={t("projects.git.removeWtDeleteBranch")} checked={removeWtDeleteBranch} onChange={setRemoveWtDeleteBranch} />
          <Checkbox label={t("projects.git.removeWtForce")} checked={removeWtForce} onChange={setRemoveWtForce} />
        </div>
      </ConfirmDialog>

      <WorktreeReaperDialog
        open={reaperOpen}
        targetKey={ctl.worktreeKey}
        onClose={() => setReaperOpen(false)}
        onReaped={async () => {
          await ctl.loadWorktrees();
          await ctl.onChanged();
          await loadCarbon();
        }}
      />

      <WorktreeStateForkDialog
        open={Boolean(stateForkWt)}
        worktree={stateForkWt}
        onClose={() => setStateForkWt(null)}
        onChanged={async () => {
          await ctl.loadWorktrees();
          await loadCarbon();
        }}
      />

      <ConfirmDialog
        open={Boolean(cleanupOrphanTarget)}
        danger
        title={t("projects.v2.carbon.orphanConfirmTitle")}
        items={
          cleanupOrphanTarget
            ? [
                `${cleanupOrphanTarget.wtLabel} · PID ${cleanupOrphanTarget.process.pid}`,
                cleanupOrphanTarget.process.exe,
                cleanupOrphanTarget.wtPath,
              ]
            : []
        }
        consequence={t("projects.v2.carbon.orphanConfirmConsequence")}
        confirmLabel={t("projects.v2.carbon.leaseCleanupBtn")}
        onCancel={() => setCleanupOrphanTarget(null)}
        onConfirm={() => {
          if (!cleanupOrphanTarget) return;
          const target = cleanupOrphanTarget;
          setCleanupOrphanTarget(null);
          void ctl.run("cleanupOrphan", async () => {
            await berthApi.cleanupOrphanWorktreeLease(ctl.worktreeKey, target.wtPath, target.process, { confirmed: true });
            await loadCarbon();
            return t("projects.v2.carbon.leaseCleanedToast", { pid: target.process.pid });
          });
        }}
      />
    </div>
  );
}
