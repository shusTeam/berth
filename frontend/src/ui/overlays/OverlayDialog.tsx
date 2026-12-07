import { useRef, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useI18n } from "../../i18n";
import { IconButton } from "../buttons";
import { useDialogFocus } from "./useDialogFocus";
import { usePresence } from "./usePresence";

export type OverlayDialogWidth = "sm" | "md" | "lg" | "xl";

export function OverlayDialog({
  open,
  label,
  dialogClassName,
  onCancel,
  title,
  footer,
  footerStart,
  width,
  children,
}: {
  open: boolean;
  /** 无障碍名称；title 未显式传入时也作为兼容调用方的标题来源。 */
  label: string;
  dialogClassName?: string;
  onCancel: () => void;
  /** 传入后渲染 47px 原生对话框头（15px 标题 + 右侧关闭）。旧调用方可暂不传，避免与其内部标题重复。 */
  title?: ReactNode;
  /** 底栏右侧按钮组。 */
  footer?: ReactNode;
  /** 底栏左侧就地操作与结果，例如「测试连接」。 */
  footerStart?: ReactNode;
  /** sm=461 / md=561 / lg=741 / xl=1081；缺省沿用 sm 宽度的 --dialog-w。 */
  width?: OverlayDialogWidth;
  children: ReactNode;
}) {
  const { t } = useI18n();
  const focus = useDialogFocus(open, onCancel);
  const { mounted, stage } = usePresence(open);
  // 退场期间继续显示最后一次打开时的内容：调用方关闭时可直接清空状态，不会闪成空弹窗。
  const shown = useRef({ label, children, title, footer, footerStart, width });
  if (open) shown.current = { label, children, title, footer, footerStart, width };

  if (!mounted) return null;
  const exiting = stage === "exit";
  const content = open ? { label, children, title, footer, footerStart, width } : shown.current;
  const framed = content.title !== undefined && content.title !== null;

  // 挂到 body：页面里视图层的 z-index 和进场 transform 不会限制遮罩的层级与定位。
  return createPortal(
    <div
      className="ui-dialog-scrim"
      data-stage={stage}
      inert={exiting}
      onMouseDown={(event) => {
        if (!exiting && event.target === event.currentTarget) onCancel();
      }}
    >
      <div
        ref={(node) => {
          focus.current = node;
        }}
        tabIndex={-1}
        className={[
          "ui-dialog",
          content.width ? `ui-dialog--${content.width}` : "",
          dialogClassName,
        ].filter(Boolean).join(" ")}
        data-stage={stage}
        data-framed={framed ? "true" : "false"}
        role="dialog"
        aria-modal="true"
        aria-label={content.label}
      >
        {framed ? (
          <div className="ui-dialog-header">
            <div className="ui-dialog-title">{content.title}</div>
            <span className="ui-dialog-header-spacer" />
            <IconButton icon="close" label={t("common.v2.dialog.close")} onClick={() => onCancel()} />
          </div>
        ) : null}
        <div className="ui-dialog-body">{content.children}</div>
        {content.footer || content.footerStart ? (
          <div className="ui-dialog-footer">
            <div className="ui-dialog-footer-start">{content.footerStart}</div>
            <div className="ui-dialog-footer-actions">{content.footer}</div>
          </div>
        ) : null}
      </div>
    </div>,
    document.body,
  );
}
