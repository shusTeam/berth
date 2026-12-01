import { useEffect, useRef } from "react";

const dialogs: HTMLElement[] = [];
const targets = 'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [href], [tabindex="0"]';

export function hasOpenDialog() { return dialogs.length > 0; }

export function useDialogFocus(open: boolean, onClose: () => void) {
  const element = useRef<HTMLElement>(null);
  const close = useRef(onClose);
  close.current = onClose;
  // 用 useEffect：退场动画期间弹窗仍挂载，React 在提交阶段会把焦点还给提交前的元素；
  // 被动副作用在那之后执行，归还到触发控件才不会被覆盖。
  useEffect(() => {
    const dialog = element.current;
    if (!open || !dialog) return;
    const trigger = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    dialogs.push(dialog);
    const top = () => dialogs.at(-1) === dialog;
    const controls = () => Array.from(dialog.querySelectorAll<HTMLElement>(targets)).filter((item) => item.getClientRects().length > 0);
    const preferred = dialog.querySelector<HTMLElement>("[data-autofocus]:not([disabled])");
    (preferred && preferred.getClientRects().length > 0 ? preferred : controls()[0] ?? dialog).focus({ preventScroll: true });
    const handleKey = (event: KeyboardEvent) => {
      if (!top() || event.defaultPrevented) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopImmediatePropagation();
        close.current();
      } else if (event.key === "Tab") {
        const items = controls();
        const position = items.findIndex((item) => item === document.activeElement);
        if (position < 0 || (event.shiftKey ? position === 0 : position === items.length - 1)) {
          event.preventDefault();
          (items[event.shiftKey ? items.length - 1 : 0] ?? dialog).focus();
        }
      }
    };
    window.addEventListener("keydown", handleKey, true);
    return () => {
      const wasTop = top();
      dialogs.splice(dialogs.indexOf(dialog), 1);
      window.removeEventListener("keydown", handleKey, true);
      if (wasTop && trigger?.isConnected && (!dialogs.length || dialogs.at(-1)?.contains(trigger))) trigger.focus({ preventScroll: true });
      else if (wasTop) dialogs.at(-1)?.focus({ preventScroll: true });
    };
  }, [open]);
  return element;
}
