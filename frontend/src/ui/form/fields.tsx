import { type ComponentPropsWithRef } from "react";
import { MorphIcon } from "../buttons";

type TextFieldProps = ComponentPropsWithRef<"input"> & {
  /** dashed 用于粘贴/导入区（原型 .paste）；默认实线输入框。 */
  variant?: "solid" | "dashed";
  /** 等宽字体，适合路径、密钥、命令与编码。 */
  mono?: boolean;
};

export function TextField({ className, variant = "solid", mono, ...props }: TextFieldProps) {
  return (
    <input
      {...props}
      className={[
        "ui-input-field",
        "ui-focus",
        variant === "dashed" ? "ui-input-field--dashed" : "",
        mono ? "ui-input-field--mono" : "",
        className,
      ].filter(Boolean).join(" ")}
    />
  );
}

export function TextAreaField({ className, ...props }: ComponentPropsWithRef<"textarea">) {
  return <textarea {...props} className={["ui-input-field", "ui-focus", className].filter(Boolean).join(" ")} />;
}

/** 搜索框：27px 工具栏高度，左侧 13px 搜索图标，Escape 清空。 */
export function SearchField({ value, onChange, label, placeholder }: {
  value: string;
  onChange: (next: string) => void;
  label: string;
  placeholder?: string;
}) {
  return (
    <span className="ui-search-field">
      <MorphIcon name="search" size={13} />
      <input type="search" className="ui-search-field-input" aria-label={label} placeholder={placeholder ?? label} value={value}
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={(event) => { if (event.key === "Escape" && value) { event.stopPropagation(); onChange(""); } }} />
    </span>
  );
}
