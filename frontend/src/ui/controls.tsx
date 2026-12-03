import { useEffect, useRef, useState, type ComponentPropsWithRef, type DragEvent, type MouseEvent, type ReactNode } from "react";
import { Checkbox as BaseCheckbox } from "@base-ui/react/checkbox";
import { Collapsible } from "@base-ui/react/collapsible";
import { Select as BaseSelect } from "@base-ui/react/select";
import { Slider as BaseSlider } from "@base-ui/react/slider";
import { Switch as BaseSwitch } from "@base-ui/react/switch";
import { berthApi } from "../api/client";
import { useI18n } from "../i18n";
import { MorphIcon, type IconName } from "./MorphIcon";
import { MacSpinner, type BadgeTone } from "./primitives";
import { Tooltip } from "./useTooltip";

/** 保持点击折叠控件前后视口内该控件位置稳定（对齐 Magpie hold 锚定规则）。 */
export function holdElementSteady(el: HTMLElement | null, action: () => void) {
  if (!el || typeof window === "undefined") {
    action();
    return;
  }
  const scroller = el.closest<HTMLElement>(".workspace-main");
  const beforeTop = el.getBoundingClientRect().top;
  action();
  if (!scroller) return;
  requestAnimationFrame(() => {
    const afterTop = el.getBoundingClientRect().top;
    const delta = afterTop - beforeTop;
    if (Math.abs(delta) > 3 && scroller.scrollTop > 0) {
      scroller.scrollTop += delta;
    }
  });
}

/** 勾选框：用于清单里的多选。开关类设置用 Switch。 */
export function Checkbox({ checked, onChange, disabled, disabledReason, label }: {
  checked: boolean;
  onChange: (next: boolean) => void;
  disabled?: boolean;
  disabledReason?: string;
  label: string;
}) {
  const box = (
    <BaseCheckbox.Root className="check-box ctrl-focus" checked={checked} disabled={disabled} aria-label={label}
      onCheckedChange={(next) => onChange(Boolean(next))}>
      <BaseCheckbox.Indicator className="check-box-mark"><MorphIcon name="check" /></BaseCheckbox.Indicator>
    </BaseCheckbox.Root>
  );
  if (disabled && disabledReason) {
    return (
      <Tooltip label={disabledReason}>
        <span style={{ display: "inline-flex" }}>{box}</span>
      </Tooltip>
    );
  }
  return box;
}

/** 开关：立即生效的设置。 */
export function Switch({ checked, onChange, disabled, label }: {
  checked: boolean;
  onChange: (next: boolean) => void;
  disabled?: boolean;
  label: string;
}) {
  return (
    <BaseSwitch.Root className="switch ctrl-focus" checked={checked} disabled={disabled} aria-label={label}
      onCheckedChange={(next) => onChange(Boolean(next))}>
      <BaseSwitch.Thumb className="switch-thumb" />
    </BaseSwitch.Root>
  );
}

/** 下拉选择：选项多于分段控件放得下时使用。 */
export function Select<T extends string>({ value, options, onChange, label, disabled }: {
  value: T;
  options: { value: T; label: string }[];
  onChange: (next: T) => void;
  label: string;
  disabled?: boolean;
}) {
  return (
    <BaseSelect.Root items={options} value={value} disabled={disabled}
      onValueChange={(next) => { if (typeof next === "string") onChange(next as T); }}>
      <BaseSelect.Trigger className="select-trigger ctrl-focus" aria-label={label}>
        <BaseSelect.Value />
        <BaseSelect.Icon className="select-icon"><MorphIcon name="chevron-down" /></BaseSelect.Icon>
      </BaseSelect.Trigger>
      <BaseSelect.Portal>
        <BaseSelect.Positioner className="select-positioner" sideOffset={5}>
          <BaseSelect.Popup className="select-popup">
            {options.map((option) => (
              <BaseSelect.Item key={option.value} value={option.value} className="select-item">
                <BaseSelect.ItemText>{option.label}</BaseSelect.ItemText>
                <BaseSelect.ItemIndicator className="select-item-mark"><MorphIcon name="check" /></BaseSelect.ItemIndicator>
              </BaseSelect.Item>
            ))}
          </BaseSelect.Popup>
        </BaseSelect.Positioner>
      </BaseSelect.Portal>
    </BaseSelect.Root>
  );
}

