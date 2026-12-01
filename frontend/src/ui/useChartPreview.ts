import { useEffect, useRef, useState, type KeyboardEvent } from "react";

const HOVER_ENTER_DELAY_MS = 65;
const HOVER_LEAVE_DELAY_MS = 165;

export function useChartPreview() {
  const [active, setActive] = useState<string>();
  const activeRef = useRef<string>(undefined);
  const hovered = useRef<string>(undefined);
  const focused = useRef<string>(undefined);
  const enterTimer = useRef(0);
  const leaveTimer = useRef(0);

  activeRef.current = active;

  const clearTimers = () => {
    if (enterTimer.current) {
      window.clearTimeout(enterTimer.current);
      enterTimer.current = 0;
    }
    if (leaveTimer.current) {
      window.clearTimeout(leaveTimer.current);
      leaveTimer.current = 0;
    }
  };

  useEffect(() => clearTimers, []);

  const scheduleEnter = (id: string) => {
    if (leaveTimer.current) {
      window.clearTimeout(leaveTimer.current);
      leaveTimer.current = 0;
    }
    hovered.current = id;
    if (activeRef.current === id) return;
    if (enterTimer.current) {
      window.clearTimeout(enterTimer.current);
      enterTimer.current = 0;
    }
    // 首次进入带轻阻尼防划过误触；已在预览态时平滑切换相邻段，仍留极短稳定窗口避免快速掠过狂跳。
    const delay = activeRef.current ? 45 : HOVER_ENTER_DELAY_MS;
    enterTimer.current = window.setTimeout(() => {
      enterTimer.current = 0;
      if (hovered.current === id) {
        setActive(id);
      }
    }, delay);
  };

  const scheduleLeave = (id?: string) => {
    if (id !== undefined && hovered.current !== id) return;
    hovered.current = undefined;
    if (enterTimer.current) {
      window.clearTimeout(enterTimer.current);
      enterTimer.current = 0;
    }
    if (leaveTimer.current) {
      window.clearTimeout(leaveTimer.current);
    }
    leaveTimer.current = window.setTimeout(() => {
      leaveTimer.current = 0;
      if (hovered.current === undefined) {
        setActive(focused.current);
      }
    }, HOVER_LEAVE_DELAY_MS);
  };

  return {
    active,
    leave: () => scheduleLeave(),
    hover: (id: string | undefined) => {
      if (id === undefined) {
        scheduleLeave();
        return;
      }
      if (hovered.current === id) return;
      scheduleEnter(id);
    },
    pointer: (id: string) => ({
      onPointerEnter: () => scheduleEnter(id),
      onPointerLeave: () => scheduleLeave(id),
    }),
    focus: (id: string) => ({
      onFocus: () => {
        clearTimers();
        focused.current = id;
        setActive(id);
      },
      onBlur: () => {
        if (focused.current !== id) return;
        focused.current = undefined;
        setActive((current) => (current === id ? hovered.current : current));
      },
    }),
  };
}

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
