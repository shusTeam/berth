import type { ReactNode } from "react";
import { MorphIcon, type IconName, ActionButton } from "../buttons";

export function EmptyState({
  summary,
  title,
  description,
  icon,
  actionLabel,
  onAction,
  actions,
  children,
}: {
  /** 兼容旧调用方的主文案；未传 title 时作为 15px 标题。 */
  summary: string;
  /** 新调用方推荐的短标题；传入后 summary 可作为说明回落。 */
  title?: string;
  /** 一行说明；不传且 title 存在时使用 summary。 */
  description?: ReactNode;
  /** 可选语义图标，渲染为 57×57 材质图标块；纯文字空态不传。 */
  icon?: IconName;
  actionLabel?: string;
  onAction?: () => void;
  /** 自定义动作区；同一空态最多一个 primary。 */
  actions?: ReactNode;
  /** 可选预览列表，例如空机柜里的导入预览。 */
  children?: ReactNode;
}) {
  const heading = title ?? summary;
  const detail = description ?? (title ? summary : undefined);
  const legacyAction = actionLabel && onAction ? (
    <ActionButton size="sm" onClick={onAction}>
      {actionLabel}
    </ActionButton>
  ) : null;
  return (
    <div className="ui-empty-state">
      {icon ? (
        <div className="ui-empty-icon" aria-hidden="true">
          <MorphIcon name={icon} />
        </div>
      ) : null}
      {children ? <div className="ui-empty-preview">{children}</div> : null}
      <div className="ui-empty-title">{heading}</div>
      {detail ? <div className="ui-empty-description">{detail}</div> : null}
      {actions || legacyAction ? <div className="ui-empty-actions">{actions}{legacyAction}</div> : null}
    </div>
  );
}
