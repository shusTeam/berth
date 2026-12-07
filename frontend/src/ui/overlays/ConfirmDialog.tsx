import { useId, type ReactNode } from "react";
import { type StructuredUIError } from "../../api/client";
import { TextField } from "../form";
import { CopyPill } from "../readouts";
import { OverlayDialog } from "./OverlayDialog";
import { FeedbackBanner } from "./FeedbackBanner";
import { ActionButton } from "../buttons";
import { useI18n } from "../../i18n";

export function ConfirmDialog({
  open,
  title,
  items,
  consequence,
  confirmLabel,
  danger = false,
  busy = false,
  disabled = false,
  confirmation,
  secondary,
  error = null,
  children,
  onConfirm,
  onCancel,
}: {
  open: boolean;
  title: string;
  items: string[];
  /** 一句话写清做什么、影响什么、能否撤回。 */
  consequence: ReactNode;
  confirmLabel: string;
  danger?: boolean;
  /** 确认后仍在执行时保持弹窗并锁定按钮。 */
  busy?: boolean;
  disabled?: boolean;
  /** 不可撤回的操作要求输入名称，匹配后才能确认。 */
  confirmation?: { label: string; value: string; expected: string; onChange: (value: string) => void };
  /** 取消与确认之间的次要选择，如「总是允许」。 */
  secondary?: ReactNode;
  /** 执行失败时留在弹窗内显示；页面上的横幅会被遮罩挡住。 */
  error?: StructuredUIError | null;
  /** 确认前要做的选择（勾选项、授权等），放在后果说明之前。 */
  children?: ReactNode;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const { t } = useI18n();
  const confirmFieldId = useId();
  const canConfirm = !disabled && !busy && (!confirmation || confirmation.value.trim() === confirmation.expected);
  return (
    <OverlayDialog
      open={open}
      label={title}
      title={title}
      onCancel={busy ? () => undefined : onCancel}
      footer={(
        <>
          <ActionButton disabled={busy} onClick={onCancel}>{t("common.cancel")}</ActionButton>
          {secondary}
          <ActionButton variant={danger ? "danger-solid" : "primary"} busy={busy} disabled={!canConfirm} onClick={onConfirm}>
            {confirmLabel}
          </ActionButton>
        </>
      )}
    >
      {items.length > 0 ? (
        <div className="ui-confirm-items">
          {items.map((item, idx) => (
            <div key={idx} className="ui-confirm-item">
              <code>{item}</code>
              {confirmation && item === confirmation.expected ? (
                <CopyPill value={item} label={t("common.copy")} title={t("common.copyPill.clickToCopy", { value: item })} />
              ) : null}
            </div>
          ))}
        </div>
      ) : null}
      {children}
      <div className="ui-confirm-consequence">{consequence}</div>
      {confirmation ? (
        <div className="ui-confirm-field">
          <span id={confirmFieldId} className="ui-confirm-label">{confirmation.label}</span>
          <TextField
            data-autofocus=""
            aria-labelledby={confirmFieldId}
            value={confirmation.value}
            placeholder={confirmation.expected}
            disabled={busy}
            autoComplete="off"
            spellCheck={false}
            onChange={(event) => confirmation.onChange(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && canConfirm) {
                event.preventDefault();
                onConfirm();
              }
            }}
          />
        </div>
      ) : null}
      <FeedbackBanner error={error} />
    </OverlayDialog>
  );
}
