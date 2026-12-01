import { useCallback, useEffect, useState } from "react";
import { berthApi, classifyError, type StructuredUIError } from "../../api/client";
import type { SSHExecResult, SSHHostView, SSHRemoteSiteItem, SSHSitesOverview } from "../../api/types";
import { useBerthStore } from "../../state/BerthStore";
import { CopyPill } from "../../ui/CopyPill";
import { Checkbox, InlineCollapse, Select, TextAreaField, TextField } from "../../ui/controls";
import {
  ActionButton,
  EmptyState,
  FeedbackBanner,
  SkeletonRows,
  StatusBadge,
  SurfacePanel,
} from "../../ui/primitives";

export function HostSitesProxyTab({ host }: { host: SSHHostView }) {
  const store = useBerthStore();
  const [overview, setOverview] = useState<SSHSitesOverview | null>(null);
  const [loading, setLoading] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [localError, setLocalError] = useState<StructuredUIError | null>(null);
  const [lastResult, setLastResult] = useState<SSHExecResult | null>(null);

  // Create reverse proxy wizard
  const [createOpen, setCreateOpen] = useState(false);
  const [domain, setDomain] = useState("");
  const [upstream, setUpstream] = useState("127.0.0.1:8080");
  const [engine, setEngine] = useState("auto");
  const [autoInstallCaddy, setAutoInstallCaddy] = useState(true);
  const [enableWS, setEnableWS] = useState(true);

  // Config editor
  const [editingSite, setEditingSite] = useState<{ site: SSHRemoteSiteItem; content: string; draft: string } | null>(
    null,
  );

  const loadSites = useCallback(async () => {
    setLoading(true);
    setLocalError(null);
    try {
      const res = await berthApi.listSSHRemoteSites(host.id);
      setOverview(res);
    } catch (err) {
      setLocalError(classifyError(err as Error));
    } finally {
      setLoading(false);
    }
  }, [host.id]);

  useEffect(() => {
    void loadSites();
  }, [loadSites]);

  const handleCreateProxy = async () => {
    setBusyKey("createProxy");
    setLocalError(null);
    try {
      const res = await berthApi.createSSHReverseProxySite(
        host.id,
        {
          domain: domain.trim(),
          upstream: upstream.trim(),
          engine,
          auto_install_caddy: autoInstallCaddy,
          enable_websocket: enableWS,
        },
        true,
      );
      setLastResult(res);
      setCreateOpen(false);
      setDomain("");
      store.showToast(`站点反代 ${domain.trim()} 已生效`);
      await loadSites();
    } catch (err) {
      setLocalError(classifyError(err as Error));
    } finally {
      setBusyKey(null);
    }
  };

  const openSiteConfig = async (site: SSHRemoteSiteItem) => {
    setBusyKey(`read:${site.config_path}`);
    setLocalError(null);
    try {
      const fc = await berthApi.readSSHRemoteFile(host.id, site.config_path);
      setEditingSite({ site, content: fc.content, draft: fc.content });
    } catch (err) {
      setLocalError(classifyError(err as Error));
    } finally {
      setBusyKey(null);
    }
  };

  const saveSiteConfig = async () => {
    if (!editingSite) return;
    setBusyKey("saveSiteConfig");
    setLocalError(null);
    try {
      const res = await berthApi.saveSSHRemoteSiteConfig(
        host.id,
        editingSite.site.config_path,
        editingSite.site.engine,
        editingSite.draft,
        true,
      );
      setLastResult(res);
      setEditingSite(null);
      store.showToast("网关语法校验通过并已平滑重载（旧版已备份 .berth-bak）");
      await loadSites();
    } catch (err) {
      setLocalError(classifyError(err as Error));
    } finally {
      setBusyKey(null);
    }
  };

  const gateways = overview?.gateways ?? [];
  const sites = overview?.sites ?? [];

  return (
    <div className="workspace-stack">
      <FeedbackBanner error={localError} onDismiss={() => setLocalError(null)} />

      <div className="toolbar-row">
        <strong>域名反代、静态站与 SSL 证书</strong>
        {gateways.length > 0 ? (
          <span className="slot-role-pill">已装网关：{gateways.join(" / ")}</span>
        ) : overview ? (
          <span className="collection-note">纯净裸机（新建反代时可一键安装 Caddy 自动签发 HTTPS）</span>
        ) : null}
        <span className="toolbar-spacer" />
        <ActionButton size="sm" variant="ghost" busy={loading} onClick={() => void loadSites()}>
          刷新站点
        </ActionButton>
        <ActionButton size="sm" variant="primary" onClick={() => setCreateOpen((v) => !v)}>
          {createOpen ? "收起向导" : "+ 新建反代与自动 HTTPS"}
        </ActionButton>
      </div>

      <InlineCollapse open={createOpen}>
        <SurfacePanel title="新建域名反向代理与自动 HTTPS">
          <div className="workspace-stack">
            <div className="host-form-grid">
              <label className="host-form-field">
                <span className="host-form-label">绑定域名</span>
                <TextField
                  aria-label="绑定域名"
                  placeholder="如 api.example.com"
                  value={domain}
                  onChange={(e) => setDomain(e.target.value)}
                />
              </label>
              <label className="host-form-field">
                <span className="host-form-label">本机或容器上游地址</span>
                <TextField
                  className="tabular-nums"
                  aria-label="上游地址"
                  placeholder="127.0.0.1:8080 或仅填端口 8080"
                  value={upstream}
                  onChange={(e) => setUpstream(e.target.value)}
                />
              </label>
              <div className="host-form-field">
                <span className="host-form-label">网关引擎</span>
                <Select
                  label="网关引擎"
                  value={engine}
                  onChange={setEngine}
                  options={[
                    { value: "auto", label: "自动适配已有网关（优先 Caddy）" },
                    { value: "caddy", label: "Caddy（全自动 Let's Encrypt HTTPS）" },
                    { value: "nginx", label: "系统 Nginx (/etc/nginx/conf.d)" },
                    { value: "1panel", label: "1Panel OpenResty" },
                    { value: "bt-panel", label: "宝塔 Nginx (/www/server/panel/vhost)" },
                  ]}
                />
              </div>
              <div className="host-form-field">
                <span className="host-form-label">自动化选项</span>
                <div className="toolbar-row" style={{ minHeight: "var(--ctrl-md)" }}>
                  <Checkbox
                    checked={autoInstallCaddy}
                    onChange={setAutoInstallCaddy}
                    label="未装网关时自动安装 Caddy"
                  />
                  <Checkbox checked={enableWS} onChange={setEnableWS} label="开启 WebSocket 透传" />
                </div>
              </div>
            </div>
            <div className="host-form-footer">
              <ActionButton size="sm" variant="ghost" onClick={() => setCreateOpen(false)}>
                取消
              </ActionButton>
              <ActionButton
                size="sm"
                variant="primary"
                busy={busyKey === "createProxy"}
                disabled={!domain.trim() || !upstream.trim()}
                onClick={() => void handleCreateProxy()}
              >
                校验语法并立即启用
              </ActionButton>
            </div>
          </div>
        </SurfacePanel>
      </InlineCollapse>

      <InlineCollapse open={Boolean(editingSite)}>
        {editingSite ? (
          <SurfacePanel
            title={`编辑站点配置 · ${editingSite.site.domain}`}
            meta={`${editingSite.site.config_path} · 校验失败自动回滚 .berth-bak`}
            actions={
              <>
                <ActionButton size="sm" variant="ghost" onClick={() => setEditingSite(null)}>
                  关闭
                </ActionButton>
                <ActionButton
                  size="sm"
                  variant="primary"
                  busy={busyKey === "saveSiteConfig"}
                  disabled={editingSite.draft === editingSite.content}
                  onClick={() => void saveSiteConfig()}
                >
                  语法校验并热重载
                </ActionButton>
              </>
            }
          >
            <TextAreaField
              rows={12}
              className="project-config-editor tabular-nums"
              aria-label="站点网关配置内容"
              value={editingSite.draft}
              onChange={(e) => setEditingSite((cur) => (cur ? { ...cur, draft: e.target.value } : null))}
              spellCheck={false}
            />
          </SurfacePanel>
        ) : null}
      </InlineCollapse>

      {loading && !overview ? (
        <SkeletonRows rows={3} />
      ) : sites.length === 0 ? (
        <EmptyState
          summary="未在 Caddy / Nginx / 1Panel / 宝塔配置目录中检测到站点"
          actionLabel="+ 新建第一个自动 HTTPS 反代站点"
          onAction={() => setCreateOpen(true)}
        />
      ) : (
        <div className="surface-card">
          <div className="table-scroll">
            <table className="data-table">
              <thead>
                <tr>
                  <th>域名</th>
                  <th className="col-center">网关</th>
                  <th>反代目标 / 静态目录</th>
                  <th className="col-center">HTTPS 证书</th>
                  <th className="col-actions">操作</th>
                </tr>
              </thead>
              <tbody>
                {sites.map((site) => (
                  <tr key={`${site.domain}:${site.config_path}`}>
                    <td>
                      <strong>{site.domain}</strong>
                      <div className="collection-note">{site.config_path}</div>
                    </td>
                    <td className="col-center">
                      <StatusBadge
                        tone={site.engine === "caddy" ? "ok" : site.engine === "1panel" || site.engine === "bt-panel" ? "info" : "neutral"}
                        label={site.engine}
                      />
                    </td>
                    <td>
                      <CopyPill label={site.target || "—"} value={site.target || site.config_path} />
                    </td>
                    <td className="col-center">
                      {site.tls_enabled ? (
                        <StatusBadge
                          tone={
                            site.cert_days_left !== undefined && site.cert_days_left <= 14
                              ? "warn"
                              : "ok"
                          }
                          label={
                            site.cert_days_left !== undefined
                              ? `TLS · 剩 ${site.cert_days_left} 天`
                              : site.engine === "caddy"
                                ? "自动 HTTPS"
                                : "已启用 TLS"
                          }
                        />
                      ) : (
                        <StatusBadge tone="neutral" label="仅 HTTP" />
                      )}
                    </td>
                    <td className="col-actions">
                      <span className="table-row-actions">
                        <ActionButton
                          size="sm"
                          variant="ghost"
                          onClick={() =>
                            void berthApi
                              .launchOpener(
                                "system",
                                host.project_id ?? "",
                                "",
                                0,
                                host.id,
                                `${site.tls_enabled ? "https" : "http"}://${site.domain}`,
                              )
                              .catch((e) => setLocalError(classifyError(e as Error)))
                          }
                        >
                          访问
                        </ActionButton>
                        <ActionButton
                          size="sm"
                          variant="secondary"
                          busy={busyKey === `read:${site.config_path}`}
                          onClick={() => void openSiteConfig(site)}
                        >
                          编辑配置
                        </ActionButton>
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {lastResult ? (
        <div className="sunken-groove" style={{ padding: "var(--space-3) var(--space-4)" }}>
          <div className="toolbar-row">
            <strong>网关校验与重载输出</strong>
            <StatusBadge tone={lastResult.exit_code === 0 ? "ok" : "danger"} label={`退出码 ${lastResult.exit_code}`} />
            <span className="toolbar-spacer" />
            <ActionButton size="sm" variant="ghost" onClick={() => setLastResult(null)}>
              收起
            </ActionButton>
          </div>
          <pre className="log-terminal">{lastResult.output || "(校验通过)"}</pre>
        </div>
      ) : null}
    </div>
  );
}
