import type { KeyboardEvent } from "react";

/** 组内方向键 / Home / End 漫游焦点：在 selector 命中的可聚焦项之间循环移动。 */
export function moveWithin(event: KeyboardEvent, selector: string) {
  const group = event.currentTarget;
  if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) return;
  const items = Array.from(group.querySelectorAll<HTMLElement>(selector));
  const index = items.indexOf(document.activeElement as HTMLElement);
  if (index < 0) return;
  const offset = event.key === "ArrowLeft" || event.key === "ArrowUp" ? -1 : 1;
  const next = event.key === "Home" ? 0 : event.key === "End" ? items.length - 1 : (index + offset + items.length) % items.length;
  event.preventDefault();
  items[next]?.focus({ preventScroll: true });
}
