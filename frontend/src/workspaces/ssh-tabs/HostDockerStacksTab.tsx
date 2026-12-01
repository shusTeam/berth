import { useCallback, useEffect, useState } from "react";
import { berthApi, classifyError, type StructuredUIError } from "../../api/client";
import type {
  SSHComposeStack,
  SSHComposeStackFiles,
  SSHExecResult,
  SSHHostOpsSnapshot,
  SSHHostView,
  SSHStacksOverview,
} from "../../api/types";
import { useBerthStore } from "../../state/BerthStore";
import { CopyPill } from "../../ui/CopyPill";
import { Checkbox, InlineCollapse, SearchField, Select, TextAreaField, TextField } from "../../ui/controls";
import {
  ActionButton,
  ConfirmDialog,
  EmptyState,
  FeedbackBanner,
  SegmentedPicker,
  SkeletonRows,
  StatusBadge,
  SurfacePanel,
} from "../../ui/primitives";

export interface HostDockerStacksTabProps {
  host: SSHHostView;
  ops?: SSHHostOpsSnapshot;
  opsLoading: boolean;
  onRefreshOps: () => void;
  onTriggerUnitAction: (
    kind: "systemd" | "docker",
    action: "start" | "stop" | "restart" | "reload",
    target: string,
  ) => void;
  onViewUnitLog: (kind: "systemd" | "docker", target: string) => void;
}

