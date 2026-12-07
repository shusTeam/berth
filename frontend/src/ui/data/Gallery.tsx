import { useEffect, useMemo, useState, type CSSProperties, type ReactNode } from "react";
import { InlineCollapse } from "./InlineCollapse";
import { IconTile } from "./IconTile";
import { MetricStrip } from "./MetricStrip";
import { ListRow } from "./ListRow";
import { EdgeView, Toolbar, ToolbarDivider, ToolbarSpacer } from "./Edge";
import { CollapsibleGroup } from "./CollapsibleGroup";
import { SurfacePanel } from "./Surface";
import { InfiniteSentinel, VirtualList } from "./VirtualList";
import { DataTable, type DataTableColumn, type DataTableSort } from "./DataTable";
import { ColumnHeader, type ColumnSpec } from "./ColumnHeader";
import { RackCabinet, RackUnit } from "./Rack";
import { useRowContextMenu } from "./useRowContextMenu";
import { ActionButton, IconButton, MorphIcon } from "../buttons";
import { SearchField, SegmentedPicker, Select } from "../form";
import { EmptyState, type AnchoredMenuItem } from "../overlays";
import { StatusBadge, TagPill } from "../readouts";
import { GalleryRow, GallerySection, GalleryStack } from "../../gallery/layout";

type HostState = "ok" | "alert" | "off";
type Host = {
  g: string;
  name: string;
  env: "prod" | "staging" | "dev";
  addr: string;
  st: HostState;
  cpu: number | null;
  mem: number | null;
  disk: number | null;
  lat: number | null;
  due: number;
  spec: string;
};

const hosts: Host[] = [
  { g: "官网与 API", name: "api-prod-01", env: "prod", addr: "deploy@203.0.113.21:22", st: "ok", cpu: 37, mem: 64, disk: 61, lat: 23, due: 43, spec: "Ubuntu 24.04 · 4C 8G" },
  { g: "官网与 API", name: "api-prod-02", env: "prod", addr: "deploy@203.0.113.22:22", st: "alert", cpu: 91, mem: 78, disk: 58, lat: 25, due: 43, spec: "Ubuntu 24.04 · 4C 8G" },
  { g: "官网与 API", name: "web-prod-01", env: "prod", addr: "www@203.0.113.30:22", st: "ok", cpu: 12, mem: 41, disk: 83, lat: 21, due: 43, spec: "Debian 12 · 2C 4G" },
  { g: "数据", name: "db-prod-01", env: "prod", addr: "root@198.51.100.7:2222", st: "ok", cpu: 21, mem: 71, disk: 47, lat: 31, due: 3, spec: "Rocky 9 · 8C 32G" },
  { g: "数据", name: "redis-staging", env: "staging", addr: "root@198.51.100.12:22", st: "ok", cpu: 4, mem: 33, disk: 19, lat: 33, due: 121, spec: "Debian 12 · 2C 4G" },
  { g: "测试环境", name: "staging-01", env: "staging", addr: "ubuntu@192.0.2.41:22", st: "ok", cpu: 18, mem: 52, disk: 36, lat: 47, due: 121, spec: "Ubuntu 22.04 · 2C 4G" },
  { g: "测试环境", name: "ci-runner-01", env: "dev", addr: "runner@192.0.2.45:22", st: "ok", cpu: 67, mem: 59, disk: 72, lat: 45, due: 121, spec: "Ubuntu 24.04 · 8C 16G" },
  { g: "个人", name: "hk-edge-01", env: "dev", addr: "deploy@198.51.100.24:2222", st: "ok", cpu: 3, mem: 27, disk: 22, lat: 41, due: 19, spec: "Alpine 3.20 · 1C 1G" },
  { g: "个人", name: "tokyo-lab", env: "dev", addr: "root@192.0.2.77:22", st: "ok", cpu: 9, mem: 38, disk: 51, lat: 67, due: 251, spec: "Ubuntu 24.04 · 2C 2G" },
  { g: "个人", name: "old-blog", env: "dev", addr: "root@192.0.2.90:22", st: "off", cpu: null, mem: null, disk: null, lat: null, due: -2, spec: "Debian 11 · 1C 1G" },
];

const rackTemplate = "31px minmax(181px,1fr) 81px 81px";
const rackColumns: ColumnSpec[] = [
  { key: "status", header: "", width: "31px" },
  { key: "name", header: "主机", width: "minmax(181px,1fr)" },
  { key: "load", header: "负载", width: "81px", align: "right" },
  { key: "due", header: "续费", width: "81px", align: "right" },
];