/** 滑动条：基于 Base UI Slider 的无原生控件数值调节器。 */
export function Slider({ value, min, max, step = 1, label, unit = "", disabled, onChange, onCommit }: {
  value: number;
  min: number;
  max: number;
  step?: number;
  label: string;
  unit?: string;
  disabled?: boolean;
  onChange?: (next: number) => void;
  onCommit?: (next: number) => void;
}) {
  const [draft, setDraft] = useState(value);
  useEffect(() => {
    setDraft(value);
  }, [value]);

  return (
    <div className="slider-wrap">
      <BaseSlider.Root<number>
        className="slider-root"
        value={draft}
        min={min}
        max={max}
        step={step}
        disabled={disabled}
        aria-label={label}
        onValueChange={(next) => {
          setDraft(next);
          onChange?.(next);
        }}
        onValueCommitted={(next) => {
          const num = typeof next === "number" ? next : next[0] ?? draft;
          setDraft(num);
          onCommit?.(num);
        }}
      >
        <BaseSlider.Control className="slider-control">
          <BaseSlider.Track className="slider-track">
            <BaseSlider.Indicator className="slider-indicator" />
            <BaseSlider.Thumb className="slider-thumb ctrl-focus" />
          </BaseSlider.Track>
        </BaseSlider.Control>
      </BaseSlider.Root>
      <span className="slider-readout tabular-nums">{draft}{unit}</span>
    </div>
  );
}

const CUSTOM_SWATCHES = [
  { hex: "#2563eb", labelKey: "common.color.oceanBlue" as const },
  { hex: "#4f46e5", labelKey: "common.color.indigo" as const },
  { hex: "#0d9488", labelKey: "common.color.pineGreen" as const },
  { hex: "#189a58", labelKey: "common.color.emerald" as const },
  { hex: "#cb6e08", labelKey: "common.color.amberGold" as const },
  { hex: "#ce2c31", labelKey: "common.color.vermilion" as const },
];

/** 颜色选择器：预设色板 + 十六进制输入，替代浏览器原生 <input type="color">。 */
export function ColorSwatchPicker({ value, onChange, label }: {
  value: string;
  onChange: (hex: string) => void;
  label: string;
}) {
  const { t } = useI18n();
  const [hexDraft, setHexDraft] = useState(value || "");
  useEffect(() => {
    setHexDraft(value || "");
  }, [value]);

  const commitHex = (raw: string) => {
    const trimmed = raw.trim();
    if (!trimmed) {
      onChange("");
      return;
    }
    const withHash = trimmed.startsWith("#") ? trimmed : `#${trimmed}`;
    if (/^#[0-9a-fA-F]{6}$/.test(withHash)) {
      onChange(withHash.toLowerCase());
    }
  };

  return (
    <div className="color-picker-row" role="group" aria-label={label}>
      <div className="toolbar-row">
        {CUSTOM_SWATCHES.map((sw) => {
          const swatchLabel = t(sw.labelKey);
          return (
            <Tooltip key={sw.hex} label={swatchLabel}>
              <button
                type="button"
                className="accent-swatch ctrl-focus"
                aria-label={swatchLabel}
                data-selected={value.toLowerCase() === sw.hex ? "true" : "false"}
                style={{ background: sw.hex }}
                onClick={() => onChange(sw.hex)}
              />
            </Tooltip>
          );
        })}
      </div>
      <TextField
        type="text"
        className="hex-input tabular-nums"
        aria-label={t("common.color.hexLabel", { label })}
        placeholder="#2563eb"
        maxLength={7}
        value={hexDraft}
        onChange={(e) => {
          const next = e.target.value;
          setHexDraft(next);
          if (/^#[0-9a-fA-F]{6}$/.test(next.trim())) {
            onChange(next.trim().toLowerCase());
          }
        }}
        onBlur={(e) => commitHex(e.target.value)}
      />
    </div>
  );
}