export function HostDockerStacksTab({
  host,
  ops,
  opsLoading,
  onRefreshOps,
  onTriggerUnitAction,
  onViewUnitLog,
}: HostDockerStacksTabProps) {
  const store = useBerthStore();
  const [subView, setSubView] = useState<"stacks" | "containers">("stacks");
  const [overview, setOverview] = useState<SSHStacksOverview | null>(null);
  const [loading, setLoading] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [localError, setLocalError] = useState<StructuredUIError | null>(null);
  const [lastOutput, setLastOutput] = useState<{ title: string; result: SSHExecResult } | null>(null);
  const [containerQuery, setContainerQuery] = useState("");

  // Inline Compose editor state
  const [editingStack, setEditingStack] = useState<(SSHComposeStackFiles & { yamlDraft: string; envDraft: string }) | null>(null);

  // Create stack from template state
  const [createOpen, setCreateOpen] = useState(false);
  const [tplId, setTplId] = useState("");
  const [newStackName, setNewStackName] = useState("");
  const [newStackDir, setNewStackDir] = useState("");
  const [newComposeYAML, setNewComposeYAML] = useState("");
  const [newEnvContent, setNewEnvContent] = useState("");
  const [startImmediately, setStartImmediately] = useState(true);

  const [removeTarget, setRemoveTarget] = useState<string | null>(null);

  const loadStacks = useCallback(async () => {
    setLoading(true);
    setLocalError(null);
    try {
      const res = await berthApi.listSSHComposeStacks(host.id);
      setOverview(res);
      if (res.stacks.length === 0 && (ops?.containers.length ?? 0) > 0) {
        setSubView("containers");
      }
    } catch (err) {
      setLocalError(classifyError(err as Error));
    } finally {
      setLoading(false);
    }
  }, [host.id]);

  useEffect(() => {
    void loadStacks();
  }, [loadStacks]);

  const applyTemplate = (nextTplId: string) => {
    setTplId(nextTplId);
    const tpl = overview?.templates.find((t) => t.id === nextTplId);
    if (!tpl) return;
    const baseName = tpl.id.replace(/[^a-zA-Z0-9_-]/g, "-");
    setNewStackName(baseName);
    setNewStackDir(tpl.default_dir);
    setNewComposeYAML(tpl.compose_yaml);
    setNewEnvContent(tpl.default_env ?? "");
  };

  const handleStackControl = async (st: SSHComposeStack, action: "up" | "stop" | "restart" | "pull_up" | "down") => {
    const key = `stack:${st.dir}:${action}`;
    setBusyKey(key);
    setLocalError(null);
    try {
      const res = await berthApi.controlSSHComposeStack(host.id, st.dir, action, true);
      setLastOutput({ title: `Compose ${action} · ${st.name}`, result: res });
      store.showToast(`${st.name} 执行 ${action} 完成`);
      await Promise.all([loadStacks(), Promise.resolve(onRefreshOps())]);
    } catch (err) {
      setLocalError(classifyError(err as Error));
    } finally {
      setBusyKey(null);
    }
  };

  const openStackEditor = async (st: SSHComposeStack) => {
    setBusyKey(`edit:${st.dir}`);
    setLocalError(null);
    try {
      const files = await berthApi.readSSHComposeStackFiles(host.id, st.dir);
      setEditingStack({
        ...files,
        yamlDraft: files.compose_yaml,
        envDraft: files.env_content,
      });
    } catch (err) {
      setLocalError(classifyError(err as Error));
    } finally {
      setBusyKey(null);
    }
  };

  const saveStackEditor = async () => {
    if (!editingStack) return;
    setBusyKey("saveStackFiles");
    setLocalError(null);
    try {
      const res = await berthApi.saveSSHComposeStackFiles(
        host.id,
        editingStack.stack_dir,
        editingStack.compose_path,
        editingStack.yamlDraft,
        editingStack.envDraft,
        true,
      );
      setLastOutput({ title: `语法校验并保存 · ${editingStack.stack_dir}`, result: res });
      setEditingStack(null);
      store.showToast("Compose 配置校验通过并已备份旧版为 .berth-bak");
      await loadStacks();
    } catch (err) {
      setLocalError(classifyError(err as Error));
    } finally {
      setBusyKey(null);
    }
  };

  const handleCreateStack = async () => {
    setBusyKey("createStack");
    setLocalError(null);
    try {
      const res = await berthApi.createSSHComposeStack(
        host.id,
        newStackName.trim(),
        newStackDir.trim(),
        newComposeYAML,
        newEnvContent,
        startImmediately,
        true,
      );
      setLastOutput({ title: `新建业务栈 · ${newStackName}`, result: res });
      setCreateOpen(false);
      store.showToast(`业务栈 ${newStackName} 已创建`);
      await Promise.all([loadStacks(), Promise.resolve(onRefreshOps())]);
    } catch (err) {
      setLocalError(classifyError(err as Error));
    } finally {
      setBusyKey(null);
    }
  };

  const handleInstallDocker = async () => {
    setBusyKey("installDocker");
    setLocalError(null);
    try {
      const run = await berthApi.runRemoteRecipe(
        host.id,
        "",
        "curl -fsSL https://get.docker.com | sudo sh && sudo systemctl enable --now docker",
        {},
        true,
      );
      store.showToast(`已派发 Docker 安装任务：${run.title}`);
      await store.refreshActivityData();
    } catch (err) {
      setLocalError(classifyError(err as Error));
    } finally {
      setBusyKey(null);
    }
  };

  const handlePruneImages = async () => {
    setBusyKey("pruneImages");
    setLocalError(null);
    try {
      const res = await berthApi.pruneSSHDocker(host.id, "images", true);
      setLastOutput({ title: "清理悬空 Docker 镜像", result: res });
      store.showToast("已清理未引用悬空镜像");
    } catch (err) {
      setLocalError(classifyError(err as Error));
    } finally {
      setBusyKey(null);
    }
  };

  const containers = ops?.containers ?? [];
  const filteredContainers = containerQuery.trim()
    ? containers.filter((c) => {
        const q = containerQuery.trim().toLowerCase();
        return (
          c.name.toLowerCase().includes(q) ||
          c.image.toLowerCase().includes(q) ||
          (c.stack_name ?? "").toLowerCase().includes(q) ||
          c.ports.toLowerCase().includes(q)
        );
      })
    : containers;

  return (
    <div className="workspace-stack">
      <FeedbackBanner error={localError} onDismiss={() => setLocalError(null)} />

      <div className="toolbar-row">
        <SegmentedPicker
          size="sm"
          ariaLabel={`${host.name} Docker 视图`}
          value={subView}
          onChange={setSubView}
          options={[
            { value: "stacks", label: `Compose 业务栈 ${overview?.stacks.length ?? 0}` },
            { value: "containers", label: `容器实例 ${containers.length}` },
          ]}
        />
        <span className="toolbar-spacer" />
        {subView === "containers" ? (
          <SearchField
            value={containerQuery}
            onChange={setContainerQuery}
            label="筛选容器"
            placeholder="搜索容器、镜像或端口…"
          />
        ) : null}
        <ActionButton size="sm" variant="ghost" busy={busyKey === "pruneImages"} onClick={() => void handlePruneImages()}>
          清理悬空镜像
        </ActionButton>
        <ActionButton
          size="sm"
          variant="ghost"
          busy={loading || opsLoading}
          onClick={() => {
            void loadStacks();
            onRefreshOps();
          }}
        >
          刷新
        </ActionButton>
        <ActionButton
          size="sm"
          variant="primary"
          onClick={() => {
            if (!createOpen && overview?.templates.length && !tplId) {
              applyTemplate(overview.templates[0].id);
            }
            setCreateOpen((v) => !v);
          }}
        >
          {createOpen ? "收起新建" : "+ 新建 Compose 栈"}
        </ActionButton>
      </div>

      <InlineCollapse open={createOpen}>
        <SurfacePanel title="新建 Docker Compose 业务栈">
          <div className="workspace-stack">
            <div className="host-form-grid">
              {(overview?.templates.length ?? 0) > 0 ? (
                <div className="host-form-field">
                  <span className="host-form-label">预置模板</span>
                  <Select
                    label="选择业务栈模板"
                    value={tplId}
                    onChange={applyTemplate}
                    options={[
                      { value: "", label: "空白自定义编排" },
                      ...(overview?.templates ?? []).map((t) => ({ value: t.id, label: `${t.title}` })),
                    ]}
                  />
                </div>
              ) : null}
              <label className="host-form-field">
                <span className="host-form-label">业务栈标识</span>
                <TextField
                  aria-label="业务栈名称"
                  placeholder="如 sub2api 或 postgres16"
                  value={newStackName}
                  onChange={(e) => {
                    const v = e.target.value;
                    setNewStackName(v);
                    if (!newStackDir || newStackDir.startsWith("/opt/stacks/")) {
                      setNewStackDir(v.trim() ? `/opt/stacks/${v.trim()}` : "");
                    }
                  }}
                />
              </label>
              <label className="host-form-field host-form-span">
                <span className="host-form-label">远端部署目录</span>
                <TextField
                  className="tabular-nums"
                  aria-label="远端部署目录"
                  placeholder="/opt/stacks/app"
                  value={newStackDir}
                  onChange={(e) => setNewStackDir(e.target.value)}
                />
              </label>
              <label className="host-form-field host-form-span">
                <span className="host-form-label">docker-compose.yml</span>
                <TextAreaField
                  rows={8}
                  className="project-config-editor tabular-nums"
                  aria-label="Compose YAML 内容"
                  value={newComposeYAML}
                  onChange={(e) => setNewComposeYAML(e.target.value)}
                  spellCheck={false}
                />
              </label>
              <label className="host-form-field host-form-span">
                <span className="host-form-label">.env 环境变量（可选，落盘权限 0600）</span>
                <TextAreaField
                  rows={3}
                  className="project-config-editor tabular-nums"
                  aria-label="环境变量内容"
                  placeholder="KEY=VALUE"
                  value={newEnvContent}
                  onChange={(e) => setNewEnvContent(e.target.value)}
                  spellCheck={false}
                />
              </label>
            </div>
            <div className="host-form-footer">
              <Checkbox
                checked={startImmediately}
                onChange={setStartImmediately}
                label="写入并通过语法校验后立即执行 docker compose up -d"
              />
              <span className="toolbar-spacer" />
              <ActionButton size="sm" variant="ghost" onClick={() => setCreateOpen(false)}>
                取消
              </ActionButton>
              <ActionButton
                size="sm"
                variant="primary"
                busy={busyKey === "createStack"}
                disabled={!newStackName.trim() || !newComposeYAML.trim()}
                onClick={() => void handleCreateStack()}
              >
                校验并创建业务栈
              </ActionButton>
            </div>
          </div>
        </SurfacePanel>
      </InlineCollapse>

      <InlineCollapse open={Boolean(editingStack)}>
        {editingStack ? (
          <SurfacePanel
            title={`编辑编排配置 · ${editingStack.stack_dir}`}
            meta="保存前自动运行 docker compose config -q 校验，失败自动回滚 .berth-bak"
            actions={
              <>
                <ActionButton size="sm" variant="ghost" onClick={() => setEditingStack(null)}>
                  关闭
                </ActionButton>
                <ActionButton
                  size="sm"
                  variant="primary"
                  busy={busyKey === "saveStackFiles"}
                  onClick={() => void saveStackEditor()}
                >
                  校验并保存
                </ActionButton>
              </>
            }
          >
            <div className="workspace-stack">
              <label className="host-form-field">
                <span className="host-form-label">{editingStack.compose_path}</span>
                <TextAreaField
                  rows={10}
                  className="project-config-editor tabular-nums"
                  aria-label="编辑 docker-compose.yml"
                  value={editingStack.yamlDraft}
                  onChange={(e) => setEditingStack((cur) => (cur ? { ...cur, yamlDraft: e.target.value } : null))}
                  spellCheck={false}
                />
              </label>
              <label className="host-form-field">
                <span className="host-form-label">{editingStack.env_path}（权限 0600）</span>
                <TextAreaField
                  rows={4}
                  className="project-config-editor tabular-nums"
                  aria-label="编辑 .env"
                  value={editingStack.envDraft}
                  onChange={(e) => setEditingStack((cur) => (cur ? { ...cur, envDraft: e.target.value } : null))}
                  spellCheck={false}
                />
              </label>
            </div>
          </SurfacePanel>
        ) : null}
      </InlineCollapse>

      {subView === "stacks" ? (
        loading && !overview ? (
          <SkeletonRows rows={3} />
        ) : overview && !overview.docker_installed ? (
          <EmptyState
            summary="当前服务器尚未安装 Docker Engine，无需装面板即可由 Berth 一键初始化容器底座"
            actionLabel="一键安装 Docker Engine + Compose"
            onAction={() => void handleInstallDocker()}
          />
        ) : !overview || overview.stacks.length === 0 ? (
          <EmptyState
            summary="暂未在标准目录或历史面板目录（1Panel / 宝塔）下发现 Compose 业务栈"
            actionLabel="+ 新建第一个 Compose 栈"
            onAction={() => setCreateOpen(true)}
          />
        ) : (
          <div className="surface-card">
            <div className="table-scroll">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>业务栈</th>
                    <th className="col-center">来源</th>
                    <th className="col-center">状态</th>
                    <th>目录与端口</th>
                    <th className="col-actions">操作</th>
                  </tr>
                </thead>
                <tbody>
                  {overview.stacks.map((st) => (
                    <tr key={st.dir}>
                      <td>
                        <strong>{st.name}</strong>
                        {st.services.length > 0 ? (
                          <div className="collection-note">{st.services.join(", ")}</div>
                        ) : null}
                      </td>
                      <td className="col-center">
                        <StatusBadge
                          tone={st.source === "1panel" || st.source === "bt-panel" ? "info" : "neutral"}
                          label={
                            st.source === "1panel"
                              ? "1Panel 接管"
                              : st.source === "bt-panel"
                                ? "宝塔接管"
                                : "原生"
                          }
                        />
                      </td>
                      <td className="col-center">
                        <StatusBadge
                          tone={st.status === "running" ? "ok" : st.status === "partial" ? "warn" : "neutral"}
                          label={
                            st.total_count > 0
                              ? `${st.running_count}/${st.total_count} 运行`
                              : st.status === "running"
                                ? "运行中"
                                : "已停止"
                          }
                        />
                      </td>
                      <td>
                        <div className="toolbar-row">
                          <CopyPill label={st.dir} value={st.dir} />
                          {st.has_env ? <span className="slot-role-pill">.env</span> : null}
                        </div>
                      </td>
                      <td className="col-actions">
                        <span className="table-row-actions">
                          <ActionButton
                            size="sm"
                            variant="ghost"
                            busy={busyKey === `stack:${st.dir}:up`}
                            onClick={() => void handleStackControl(st, "up")}
                          >
                            启动
                          </ActionButton>
                          <ActionButton
                            size="sm"
                            variant="ghost"
                            busy={busyKey === `stack:${st.dir}:restart`}
                            onClick={() => void handleStackControl(st, "restart")}
                          >
                            重启
                          </ActionButton>
                          <ActionButton
                            size="sm"
                            variant="ghost"
                            busy={busyKey === `stack:${st.dir}:pull_up`}
                            onClick={() => void handleStackControl(st, "pull_up")}
                          >
                            拉新重建
                          </ActionButton>
                          <ActionButton
                            size="sm"
                            variant="ghost"
                            busy={busyKey === `stack:${st.dir}:stop`}
                            onClick={() => void handleStackControl(st, "stop")}
                          >
                            停止
                          </ActionButton>
                          <ActionButton
                            size="sm"
                            variant="secondary"
                            busy={busyKey === `edit:${st.dir}`}
                            onClick={() => void openStackEditor(st)}
                          >
                            编排配置
                          </ActionButton>
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )
      ) : opsLoading && !ops ? (
        <SkeletonRows rows={3} />
      ) : filteredContainers.length === 0 ? (
        <EmptyState
          summary={containerQuery ? `没有匹配「${containerQuery}」的容器` : "未检测到运行或停止的容器"}
          actionLabel="刷新容器列表"
          onAction={onRefreshOps}
        />
      ) : (
        <div className="surface-card">
          <div className="table-scroll">
            <table className="data-table">
              <thead>
                <tr>
                  <th>容器名称</th>
                  <th>镜像 / 归属栈</th>
                  <th className="col-center">状态</th>
                  <th className="col-num">CPU / 内存</th>
                  <th>端口</th>
                  <th className="col-actions">操作</th>
                </tr>
              </thead>
              <tbody>
                {filteredContainers.map((c) => {
                  const target = c.name || c.id;
                  return (
                    <tr key={c.id || c.name}>
                      <td>
                        <strong>{target}</strong>
                      </td>
                      <td>
                        <div className="collection-note">{c.image || "—"}</div>
                        {c.stack_name ? <span className="slot-role-pill">{c.stack_name}</span> : null}
                      </td>
                      <td className="col-center">
                        <StatusBadge
                          tone={c.state === "running" ? "ok" : c.state === "exited" ? "danger" : "neutral"}
                          label={c.state || "unknown"}
                        />
                      </td>
                      <td className="col-num tabular-nums">
                        <div>{c.cpu_pct || "—"}</div>
                        <div className="collection-note">{c.mem_usage || ""}</div>
                      </td>
                      <td>
                        <span className="collection-note tabular-nums">{c.ports || "—"}</span>
                      </td>
                      <td className="col-actions">
                        <span className="table-row-actions">
                          {c.state === "running" ? (
                            <ActionButton
                              size="sm"
                              variant="secondary"
                              onClick={() => store.openContainerWorkbench(host.id, target)}
                            >
                              进终端
                            </ActionButton>
                          ) : (
                            <ActionButton
                              size="sm"
                              variant="ghost"
                              onClick={() => onTriggerUnitAction("docker", "start", target)}
                            >
                              启动
                            </ActionButton>
                          )}
                          <ActionButton
                            size="sm"
                            variant="ghost"
                            onClick={() => onTriggerUnitAction("docker", "restart", target)}
                          >
                            重启
                          </ActionButton>
                          <ActionButton
                            size="sm"
                            variant="ghost"
                            onClick={() => onTriggerUnitAction("docker", "stop", target)}
                          >
                            停止
                          </ActionButton>
                          <ActionButton size="sm" variant="ghost" onClick={() => onViewUnitLog("docker", target)}>
                            日志
                          </ActionButton>
                          {c.state !== "running" ? (
                            <ActionButton size="sm" variant="ghost" onClick={() => setRemoveTarget(target)}>
                              移除
                            </ActionButton>
                          ) : null}
                        </span>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {lastOutput ? (
        <div className="sunken-groove" style={{ padding: "var(--space-3) var(--space-4)" }}>
          <div className="workspace-stack">
            <div className="toolbar-row">
              <strong>{lastOutput.title}</strong>
              <StatusBadge
                tone={lastOutput.result.exit_code === 0 ? "ok" : "danger"}
                label={`退出码 ${lastOutput.result.exit_code}`}
              />
              <span className="toolbar-spacer" />
              <ActionButton size="sm" variant="ghost" onClick={() => setLastOutput(null)}>
                收起
              </ActionButton>
            </div>
            <pre className="log-terminal">{lastOutput.result.output || "(无输出)"}</pre>
          </div>
        </div>
      ) : null}

      <ConfirmDialog
        open={Boolean(removeTarget)}
        danger
        title="移除已停止容器"
        items={removeTarget ? [`${host.name} · docker rm ${removeTarget}`] : []}
        consequence="仅移除已停止容器的可写层，不会加 -v 删除持久化数据卷。"
        confirmLabel="确认移除"
        busy={busyKey === `rm:${removeTarget}`}
        onCancel={() => setRemoveTarget(null)}
        onConfirm={() => {
          const target = removeTarget;
          if (!target) return;
          setBusyKey(`rm:${target}`);
          void berthApi
            .controlSSHHostUnit(host.id, "docker", "rm", target, true)
            .then(() => {
              setRemoveTarget(null);
              store.showToast(`已移除容器 ${target}`);
              onRefreshOps();
            })
            .catch((err) => setLocalError(classifyError(err as Error)))
            .finally(() => setBusyKey(null));
        }}
      />
    </div>
  );
}