function needs(host: Host) {
  return host.st !== "ok" || host.due <= 7;
}

function pct(value: number | null) {
  return value == null ? "--" : `${value}%`;
}

function metricColor(value: number | null) {
  if (value == null) return "var(--color-faint)";
  if (value >= 90) return "var(--color-danger)";
  if (value >= 80) return "var(--color-warn)";
  return "var(--color-text)";
}

function HostLeds({ host }: { host: Host }) {
  const tones = [
    host.st === "off" ? "" : "ok",
    host.lat == null ? "danger" : host.lat > 60 ? "warn" : "ok",
    host.st === "alert" ? "danger" : host.due <= 7 ? "warn" : "",
  ];
  return (
    <span style={{ display: "inline-grid", gridTemplateColumns: "repeat(3, 7px)", gap: 5, alignItems: "center" }} aria-hidden="true">
      {tones.map((tone, index) => (
        <span
          key={index}
          style={{
            width: 7,
            height: 7,
            borderRadius: "50%",
            background: tone === "ok" ? "var(--color-ok)" : tone === "warn" ? "var(--color-warn)" : tone === "danger" ? "var(--color-danger)" : "var(--mat-led-off)",
          }}
        />
      ))}
    </span>
  );
}

function MiniMeter({ value }: { value: number | null }) {
  const active = value == null ? 0 : Math.round(value / 10);
  const ink = value != null && value >= 90 ? "var(--color-danger)" : value != null && value >= 80 ? "var(--color-warn)" : "var(--mat-seg-on)";
  return (
    <span style={{ display: "grid", gap: 3, justifyItems: "end" }}>
      <span style={{ color: metricColor(value), fontFamily: "var(--font-mono)", fontSize: "var(--font-body)", fontWeight: "var(--weight-strong)", fontVariantNumeric: "tabular-nums" }}>{pct(value)}</span>
      <span style={{ display: "grid", gridTemplateColumns: "repeat(10, 1fr)", gap: 1, width: "100%", minWidth: 45, height: 3 }} aria-hidden="true">
        {Array.from({ length: 10 }, (_, index) => (
          <span key={index} style={{ borderRadius: 1, background: index < active ? ink : "var(--mat-seg-off)" }} />
        ))}
      </span>
    </span>
  );
}

function EnvTag({ env }: { env: Host["env"] }) {
  if (env === "prod") return <TagPill label="生产" tone="warn" />;
  if (env === "staging") return <TagPill label="测试" tone="neutral" />;
  return null;
}