/** 折叠区：次要内容默认收起；支持平滑高度过渡、减少动态效果适配与点击视口锚定。 */
export function Disclosure({ title, meta, open: controlledOpen, defaultOpen = false, storageKey, onOpenChange, children }: {
  title: string;
  meta?: ReactNode;
  open?: boolean;
  defaultOpen?: boolean;
  storageKey?: string;
  onOpenChange?: (open: boolean) => void;
  children: ReactNode;
}) {
  const [uncontrolledOpen, setUncontrolledOpen] = useState<boolean>(() => {
    if (storageKey && typeof localStorage !== "undefined") {
      const saved = localStorage.getItem(`berth.fold.${storageKey}`);
      if (saved === "1") return true;
      if (saved === "0") return false;
    }
    return defaultOpen;
  });
  const open = controlledOpen ?? uncontrolledOpen;
  const [mounted, setMounted] = useState(open);
  const [hovered, setHovered] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (open) setMounted(true);
  }, [open]);

  const handleToggle = (next: boolean) => {
    holdElementSteady(rootRef.current, () => {
      if (next) setMounted(true);
      if (controlledOpen === undefined) {
        setUncontrolledOpen(next);
        if (storageKey && typeof localStorage !== "undefined") {
          localStorage.setItem(`berth.fold.${storageKey}`, next ? "1" : "0");
        }
      }
      onOpenChange?.(next);
    });
  };

  return (
    <Collapsible.Root ref={rootRef} className="disclosure" open={open} onOpenChange={handleToggle}>
      <Collapsible.Trigger
        className="disclosure-trigger ctrl-focus"
        onMouseEnter={() => setHovered(true)}
        onMouseLeave={() => setHovered(false)}
      >
        <MorphIcon name={open ? "chevron-down" : "chevron-right"} hovered={hovered} />
        <span className="disclosure-title">{title}</span>
        {meta ? <span className="disclosure-meta">{meta}</span> : null}
      </Collapsible.Trigger>
      <div className="collapse-grid" data-open={open ? "true" : "false"} aria-hidden={!open}>
        <div className="collapse-grid-inner">
          {mounted ? <div className="disclosure-panel">{children}</div> : null}
        </div>
      </div>
    </Collapsible.Root>
  );
}

/** 内联平滑折叠容器：用于页面顶部新建/扫描向导卡、卡片内部日志与命令行展开，彻底取代抽屉。 */
export function InlineCollapse({ open, children }: { open: boolean; children: ReactNode }) {
  const [mounted, setMounted] = useState(open);
  useEffect(() => {
    if (open) setMounted(true);
  }, [open]);

  return (
    <div className="collapse-grid" data-open={open ? "true" : "false"} aria-hidden={!open}>
      <div className="collapse-grid-inner">
        {mounted ? children : null}
      </div>
    </div>
  );
}

