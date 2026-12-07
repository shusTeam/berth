import { forwardRef, type ButtonHTMLAttributes } from "react";

/**
 * 整块可点击区域公共底座：原生 <button type="button"> 重置 UA 样式后承载任意行/块内容，
 * 免费获得键盘激活（Enter/Space）、焦点管理与 disabled 语义；统一叠加 ui-focus 焦点环。
 * 视觉样式一律由调用方 className 提供（:where() 零优先级重置不会覆盖调用方声明）。
 * 图标+文字的命令按钮用 ActionButton，纯图标用 IconButton，列表主行用 ListRow/DataTable。
 */
export interface PressableProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, "type"> {
  /** 按压/开关态：映射 aria-pressed；选中态视觉请用 data-active 由调用方样式表达。 */
  pressed?: boolean;
  [dataAttr: `data-${string}`]: string | number | boolean | undefined;
}

export const Pressable = forwardRef<HTMLButtonElement, PressableProps>(function Pressable(
  { className, pressed, children, ...rest },
  ref,
) {
  return (
    <button
      ref={ref}
      type="button"
      className={["ui-pressable", "ui-focus", className].filter(Boolean).join(" ")}
      aria-pressed={pressed}
      {...rest}
    >
      {children}
    </button>
  );
});