function HostPlate({ host }: { host: Host }) {
  return (
    <span style={{ display: "flex", flexDirection: "column", gap: 1, minWidth: 0 }}>
      <span style={{ display: "flex", alignItems: "center", gap: 7, minWidth: 0 }}>
        <b style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{host.name}</b>
        <EnvTag env={host.env} />
      </span>
      <span style={{ color: "var(--color-faint)", fontFamily: "var(--font-mono)", fontSize: "var(--font-caption)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{host.addr}</span>
    </span>
  );
}

function HostInlineName({ host }: { host: Host }) {
  return (
    <span style={{ display: "inline-flex", alignItems: "center", gap: 7, maxWidth: "100%", minWidth: 0 }}>
      <b style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{host.name}</b>
      <EnvTag env={host.env} />
      <span style={{ color: "var(--color-faint)", fontFamily: "var(--font-mono)", fontSize: "var(--font-caption)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{host.addr}</span>
    </span>
  );
}

function DueTag({ due }: { due: number }) {
  const bad = due < 0;
  const warn = !bad && due <= 7;
  const style: CSSProperties = {
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "flex-end",
    height: 17,
    padding: "0 5px",
    borderRadius: 3,
    color: bad ? "var(--color-danger)" : warn ? "var(--color-warn)" : "var(--color-faint)",
    background: bad ? "var(--color-danger-soft)" : warn ? "var(--color-warn-soft)" : "transparent",
    fontSize: "var(--font-caption)",
    fontWeight: bad || warn ? "var(--weight-strong)" : "var(--weight-regular)",
    fontVariantNumeric: "tabular-nums",
    whiteSpace: "nowrap",
  };
  return <span style={style}>{bad ? `过期 ${-due} 天` : warn ? `剩 ${due} 天` : `${due} 天`}</span>;
}

function hostColumns(): DataTableColumn<Host>[] {
  return [
    { key: "status", header: "", width: "31px", render: (host) => <HostLeds host={host} /> },
    { key: "name", header: "主机", width: "minmax(181px,1fr)", render: (host) => <HostInlineName host={host} />, sortValue: (host) => host.name },
    { key: "cpu", header: "CPU", width: "81px", align: "right", mono: true, render: (host) => <span style={{ color: metricColor(host.cpu) }}>{pct(host.cpu)}</span>, sortValue: (host) => host.cpu ?? -1 },
    { key: "mem", header: "内存", width: "81px", align: "right", mono: true, render: (host) => <span style={{ color: metricColor(host.mem) }}>{pct(host.mem)}</span>, sortValue: (host) => host.mem ?? -1 },
    { key: "disk", header: "磁盘", width: "81px", align: "right", mono: true, render: (host) => <span style={{ color: metricColor(host.disk) }}>{pct(host.disk)}</span>, sortValue: (host) => host.disk ?? -1 },
    { key: "lat", header: "延迟", width: "61px", align: "right", mono: true, render: (host) => host.lat == null ? <span style={{ color: "var(--color-danger)" }}>超时</span> : `${host.lat}ms`, sortValue: (host) => host.lat ?? 999 },
    { key: "due", header: "续费", width: "81px", align: "right", render: (host) => <DueTag due={host.due} />, sortValue: (host) => host.due },
  ];
}

const stateColumns: DataTableColumn<Host>[] = [
  { key: "name", header: "主机", width: "minmax(141px,1fr)", render: (host) => host.name },
  { key: "cpu", header: "CPU", width: "81px", align: "right", mono: true, render: (host) => pct(host.cpu) },
];

function useObservedWidth<T extends HTMLElement>(): [(node: T | null) => void, number] {
  const [node, setNode] = useState<T | null>(null);
  const [width, setWidth] = useState(1201);

  useEffect(() => {
    if (!node) return undefined;
    const measure = () => setWidth(Math.round(node.getBoundingClientRect().width));
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [node]);

  return [setNode, width];
}

export function DataGallery() {
  const [collapseOpen, setCollapseOpen] = useState(true);
  const [selectedIds, setSelectedIds] = useState<string[]>(["api-prod-02"]);
  const [sort, setSort] = useState<DataTableSort>({ key: "name", dir: "asc" });
  const [compactRows, setCompactRows] = useState(false);
  const [query, setQuery] = useState("");
  const [envFilter, setEnvFilter] = useState<"all" | "prod" | "staging" | "dev">("all");
  const [view, setView] = useState<"table" | "rack">("table");
  const [lastAction, setLastAction] = useState("双击行或打开右键菜单");
  const [treeExpanded, setTreeExpanded] = useState<Record<string, boolean>>({ root: true });
  const [toolbarMeasureRef, toolbarWidth] = useObservedWidth<HTMLDivElement>();

  const filteredHosts = useMemo(() => hosts.filter((host) => {
    const matchesQuery = !query || `${host.name} ${host.addr} ${host.g}`.toLowerCase().includes(query.toLowerCase());
    const matchesEnv = envFilter === "all" || host.env === envFilter;
    return matchesQuery && matchesEnv;
  }), [query, envFilter]);

  const groups = useMemo(() => {
    const names = Array.from(new Set(filteredHosts.map((host) => host.g)));
    return names.map((name) => {
      const members = filteredHosts.filter((host) => host.g === name);
      const warnCount = members.filter(needs).length;
      return {
        key: name,
        label: name,
        warn: warnCount ? `· ${warnCount} 需处理` : undefined,
        rowIds: members.map((host) => host.name),
      };
    });
  }, [filteredHosts]);

  const menuForRows = (rows: Host[]): AnchoredMenuItem[] => [
    { label: rows.length > 1 ? "批量连接" : "连接", icon: "terminal", shortcut: "Enter", action: () => setLastAction(`连接 ${rows.map((row) => row.name).join("、")}`) },
    { label: rows.length > 1 ? "批量打开目录" : "打开文件", icon: "folder", action: () => setLastAction(`打开文件 ${rows.length} 项`) },
    { label: "检测连通", icon: "activity", action: () => setLastAction(`检测连通 ${rows.length} 项`) },
    { label: "复制 ssh 命令", icon: "copy", shortcut: "Ctrl C", dividerBefore: true, action: () => setLastAction(`复制 ssh 命令 ${rows.length} 项`) },
    { label: rows.length > 1 ? "批量移除主机…" : "移除主机…", icon: "trash", shortcut: "Del", danger: true, dividerBefore: true, action: () => setLastAction(`移除主机 ${rows.length} 项`) },
  ];

  const rowActions = (host: Host): ReactNode => (
    <>
      <IconButton icon="terminal" label={`连接 ${host.name}`} onClick={() => setLastAction(`连接 ${host.name}`)} />
      <IconButton icon="folder" label={`打开 ${host.name} 文件`} onClick={() => setLastAction(`打开文件 ${host.name}`)} />
    </>
  );

  const rackSelection = useRowContextMenu<Host>({
    rows: filteredHosts,
    getRowId: (host) => host.name,
    selectedIds,
    onSelectionChange: setSelectedIds,
    onActivate: (host) => setLastAction(`连接 ${host.name}`),
    contextMenu: menuForRows,
  });

  const compactToolbar = toolbarWidth < 641;
  const toolbar = (
    <div ref={toolbarMeasureRef}>
    <Toolbar ariaLabel="远程主机工具栏">
      <span data-toolbar-search style={{ display: "flex", flex: "1 1 111px", minWidth: 91, maxWidth: 171 }}><SearchField value={query} onChange={setQuery} label="搜索主机" placeholder="搜索名称、地址" /></span>
      {compactToolbar ? (
        <Select label="环境筛选" value={envFilter} onChange={setEnvFilter} options={[
          { value: "all", label: `全部 ${hosts.length}` },
          { value: "prod", label: `生产 ${hosts.filter((host) => host.env === "prod").length}` },
          { value: "staging", label: `测试 ${hosts.filter((host) => host.env === "staging").length}` },
          { value: "dev", label: `开发 ${hosts.filter((host) => host.env === "dev").length}` },
        ]} />
      ) : (
      <SegmentedPicker ariaLabel="环境筛选" size="sm" value={envFilter} onChange={setEnvFilter} options={[
        { value: "all", label: "全部", count: hosts.length },
        { value: "prod", label: "生产", count: hosts.filter((host) => host.env === "prod").length },
        { value: "staging", label: "测试", count: hosts.filter((host) => host.env === "staging").length },
        { value: "dev", label: "开发", count: hosts.filter((host) => host.env === "dev").length },
      ]} />
      )}
      <span data-toolbar-overflow="secondary" data-toolbar-label="需处理"><ActionButton size="sm" icon="activity" onClick={() => setLastAction("筛选需处理")}>需处理 {hosts.filter(needs).length}</ActionButton></span>
      <ToolbarSpacer />
      <SegmentedPicker ariaLabel="视图" size="sm" value={view} onChange={setView} options={[{ value: "table", label: "列表" }, { value: "rack", label: "机柜" }]} />
      <span data-toolbar-overflow="secondary" data-toolbar-label="刷新"><IconButton icon="refresh" label="刷新" onClick={() => setLastAction("刷新主机")} /></span>
      <span data-toolbar-overflow="secondary" data-toolbar-label="导入 SSH 配置"><ActionButton size="sm" icon="transfer" onClick={() => setLastAction("导入 SSH 配置")}>导入</ActionButton></span>
      <span data-toolbar-overflow="secondary" data-toolbar-label="批量执行"><ActionButton size="sm" icon="terminal" onClick={() => setLastAction("批量执行")}>批量执行</ActionButton></span>
      <ToolbarDivider />
      <ActionButton variant="primary" size="sm" icon="plus" onClick={() => setLastAction("添加主机")}>添加主机</ActionButton>
    </Toolbar>
    </div>
  );

  return (
    <GallerySection title="data" note="DataTable、机柜、工具栏溢出收纳、扁平表面与分组列表；示例数据来自 hosts-native 定稿原型。">
      <GalleryRow label="Toolbar" align="start">
        <div style={{ flex: "1 1 100%", minWidth: 0, border: "1px solid var(--mat-border-hairline)" }}>
          <EdgeView toolbar={toolbar}>
            <div style={{ padding: "9px 13px", color: "var(--color-muted)", fontSize: "var(--font-caption)" }}>{lastAction} · 拖窄画布时次要项进入「更多」。</div>
          </EdgeView>
        </div>
      </GalleryRow>

      <GalleryRow label="DataTable" align="start">
        <div style={{ flex: "1 1 100%", minWidth: 0, border: "1px solid var(--mat-border-hairline)" }}>
          <EdgeView toolbar={toolbar}>
            <DataTable
              columns={hostColumns()}
              rows={filteredHosts}
              getRowId={(host) => host.name}
              groups={groups}
              selectedIds={selectedIds}
              onSelectionChange={setSelectedIds}
              onActivate={(host) => setLastAction(`连接 ${host.name}`)}
              rowActions={rowActions}
              contextMenu={menuForRows}
              rowTone={(host) => host.st === "off" ? "off" : undefined}
              compact={compactRows}
              sort={sort}
              onSortChange={setSort}
              empty={<EmptyState summary="没有匹配的主机" actionLabel="清空搜索" onAction={() => setQuery("")} />}
              ariaLabel="远程主机列表"
            />
          </EdgeView>
        </div>
      </GalleryRow>

      <GalleryRow label="表格状态" align="start">
        <div style={{ flex: 1, minWidth: 245 }}>
          <DataTable compact={compactRows} columns={stateColumns} rows={hosts.slice(0, 3)} getRowId={(host) => host.name} loading ariaLabel="加载中的表格" />
        </div>
        <div style={{ flex: 1, minWidth: 245 }}>
          <DataTable columns={stateColumns} rows={[]} getRowId={(host) => host.name} empty={<EmptyState summary="暂无主机" actionLabel="添加主机" onAction={() => undefined} />} ariaLabel="空表格" />
        </div>
        <div style={{ flex: 1, minWidth: 245 }}>
          <DataTable columns={stateColumns} rows={[]} getRowId={(host) => host.name} error={<EmptyState summary="读取主机失败：网络超时" actionLabel="重试" onAction={() => undefined} />} ariaLabel="错误表格" />
        </div>
        <ActionButton size="sm" variant={compactRows ? "primary" : "secondary"} onClick={() => setCompactRows(!compactRows)}>{compactRows ? "恢复行高" : "紧凑行高"}</ActionButton>
      </GalleryRow>

      <GalleryRow label="机柜" align="start">
        <div style={{ flex: "1 1 100%", minWidth: 0 }}>
          <ColumnHeader columns={rackColumns} />
          <div style={{ display: "grid", gap: 13 }}>
            {groups.map((group) => (
              <RackCabinet
                key={group.key}
                icon={<MorphIcon name="server" size={13} />}
                title={group.label}
                count={`${group.rowIds.length} 台`}
                warn={group.warn}
                columns={rackTemplate}
              >
                {filteredHosts.filter((host) => group.rowIds.includes(host.name)).map((host) => {
                  const load = host.cpu == null || host.mem == null ? null : Math.max(host.cpu, host.mem);
                  return (
                    <RackUnit
                      key={host.name}
                      columns={rackTemplate}
                      selected={rackSelection.selectedSet.has(host.name)}
                      tone={host.st === "off" ? "off" : undefined}
                      actions={rowActions(host)}
                      rowProps={rackSelection.getRowProps(host)}
                    >
                      <HostLeds host={host} />
                      <HostPlate host={host} />
                      <MiniMeter value={load} />
                      <DueTag due={host.due} />
                    </RackUnit>
                  );
                })}
              </RackCabinet>
            ))}
          </div>
          {rackSelection.menuElement}
        </div>
      </GalleryRow>

      <GalleryRow label="指标" align="start">
        <div style={{ flex: "1 1 100%", minWidth: 0, display: "grid", gap: 13 }}>
          <MetricStrip items={[
            { key: "cpu", label: "CPU", value: "42%", sub: "8 核", tone: "ok", progressPct: 42 },
            { key: "mem", label: "内存", value: "61%", sub: "19.4 GB", tone: "warn", progressPct: 61 },
            { key: "disk", label: "热盘", value: "255 GB", sub: "可用", tone: "neutral" },
            { key: "hosts", label: "主机", value: "10", sub: "3 台需处理", tone: "warn" },
          ]} />
        </div>
      </GalleryRow>

      <GalleryRow label="列表行" align="start">
        <div style={{ flex: 1, minWidth: 381 }}>
          <SurfacePanel flush>
            <ListRow leading={<IconTile icon="runtime" tone="ok" dotTone="ok" />} title="api-prod-02" meta="生产" detail="deploy@203.0.113.22:22" status={<span className="tabular-nums">91%</span>} chevron selected onActivate={() => undefined} />
            <ListRow leading={<IconTile icon="database" tone="neutral" />} title="db-prod-01" meta="生产" status={<StatusBadge tone="ok" label="运行中" />} chevron onActivate={() => undefined} />
          </SurfacePanel>
        </div>
      </GalleryRow>

      <GalleryRow label="分组折叠" align="start">
        <div style={{ flex: 1, minWidth: 381 }}>
          <CollapsibleGroup title="缓存目录" count={3} summary="共 18 GB">
            <InlineCollapse open variant="sunken">
              <div style={{ display: "flex", justifyContent: "space-between", padding: 7, fontFamily: "var(--font-mono)", fontSize: "var(--font-caption)" }}><span>C:\cache\berth</span><span>12 GB</span></div>
              <div style={{ display: "flex", justifyContent: "space-between", padding: 7, fontFamily: "var(--font-mono)", fontSize: "var(--font-caption)" }}><span>~/.cache</span><span>6 GB</span></div>
            </InlineCollapse>
          </CollapsibleGroup>
        </div>
      </GalleryRow>

      <GalleryRow label="Surface" align="start">
        <div style={{ flex: 1, minWidth: 381 }}>
          <SurfacePanel title="面板标题" meta="示例" actions={<ActionButton size="sm" onClick={() => undefined}>操作</ActionButton>}>
            <span style={{ color: "var(--color-muted)" }}>扁平描边容器，无投影。</span>
          </SurfacePanel>
        </div>
      </GalleryRow>

      <GalleryRow label="IconTile">
        <IconTile icon="runtime" tone="neutral" dotTone="ok" hovered />
        <IconTile icon="database" tone="accent" />
        <IconTile icon="storage" tone="warn" dotTone="warn" />
        <IconTile iconSrc="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24'%3E%3Crect width='24' height='24' rx='6' fill='%232563eb'/%3E%3C/svg%3E" />
      </GalleryRow>

      <GalleryRow label="Collapse">
        <GalleryStack>
          <ActionButton size="sm" onClick={() => setCollapseOpen(!collapseOpen)}>{collapseOpen ? "收起" : "展开"}</ActionButton>
          <InlineCollapse open={collapseOpen} variant="sunken"><div style={{ padding: 9, color: "var(--color-muted)" }}>内联折叠内容保持原地展开，不推出抽屉。</div></InlineCollapse>
        </GalleryStack>
      </GalleryRow>
      <GalleryRow label="树形表格" align="start">
        <div style={{ flex: 1, minWidth: 381 }}>
          <DataTable
            columns={[
              { key: "name", header: "进程", width: "minmax(0,1fr)", render: (r: { id: string; name: string; depth: number; cpu: string }) => r.name },
              { key: "cpu", header: "CPU", width: "75px", align: "right", mono: true, render: (r: { cpu: string }) => r.cpu },
            ]}
            rows={[
              { id: "root", name: "Code.exe", depth: 0, cpu: "18.4%" },
              ...(treeExpanded.root ? [{ id: "child", name: "gopls.exe", depth: 1, cpu: "83.6%" }] : []),
            ]}
            getRowId={(r) => r.id}
            tree={{
              getDepth: (r) => r.depth,
              hasChildren: (r) => r.id === "root",
              isExpanded: (r) => Boolean(treeExpanded[r.id]),
              onToggleExpand: (r) => setTreeExpanded((prev) => ({ ...prev, [r.id]: !prev[r.id] })),
            }}
            ariaLabel="树形进程示例"
          />
        </div>
      </GalleryRow>

      <GalleryRow label="VirtualList" align="start">
        <div style={{ flex: 1, minWidth: 381 }}>
          <VirtualList
            items={Array.from({ length: 80 }, (_, i) => `缓存条目 ${i + 1}`)}
            itemHeight={31}
            className="gallery-virtual-list"
            ariaLabel="虚拟列表示例"
            getKey={(item) => item}
            renderItem={(item, index) => <div style={{ padding: "5px 9px", borderBottom: "1px solid var(--mat-border-hairline)" }}>{item} · {(index * 37) % 991} MB</div>}
            footer={<InfiniteSentinel hasMore onLoadMore={() => undefined} label="加载更多示例" />}
          />
          <style>{`.gallery-virtual-list{height:155px;overflow:auto;border:1px solid var(--mat-border-hairline);border-radius:5px}`}</style>
        </div>
      </GalleryRow>
    </GallerySection>
  );
}
