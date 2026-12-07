import { type MouseEvent, type ReactNode } from "react";
import { MorphIcon } from "../buttons";
import { Tooltip } from "../overlays";

/** 单行分组列表行：标题 + 右侧值/动作；带 detail 时升高并在同一单元格第二行放等宽弱说明。 */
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
  chevron,
  selected,
  className,
  role,
  dataPlacementRow,
  onActivate,
  onDoubleActivate,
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
  chevron?: boolean | ReactNode;
  selected?: boolean;
  className?: string;
  role?: string;
  dataPlacementRow?: string;
  onActivate?: () => void;
  onDoubleActivate?: () => void;
  onMiddleClick?: () => void;
  onContextMenu?: (event: MouseEvent<HTMLElement>) => void;
}) {
  const resolvedTitleTooltip = titleTooltip ?? (typeof title === "string" && title.length > 22 ? title : undefined);
  const resolvedMetaTooltip = metaTooltip ?? (typeof meta === "string" && meta.length > 16 ? meta : undefined);
  const titleBlock = (
    <>
      <span className="ui-list-row-head">
        <Tooltip label={resolvedTitleTooltip}>
          <strong className="ui-list-row-title">{title}</strong>
        </Tooltip>
        {meta ? (
          <Tooltip label={resolvedMetaTooltip}>
            <span className="ui-list-row-meta">{meta}</span>
          </Tooltip>
        ) : null}
      </span>
      {detail ? <span className="ui-list-row-detail">{detail}</span> : null}
    </>
  );
  const chevronNode = chevron === true ? <MorphIcon name="chevron-right" /> : chevron || null;
  return (
    <div
      id={id}
      className={["ui-list-row", className].filter(Boolean).join(" ")}
      role={role}
      data-selected={selected ? "true" : undefined}
      data-has-detail={detail ? "true" : undefined}
      data-placement-row={dataPlacementRow}
      onAuxClick={onMiddleClick ? (event) => {
        if (event.button !== 1) return;
        const hit = event.target instanceof Element ? event.target.closest("button, a, input, select, textarea") : null;
        if (hit && !hit.classList.contains("ui-list-row-main")) return;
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
          className="ui-list-row-main ui-focus"
          onClick={(event) => {
            if (event.target instanceof Element && event.target.closest("button, a, input, select, textarea")) return;
            onActivate();
          }}
          onDoubleClick={onDoubleActivate ? (event) => {
            if (event.target instanceof Element && event.target.closest("button, a, input, select, textarea")) return;
            onDoubleActivate();
          } : undefined}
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
        <div className="ui-list-row-main">{titleBlock}</div>
      )}
      {status ? <div className="ui-list-row-status">{status}</div> : null}
      {actions ? <div className="ui-list-row-actions">{actions}</div> : null}
      {chevronNode ? <div className="ui-list-row-chevron" aria-hidden="true">{chevronNode}</div> : null}
    </div>
  );
}
