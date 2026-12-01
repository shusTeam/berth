import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { actionApi, berthApi, classifyError, type StructuredUIError } from "../api/client";
import type {
  SSHBackupPolicy,
  SSHBackupSnapshot,
  SSHHostView,
  SSHMigrationCandidate,
  SSHMigrationSpec,
} from "../api/types";
import { useBerthStore } from "../state/BerthStore";
import { Checkbox, InlineCollapse, Select, SettingRow, TextField } from "../ui/controls";
import {
  ActionButton,
  ConfirmDialog,
  EmptyState,
  FeedbackBanner,
  IconButton,
  SegmentedPicker,
  SkeletonRows,
  StatusBadge,
  SurfacePanel,
} from "../ui/primitives";
import { formatRemoteBytes } from "./sshFormatting";

const BACKUP_CHANGED_EVENT = "berth:ssh-backup-changed";

function notifyBackupChanged() {
  window.dispatchEvent(new CustomEvent(BACKUP_CHANGED_EVENT));
}

export function SSHBackupRightPane({
  hosts: hostsProp,
  mode,
  policyId,
  onSelectPolicy,
}: {
  hosts?: SSHHostView[];
  mode: "create" | "snaps" | "migrate";
  policyId?: string;
  onSelectPolicy?: (id: string) => void;
}) {
  const store = useBerthStore();
  const hosts = hostsProp ?? store.sshHosts ?? [];

  const [policies, setPolicies] = useState<SSHBackupPolicy[]>([]);
  const [loadingPolicies, setLoadingPolicies] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [localError, setLocalError] = useState<StructuredUIError | null>(null);

  // Create Backup Policy state
  const [title, setTitle] = useState("");
  const [sourceHostId, setSourceHostId] = useState(() => store.activeSSHHostId || hosts[0]?.id || "");
  const [targetKind, setTargetKind] = useState<"remote_host" | "local_vault">("remote_host");
  const [targetHostId, setTargetHostId] = useState("");
  const [targetDir, setTargetDir] = useState("");
  const [schedule, setSchedule] = useState("20 3 * * *");
  const [keepCount, setKeepCount] = useState(14);
  const [dumpDatabases, setDumpDatabases] = useState(true);
  const [extraPathsText, setExtraPathsText] = useState("/opt/stacks, /etc/caddy, /etc/nginx");

  // Snapshot inspection & failover restore
  const [selectedPolicyId, setSelectedPolicyId] = useState(policyId ?? "");
  const [snaps, setSnaps] = useState<SSHBackupSnapshot[]>([]);
  const [loadingSnaps, setLoadingSnaps] = useState(false);
  const [restoreConfirm, setRestoreConfirm] = useState<{
    policy: SSHBackupPolicy;
    snap: SSHBackupSnapshot;
    targetHostId: string;
  } | null>(null);

  // Zero-downtime migration state
  const [migSourceId, setMigSourceId] = useState(() => store.activeSSHHostId || hosts[0]?.id || "");
  const [migTargetId, setMigTargetId] = useState("");
  const [migCandidate, setMigCandidate] = useState<SSHMigrationCandidate | null>(null);
  const [selectedSiteDomains, setSelectedSiteDomains] = useState<Set<string>>(() => new Set());
  const [selectedStackDirs, setSelectedStackDirs] = useState<Set<string>>(() => new Set());
  const [migDumpDB, setMigDumpDB] = useState(true);
  const [migRewriteGateway, setMigRewriteGateway] = useState<"preserve" | "caddy">("caddy");
  const [migVerifySmoke, setMigVerifySmoke] = useState(true);
  const lastMigCandidateRef = useRef<SSHMigrationCandidate | null>(null);

  useEffect(() => {
    if (migCandidate) {
      lastMigCandidateRef.current = migCandidate;
    }
  }, [migCandidate]);

  useEffect(() => {
    if (policyId !== undefined) {
      setSelectedPolicyId(policyId);
    }
  }, [policyId]);

  const loadPolicies = useCallback(async () => {
    setLoadingPolicies(true);
    try {
      const list = await berthApi.listSSHBackupPolicies();
      setPolicies(list);
    } catch (err) {
      setLocalError(classifyError(err as Error));
    } finally {
      setLoadingPolicies(false);
    }
  }, []);

  useEffect(() => {
    if (store.sshHosts === null) void store.refreshSSH();
    if (mode === "snaps") {
      void loadPolicies();
    }
  }, [loadPolicies, mode, store]);

  useEffect(() => {
    if (mode !== "snaps") return;
    const onChanged = () => void loadPolicies();
    window.addEventListener(BACKUP_CHANGED_EVENT, onChanged);
    return () => window.removeEventListener(BACKUP_CHANGED_EVENT, onChanged);
  }, [loadPolicies, mode]);

  useEffect(() => {
    if (!sourceHostId && hosts.length > 0) {
      setSourceHostId(hosts[0].id);
    }
    if (!targetHostId && hosts.length > 1) {
      const other = hosts.find((h) => h.id !== (sourceHostId || hosts[0]?.id));
      if (other) setTargetHostId(other.id);
    }
    if (!migSourceId && hosts.length > 0) {
      setMigSourceId(hosts[0].id);
    }
    if (!migTargetId && hosts.length > 1) {
      const other = hosts.find((h) => h.id !== (migSourceId || hosts[0]?.id));
      if (other) setMigTargetId(other.id);
    }
  }, [hosts, sourceHostId, targetHostId, migSourceId, migTargetId]);

  const hostOptions = useMemo(
    () => hosts.map((h) => ({ value: h.id, label: `${h.name} (${h.host})` })),
    [hosts],
  );

  const activePolicy = useMemo(() => {
    const targetId = policyId || selectedPolicyId;
    return policies.find((p) => p.id === targetId) ?? policies[0] ?? null;
  }, [policies, policyId, selectedPolicyId]);

  const loadSnapshots = useCallback(async (pid: string) => {
    if (!pid) {
      setSnaps([]);
      return;
    }
    setLoadingSnaps(true);
    setLocalError(null);
    try {
      const list = await berthApi.listSSHBackupSnapshots(pid);
      setSnaps(list);
    } catch (err) {
      setLocalError(classifyError(err as Error));
    } finally {
      setLoadingSnaps(false);
    }
  }, []);

  useEffect(() => {
    if (mode !== "snaps" || !activePolicy?.id) return;
    void loadSnapshots(activePolicy.id);
  }, [activePolicy?.id, loadSnapshots, mode]);

  const handleSavePolicy = async () => {
    setBusyKey("savePolicy");
    setLocalError(null);
    try {
      const paths = extraPathsText
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      const saved = await berthApi.saveSSHBackupPolicy(
        {
          id: "",
          title: title.trim() || `${hosts.find((h) => h.id === sourceHostId)?.name ?? sourceHostId} 定时增量容灾`,
          source_host_id: sourceHostId,
          target_kind: targetKind,
          target_host_id: targetKind === "remote_host" ? targetHostId : undefined,
          target_dir: targetDir.trim() || (targetKind === "local_vault" ? "@vault" : ""),
          schedule: schedule.trim() || "20 3 * * *",
          keep_count: keepCount,
          include_stacks: ["*"],
          include_sites: ["*"],
          extra_paths: paths,
          dump_databases: dumpDatabases,
          enabled: true,
        },
        true,
      );
      setTitle("");
      store.showToast(`已保存备份策略「${saved.title}」`);
      notifyBackupChanged();
      if (onSelectPolicy) {
        onSelectPolicy(saved.id);
      } else {
        store.focusRightDock({
          entityType: "ssh-backup-snaps",
          entityId: saved.id,
          title: saved.title,
          workspace: "hosts",
          forceOpen: true,
        });
      }
    } catch (err) {
      setLocalError(classifyError(err as Error));
    } finally {
      setBusyKey(null);
    }
  };

  const handleRunNow = async (p: SSHBackupPolicy) => {
    setBusyKey(`run:${p.id}`);
    setLocalError(null);
    try {
      const run = await berthApi.runSSHBackupNow(p.id, true);
      store.showToast(`已启动增量备份任务：${run.title}`);
      notifyBackupChanged();
      await store.refreshActivityData();
      void actionApi.show(run.run_id);
    } catch (err) {
      setLocalError(classifyError(err as Error));
    } finally {
      setBusyKey(null);
    }
  };

  const handleInspectMigration = async () => {
    if (!migSourceId) return;
    setBusyKey("inspectMig");
    setLocalError(null);
    try {
      const cand = await berthApi.inspectSSHMigrationCandidate(migSourceId);
      setMigCandidate(cand);
      setSelectedSiteDomains(new Set(cand.sites.map((s) => s.domain)));
      setSelectedStackDirs(new Set(cand.stacks.map((s) => s.dir)));
    } catch (err) {
      setLocalError(classifyError(err as Error));
    } finally {
      setBusyKey(null);
    }
  };

  const handleStartMigration = async () => {
    if (!migSourceId || !migTargetId) return;
    setBusyKey("runMig");
    setLocalError(null);
    try {
      const spec: SSHMigrationSpec = {
        source_host_id: migSourceId,
        target_host_id: migTargetId,
        mode:
          selectedSiteDomains.size > 0 && selectedStackDirs.size > 0
            ? "full"
            : selectedSiteDomains.size > 0
              ? "site"
              : "stack",
        transfer_mode: "berth_relay",
        stack_dirs: [...selectedStackDirs],
        site_domains: [...selectedSiteDomains],
        include_db_dumps: migDumpDB,
        rewrite_gateway: migRewriteGateway,
        start_on_target: true,
        verify_smoke: migVerifySmoke,
      };
      const run = await berthApi.runSSHHostMigration(spec, true);
      store.showToast(`已启动零停机跨机迁移：${run.title}`);
      await store.refreshActivityData();
      void actionApi.show(run.run_id);
    } catch (err) {
      setLocalError(classifyError(err as Error));
    } finally {
      setBusyKey(null);
    }
  };

  const activeMigCandidate = migCandidate ?? lastMigCandidateRef.current;

  return (
    <div key={`${mode}:${policyId ?? ""}`} className="workspace-stack pane-stage-enter">
      <FeedbackBanner error={localError} onDismiss={() => setLocalError(null)} />

      {mode === "create" ? (
        <SurfacePanel title="新建定时增量备份策略">
          <div className="workspace-stack">
            <div className="host-form-grid">
              <div className="host-form-field">
                <span className="host-form-label">源主机</span>
                <Select
                  label="源主机"
                  value={sourceHostId}
                  onChange={setSourceHostId}
                  options={hostOptions.length > 0 ? hostOptions : [{ value: "", label: "请先添加主机" }]}
                />
              </div>
              <div className="host-form-field">
                <span className="host-form-label">备份目标</span>
                <SegmentedPicker
                  size="sm"
                  ariaLabel="备份目标类型"
                  value={targetKind}
                  onChange={(v) => setTargetKind(v)}
                  options={[
                    { value: "remote_host", label: "异地备份主机" },
                    { value: "local_vault", label: "本机保险库" },
                  ]}
                />
              </div>

              <div className="host-form-span">
                <InlineCollapse open={targetKind === "remote_host"}>
                  <div className="host-form-field">
                    <span className="host-form-label">异地备份服务器（由该机定时拉取源机）</span>
                    <Select
                      label="异地备份主机"
                      value={targetHostId}
                      onChange={setTargetHostId}
                      options={hostOptions.filter((o) => o.value !== sourceHostId)}
                    />
                  </div>
                </InlineCollapse>
              </div>

              <label className="host-form-field">
                <span className="host-form-label">
                  {targetKind === "remote_host" ? "备份机存储路径" : "本机保险库目录（留空存默认数据目录）"}
                </span>
                <TextField
                  className="tabular-nums"
                  aria-label="存储路径"
                  placeholder={targetKind === "remote_host" ? "/var/backups/berth/prod" : "留空使用默认本机保险库"}
                  value={targetDir}
                  onChange={(e) => setTargetDir(e.target.value)}
                />
              </label>

              <label className="host-form-field">
                <span className="host-form-label">定时 Cron 计划（UTC/服务器时间）</span>
                <TextField
                  className="tabular-nums"
                  aria-label="定时 Cron"
                  placeholder="20 3 * * *"
                  value={schedule}
                  onChange={(e) => setSchedule(e.target.value)}
                />
              </label>

              <label className="host-form-field">
                <span className="host-form-label">滚动保留历史快照份数</span>
                <TextField
                  type="number"
                  className="tabular-nums"
                  aria-label="保留份数"
                  min={1}
                  max={365}
                  value={keepCount}
                  onChange={(e) => setKeepCount(Math.max(1, Number.parseInt(e.target.value, 10) || 14))}
                />
              </label>

              <label className="host-form-field">
                <span className="host-form-label">策略名称（可选）</span>
                <TextField
                  aria-label="策略名称"
                  placeholder="如 caowo.fun -> 154 每日异地热备"
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                />
              </label>

              <label className="host-form-field">
                <span className="host-form-label">额外包含目录（逗号分隔，已默认含全部业务栈与站点）</span>
                <TextField
                  className="tabular-nums"
                  aria-label="额外目录"
                  value={extraPathsText}
                  onChange={(e) => setExtraPathsText(e.target.value)}
                />
              </label>
            </div>

            <SettingRow
              title="备份前自动执行无锁数据库一致性热导出"
              description="自动识别运行中 Postgres / MySQL / SQLite / Redis 执行 pg_dumpall、mysqldump --single-transaction 与 sqlite3 .backup，无需停容器"
            >
              <Checkbox checked={dumpDatabases} onChange={setDumpDatabases} label="启用无锁热备" />
            </SettingRow>

            <div className="host-form-footer">
              {!onSelectPolicy ? (
                <ActionButton size="sm" variant="ghost" onClick={() => store.clearRightDockFocus()}>
                  取消
                </ActionButton>
              ) : null}
              <ActionButton
                size="sm"
                variant="primary"
                busy={busyKey === "savePolicy"}
                disabled={!sourceHostId || (targetKind === "remote_host" && !targetHostId)}
                onClick={() => void handleSavePolicy()}
              >
                保存并下发定时策略
              </ActionButton>
            </div>
          </div>
        </SurfacePanel>
      ) : null}

      {mode === "migrate" ? (
        <SurfacePanel
          title="零停机跨主机整站与业务栈迁移"
          meta="源主机全程只读不停服，经本机内存加密管道直传目标主机"
        >
          <div className="workspace-stack">
            <div className="host-form-grid">
              <div className="host-form-field">
                <span className="host-form-label">迁出源主机（只读）</span>
                <Select
                  label="迁出源主机"
                  value={migSourceId}
                  onChange={(v) => {
                    setMigSourceId(v);
                    setMigCandidate(null);
                  }}
                  options={hostOptions}
                />
              </div>
              <div className="host-form-field">
                <span className="host-form-label">迁入目标主机</span>
                <Select
                  label="迁入目标主机"
                  value={migTargetId}
                  onChange={setMigTargetId}
                  options={hostOptions.filter((o) => o.value !== migSourceId)}
                />
              </div>
            </div>

            <div className="toolbar-row">
              <ActionButton
                size="sm"
                variant="secondary"
                busy={busyKey === "inspectMig"}
                disabled={!migSourceId}
                onClick={() => void handleInspectMigration()}
              >
                扫描可迁资产
              </ActionButton>
              {migCandidate ? (
                <span className="collection-note">
                  发现 {migCandidate.sites.length} 个站点 · {migCandidate.stacks.length} 个业务栈 ·{" "}
                  {migCandidate.db_containers.length} 个数据库
                </span>
              ) : null}
            </div>

            <InlineCollapse open={Boolean(migCandidate)}>
              {activeMigCandidate ? (
                <div className="workspace-stack">
                  {activeMigCandidate.sites.length > 0 ? (
                    <div className="panel-inset">
                      <strong>反代与静态站点（自动关联上游容器栈与证书）</strong>
                      <div className="workspace-stack" style={{ marginTop: "var(--space-2)" }}>
                        {activeMigCandidate.sites.map((site) => (
                          <Checkbox
                            key={site.domain}
                            checked={selectedSiteDomains.has(site.domain)}
                            onChange={(checked) => {
                              const next = new Set(selectedSiteDomains);
                              if (checked) {
                                next.add(site.domain);
                                if (site.matched_stack) {
                                  setSelectedStackDirs((prev) => new Set([...prev, site.matched_stack!]));
                                }
                              } else {
                                next.delete(site.domain);
                              }
                              setSelectedSiteDomains(next);
                            }}
                            label={`${site.domain} (${site.engine} -> ${site.target}${site.matched_stack ? ` · 关联栈 ${site.matched_stack}` : ""})`}
                          />
                        ))}
                      </div>
                    </div>
                  ) : null}

                  {activeMigCandidate.stacks.length > 0 ? (
                    <div className="panel-inset">
                      <strong>Docker Compose 业务栈</strong>
                      <div className="workspace-stack" style={{ marginTop: "var(--space-2)" }}>
                        {activeMigCandidate.stacks.map((st) => (
                          <Checkbox
                            key={st.dir}
                            checked={selectedStackDirs.has(st.dir)}
                            onChange={(checked) => {
                              const next = new Set(selectedStackDirs);
                              if (checked) next.add(st.dir);
                              else next.delete(st.dir);
                              setSelectedStackDirs(next);
                            }}
                            label={`${st.name} (${st.dir} · ${st.source})`}
                          />
                        ))}
                      </div>
                    </div>
                  ) : null}

                  <SettingRow
                    title="目标网关落地方式"
                    description="可将历史面板站点自动转译为简洁 Caddy 配置并复用原证书"
                  >
                    <SegmentedPicker
                      size="sm"
                      ariaLabel="网关落地策略"
                      value={migRewriteGateway}
                      onChange={setMigRewriteGateway}
                      options={[
                        { value: "caddy", label: "转译为 Caddy" },
                        { value: "preserve", label: "保留原网关路径" },
                      ]}
                    />
                  </SettingRow>

                  <SettingRow title="数据库热导出与切流前连通验证">
                    <Checkbox checked={migDumpDB} onChange={setMigDumpDB} label="无锁热导出数据库" />
                    <Checkbox checked={migVerifySmoke} onChange={setMigVerifySmoke} label="启动后自动验证站点响应" />
                  </SettingRow>

                  <div className="host-form-footer">
                    <ActionButton
                      size="sm"
                      variant="primary"
                      busy={busyKey === "runMig"}
                      disabled={
                        !migTargetId ||
                        migSourceId === migTargetId ||
                        (selectedSiteDomains.size === 0 && selectedStackDirs.size === 0)
                      }
                      onClick={() => void handleStartMigration()}
                    >
                      启动零停机流式迁移
                    </ActionButton>
                  </div>
                </div>
              ) : null}
            </InlineCollapse>
          </div>
        </SurfacePanel>
      ) : null}

      {mode === "snaps" ? (
        <>
          {loadingPolicies && policies.length === 0 ? (
            <SkeletonRows rows={3} />
          ) : !activePolicy ? (
            <EmptyState
              summary="尚未配置定时增量备份策略；配置后可查看历史快照点并执行原机回滚或异地容灾拉起"
              actionLabel="+ 新建备份策略"
              onAction={() =>
                store.focusRightDock({
                  entityType: "ssh-backup-create",
                  entityId: "new",
                  workspace: "hosts",
                  forceOpen: true,
                })
              }
            />
          ) : (
            <SurfacePanel
              title={`历史快照点 · ${activePolicy.title}`}
              meta={`共 ${snaps.length} 个可恢复时间点（支持原机回滚或一键容灾拉起到新服务器）`}
              actions={
                <>
                  {policies.length > 1 ? (
                    <Select
                      label="切换备份策略"
                      value={activePolicy.id}
                      onChange={(nextId) => {
                        setSelectedPolicyId(nextId);
                        if (onSelectPolicy) {
                          onSelectPolicy(nextId);
                        } else {
                          const nextPolicy = policies.find((p) => p.id === nextId);
                          store.focusRightDock({
                            entityType: "ssh-backup-snaps",
                            entityId: nextId,
                            title: nextPolicy?.title,
                            workspace: "hosts",
                            forceOpen: true,
                          });
                        }
                      }}
                      options={policies.map((p) => ({ value: p.id, label: p.title }))}
                    />
                  ) : null}
                  <IconButton
                    icon="refresh"
                    label="刷新快照列表"
                    spinning={loadingSnaps}
                    onClick={() => void loadSnapshots(activePolicy.id)}
                  />
                  <ActionButton
                    size="sm"
                    variant="primary"
                    busy={busyKey === `run:${activePolicy.id}`}
                    onClick={() => void handleRunNow(activePolicy)}
                  >
                    立即备份
                  </ActionButton>
                </>
              }
            >
              {loadingSnaps && snaps.length === 0 ? (
                <SkeletonRows rows={3} />
              ) : snaps.length === 0 ? (
                <EmptyState
                  summary="尚无已生成的历史快照，请点击「立即备份」生成首个基线快照"
                  actionLabel="立即备份"
                  onAction={() => void handleRunNow(activePolicy)}
                />
              ) : (
                <div className="table-scroll">
                  <table className="data-table">
                    <thead>
                      <tr>
                        <th>快照编号</th>
                        <th>创建时间</th>
                        <th className="col-num">总规模 / 本次增量</th>
                        <th className="col-center">数据库热备</th>
                        <th className="col-actions">恢复 / 容灾拉起</th>
                      </tr>
                    </thead>
                    <tbody>
                      {snaps.map((sn) => (
                        <tr key={sn.id}>
                          <td className="tabular-nums">
                            <strong>{sn.id}</strong> {sn.is_latest ? <StatusBadge tone="ok" label="最新" /> : null}
                          </td>
                          <td className="tabular-nums">{sn.created_at}</td>
                          <td className="col-num tabular-nums">
                            {formatRemoteBytes(sn.total_bytes)}
                            {sn.delta_bytes !== undefined ? ` (增量 ${formatRemoteBytes(sn.delta_bytes)})` : ""}
                          </td>
                          <td className="col-center">
                            <StatusBadge tone={sn.has_db_dump ? "ok" : "neutral"} label={sn.has_db_dump ? "含热备" : "纯文件"} />
                          </td>
                          <td className="col-actions">
                            <ActionButton
                              size="sm"
                              variant="secondary"
                              onClick={() =>
                                setRestoreConfirm({
                                  policy: activePolicy,
                                  snap: sn,
                                  targetHostId: activePolicy.source_host_id,
                                })
                              }
                            >
                              恢复 / 容灾拉起…
                            </ActionButton>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </SurfacePanel>
          )}

          <ConfirmDialog
            open={Boolean(restoreConfirm)}
            danger
            title="从快照恢复或异地容灾拉起"
            items={
              restoreConfirm
                ? [`快照 ${restoreConfirm.snap.id} (${formatRemoteBytes(restoreConfirm.snap.total_bytes)})`]
                : []
            }
            consequence={
              restoreConfirm ? (
                <div className="workspace-stack">
                  <span>选择要恢复到的目标主机（选原主机即原位回滚，选其他备用机即异地容灾拉起）：</span>
                  <Select
                    label="恢复目标主机"
                    value={restoreConfirm.targetHostId}
                    onChange={(val) => setRestoreConfirm((cur) => (cur ? { ...cur, targetHostId: val } : null))}
                    options={hostOptions}
                  />
                </div>
              ) : null
            }
            confirmLabel="确认流式恢复"
            busy={busyKey === "restoreSnap"}
            onCancel={() => setRestoreConfirm(null)}
            onConfirm={() => {
              const rc = restoreConfirm;
              if (!rc) return;
              setBusyKey("restoreSnap");
              void berthApi
                .restoreSSHBackupSnapshot(rc.policy.id, rc.snap.id, rc.targetHostId, true)
                .then((run) => {
                  setRestoreConfirm(null);
                  store.showToast(`已启动快照恢复任务：${run.title}`);
                  void actionApi.show(run.run_id);
                  return store.refreshActivityData();
                })
                .catch((err) => setLocalError(classifyError(err as Error)))
                .finally(() => setBusyKey(null));
            }}
          />
        </>
      ) : null}
    </div>
  );
}

export function SSHBackupMigrationView({
  hosts: hostsProp,
  initialHostId,
  detached = false,
}: {
  hosts?: SSHHostView[];
  initialHostId?: string;
  detached?: boolean;
} = {}) {
  const store = useBerthStore();
  const { refreshSSH, refreshActivityData } = store;
  useEffect(() => {
    if (!detached) return;
    void refreshSSH();
    void refreshActivityData();
  }, [detached, refreshSSH, refreshActivityData]);

  const hosts = hostsProp ?? store.sshHosts ?? [];
  const [policies, setPolicies] = useState<SSHBackupPolicy[]>([]);
  const [loadingPolicies, setLoadingPolicies] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [localError, setLocalError] = useState<StructuredUIError | null>(null);

  // Detached window local state
  const [detachedMode, setDetachedMode] = useState<"snaps" | "create" | "migrate">("snaps");
  const [detachedPolicyId, setDetachedPolicyId] = useState<string>("");

  const loadPolicies = useCallback(async () => {
    setLoadingPolicies(true);
    try {
      const list = await berthApi.listSSHBackupPolicies();
      setPolicies(list);
    } catch (err) {
      setLocalError(classifyError(err as Error));
    } finally {
      setLoadingPolicies(false);
    }
  }, []);

  useEffect(() => {
    if (store.sshHosts === null) void store.refreshSSH();
    void loadPolicies();
  }, [loadPolicies, store]);

  useEffect(() => {
    const onChanged = () => void loadPolicies();
    window.addEventListener(BACKUP_CHANGED_EVENT, onChanged);
    return () => window.removeEventListener(BACKUP_CHANGED_EVENT, onChanged);
  }, [loadPolicies]);

  useEffect(() => {
    if (!detached || detachedPolicyId || policies.length === 0) return;
    const matched = initialHostId ? policies.find((p) => p.source_host_id === initialHostId) : undefined;
    setDetachedPolicyId(matched?.id ?? policies[0].id);
  }, [detached, detachedPolicyId, initialHostId, policies]);

  const handleRunNow = async (p: SSHBackupPolicy) => {
    setBusyKey(`run:${p.id}`);
    setLocalError(null);
    try {
      const run = await berthApi.runSSHBackupNow(p.id, true);
      store.showToast(`已启动增量备份任务：${run.title}`);
      await store.refreshActivityData();
      void actionApi.show(run.run_id);
    } catch (err) {
      setLocalError(classifyError(err as Error));
    } finally {
      setBusyKey(null);
    }
  };

  const handleDeletePolicy = (p: SSHBackupPolicy) => {
    setBusyKey(`del:${p.id}`);
    void berthApi
      .deleteSSHBackupPolicy(p.id, true)
      .then(() => {
        store.showToast(`已移除策略 ${p.title}`);
        if (!detached && store.rightDockFocus?.entityType === "ssh-backup-snaps" && store.rightDockFocus?.entityId === p.id) {
          store.clearRightDockFocus();
        }
        if (detached && detachedPolicyId === p.id) {
          setDetachedPolicyId("");
        }
        notifyBackupChanged();
        return loadPolicies();
      })
      .catch((err) => setLocalError(classifyError(err as Error)))
      .finally(() => setBusyKey(null));
  };

  const openPolicySnaps = (p: SSHBackupPolicy) => {
    if (detached) {
      setDetachedPolicyId(p.id);
      setDetachedMode("snaps");
      return;
    }
    store.focusRightDock({
      entityType: "ssh-backup-snaps",
      entityId: p.id,
      title: p.title,
      workspace: "hosts",
      forceOpen: true,
    });
  };

  const openCreatePolicy = () => {
    if (detached) {
      setDetachedMode("create");
      return;
    }
    store.focusRightDock({
      entityType: "ssh-backup-create",
      entityId: "new",
      workspace: "hosts",
      forceOpen: true,
    });
  };

  const renderPolicyTable = () => {
    if (loadingPolicies && policies.length === 0) {
      return <SkeletonRows rows={3} />;
    }
    if (policies.length === 0) {
      return (
        <EmptyState
          summary="尚未配置定时增量备份策略；配置后无论是两台服务器互备还是同步回本机电脑，均可全自动去重留存历史快照"
          actionLabel="+ 创建第一条备份策略"
          onAction={openCreatePolicy}
        />
      );
    }
    return (
      <div className="surface-card">
        <div className="table-scroll">
          <table className="data-table">
            <thead>
              <tr>
                <th>备份策略</th>
                <th>拓扑流向</th>
                <th>周期 / 保留</th>
                <th className="col-center">最近状态</th>
                <th className="col-actions">操作</th>
              </tr>
            </thead>
            <tbody>
              {policies.map((p) => {
                const srcName = hosts.find((h) => h.id === p.source_host_id)?.name ?? p.source_host_id;
                const dstName =
                  p.target_kind === "local_vault"
                    ? "本机内容寻址保险库"
                    : (hosts.find((h) => h.id === p.target_host_id)?.name ?? p.target_host_id);
                const isSelected = detached
                  ? detachedMode === "snaps" && detachedPolicyId === p.id
                  : store.rightDockFocus?.entityType === "ssh-backup-snaps" &&
                    store.rightDockFocus?.entityId === p.id;
                return (
                  <tr
                    key={p.id}
                    data-selected={isSelected ? "true" : undefined}
                    style={{ cursor: "pointer" }}
                    onClick={() => openPolicySnaps(p)}
                  >
                    <td>
                      <strong>{p.title}</strong>
                      {p.last_summary ? <div className="collection-note">{p.last_summary}</div> : null}
                    </td>
                    <td>
                      <span>
                        {srcName} → <strong>{dstName}</strong>
                      </span>
                      <div className="collection-note tabular-nums">{p.target_dir}</div>
                    </td>
                    <td className="tabular-nums">
                      <span className="slot-role-pill">{p.schedule}</span>
                      <span className="collection-note"> · 留 {p.keep_count} 份</span>
                    </td>
                    <td className="col-center">
                      <StatusBadge
                        tone={
                          p.last_status === "succeeded"
                            ? "ok"
                            : p.last_status === "failed"
                              ? "danger"
                              : p.last_status === "pending_provision"
                                ? "warn"
                                : "neutral"
                        }
                        label={
                          p.last_status === "succeeded"
                            ? "已成功"
                            : p.last_status === "failed"
                              ? "失败告警"
                              : p.last_status === "pending_provision"
                                ? "待下发"
                                : "待首跑"
                        }
                      />
                    </td>
                    <td className="col-actions">
                      <span className="table-row-actions" onClick={(e) => e.stopPropagation()}>
                        <ActionButton
                          size="sm"
                          variant="primary"
                          busy={busyKey === `run:${p.id}`}
                          onClick={() => void handleRunNow(p)}
                        >
                          立即备份
                        </ActionButton>
                        <ActionButton size="sm" variant="secondary" onClick={() => openPolicySnaps(p)}>
                          快照与恢复
                        </ActionButton>
                        <ActionButton
                          size="sm"
                          variant="ghost"
                          busy={busyKey === `del:${p.id}`}
                          onClick={() => handleDeletePolicy(p)}
                        >
                          移除
                        </ActionButton>
                      </span>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>
    );
  };

  if (detached) {
    return (
      <div className="workspace-stack" style={{ padding: "var(--space-4)" }}>
        <FeedbackBanner error={localError} onDismiss={() => setLocalError(null)} />
        <div className="desktop-toolbar">
          <div className="desktop-toolbar-lead">
            <SegmentedPicker
              size="sm"
              ariaLabel="备份与迁移切换"
              value={detachedMode}
              onChange={setDetachedMode}
              options={[
                { value: "snaps", label: `备份策略与快照 (${policies.length})` },
                { value: "create", label: "+ 新建策略" },
                { value: "migrate", label: "零停机跨机迁移" },
              ]}
            />
          </div>
          <div className="desktop-toolbar-actions">
            <IconButton
              icon="refresh"
              label="刷新备份策略"
              spinning={loadingPolicies}
              onClick={() => void loadPolicies()}
            />
          </div>
        </div>

        {detachedMode !== "migrate" ? renderPolicyTable() : null}

        <SSHBackupRightPane
          hosts={hosts}
          mode={detachedMode}
          policyId={detachedPolicyId}
          onSelectPolicy={(id) => {
            setDetachedPolicyId(id);
            setDetachedMode("snaps");
            void loadPolicies();
          }}
        />
      </div>
    );
  }

  return (
    <div className="workspace-stack">
      <FeedbackBanner error={localError} onDismiss={() => setLocalError(null)} />
      <div className="desktop-toolbar">
        <div className="desktop-toolbar-lead">
          <StatusBadge tone="neutral" label={`定时增量备份 (${policies.length})`} />
        </div>
        <div className="desktop-toolbar-actions">
          <IconButton
            icon="refresh"
            label="刷新备份策略"
            spinning={loadingPolicies}
            onClick={() => void loadPolicies()}
          />
          <ActionButton
            size="sm"
            variant={store.rightDockFocus?.entityType === "ssh-migrate" ? "secondary" : "ghost"}
            onClick={() =>
              store.focusRightDock({
                entityType: "ssh-migrate",
                entityId: "migrate",
                workspace: "hosts",
                forceOpen: true,
              })
            }
          >
            跨机迁移
          </ActionButton>
          <ActionButton size="sm" variant="primary" onClick={openCreatePolicy}>
            + 新建策略
          </ActionButton>
          <IconButton
            icon="external"
            label="在独立窗口打开备份与迁移"
            onClick={() =>
              void berthApi.openSSHBackupWindow().catch((e) => setLocalError(classifyError(e as Error)))
            }
          />
        </div>
      </div>

      {renderPolicyTable()}
    </div>
  );
}
