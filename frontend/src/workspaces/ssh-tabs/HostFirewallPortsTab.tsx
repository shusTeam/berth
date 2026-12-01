import { useCallback, useEffect, useState } from "react";
import { berthApi, classifyError, type StructuredUIError } from "../../api/client";
import type { SSHFirewallOverview, SSHHostOpsSnapshot, SSHHostView } from "../../api/types";
import { useBerthStore } from "../../state/BerthStore";
import { Select, TextField } from "../../ui/controls";
import {
  ActionButton,
  EmptyState,
  FeedbackBanner,
  SkeletonRows,
  StatusBadge,
  SurfacePanel,
} from "../../ui/primitives";

export function HostFirewallPortsTab({
  host,
  ops,
  opsLoading,
  onRefreshOps,
}: {
  host: SSHHostView;
  ops?: SSHHostOpsSnapshot;
  opsLoading: boolean;
  onRefreshOps: () => void;
}) {
  const store = useBerthStore();
  const [fw, setFw] = useState<SSHFirewallOverview | null>(null);
  const [fwLoading, setFwLoading] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [localError, setLocalError] = useState<StructuredUIError | null>(null);

  const [portSpec, setPortSpec] = useState("");
  const [proto, setProto] = useState("tcp");
  const [opMode, setOpMode] = useState<"allow" | "deny">("allow");

  const loadFirewall = useCallback(async () => {
    setFwLoading(true);
    setLocalError(null);
    try {
      const res = await berthApi.inspectSSHRemoteFirewall(host.id);
      setFw(res);
    } catch (err) {
      setLocalError(classifyError(err as Error));
    } finally {
      setFwLoading(false);
    }
  }, [host.id]);

  useEffect(() => {
    void loadFirewall();
  }, [loadFirewall]);

  const handleApplyRule = async () => {
    if (!portSpec.trim()) return;
    setBusyKey("applyFw");
    setLocalError(null);
    try {
      const next = await berthApi.applySSHFirewallRule(host.id, opMode, portSpec.trim(), proto, 0, true);
      setFw(next);
      setPortSpec("");
      store.showToast(`已${opMode === "allow" ? "放行" : "封禁"}端口 ${portSpec.trim()}/${proto}`);
    } catch (err) {
      setLocalError(classifyError(err as Error));
    } finally {
      setBusyKey(null);
    }
  };

  const handleEnableFirewall = async () => {
    setBusyKey("enableFw");
    setLocalError(null);
    try {
      const next = await berthApi.applySSHFirewallRule(host.id, "enable", "", "tcp", 0, true);
      setFw(next);
      store.showToast(`已自动放行 SSH 端口 ${host.port || 22} 并启用系统防火墙`);
    } catch (err) {
      setLocalError(classifyError(err as Error));
    } finally {
      setBusyKey(null);
    }
  };

  const handleDeleteRule = async (ruleNum: number, targetSpec: string) => {
    setBusyKey(`delFw:${ruleNum || targetSpec}`);
    setLocalError(null);
    try {
      const next = await berthApi.applySSHFirewallRule(host.id, "delete", targetSpec, "tcp", ruleNum, true);
      setFw(next);
      store.showToast("已移除防火墙规则");
    } catch (err) {
      setLocalError(classifyError(err as Error));
    } finally {
      setBusyKey(null);
    }
  };

  const handleTunnelPort = async (port: number, proc: string) => {
    setBusyKey(`map:${port}`);
    setLocalError(null);
    try {
      const tv = await berthApi.startSSHTunnel(
        {
          host_id: host.id,
          remote_host: "127.0.0.1",
          remote_port: port,
          label: `${host.name}:${port}${proc ? ` (${proc})` : ""}`,
        },
        true,
      );
      store.showToast(`已建立安全本地隧道 127.0.0.1:${tv.local_port} -> 远端 :${port}`);
    } catch (err) {
      setLocalError(classifyError(err as Error));
    } finally {
      setBusyKey(null);
    }
  };

  return (
    <div className="workspace-stack">
      <FeedbackBanner error={localError} onDismiss={() => setLocalError(null)} />

      <SurfacePanel
        title="系统防火墙规则（UFW / Firewalld）"
        meta={
          fw
            ? fw.backend === "none"
              ? "未安装 UFW 或 Firewalld"
              : `${fw.backend.toUpperCase()} · ${fw.active ? "已启用" : "未启用"}（SSH 端口 ${fw.ssh_port} 防锁死保护中）`
            : undefined
        }
        actions={
          <>
            {fw && fw.backend !== "none" && !fw.active ? (
              <ActionButton
                size="sm"
                variant="secondary"
                busy={busyKey === "enableFw"}
                onClick={() => void handleEnableFirewall()}
              >
                安全启用防火墙
              </ActionButton>
            ) : null}
            <ActionButton size="sm" variant="ghost" busy={fwLoading} onClick={() => void loadFirewall()}>
              刷新防火墙
            </ActionButton>
          </>
        }
      >
        <div className="workspace-stack">
          {fw && fw.backend !== "none" ? (
            <div className="toolbar-row">
              <Select
                label="规则动作"
                value={opMode}
                onChange={(v) => setOpMode(v as "allow" | "deny")}
                options={[
                  { value: "allow", label: "放行 (ALLOW)" },
                  { value: "deny", label: "拒绝 (DENY)" },
                ]}
              />
              <TextField
                className="tabular-nums"
                style={{ flex: 1 }}
                aria-label="端口或端口段"
                placeholder="输入端口或范围（如 443、8080 或 8000:8010）"
                value={portSpec}
                onChange={(e) => setPortSpec(e.target.value)}
              />
              <Select
                label="协议类型"
                value={proto}
                onChange={setProto}
                options={[
                  { value: "tcp", label: "TCP" },
                  { value: "udp", label: "UDP" },
                  { value: "both", label: "TCP + UDP" },
                ]}
              />
              <ActionButton
                size="sm"
                variant="primary"
                busy={busyKey === "applyFw"}
                disabled={!portSpec.trim()}
                onClick={() => void handleApplyRule()}
              >
                添加规则
              </ActionButton>
            </div>
          ) : null}

          {fwLoading && !fw ? (
            <SkeletonRows rows={3} />
          ) : !fw || fw.backend === "none" ? (
            <EmptyState summary="未检测到系统级 UFW / Firewalld，公网安全组请在云厂商控制台配置或使用下方 SSH 本地隧道免暴露访问。" />
          ) : fw.rules.length === 0 ? (
            <EmptyState summary="当前无显式端口放行规则" />
          ) : (
            <div className="table-scroll">
              <table className="data-table">
                <thead>
                  <tr>
                    <th className="col-num">#</th>
                    <th>端口 / 服务</th>
                    <th className="col-center">策略</th>
                    <th>来源</th>
                    <th className="col-actions">操作</th>
                  </tr>
                </thead>
                <tbody>
                  {fw.rules.map((r, idx) => (
                    <tr key={`${r.number ?? idx}:${r.target}:${r.from}`}>
                      <td className="col-num tabular-nums">{r.number ?? idx + 1}</td>
                      <td className="tabular-nums">
                        <strong>{r.target}</strong>
                        {r.ssh_guard ? <span className="slot-role-pill">当前 SSH</span> : null}
                      </td>
                      <td className="col-center">
                        <StatusBadge tone={r.action === "ALLOW" ? "ok" : "danger"} label={r.action} />
                      </td>
                      <td>
                        <span className="collection-note">{r.from || "Anywhere"}</span>
                      </td>
                      <td className="col-actions">
                        {r.ssh_guard ? (
                          <span className="collection-note">防锁死锁定</span>
                        ) : (
                          <ActionButton
                            size="sm"
                            variant="ghost"
                            busy={busyKey === `delFw:${r.number || r.target}`}
                            onClick={() => void handleDeleteRule(r.number ?? 0, r.target)}
                          >
                            移除
                          </ActionButton>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </SurfacePanel>

      <SurfacePanel
        title="远端活跃监听端口与零公网暴露隧道"
        meta={ops?.sampled_at ? `采样于 ${ops.sampled_at}` : "数据库与面板建议仅监听 127.0.0.1 并用隧道访问"}
        actions={
          <ActionButton size="sm" variant="ghost" busy={opsLoading} onClick={onRefreshOps}>
            刷新监听端口
          </ActionButton>
        }
      >
        {opsLoading && !ops ? (
          <SkeletonRows rows={3} />
        ) : !ops || ops.ports.length === 0 ? (
          <EmptyState summary="尚未采集监听端口" actionLabel="采集端口" onAction={onRefreshOps} />
        ) : (
          <div className="table-scroll">
            <table className="data-table">
              <thead>
                <tr>
                  <th>协议</th>
                  <th>绑定地址</th>
                  <th className="col-num">端口</th>
                  <th>所属进程</th>
                  <th className="col-actions">本地安全映射</th>
                </tr>
              </thead>
              <tbody>
                {ops.ports.map((pt, idx) => {
                  const publicBound = pt.local_addr === "0.0.0.0" || pt.local_addr === "*" || pt.local_addr === "::";
                  return (
                    <tr key={`${pt.proto}:${pt.local_addr}:${pt.port}:${idx}`}>
                      <td>
                        <StatusBadge tone="neutral" label={pt.proto} />
                      </td>
                      <td className="tabular-nums">
                        {pt.local_addr}{" "}
                        {publicBound ? (
                          <StatusBadge tone="warn" label="全网监听" />
                        ) : (
                          <StatusBadge tone="ok" label="仅内网/回环" />
                        )}
                      </td>
                      <td className="col-num tabular-nums">
                        <strong>:{pt.port}</strong>
                      </td>
                      <td>
                        <span className="collection-note">{pt.process || "—"}</span>
                      </td>
                      <td className="col-actions">
                        {pt.proto.startsWith("tcp") ? (
                          <ActionButton
                            size="sm"
                            variant="secondary"
                            busy={busyKey === `map:${pt.port}`}
                            onClick={() => void handleTunnelPort(pt.port, pt.process)}
                          >
                            映射到本地 127.0.0.1
                          </ActionButton>
                        ) : (
                          <span className="collection-note">—</span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </SurfacePanel>
    </div>
  );
}