/** Magpie 式单列行卡：带 children 时点击原地平滑展开详情；不带 children 且传入 onSelect 时作为主列表选中项联动右侧操作区。 */
export function FoldCard({
  id,
  storageKey,
  open: controlledOpen,
  defaultOpen = false,
  onOpenChange,
  selected,
  onSelect,
  alertTone,
  icon,
  iconSrc,
  dotTone,
  title,
  badges,
  subtitle,
  summaryRight,
  actions,
  onMiddleClick,
  onContextMenu,
  onDropFile,
  children,
}: {
  id?: string;
  storageKey?: string;
  open?: boolean;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  selected?: boolean;
  onSelect?: () => void;
  alertTone?: "drift" | "warn" | "starting" | "accent";
  icon?: IconName;
  iconSrc?: string;
  dotTone?: BadgeTone;
  title: ReactNode;
  badges?: ReactNode;
  subtitle?: ReactNode;
  summaryRight?: ReactNode;
  actions?: ReactNode;
  onMiddleClick?: () => void;
  onContextMenu?: (event: MouseEvent<HTMLElement>) => void;
  onDropFile?: (file: File) => void;
  children?: ReactNode;
}) {
  const { t } = useI18n();
  const [uncontrolledOpen, setUncontrolledOpen] = useState<boolean>(() => {
    if (storageKey && typeof localStorage !== "undefined") {
      const saved = localStorage.getItem(`berth.fold.${storageKey}`);
      if (saved === "1") return true;
      if (saved === "0") return false;
    }
    return defaultOpen;
  });
  const isOpen = controlledOpen ?? uncontrolledOpen;
  const [mounted, setMounted] = useState(isOpen);
  const [headHovered, setHeadHovered] = useState(false);
  const [dropActive, setDropActive] = useState(false);
  const cardRef = useRef<HTMLElement>(null);
  const expandable = Boolean(children);
  const selectable = !expandable && Boolean(onSelect);

  useEffect(() => {
    if (isOpen) setMounted(true);
  }, [isOpen]);

  const setOpenState = (next: boolean) => {
    holdElementSteady(cardRef.current, () => {
      if (next) setMounted(true);
      if (controlledOpen === undefined) {
        setUncontrolledOpen(next);
        if (storageKey && typeof localStorage !== "undefined") {
          localStorage.setItem(`berth.fold.${storageKey}`, next ? "1" : "0");
        }
      }
      onOpenChange?.(next);
    });
  };

  const handleDragOver = (event: DragEvent<HTMLElement>) => {
    if (!onDropFile) return;
    if (event.dataTransfer.types.includes("Files")) {
      event.preventDefault();
      event.dataTransfer.dropEffect = "copy";
      if (!dropActive) setDropActive(true);
    }
  };

  const handleDrop = (event: DragEvent<HTMLElement>) => {
    if (!onDropFile) return;
    event.preventDefault();
    setDropActive(false);
    const file = event.dataTransfer.files?.[0];
    if (file) onDropFile(file);
  };

  return (
    <article
      ref={cardRef}
      id={id}
      className="fold-card"
      data-open={isOpen ? "true" : "false"}
      data-selected={selected ? "true" : undefined}
      data-alert={alertTone}
      data-drop-active={dropActive ? "true" : undefined}
      onContextMenu={onContextMenu}
      onDragOver={handleDragOver}
      onDragLeave={() => { if (dropActive) setDropActive(false); }}
      onDrop={handleDrop}
    >
      <div
        className="fold-card-head"
        onClick={selectable ? (event) => {
          const hit = event.target instanceof Element ? event.target.closest("button, a, input, select, textarea, [role='menuitem']") : null;
          if (hit) return;
          onSelect?.();
        } : undefined}
        onAuxClick={onMiddleClick ? (event) => {
          if (event.button !== 1) return;
          const hit = event.target instanceof Element ? event.target.closest("button, a, input, select, textarea") : null;
          if (hit && !hit.classList.contains("fold-card-trigger")) return;
          event.preventDefault();
          onMiddleClick();
        } : undefined}
      >
        {expandable ? (
          <button
            type="button"
            className="fold-card-trigger ctrl-focus"
            aria-expanded={isOpen}
            onMouseEnter={() => setHeadHovered(true)}
            onMouseLeave={() => setHeadHovered(false)}
            onClick={() => setOpenState(!isOpen)}
          >
            {iconSrc || icon ? (
              <IconTile icon={icon} iconSrc={iconSrc} dotTone={dotTone} hovered={headHovered} />
            ) : null}
            <span className="fold-card-titles">
              <span className="fold-card-title-row">
                <strong className="fold-card-name">{title}</strong>
                {badges}
              </span>
              {subtitle ? <span className="fold-card-sub">{subtitle}</span> : null}
            </span>
          </button>
        ) : selectable ? (
          <button
            type="button"
            className="fold-card-trigger ctrl-focus"
            aria-pressed={selected}
            onMouseEnter={() => setHeadHovered(true)}
            onMouseLeave={() => setHeadHovered(false)}
            onClick={() => onSelect?.()}
          >
            {iconSrc || icon ? (
              <IconTile icon={icon} iconSrc={iconSrc} dotTone={dotTone} hovered={headHovered} />
            ) : null}
            <span className="fold-card-titles">
              <span className="fold-card-title-row">
                <strong className="fold-card-name">{title}</strong>
                {badges}
              </span>
              {subtitle ? <span className="fold-card-sub">{subtitle}</span> : null}
            </span>
          </button>
        ) : (
          <div className="fold-card-static">
            {iconSrc || icon ? (
              <IconTile icon={icon} iconSrc={iconSrc} dotTone={dotTone} />
            ) : null}
            <div className="fold-card-titles">
              <div className="fold-card-title-row">
                <strong className="fold-card-name">{title}</strong>
                {badges}
              </div>
              {subtitle ? <span className="fold-card-sub">{subtitle}</span> : null}
            </div>
          </div>
        )}

        <div className="fold-card-tail">
          {summaryRight ? <div className="fold-card-summary">{summaryRight}</div> : null}
          {actions ? <div className="fold-card-actions">{actions}</div> : null}
          {expandable ? (
            <button
              type="button"
              className="fold-card-chevron ctrl-focus"
              aria-label={isOpen ? t("common.foldCard.collapse") : t("common.foldCard.expand")}
              aria-expanded={isOpen}
              onMouseEnter={() => setHeadHovered(true)}
              onMouseLeave={() => setHeadHovered(false)}
              onClick={() => setOpenState(!isOpen)}
            >
              <MorphIcon name={isOpen ? "chevron-down" : "chevron-right"} hovered={headHovered} />
            </button>
          ) : null}
        </div>
      </div>

      {expandable ? (
        <div className="collapse-grid" data-open={isOpen ? "true" : "false"} aria-hidden={!isOpen}>
          <div className="collapse-grid-inner">
            {mounted ? <div className="fold-card-body">{children}</div> : null}
          </div>
        </div>
      ) : null}
    </article>
  );
}

