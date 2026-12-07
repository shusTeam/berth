/** 保持点击折叠控件前后视口内该控件位置稳定（对齐 Magpie hold 锚定规则）。 */
export function holdElementSteady(el: HTMLElement | null, action: () => void) {
  if (!el || typeof window === "undefined") {
    action();
    return;
  }
  const scroller = el.closest<HTMLElement>(".workspace-main");
  const beforeTop = el.getBoundingClientRect().top;
  action();
  if (!scroller) return;
  requestAnimationFrame(() => {
    const afterTop = el.getBoundingClientRect().top;
    const delta = afterTop - beforeTop;
    if (Math.abs(delta) > 3 && scroller.scrollTop > 0) {
      scroller.scrollTop += delta;
    }
  });
}
