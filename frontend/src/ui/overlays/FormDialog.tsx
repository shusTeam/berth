import { type KeyboardEvent, type ReactNode } from "react";
import { ActionButton } from "../buttons";
import { OverlayDialog, type OverlayDialogWidth } from "./OverlayDialog";
import { useI18n } from "../../i18n";

/**
 * 低频重表单对话框：全框只有一个 primary 提交按钮；Enter 提交、Esc 关闭。
 * 不能提交时把缺失条件就地写在底栏左侧，不用 toast 或额外弹窗。
 */
export function FormDialog({
  title,
  open,
  onClose,
  onSubmit,
  submitLabel,
  submitting = false,
  canSubmit = true,
  disabledReason,
  footerStart,
  width = "md",
  children,
}: {
  title: string;
  open: boolean;
  onClose: () => void;
  onSubmit: () => void;
  /** 动词式提交文案，例如「保存主机」。 */
  submitLabel: string;
  submitting?: boolean;
  canSubmit?: boolean;
  /** canSubmit=false 时显示在底栏左侧的一行 warn 说明。 */
  disabledReason?: string;
  footerStart?: ReactNode;
  width?: OverlayDialogWidth;
  children: ReactNode;
}) {
  const { t } = useI18n();
  const submit = () => {
    if (!submitting && canSubmit) onSubmit();
  };
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "Enter" || event.defaultPrevented) return;
    const target = event.target;
    if (target instanceof HTMLButtonElement) return;
    if (target instanceof HTMLTextAreaElement && !event.metaKey && !event.ctrlKey) return;
    event.preventDefault();
    submit();
  };
  const reason = !canSubmit && disabledReason ? disabledReason : undefined;

  return (
    <OverlayDialog
      open={open}
      label={title}
      title={title}
      width={width}
      onCancel={submitting ? () => undefined : onClose}
      footerStart={(
        <>
          {footerStart}
          {reason ? <span className="ui-form-dialog-reason">{reason}</span> : null}
        </>
      )}
      footer={(
        <>
          <ActionButton disabled={submitting} onClick={onClose}>{t("common.cancel")}</ActionButton>
          <ActionButton variant="primary" busy={submitting} disabled={!canSubmit || submitting} onClick={submit}>
            {submitLabel}
          </ActionButton>
        </>
      )}
    >
      <div className="ui-form-dialog-fields" onKeyDown={onKeyDown}>
        {children}
      </div>
    </OverlayDialog>
  );
}