export function TextField({ className, ...props }: ComponentPropsWithRef<"input">) {
  return <input {...props} className={["input-field", "ctrl-focus", className].filter(Boolean).join(" ")} />;
}

export function TextAreaField({ className, ...props }: ComponentPropsWithRef<"textarea">) {
  return <textarea {...props} className={["input-field", "ctrl-focus", className].filter(Boolean).join(" ")} />;
}

/** 搜索框：带图标和清除，Escape 清空。 */
export function SearchField({ value, onChange, label, placeholder }: {
  value: string;
  onChange: (next: string) => void;
  label: string;
  placeholder?: string;
}) {
  return (
    <span className="search-field">
      <MorphIcon name="search" />
      <input type="search" className="search-field-input ctrl-focus" aria-label={label} placeholder={placeholder ?? label} value={value}
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={(event) => { if (event.key === "Escape" && value) { event.stopPropagation(); onChange(""); } }} />
    </span>
  );
}

/** 文件选择：按钮触发系统的选文件对话框。 */
export function FilePicker({ label, accept, onPick, disabled }: {
  label: string;
  accept: string;
  onPick: (file: File) => void;
  disabled?: boolean;
}) {
  const input = useRef<HTMLInputElement>(null);
  return (
    <>
      <button type="button" className="btn btn-sm ctrl-focus" disabled={disabled} onClick={() => input.current?.click()}>
        <span>{label}</span>
      </button>
      <input ref={input} type="file" accept={accept} hidden tabIndex={-1} onChange={(event) => {
        const file = event.target.files?.[0];
        event.target.value = "";
        if (file) onPick(file);
      }} />
    </>
  );
}

/** 文件夹选择：调用 Wails 系统原生目录选择对话框，支持按钮模式或带路径输入的组合模式。 */
export function DirectoryPicker({ label, title, defaultDir, disabled, variant = "secondary", value, placeholder, onChange, onPick }: {
  label?: string;
  title?: string;
  defaultDir?: string;
  disabled?: boolean;
  variant?: "primary" | "secondary";
  value?: string;
  placeholder?: string;
  onChange?: (dir: string) => void;
  onPick?: (dir: string) => void;
}) {
  const { t } = useI18n();
  const effectiveLabel = label ?? t("common.dirPicker.browse");
  const [hovered, setHovered] = useState(false);
  const [busy, setBusy] = useState(false);
  const cls = ["btn", "btn-sm", "ctrl-focus", variant === "primary" ? "btn-primary" : ""].filter(Boolean).join(" ");
  const triggerBtn = (
    <button
      type="button"
      className={cls}
      disabled={disabled}
      aria-busy={busy || undefined}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      onClick={async () => {
        if (busy) return;
        setBusy(true);
        try {
          const picked = await berthApi.pickDirectory(title ?? effectiveLabel, defaultDir ?? value ?? "");
          if (picked) {
            onChange?.(picked);
            onPick?.(picked);
          }
        } finally {
          setBusy(false);
        }
      }}
    >
      {busy ? <MacSpinner className="btn-spinner" /> : <MorphIcon name="folder" hovered={!disabled && hovered} />}
      <span>{effectiveLabel}</span>
    </button>
  );
  if (onChange !== undefined) {
    return (
      <div className="toolbar-row" style={{ flex: 1 }}>
        <TextField
          type="text"
          style={{ flex: 1 }}
          aria-label={title ?? effectiveLabel}
          placeholder={placeholder ?? title ?? effectiveLabel}
          value={value ?? ""}
          onChange={(e) => onChange(e.target.value)}
        />
        {triggerBtn}
      </div>
    );
  }
  return triggerBtn;
}

