import { useCallback, useEffect, useState } from "react";
import { berthApi, classifyError, type StructuredUIError } from "../../api/client";
import type { SSHExecResult, SSHHostView, SSHRemoteSiteItem, SSHSitesOverview } from "../../api/types";
import { useI18n } from "../../i18n";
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
  const { t } = useI18n();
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
      store.showToast(t("ssh.sites.createdToast", { domain: domain.trim() }));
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
      store.showToast(t("ssh.sites.savedToast"));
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
        <strong>{t("ssh.sites.heading")}</strong>
        {gateways.length > 0 ? (
          <span className="slot-role-pill">{t("ssh.sites.installedGateways", { gateways: gateways.join(" / ") })}</span>
        ) : overview ? (
          <span className="collection-note">{t("ssh.sites.bareHostHint")}</span>
        ) : null}
        <span className="toolbar-spacer" />
        <ActionButton size="sm" variant="ghost" busy={loading} onClick={() => void loadSites()}>
          {t("ssh.sites.refreshBtn")}
        </ActionButton>
        <ActionButton size="sm" variant="primary" onClick={() => setCreateOpen((v) => !v)}>
          {createOpen ? t("ssh.sites.collapseWizard") : t("ssh.sites.newProxyBtn")}
        </ActionButton>
      </div>

      <InlineCollapse open={createOpen}>
        <SurfacePanel title={t("ssh.sites.newProxyTitle")}>
          <div className="workspace-stack">
            <div className="host-form-grid">
              <label className="host-form-field">
                <span className="host-form-label">{t("ssh.sites.domainLabel")}</span>
                <TextField
                  aria-label={t("ssh.sites.domainLabel")}
                  placeholder={t("ssh.sites.domainPlaceholder")}
                  value={domain}
                  onChange={(e) => setDomain(e.target.value)}
                />
              </label>
              <label className="host-form-field">
                <span className="host-form-label">{t("ssh.sites.upstreamLabel")}</span>
                <TextField
                  className="tabular-nums"
                  aria-label={t("ssh.sites.upstreamAria")}
                  placeholder={t("ssh.sites.upstreamPlaceholder")}
                  value={upstream}
                  onChange={(e) => setUpstream(e.target.value)}
                />
              </label>
              <div className="host-form-field">
                <span className="host-form-label">{t("ssh.sites.engineLabel")}</span>
                <Select
                  label={t("ssh.sites.engineLabel")}
                  value={engine}
                  onChange={setEngine}
                  options={[
                    { value: "auto", label: t("ssh.sites.engineAuto") },
                    { value: "caddy", label: t("ssh.sites.engineCaddy") },
                    { value: "nginx", label: t("ssh.sites.engineNginx") },
                    { value: "1panel", label: "1Panel OpenResty" },
                    { value: "bt-panel", label: t("ssh.sites.engineBt") },
                  ]}
                />
              </div>
              <div className="host-form-field">
                <span className="host-form-label">{t("ssh.sites.automationLabel")}</span>
                <div className="toolbar-row" style={{ minHeight: "var(--ctrl-md)" }}>
                  <Checkbox
                    checked={autoInstallCaddy}
                    onChange={setAutoInstallCaddy}
                    label={t("ssh.sites.autoInstallCaddy")}
                  />
                  <Checkbox checked={enableWS} onChange={setEnableWS} label={t("ssh.sites.enableWs")} />
                </div>
              </div>
            </div>
            <div className="host-form-footer">
              <ActionButton size="sm" variant="ghost" onClick={() => setCreateOpen(false)}>
                {t("ssh.common.cancel")}
              </ActionButton>
              <ActionButton
                size="sm"
                variant="primary"
                busy={busyKey === "createProxy"}
                disabled={!domain.trim() || !upstream.trim()}
                onClick={() => void handleCreateProxy()}
              >
                {t("ssh.sites.validateApplyBtn")}
              </ActionButton>
            </div>
          </div>
        </SurfacePanel>
      </InlineCollapse>

      <InlineCollapse open={Boolean(editingSite)}>
        {editingSite ? (
          <SurfacePanel
            title={t("ssh.sites.editTitle", { domain: editingSite.site.domain })}
            meta={t("ssh.sites.editMeta", { path: editingSite.site.config_path })}
            actions={
              <>
                <ActionButton size="sm" variant="ghost" onClick={() => setEditingSite(null)}>
                  {t("ssh.common.close")}
                </ActionButton>
                <ActionButton
                  size="sm"
                  variant="primary"
                  busy={busyKey === "saveSiteConfig"}
                  disabled={editingSite.draft === editingSite.content}
                  onClick={() => void saveSiteConfig()}
                >
                  {t("ssh.sites.validateReloadBtn")}
                </ActionButton>
              </>
            }
          >
            <TextAreaField
              rows={12}
              className="project-config-editor tabular-nums"
              aria-label={t("ssh.sites.configAria")}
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
          summary={t("ssh.sites.empty")}
          actionLabel={t("ssh.sites.emptyAction")}
          onAction={() => setCreateOpen(true)}
        />
      ) : (
        <div className="surface-card">
          <div className="table-scroll">
            <table className="data-table">
              <thead>
                <tr>
                  <th>{t("ssh.sites.colDomain")}</th>
                  <th className="col-center">{t("ssh.sites.colGateway")}</th>
                  <th>{t("ssh.sites.colTarget")}</th>
                  <th className="col-center">{t("ssh.sites.colCert")}</th>
                  <th className="col-actions">{t("ssh.common.colActions")}</th>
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
                              ? t("ssh.sites.tlsDaysLeft", { days: site.cert_days_left })
                              : site.engine === "caddy"
                                ? t("ssh.sites.autoHttps")
                                : t("ssh.sites.tlsEnabled")
                          }
                        />
                      ) : (
                        <StatusBadge tone="neutral" label={t("ssh.sites.httpOnly")} />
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
                          {t("ssh.sites.visitBtn")}
                        </ActionButton>
                        <ActionButton
                          size="sm"
                          variant="secondary"
                          busy={busyKey === `read:${site.config_path}`}
                          onClick={() => void openSiteConfig(site)}
                        >
                          {t("ssh.sites.editConfigBtn")}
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
            <strong>{t("ssh.sites.lastOutputTitle")}</strong>
            <StatusBadge
              tone={lastResult.exit_code === 0 ? "ok" : "danger"}
              label={t("ssh.common.exitCode", { code: lastResult.exit_code })}
            />
            <span className="toolbar-spacer" />
            <ActionButton size="sm" variant="ghost" onClick={() => setLastResult(null)}>
              {t("ssh.common.collapse")}
            </ActionButton>
          </div>
          <pre className="log-terminal">{lastResult.output || t("ssh.sites.validatedPlaceholder")}</pre>
        </div>
      ) : null}
    </div>
  );
}
