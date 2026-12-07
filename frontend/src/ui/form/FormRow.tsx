import { type CSSProperties, type ReactNode } from "react";

function cssWidth(value: number | string | undefined): string | undefined {
  if (value === undefined) return undefined;
  return typeof value === "number" ? `${value}px` : value;
}

/** 对话框/面板表单行：左侧固定标签列，右侧字段铺满剩余宽度。 */
export function FormRow({
  label,
  children,
  labelWidth,
  htmlFor,
}: {
  label: ReactNode;
  children: ReactNode;
  /** 默认 var(--form-label-w-dialog)（77px）；number 按 px 计。 */
  labelWidth?: number | string;
  htmlFor?: string;
}) {
  const width = cssWidth(labelWidth);
  const style: CSSProperties | undefined = width
    ? { gridTemplateColumns: `${width} minmax(0, 1fr)` }
    : undefined;
  return (
    <div className="ui-form-row" style={style}>
      {htmlFor ? (
        <label className="ui-form-row-label" htmlFor={htmlFor}>{label}</label>
      ) : (
        <span className="ui-form-row-label">{label}</span>
      )}
      <div className="ui-form-row-control">{children}</div>
    </div>
  );
}

/** 同一行排两个字段：第二个字段带内联标签，宽度默认 81px（如「地址 [____] 端口 [__]」）。 */
export function FormPair({
  children,
  secondaryLabel,
  secondary,
  secondaryWidth,
  secondaryHtmlFor,
}: {
  children: ReactNode;
  secondaryLabel: ReactNode;
  secondary: ReactNode;
  /** 默认 var(--kv-label-w-narrow)（81px）；number 按 px 计。 */
  secondaryWidth?: number | string;
  secondaryHtmlFor?: string;
}) {
  const width = cssWidth(secondaryWidth);
  const style: CSSProperties | undefined = width
    ? { gridTemplateColumns: `minmax(0, 1fr) auto ${width}` }
    : undefined;
  return (
    <div className="ui-form-pair" style={style}>
      <div className="ui-form-pair-field">{children}</div>
      {secondaryHtmlFor ? (
        <label className="ui-form-pair-label" htmlFor={secondaryHtmlFor}>{secondaryLabel}</label>
      ) : (
        <span className="ui-form-pair-label">{secondaryLabel}</span>
      )}
      <div className="ui-form-pair-field">{secondary}</div>
    </div>
  );
}
