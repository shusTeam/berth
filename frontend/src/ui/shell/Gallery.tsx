import { useState, type ReactNode } from "react";
import { ViewStage } from "./ViewStage";
import { TitleBar } from "./TitleBar";
import { CompactWindowBar } from "./CompactWindowBar";
import { NavRail } from "./NavRail";
import { StatusBar } from "./StatusBar";
import type { HeaderSummary } from "../../api/types";
import { ActionButton, MorphIcon } from "../buttons";
import { GalleryRow, GallerySection } from "../../gallery/layout";

const summary: HeaderSummary = {
  version: "0.9.0",
  platform: "windows",
  running_count: 6,
  unreg_count: 2,
  conflict_count: 1,
  hot_free_gb: 210,
  min_free_gb: 80,
  placement_state: "ok",
  sync_ready: true,
  sync_ahead: 0,
  sync_behind: 0,
  config_error_cnt: 1,
};

const subTabs = [
  { value: "library", label: "主机库" },
  { value: "terminal", label: "终端", badge: 2 },
  { value: "monitor", label: "监控墙" },
  { value: "sftp", label: "SFTP" },
];

function StripRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div style={{ display: "grid", gap: 7, minWidth: 0 }}>
      <span style={{ color: "var(--color-muted)", fontSize: 12 }}>{label}</span>
      <div className="shell-gallery-strip" style={{ minWidth: 0, border: "1px solid var(--mat-border-hairline)" }}>
        {children}
      </div>
    </div>
  );
}

function TitleBarSample({
  collapsed = false,
  withTabs = true,
  rightDockOpen = false,
  rightDockDisabled = false,
}: {
  collapsed?: boolean;
  withTabs?: boolean;
  rightDockOpen?: boolean;
  rightDockDisabled?: boolean;
}) {
  const [tab, setTab] = useState("library");
  return (
    <div style={{ minWidth: 0, background: "var(--mat-chrome)" }}>
      <TitleBar
        activeWorkspace="hosts"
        breadcrumb={{ currentLabel: "远程主机", subtitleHint: "主机库、终端、监控墙与文件" }}
        subTabs={withTabs ? subTabs : undefined}
        activeSubTab={withTabs ? tab : undefined}
        onSelectSubTab={withTabs ? setTab : undefined}
        sidebarCollapsed={collapsed}
        onToggleSidebar={() => undefined}
        rightDockOpen={rightDockOpen}
        rightDockDisabled={rightDockDisabled}
        onToggleRightDock={() => undefined}
        onOpenPalette={() => undefined}
        onOpenActivity={() => undefined}
        runningTasksCount={2}
        runningTasksPct={63}
        pendingApprovalsCount={1}
        summary={summary}
        maximised={false}
        onMinimise={() => undefined}
        onToggleMaximise={() => undefined}
        onHideToTray={() => undefined}
      />
    </div>
  );
}

function NavShellSample({ collapsed = false }: { collapsed?: boolean }) {
  return (
    <div
      className="app-shell"
      data-rail-collapsed={collapsed ? "true" : undefined}
      style={{ width: collapsed ? 181 : 321, height: 421, flex: "none", border: "1px solid var(--mat-border-hairline)" }}
    >
      <NavRail active="hosts" collapsed={collapsed} summary={summary} pluginCount={4} onSelect={() => undefined} />
      <div className="shell-stage-split">
        <div className="center-stage-row">
          <main className="workspace-main">
            <div className="workspace-container">
              <div style={{ padding: "var(--page-gutter)", color: "var(--color-muted)" }}>
                {collapsed ? "窄轨 57px" : "展开导航"}
              </div>
            </div>
          </main>
        </div>
      </div>
    </div>
  );
}

export function ShellGallery() {
  const [stage, setStage] = useState("first");
  return (
    <GallerySection title="shell" note="桌面壳层：标题栏、导航轨、状态栏、紧凑窗口条与视图舞台。WindowThemeSync 会订阅桌面事件并改写全局主题，样板页跳过。">
      <StripRow label="TitleBar">
        <TitleBarSample rightDockOpen />
      </StripRow>
      <StripRow label="TitleBar 窄轨">
        <TitleBarSample collapsed rightDockOpen={false} />
      </StripRow>
      <StripRow label="TitleBar 无页签">
        <TitleBarSample withTabs={false} rightDockOpen={false} />
      </StripRow>
      <StripRow label="TitleBar 无页签窄轨">
        <TitleBarSample collapsed withTabs={false} rightDockDisabled />
      </StripRow>
      <GalleryRow label="NavRail" align="start">
        <NavShellSample />
        <NavShellSample collapsed />
      </GalleryRow>
      <StripRow label="StatusBar">
        <StatusBar summary={summary} runningTasksCount={2} pendingApprovalsCount={1} lastUpdatedLabel="采样 10 秒前" onNavigate={() => undefined} />
      </StripRow>
      <StripRow label="Compact">
        <CompactWindowBar
          title="SSH 工作台"
          leading={<MorphIcon name="server" />}
          center={<span style={{ color: "var(--color-muted)", fontSize: "var(--font-caption)" }}>api-prod-02 · 终端</span>}
          tag={<span style={{ color: "var(--color-warn)", fontSize: "var(--font-caption)" }}>生产</span>}
          actions={<ActionButton size="sm" onClick={() => undefined}>连接</ActionButton>}
        />
      </StripRow>
      <GalleryRow label="ViewStage" align="start">
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ display: "flex", gap: 7, marginBottom: 9 }}>
            <ActionButton size="sm" onClick={() => setStage("first")}>第一视图</ActionButton>
            <ActionButton size="sm" onClick={() => setStage("second")}>第二视图</ActionButton>
          </div>
          <div style={{ minHeight: 81, border: "1px solid var(--mat-border-hairline)" }}>
            <ViewStage activeKey={stage}>
              <div style={{ padding: 17 }}>{stage === "first" ? "第一视图内容" : "第二视图内容"}</div>
            </ViewStage>
          </div>
        </div>
      </GalleryRow>
    </GallerySection>
  );
}
