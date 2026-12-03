import { useEffect, useMemo, useState } from "react";
import { berthApi, classifyError, onDesktopEvent, type StructuredUIError } from "../api/client";
import { describeHostLiveState, HostStatusPill } from "../charts/HostVitalMiniBars";
import { useI18n } from "../i18n";
import { useBerthStore } from "../state/BerthStore";
import { IconTile } from "../ui/controls";
import { ActionButton, CompactWindowBar, FeedbackBanner, StatusBadge, TagPill, Tooltip } from "../ui/primitives";
import {
  describeHostEnvTooltip,
  describeHostExpiry,
  describeHostProbeTooltip,
  HostsWorkspace,
} from "./SSHWorkspace";

/**
 * 独立远程主机全栈运维窗口（/?view=host&id=...&tab=...）：
 * 支持多台 VPS 多窗口并排盯盘、置顶常驻，以及顶栏一键「↙ 收回主窗」无缝归位至主窗口右侧操作栏。
 */
export function HostWindowApp({
  hostId,
  initialTab,
  initialTitle,
}: {
  hostId: string;
  initialTab?: string | null;
  initialTitle?: string | null;
}) {
  const { t } = useI18n();
  const store = useBerthStore();
  const [tab, setTab] = useState<string>(() => initialTab || "overview");
  const [localError, setLocalError] = useState<StructuredUIError | null>(null);

  const { refreshSSH, refreshFleet, refreshActivityData } = store;
  useEffect(() => {
    void refreshSSH();
    void refreshFleet(false);
    void refreshActivityData();
  }, [hostId, refreshSSH, refreshFleet, refreshActivityData]);

  useEffect(() => {
    return onDesktopEvent<{ host_id?: string; tab?: string }>("host-window:navigate", (payload) => {
      if (payload.host_id === hostId && payload.tab) {
        setTab(payload.tab);
      }
    });
  }, [hostId]);

  const host = useMemo(
    () => (store.sshHosts ?? []).find((h) => h.id === hostId) ?? null,
    [store.sshHosts, hostId],
  );
  const probe = host ? store.sshProbes[host.id] : undefined;
  const live = host ? describeHostLiveState(host, probe) : null;
  const expiryInfo = host ? describeHostExpiry(host) : null;
  const title = host?.name || initialTitle || hostId;

  return (
    <main className="activity-window">
      <CompactWindowBar
        leading={<IconTile icon="server" dotTone={live?.tone ?? "neutral"} />}
        title={title}
        tag={
          host ? (
            <span className="toolbar-row">
              <TagPill
                tone={host.env_tag === "prod" ? "indigo" : "neutral"}
                label={host.env_tag === "prod" ? t("ssh.env.prod") : host.env_tag === "staging" ? t("ssh.env.staging") : t("ssh.env.dev")}
                title={describeHostEnvTooltip(host.env_tag, host.require_confirm)}
              />
              {expiryInfo?.urgent ? (
                <StatusBadge tone={expiryInfo.tone} label={expiryInfo.label} tooltip={expiryInfo.tooltip} />
              ) : null}
              <Tooltip label={describeHostProbeTooltip(host, probe)}>
                <span style={{ display: "inline-flex" }}>
                  <HostStatusPill host={host} probe={probe} />
                </span>
              </Tooltip>
            </span>
          ) : undefined
        }
        dockBackTarget={{
          workspace: "hosts",
          entity_type: "host",
          entity_id: hostId,
          tab,
          title,
        }}
        actions={
          host ? (
            <>
              <ActionButton
                size="sm"
                variant="ghost"
                title={t("ssh.window.openSftpTitle")}
                onClick={() =>
                  void berthApi
                    .openSSHSFTPWindow(host.id)
                    .catch((e) => setLocalError(classifyError(e as Error)))
                }
              >
                {t("ssh.common.dualSftp")}
              </ActionButton>
              <ActionButton
                size="sm"
                variant="secondary"
                title={t("ssh.window.openTerminalTitle")}
                onClick={() =>
                  void berthApi
                    .openSSHTerminalWindow(host.id)
                    .catch((e) => setLocalError(classifyError(e as Error)))
                }
              >
                {t("ssh.window.standaloneTerminal")}
              </ActionButton>
            </>
          ) : undefined
        }
      />
      <div className="activity-window-body">
        <div className="project-window-tab-scroll">
          <FeedbackBanner error={localError} onDismiss={() => setLocalError(null)} />
          <HostsWorkspace
            standaloneHostId={hostId}
            standaloneTab={tab}
            onStandaloneTabChange={setTab}
          />
        </div>
      </div>
    </main>
  );
}