/** 设置行：左边名称和一句说明，右边一个控件。 */
export function SettingRow({ id, focused, title, hint, description, children }: { id?: string; focused?: boolean; title: ReactNode; hint?: ReactNode; description?: ReactNode; children: ReactNode }) {
  const note = hint ?? description;
  return (
    <div className="setting-row" id={id} data-focus={focused ? "true" : undefined}>
      <div className="setting-row-text">
        <span>{title}</span>
        {note ? <small>{note}</small> : null}
      </div>
      <div className="setting-row-control">{children}</div>
    </div>
  );
}

/** macOS 分组融合列表容器：将多个 FoldCard 贴合在同一面板内，以 1px hairline 分割并支持就地展开或选中联动。 */
export function FoldCardGroup({ className, children }: { className?: string; children: ReactNode }) {
  return <div className={["fold-card-group", className].filter(Boolean).join(" ")}>{children}</div>;
}

export type IconTileTone = "neutral" | "teal" | "indigo" | "blue" | "orange" | "ok" | "warn" | "danger" | "accent";

/** 统一圆角图标 / 项目 Logo 槽：支持语义色图标或缓存项目 Logo + 状态小点。 */
export function IconTile({
  icon,
  iconSrc,
  tone = "neutral",
  dotTone,
  hovered,
}: {
  icon?: IconName;
  iconSrc?: string;
  tone?: IconTileTone;
  dotTone?: BadgeTone;
  hovered?: boolean;
}) {
  return (
    <span
      className="icon-tile"
      data-tone={iconSrc ? undefined : tone}
      data-has-logo={iconSrc ? "true" : undefined}
      aria-hidden="true"
    >
      {iconSrc ? (
        <img className="icon-tile-logo" src={iconSrc} alt="" decoding="async" />
      ) : icon ? (
        <MorphIcon name={icon} hovered={hovered} />
      ) : null}
      {dotTone ? <span className="app-tile-dot" data-tone={dotTone} /> : null}
    </span>
  );
}

export interface MetricStripItem {
  key: string;
  label: string;
  value: string;
  sub?: string;
  tone?: "ok" | "warn" | "danger" | "neutral";
  progressPct?: number;
  onClick?: () => void;
}

/** 单卡多段可点击态势摘要条（macOS 控制中心取向，取代分散的独立 KPI 框）。 */
export function MetricStrip({ items, ariaLabel }: { items: MetricStripItem[]; ariaLabel?: string }) {
  const { t } = useI18n();
  return (
    <div className="metric-strip" role="group" aria-label={ariaLabel ?? t("common.metricStrip.ariaLabel")}>
      {items.map((item) => {
        const inner = (
          <>
            <span className="metric-strip-label">
              {item.tone ? <span className="status-dot" data-tone={item.tone} aria-hidden="true" /> : null}
              <span>{item.label}</span>
            </span>
            <strong className="metric-strip-value tabular-nums">{item.value}</strong>
            {item.progressPct !== undefined ? (
              <span className="metric-strip-track" aria-hidden="true">
                <span
                  className="metric-strip-fill"
                  data-tone={item.tone ?? "neutral"}
                  style={{ width: `${Math.max(0, Math.min(100, item.progressPct)).toFixed(1)}%` }}
                />
              </span>
            ) : item.sub ? (
              <span className="metric-strip-sub">{item.sub}</span>
            ) : null}
          </>
        );
        return item.onClick ? (
          <button key={item.key} type="button" className="metric-strip-cell ctrl-focus" onClick={item.onClick}>
            {inner}
          </button>
        ) : (
          <div key={item.key} className="metric-strip-cell">
            {inner}
          </div>
        );
      })}
    </div>
  );
}

