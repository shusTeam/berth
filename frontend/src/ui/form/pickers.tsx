import { useRef, useState } from "react";
import { useI18n } from "../../i18n";
import { berthApi } from "../../api/client";
import { ActionButton } from "../buttons";
import { TextField } from "./fields";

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
      <ActionButton size="sm" disabled={disabled} onClick={() => input.current?.click()}>
        {label}
      </ActionButton>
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
  const resolvedLabel = label ?? t("common.dirPicker.browse");
  const [busy, setBusy] = useState(false);
  const triggerBtn = (
    <ActionButton
      size="sm"
      variant={variant}
      icon="folder"
      disabled={disabled}
      busy={busy}
      onClick={() => {
        void (async () => {
          setBusy(true);
          try {
            const picked = await berthApi.pickDirectory(title ?? resolvedLabel, defaultDir ?? value ?? "");
            if (picked) {
              onChange?.(picked);
              onPick?.(picked);
            }
          } finally {
            setBusy(false);
          }
        })();
      }}
    >
      {resolvedLabel}
    </ActionButton>
  );
  if (onChange !== undefined) {
    return (
      <div className="ui-picker-row">
        <TextField
          type="text"
          aria-label={title ?? resolvedLabel}
          placeholder={placeholder ?? title ?? resolvedLabel}
          value={value ?? ""}
          onChange={(e) => onChange(e.target.value)}
        />
        {triggerBtn}
      </div>
    );
  }
  return triggerBtn;
}
