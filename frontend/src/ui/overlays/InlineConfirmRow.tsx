import { useEffect, useRef, type ReactNode } from "react";
import { TextField } from "../form";
import { usePresence } from "./usePresence";
import { ActionButton } from "../buttons";
import { useI18n } from "../../i18n";

export function InlineConfirmRow({
  open,
  message,
  label,
  secondary,
  confirmLabel,
  danger = true,
  busy,
  disabled,
  confirmation,
  onConfirm,
  onCancel,
}: {
  open: boolean;
  message: ReactNode;
  label?: string;
  secondary?: ReactNode;
  confirmLabel: string;
  danger?: boolean;
  busy?: boolean;
  disabled?: boolean;
  confirmation?: { label: string; value: string; expected: string; onChange: (value: string) => void };
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const { t } = useI18n();
  const rowRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const presence = usePresence(open);

  // 用 useEffect：退场期间确认区仍挂载，React 在提交阶段会把焦点还给提交前的元素；
  // 被动副作用在那之后执行，归还到触发控件才不会被覆盖。
  useEffect(() => {
    if (!open) return;
    const trigger = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const row = rowRef.current;
    (inputRef.current ?? row?.querySelector("button"))?.focus({ preventScroll: true });
    return () => {
      const focused = document.activeElement;
      if (trigger?.isConnected && (focused === document.body || row?.contains(focused))) {
        trigger.focus({ preventScroll: true });
      }
    };
  }, [open]);

  if (!presence.mounted) return null;
  const exiting = presence.stage === "exit";
  const canConfirm = !exiting && !disabled && !busy && (!confirmation || confirmation.value.trim() === confirmation.expected);
  return (
    <div
      ref={rowRef}
      className="ui-inline-confirm"
      data-stage={presence.stage}
      inert={exiting}
      data-tone={danger ? "danger" : "accent"}
      role="alertdialog"
      aria-label={label ?? t("common.confirm.actionTitle")}
      onKeyDown={(event) => {
        if (event.key !== "Escape" || busy) return;
        event.preventDefault();
        event.stopPropagation();
        onCancel();
      }}
    >
      <span className="ui-inline-confirm-msg">{message}</span>
      <div className="ui-inline-confirm-actions">
        <ActionButton size="sm" disabled={busy} onClick={onCancel}>{t("common.cancel")}</ActionButton>
        {secondary}
        <ActionButton size="sm" variant={danger ? "danger-solid" : "primary"} busy={busy} disabled={!canConfirm} onClick={onConfirm}>
          {confirmLabel}
        </ActionButton>
      </div>
      {confirmation ? (
        <label className="ui-inline-confirm-field">
          <span>{confirmation.label}</span>
          <TextField
            ref={inputRef}
            value={confirmation.value}
            disabled={busy}
            autoComplete="off"
            spellCheck={false}
            onChange={(event) => confirmation.onChange(event.currentTarget.value)}
          />
        </label>
      ) : null}
    </div>
  );
}