/** 统一 macOS 分组列表行：左侧图标/Logo，中间标题+元信息+说明，右侧读数与动作。 */
export function ListRow({
  id,
  leading,
  title,
  titleTooltip,
  meta,
  metaTooltip,
  detail,
  status,
  actions,
  selected,
  className,
  role,
  dataPlacementRow,
  onActivate,
  onMiddleClick,
  onContextMenu,
}: {
  id?: string;
  leading?: ReactNode;
  title: ReactNode;
  titleTooltip?: string;
  meta?: ReactNode;
  metaTooltip?: string;
  detail?: ReactNode;
  status?: ReactNode;
  actions?: ReactNode;
  selected?: boolean;
  className?: string;
  role?: string;
  dataPlacementRow?: string;
  onActivate?: () => void;
  onMiddleClick?: () => void;
  onContextMenu?: (event: MouseEvent<HTMLElement>) => void;
}) {
  const resolvedTitleTooltip = titleTooltip ?? (typeof title === "string" && title.length > 22 ? title : undefined);
  const resolvedMetaTooltip = metaTooltip ?? (typeof meta === "string" && meta.length > 16 ? meta : undefined);
  const titleBlock = (
    <>
      <span className="list-row-head">
        <Tooltip label={resolvedTitleTooltip}>
          <strong className="list-row-title">{title}</strong>
        </Tooltip>
        {meta ? (
          <Tooltip label={resolvedMetaTooltip}>
            <span className="list-row-meta">{meta}</span>
          </Tooltip>
        ) : null}
      </span>
      {detail ? <span className="list-row-detail">{detail}</span> : null}
    </>
  );
  return (
    <div
      id={id}
      className={["list-row", className].filter(Boolean).join(" ")}
      role={role}
      data-selected={selected ? "true" : undefined}
      data-placement-row={dataPlacementRow}
      onAuxClick={onMiddleClick ? (event) => {
        if (event.button !== 1) return;
        const hit = event.target instanceof Element ? event.target.closest("button, a, input, select, textarea") : null;
        if (hit && !hit.classList.contains("list-row-main")) return;
        event.preventDefault();
        onMiddleClick();
      } : undefined}
      onContextMenu={onContextMenu}
    >
      {leading}
      {onActivate ? (
        <div
          role="button"
          tabIndex={0}
          className="list-row-main ctrl-focus"
          onClick={(event) => {
            if (event.target instanceof Element && event.target.closest("button, a, input, select, textarea")) return;
            onActivate();
          }}
          onKeyDown={(event) => {
            if (event.target !== event.currentTarget) return;
            if (event.key === "Enter" || event.key === " ") {
              event.preventDefault();
              onActivate();
            }
          }}
        >
          {titleBlock}
        </div>
      ) : (
        <div className="list-row-main">{titleBlock}</div>
      )}
      {status ? <div className="list-row-status">{status}</div> : null}
      {actions ? <div className="list-row-actions">{actions}</div> : null}
    </div>
  );
}

/** 页面结论：一句话说清现状，旁边最多一个主操作和几项读数。 */
export function PageSummary({ tone = "neutral", headline, facts, action }: {
  tone?: "ok" | "warn" | "danger" | "neutral";
  headline: string;
  facts?: { label: string; value: string }[];
  action?: ReactNode;
}) {
  return (
    <section className="page-summary" data-tone={tone}>
      <div className="page-summary-text">
        <div className="page-summary-headline">
          <span className="summary-tone-dot" aria-hidden="true" />
          <h2>{headline}</h2>
        </div>
        {facts?.length ? (
          <dl>{facts.map((fact) => <div key={fact.label}><dt>{fact.label}</dt><dd className="tabular-nums">{fact.value}</dd></div>)}</dl>
        ) : null}
      </div>
      {action ? <div className="page-summary-action">{action}</div> : null}
    </section>
  );
}
