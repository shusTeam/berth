import { useCallback, useEffect, useState } from "react";
import { berthApi, classifyError, type StructuredUIError } from "../api/client";
import type {
  SSHKnownHostEntryView,
  SSHManagedKeyInfo,
  SSHTunnelView,
} from "../api/types";
import { shortenMiddlePath } from "../api/viewModels";
import { useBerthStore } from "../state/BerthStore";
import { CopyPill } from "../ui/CopyPill";
import { Select, TextField } from "../ui/controls";
import {
  ActionButton,
  ConfirmDialog,
  EmptyState,
  FeedbackBanner,
  InlineActivity,
  StatusBadge,
  SurfacePanel,
} from "../ui/primitives";
import { formatRemoteBytes } from "./sshFormatting";

export function SSHVaultKeychainPanel({ onClose }: { onClose?: () => void }) {
  const store = useBerthStore();
  const [keys, setKeys] = useState<SSHManagedKeyInfo[] | null>(null);
  const [knownHosts, setKnownHosts] = useState<SSHKnownHostEntryView[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<StructuredUIError | null>(null);
  const [removeTarget, setRemoveTarget] = useState<SSHKnownHostEntryView | null>(null);

  const loadAll = useCallback(async () => {
    setBusy(true);
    setErr(null);
    try {
      const [k, kh] = await Promise.all([
        berthApi.listSSHManagedKeys(),
        berthApi.listSSHKnownHosts(),
      ]);
      setKeys(k);
      setKnownHosts(kh);
    } catch (e) {
      setErr(classifyError(e as Error));
    } finally {
      setBusy(false);
    }
  }, []);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  return (
    <SurfacePanel
      title="SSH 钥匙串与受信任主机指纹 (known_hosts)"
      actions={
        <>
          <ActionButton
            size="sm"
            variant="secondary"
            onClick={async () => {
              try {
                const imported = await berthApi.pickAndImportSSHKey("");
                if (imported) {
                  store.showToast(`已导入托管密钥 ${imported.file_name}`);
                  await loadAll();
                }
              } catch (e) {
                setErr(classifyError(e as Error));
              }
            }}
          >
            导入私钥文件
          </ActionButton>
          <ActionButton size="sm" variant="ghost" busy={busy} onClick={() => void loadAll()}>
            刷新
          </ActionButton>
          {onClose ? (
            <ActionButton size="sm" variant="ghost" onClick={onClose}>
              收起
            </ActionButton>
          ) : null}
        </>
      }
    >
      <div className="workspace-stack">
        <FeedbackBanner error={err} onDismiss={() => setErr(null)} />
        {busy && !keys ? (
          <InlineActivity label="正在读取本机 SSH 密钥与 known_hosts 指纹…" />
        ) : (
          <>
            <div>
              <strong>本机密钥清单 ({keys?.length ?? 0})</strong>
              <span className="collection-note" style={{ marginLeft: "var(--space-2)" }}>
                仅展示公钥指纹与路径，绝不暴露私钥原文
              </span>
            </div>
            {!keys || keys.length === 0 ? (
              <EmptyState summary="未发现托管私钥或 ~/.ssh 公钥对" />
            ) : (
              <div className="table-scroll">
                <table className="data-table">
                  <thead>
                    <tr>
                      <th>密钥名称</th>
                      <th>算法与指纹</th>
                      <th>关联主机</th>
                      <th style={{ textAlign: "right" }}>公钥复制</th>
                    </tr>
                  </thead>
                  <tbody>
                    {keys.map((k) => (
                      <tr key={k.path}>
                        <td>
                          <div className="toolbar-row">
                            <strong>{k.name}</strong>
                            <StatusBadge tone={k.managed ? "ok" : "neutral"} label={k.managed ? "Berth 托管" : "~/.ssh"} />
                          </div>
                          <div className="collection-note">{shortenMiddlePath(k.path, 42)}</div>
                        </td>
                        <td>
                          <code className="collection-note">{k.key_type || "SSH Key"}</code>
                          <div className="collection-note tabular-nums">{k.fingerprint || "加密私钥（需口令解锁）"}</div>
                        </td>
                        <td>
                          {k.used_by.length > 0 ? k.used_by.join("、") : <span className="collection-note">未绑定</span>}
                        </td>
                        <td style={{ textAlign: "right" }}>
                          {k.public_key ? <CopyPill label="复制公钥" value={k.public_key} /> : <span className="collection-note">—</span>}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}

            <div>
              <strong>已记录主机指纹 known_hosts ({knownHosts?.length ?? 0})</strong>
            </div>
            {!knownHosts || knownHosts.length === 0 ? (
              <EmptyState summary="known_hosts 暂无记录" />
            ) : (
              <div className="table-scroll">
                <table className="data-table">
                  <thead>
                    <tr>
                      <th>主机记录</th>
                      <th>密钥类型</th>
                      <th>SHA256 指纹</th>
                      <th style={{ textAlign: "right" }}>操作</th>
                    </tr>
                  </thead>
                  <tbody>
                    {knownHosts.map((kh) => (
                      <tr key={`${kh.line_number}-${kh.fingerprint}`}>
                        <td>
                          <strong>{kh.hosts}</strong>
                          <span className="collection-note tabular-nums" style={{ marginLeft: "var(--space-2)" }}>
                            #{kh.line_number}
                          </span>
                        </td>
                        <td><code>{kh.key_type}</code></td>
                        <td><code className="collection-note tabular-nums">{kh.fingerprint}</code></td>
                        <td style={{ textAlign: "right" }}>
                          <ActionButton size="sm" variant="ghost" onClick={() => setRemoveTarget(kh)}>
                            移除指纹
                          </ActionButton>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </>
        )}
      </div>

      <ConfirmDialog
        open={Boolean(removeTarget)}
        title="移除 known_hosts 主机指纹"
        items={removeTarget ? [`${removeTarget.hosts} (${removeTarget.fingerprint})`] : []}
        consequence="移除前将写入预写式 Journal 备份；下次连接该主机时会重新提示核验主机指纹。"
        confirmLabel="确认移除"
        onCancel={() => setRemoveTarget(null)}
        onConfirm={() => {
          const t = removeTarget;
          setRemoveTarget(null);
          if (!t) return;
          void berthApi
            .removeSSHKnownHost(t.line_number, t.fingerprint, true)
            .then(() => {
              store.showToast("已移除主机指纹记录");
              void loadAll();
            })
            .catch((e) => setErr(classifyError(e as Error)));
        }}
      />
    </SurfacePanel>
  );
}

export function SSHVaultTunnelsPanel({
  onClose,
  initialHostId,
}: {
  onClose?: () => void;
  initialHostId?: string;
}) {
  const store = useBerthStore();
  const hosts = store.sshHosts ?? [];
  const [tunnels, setTunnels] = useState<SSHTunnelView[]>([]);
  const [hostId, setHostId] = useState(initialHostId || hosts[0]?.id || "");
  const [remoteHost, setRemoteHost] = useState("127.0.0.1");
  const [remotePort, setRemotePort] = useState("");
  const [localPort, setLocalPort] = useState("");
  const [label, setLabel] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<StructuredUIError | null>(null);

  const loadTunnels = useCallback(async () => {
    try {
      setTunnels(await berthApi.listSSHTunnels());
    } catch (e) {
      setErr(classifyError(e as Error));
    }
  }, []);

  useEffect(() => {
    void loadTunnels();
  }, [loadTunnels]);

  useEffect(() => {
    if (!hostId && hosts.length > 0) setHostId(hosts[0].id);
  }, [hostId, hosts]);

  return (
    <SurfacePanel
      title="SSH 本地安全端口转发 (仅绑定 127.0.0.1)"
      actions={
        <>
          <ActionButton size="sm" variant="ghost" onClick={() => void loadTunnels()}>
            刷新
          </ActionButton>
          {onClose ? (
            <ActionButton size="sm" variant="ghost" onClick={onClose}>
              收起
            </ActionButton>
          ) : null}
        </>
      }
    >
      <div className="workspace-stack">
        <FeedbackBanner error={err} onDismiss={() => setErr(null)} />
        <span className="collection-note">
          通过常驻 SSH 连接池将远端内网数据库、Redis 或管理面板映射至本机 <code>127.0.0.1</code> 回环地址，绝不向局域网暴露监听端口。
        </span>

        {hosts.length > 0 ? (
          <div className="toolbar-row">
            <Select
              label="选择跳板或目标主机"
              value={hostId}
              options={hosts.map((h) => ({ value: h.id, label: h.name }))}
              onChange={setHostId}
            />
            <TextField
              aria-label="隧道远端目标地址"
              placeholder="远端内网地址 (默认 127.0.0.1)"
              style={{ width: "var(--col-actions)" }}
              value={remoteHost}
              onChange={(e) => setRemoteHost(e.target.value)}
            />
            <TextField
              type="number"
              aria-label="隧道远端目标端口"
              placeholder="远端端口 如 6379"
              style={{ width: "var(--col-metric)" }}
              value={remotePort}
              onChange={(e) => setRemotePort(e.target.value)}
            />
            <TextField
              type="number"
              aria-label="隧道本机回环端口"
              placeholder="本地端口 (留空自动分配)"
              style={{ width: "var(--col-actions)" }}
              value={localPort}
              onChange={(e) => setLocalPort(e.target.value)}
            />
            <TextField
              aria-label="隧道备注标签"
              placeholder="可选标签"
              style={{ width: "var(--col-metric)" }}
              value={label}
              onChange={(e) => setLabel(e.target.value)}
            />
            <ActionButton
              size="sm"
              variant="primary"
              busy={busy}
              onClick={async () => {
                const rp = Number.parseInt(remotePort.trim(), 10);
                const lp = Number.parseInt(localPort.trim(), 10) || 0;
                if (!hostId || !Number.isFinite(rp) || rp <= 0) {
                  setErr({ kind: "business", message: "请选择远程主机并输入有效的远端端口（1–65535）" });
                  return;
                }
                setBusy(true);
                setErr(null);
                try {
                  const created = await berthApi.startSSHTunnel(
                    {
                      host_id: hostId,
                      remote_host: remoteHost.trim() || "127.0.0.1",
                      remote_port: rp,
                      local_port: lp > 0 ? lp : undefined,
                      label: label.trim() || undefined,
                    },
                    true,
                  );
                  setRemotePort("");
                  setLocalPort("");
                  setLabel("");
                  store.showToast(`隧道已就绪：${created.local_addr} → ${created.remote_addr}`);
                  await loadTunnels();
                } catch (e) {
                  setErr(classifyError(e as Error));
                } finally {
                  setBusy(false);
                }
              }}
            >
              开启本地转发
            </ActionButton>
          </div>
        ) : null}

        {tunnels.length === 0 ? (
          <EmptyState summary="当前没有活跃的 SSH 本地端口转发隧道" />
        ) : (
          <div className="table-scroll">
            <table className="data-table">
              <thead>
                <tr>
                  <th>主机 / 标签</th>
                  <th>本机回环地址</th>
                  <th>远端目标</th>
                  <th style={{ textAlign: "right" }}>连接 / 流量</th>
                  <th style={{ textAlign: "right" }}>操作</th>
                </tr>
              </thead>
              <tbody>
                {tunnels.map((t) => (
                  <tr key={t.id}>
                    <td>
                      <strong>{t.host_name}</strong>
                      {t.label ? <div className="collection-note">{t.label}</div> : null}
                    </td>
                    <td><CopyPill value={t.local_addr} /></td>
                    <td><code className="tabular-nums">{t.remote_addr}</code></td>
                    <td className="tabular-nums" style={{ textAlign: "right" }}>
                      {t.active_conns} 活跃 · {formatRemoteBytes(t.bytes_transferred)}
                    </td>
                    <td style={{ textAlign: "right" }}>
                      <div className="toolbar-row" style={{ justifyContent: "flex-end" }}>
                        <ActionButton
                          size="sm"
                          variant="ghost"
                          onClick={() => void berthApi.openLocalURL(t.local_port).catch((e) => setErr(classifyError(e as Error)))}
                        >
                          浏览器打开
                        </ActionButton>
                        <ActionButton
                          size="sm"
                          variant="ghost"
                          onClick={async () => {
                            await berthApi.stopSSHTunnel(t.id);
                            await loadTunnels();
                          }}
                        >
                          停止
                        </ActionButton>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </SurfacePanel>
  );
}
