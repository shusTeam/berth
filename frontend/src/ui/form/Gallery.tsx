import { useState } from "react";
import { ActionButton, IconButton } from "../buttons";
import { Checkbox } from "./Checkbox";
import { Switch } from "./Switch";
import { Select } from "./Select";
import { Slider } from "./Slider";
import { ColorSwatchPicker } from "./ColorSwatchPicker";
import { Disclosure } from "./Disclosure";
import { TextAreaField, TextField, SearchField } from "./fields";
import { DirectoryPicker, FilePicker } from "./pickers";
import { SettingRow } from "./SettingRow";
import { FilterChipBar, SegmentedPicker } from "./SegmentedFilter";
import { ToolbarToggle } from "./ToolbarToggle";
import { FormPair, FormRow } from "./FormRow";
import { VerifyCode } from "./VerifyCode";
import { SortableChipGrid } from "./SortableChipGrid";
import { GalleryRow, GallerySection, GalleryStack } from "../../gallery/layout";

type Choice = "alpha" | "beta" | "gamma";
type Filter = "all" | "running" | "warn" | "archived";

export function FormGallery() {
  const [checked, setChecked] = useState(true);
  const [enabled, setEnabled] = useState(true);
  const [choice, setChoice] = useState<Choice>("beta");
  const [amount, setAmount] = useState(63);
  const [accent, setAccent] = useState("#2563eb");
  const [text, setText] = useState("示例文本");
  const [search, setSearch] = useState("berth");
  const [filter, setFilter] = useState<Filter>("running");
  const [needsOnly, setNeedsOnly] = useState(true);
  const [accentOnly, setAccentOnly] = useState(true);
  const [chipRows, setChipRows] = useState<[string[], string[]]>([["cpu", "memory", "network"], ["disk", "fan"]]);
  const [chipEnabled, setChipEnabled] = useState(["cpu", "memory", "network", "disk"]);

  const choiceOptions = [
    { value: "alpha" as const, label: "Alpha", count: 4 },
    { value: "beta" as const, label: "Beta", count: 2 },
    { value: "gamma" as const, label: "Gamma" },
  ];

  return (
    <GallerySection title="form" note="27px 工具栏控件、29px 表单输入、开关、验证码块与拖拽排序 chips。">
      <GalleryRow label="工具栏对齐">
        <SearchField value={search} onChange={setSearch} label="搜索示例" placeholder="搜索名称、地址" />
        <SegmentedPicker ariaLabel="对齐分段" value={choice} onChange={setChoice} options={choiceOptions} />
        <FilterChipBar ariaLabel="对齐筛选" value={filter} onChange={setFilter} items={[{ value: "all", label: "全部", count: 12 }, { value: "running", label: "运行", count: 5 }]} moreItems={[{ value: "archived", label: "归档", count: 3 }]} />
        <ToolbarToggle pressed={needsOnly} onPressedChange={setNeedsOnly} icon="activity" label="需处理" count={3} />
        <ActionButton variant="primary" icon="plus" onClick={() => undefined}>添加</ActionButton>
        <ActionButton variant="secondary" onClick={() => undefined}>刷新</ActionButton>
        <IconButton icon="refresh" label="刷新" onClick={() => undefined} />
      </GalleryRow>

      <GalleryRow label="Checkbox">
        <label style={{ display: "inline-flex", gap: 7, alignItems: "center" }}><Checkbox checked={checked} onChange={setChecked} label="勾选项目" />已选中</label>
        <label style={{ display: "inline-flex", gap: 7, alignItems: "center" }}><Checkbox checked={false} onChange={() => undefined} label="未勾选" />未选中</label>
        <Checkbox checked disabled disabledReason="由同步配置接管" label="禁用勾选" onChange={() => undefined} />
      </GalleryRow>
      <GalleryRow label="Switch">
        <Switch checked={enabled} onChange={setEnabled} label="启用服务" />
        <Switch checked={false} onChange={() => undefined} label="关闭状态" />
        <Switch checked disabled label="禁用开关" onChange={() => undefined} />
      </GalleryRow>
      <GalleryRow label="Select">
        <Select value={choice} onChange={setChoice} label="选择通道" options={choiceOptions} />
        <Select value="beta" onChange={() => undefined} disabled label="禁用选择" options={[{ value: "beta", label: "Beta" }]} />
      </GalleryRow>
      <GalleryRow label="Slider">
        <div style={{ minWidth: 245 }}><Slider value={amount} min={0} max={100} label="采样频率" unit="%" onChange={setAmount} onCommit={setAmount} /></div>
        <div style={{ minWidth: 245 }}><Slider value={41} min={0} max={100} label="禁用滑动条" disabled /></div>
      </GalleryRow>
      <GalleryRow label="颜色">
        <ColorSwatchPicker value={accent} onChange={setAccent} label="强调色" />
      </GalleryRow>

      <GalleryRow label="输入框" align="start">
        <GalleryStack>
          <TextField value={text} onChange={(e) => setText(e.currentTarget.value)} aria-label="文本输入" />
          <TextField value="deploy@198.51.100.24" mono onChange={() => undefined} aria-label="等宽输入" />
          <TextField variant="dashed" mono value="ssh -p 2222 deploy@198.51.100.24" onChange={() => undefined} aria-label="粘贴命令" />
          <TextField value="禁用输入" disabled onChange={() => undefined} aria-label="禁用输入" />
          <TextAreaField value={`${text}\n第二行\n第三行`} rows={3} onChange={() => undefined} aria-label="多行输入" />
          <SearchField value={search} onChange={setSearch} label="搜索示例" placeholder="搜索项目" />
        </GalleryStack>
      </GalleryRow>
      <GalleryRow label="选择器">
        <FilePicker label="选择文件" accept=".toml,.txt" onPick={() => undefined} />
        <FilePicker label="禁用选择" accept=".toml" disabled onPick={() => undefined} />
        <DirectoryPicker label="浏览目录" disabled />
        <DirectoryPicker label="选择目录" value="C:\workspace\berth" onChange={() => undefined} disabled />
      </GalleryRow>

      <GalleryRow label="SettingRow">
        <div style={{ flex: 1, minWidth: 321 }}>
          <SettingRow title="自动检查更新" hint="启动后检查一次，发现新版本只在状态栏提醒">
            <Switch checked={enabled} onChange={setEnabled} label="自动检查更新" />
          </SettingRow>
          <SettingRow title="渲染" hint="单行说明过长时省略而不是换段落">
            <Select value={choice} onChange={setChoice} label="渲染" options={choiceOptions} />
          </SettingRow>
        </div>
      </GalleryRow>

      <GalleryRow label="分段筛选">
        <GalleryStack>
          <SegmentedPicker ariaLabel="示例分段" value={choice} onChange={setChoice} options={choiceOptions} />
          <FilterChipBar ariaLabel="示例筛选" value={filter} onChange={setFilter} items={[{ value: "all", label: "全部", count: 12 }, { value: "running", label: "运行中", count: 5 }, { value: "warn", label: "告警", count: 2 }]} moreItems={[{ value: "archived", label: "已归档", count: 3 }]} />
          <FilterChipBar ariaLabel="更多项选中" value="archived" onChange={() => undefined} items={[{ value: "all", label: "全部", count: 12 }]} moreItems={[{ value: "archived", label: "已归档", count: 3 }]} />
        </GalleryStack>
      </GalleryRow>
      <GalleryRow label="ToolbarToggle">
        <ToolbarToggle pressed={needsOnly} onPressedChange={setNeedsOnly} icon="activity" label="需处理" count={3} />
        <ToolbarToggle pressed={accentOnly} onPressedChange={setAccentOnly} tone="accent" icon="star" label="收藏" count={7} />
        <ToolbarToggle pressed={false} onPressedChange={() => undefined} label="未按下" />
        <ToolbarToggle pressed onPressedChange={() => undefined} disabled label="禁用" count={1} />
      </GalleryRow>

      <GalleryRow label="FormRow" align="start">
        <div style={{ flex: 1, minWidth: 421, display: "grid", gap: 9 }}>
          <FormRow label="名称" htmlFor="gallery-host-name">
            <TextField id="gallery-host-name" value="hk-edge-01" onChange={() => undefined} />
          </FormRow>
          <FormRow label="地址" htmlFor="gallery-host-address">
            <FormPair
              secondaryLabel="端口"
              secondaryHtmlFor="gallery-host-port"
              secondary={<TextField id="gallery-host-port" value="2222" mono onChange={() => undefined} />}
            >
              <TextField id="gallery-host-address" value="198.51.100.24" mono onChange={() => undefined} />
            </FormPair>
          </FormRow>
          <FormRow label="认证" labelWidth={99}>
            <Select value={choice} onChange={setChoice} label="认证" options={choiceOptions} />
          </FormRow>
        </div>
      </GalleryRow>

      <GalleryRow label="Disclosure" align="start">
        <div style={{ flex: 1 }}>
          <Disclosure title="高级选项" meta="3 项" defaultOpen>
            <div style={{ padding: "9px 0", color: "var(--color-muted)" }}>折叠区内放低频设置与诊断信息。</div>
          </Disclosure>
          <Disclosure title="收起状态" meta="未设置">
            <div style={{ padding: "9px 0", color: "var(--color-muted)" }}>默认收起的内容。</div>
          </Disclosure>
        </div>
      </GalleryRow>
      <GalleryRow label="VerifyCode">
        <VerifyCode value="BRTH-2846-9137" size="display" label="设备验证码" />
        <VerifyCode value="SHA256:9f8e7d6c5b4a" size="body" label="主机指纹" />
      </GalleryRow>
      <GalleryRow label="Sortable" align="start">
        <div style={{ flex: 1, minWidth: 421 }}>
          <SortableChipGrid
            items={[
              { key: "cpu", label: "CPU", valuePreview: "42%" },
              { key: "memory", label: "内存", valuePreview: "61%" },
              { key: "network", label: "网络", valuePreview: "18 MB/s" },
              { key: "disk", label: "磁盘", valuePreview: "210 GB" },
              { key: "fan", label: "风扇", valuePreview: "1200 rpm" },
            ]}
            rows={chipRows}
            enabledKeys={chipEnabled}
            onChange={(rows, enabledKeys) => { setChipRows(rows); setChipEnabled(enabledKeys); }}
            onReset={() => { setChipRows([["cpu", "memory", "network"], ["disk", "fan"]]); setChipEnabled(["cpu", "memory", "network", "disk"]); }}
          />
        </div>
      </GalleryRow>
    </GallerySection>
  );
}
