import { useEffect, useMemo, useState } from "react";
import { onDesktopEvent, type StructuredUIError } from "../../api/client";
import { describeHostLiveState, HostStatusPill } from "./shared/hostLiveState";

import { useHosts } from "../../state/hosts";
import { useProjects } from "../../state/projects";
import { useActivity } from "../../state/activity";
import { IconTile } from "../../ui/data";
import { CompactWindowBar } from "../../ui/shell";
import { StatusBadge, TagPill } from "../../ui/readouts";
import { FeedbackBanner, Tooltip } from "../../ui/overlays";
import { describeHostEnvTooltip, describeHostExpiry, describeHostProbeTooltip } from "./shared/hostUtils";
import { HostInspector } from "./inspector/HostInspector";
import { useI18n } from "../../i18n";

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
  const hostsStore = useHosts();
  const projectsStore = useProjects();
  const activityStore = useActivity();
  const [tab, setTab] = useState<string>(() => initialTab || "overview");
  const [localError, setLocalError] = useState<StructuredUIError | null>(null);

  const { refreshSSH } = hostsStore;
  const { refreshFleet } = projectsStore;
  const { refreshActivityData } = activityStore;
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
    () => (hostsStore.sshHosts ?? []).find((h) => h.id === hostId) ?? null,
    [hostsStore.sshHosts, hostId],
  );
  const probe = host ? hostsStore.sshProbes[host.id] : undefined;
  const live = host ? describeHostLiveState(host, probe) : null;
  const expiryInfo = host ? describeHostExpiry(host) : null;
  const title = host?.name || initialTitle || hostId;

  return (
    <main className="activity-window hs-hostwin">
      <CompactWindowBar
        leading={<IconTile icon="server" dotTone={live?.tone ?? "neutral"} />}
        title={title}
        tag={
          host ? (
            <span className="toolbar-row">
              <TagPill
                tone={host.env_tag === "prod" ? "warn" : "neutral"}
                label={host.env_tag === "prod" ? t("ssh.env.prod") : host.env_tag === "staging" ? t("ssh.env.staging") : t("ssh.env.dev")}
                title={describeHostEnvTooltip(host.env_tag, host.require_confirm)}
              />
              {expiryInfo?.urgent ? (
                <StatusBadge tone={expiryInfo.tone} label={expiryInfo.label} tooltip={expiryInfo.tooltip} />
              ) : null}
              <Tooltip label={describeHostProbeTooltip(host, probe)}>
                <span className="hs-inline-flex">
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
      />
      <div className="activity-window-body">
        <div className="project-window-tab-scroll">
          <FeedbackBanner error={localError} onDismiss={() => setLocalError(null)} />
          <HostInspector
            hostId={hostId}
            initialSubTab={tab}
            onTabChange={setTab}
            standalone
          />
        </div>
      </div>
    </main>
  );
}
