import { type ReactNode } from "react";

/** 设置行：左侧 13px 标题与单行 11px 提示，右侧控件右对齐。 */
export function SettingRow({ id, focused, title, hint, description, children }: { id?: string; focused?: boolean; title: ReactNode; hint?: ReactNode; description?: ReactNode; children: ReactNode }) {
  const note = hint ?? description;
  return (
    <div className="ui-setting-row" id={id} data-focus={focused ? "true" : undefined}>
      <div className="ui-setting-row-text">
        <span className="ui-setting-row-title">{title}</span>
        {note ? <small className="ui-setting-row-hint">{note}</small> : null}
      </div>
      <div className="ui-setting-row-control">{children}</div>
    </div>
  );
}
