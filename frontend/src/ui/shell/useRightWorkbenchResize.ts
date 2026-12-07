import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { RIGHT_PANE_KEYBOARD_STEP, snapOddPaneWidth, type RightWorkbenchMode } from "./RightWorkbenchPane";

/** 右栏分隔条 Pointer 拖拽、双击重置与键盘微调逻辑（从 RightWorkbenchPane 原样拆出）。 */
export function useRightWorkbenchResize({
  isOpen,
  mode,
  effectiveNow,
  effectiveMin,
  effectiveMax,
  onResizeWidth,
  onResizeStart,
  onResizeEnd,
  onResetWidth,
}: {
  isOpen: boolean;
  mode: RightWorkbenchMode;
  effectiveNow: number;
  effectiveMin: number;
  effectiveMax: number;
  onResizeWidth?: (width: number) => void;
  onResizeStart?: () => void;
  onResizeEnd?: () => void;
  onResetWidth?: () => void;
}) {
  const [resizing, setResizing] = useState(false);
  const dragRef = useRef<{ pointerId: number; startX: number; startW: number } | null>(null);
  const resizeCallbackRef = useRef({
    onResizeWidth,
    effectiveMin,
    effectiveMax,
  });
  resizeCallbackRef.current = {
    onResizeWidth,
    effectiveMin,
    effectiveMax,
  };
  const lifecycleRef = useRef({ onResizeStart, onResizeEnd });
  lifecycleRef.current = { onResizeStart, onResizeEnd };

  const cleanupDragRef = useRef<(() => void) | null>(null);

  const stopResizing = useCallback(() => {
    cleanupDragRef.current?.();
    cleanupDragRef.current = null;
    const wasDragging = dragRef.current !== null;
    dragRef.current = null;
    if (wasDragging) lifecycleRef.current.onResizeEnd?.();
    setResizing(false);
    if (typeof document !== "undefined") {
      delete document.body.dataset.paneResizing;
    }
  }, []);

  useEffect(() => {
    if (!isOpen || mode !== "docked") {
      stopResizing();
    }
  }, [isOpen, mode, stopResizing]);

  useEffect(() => () => stopResizing(), [stopResizing]);

  const handleResizerPointerDown = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (event.button !== 0 || !resizeCallbackRef.current.onResizeWidth) return;
      event.preventDefault();
      stopResizing();
      const pointerId = typeof event.pointerId === "number" ? event.pointerId : -1;
      dragRef.current = { pointerId, startX: event.clientX, startW: effectiveNow };
      lifecycleRef.current.onResizeStart?.();
      setResizing(true);
      if (typeof document !== "undefined") {
        document.body.dataset.paneResizing = "true";
      }

      const handleMove = (moveEvent: PointerEvent) => {
        const drag = dragRef.current;
        const { onResizeWidth: notifyResize, effectiveMin: minW, effectiveMax: maxW } = resizeCallbackRef.current;
        if (!drag || !notifyResize) return;
        if (drag.pointerId !== -1 && typeof moveEvent.pointerId === "number" && moveEvent.pointerId !== drag.pointerId) {
          return;
        }
        const next = snapOddPaneWidth(drag.startW + (drag.startX - moveEvent.clientX), minW, maxW);
        notifyResize(next);
      };
      const handleStop = (stopEvent: PointerEvent) => {
        const drag = dragRef.current;
        if (!drag) return;
        if (drag.pointerId !== -1 && typeof stopEvent.pointerId === "number" && stopEvent.pointerId !== drag.pointerId) {
          return;
        }
        stopResizing();
      };

      window.addEventListener("pointermove", handleMove);
      window.addEventListener("pointerup", handleStop);
      window.addEventListener("pointercancel", handleStop);
      cleanupDragRef.current = () => {
        window.removeEventListener("pointermove", handleMove);
        window.removeEventListener("pointerup", handleStop);
        window.removeEventListener("pointercancel", handleStop);
      };

      try {
        event.currentTarget.setPointerCapture?.(event.pointerId);
      } catch {
        // jsdom 等环境不支持 pointer capture 时依赖 window 全局监听
      }
    },
    [effectiveNow, stopResizing],
  );

  const handleResizerKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      if (!onResizeWidth) return;
      if (event.key === "ArrowLeft") {
        event.preventDefault();
        onResizeWidth(snapOddPaneWidth(effectiveNow + RIGHT_PANE_KEYBOARD_STEP, effectiveMin, effectiveMax));
      } else if (event.key === "ArrowRight") {
        event.preventDefault();
        onResizeWidth(snapOddPaneWidth(effectiveNow - RIGHT_PANE_KEYBOARD_STEP, effectiveMin, effectiveMax));
      } else if (event.key === "Home") {
        event.preventDefault();
        onResizeWidth(effectiveMin);
      } else if (event.key === "End") {
        event.preventDefault();
        onResizeWidth(effectiveMax);
      } else if (event.key === "Enter" && onResetWidth) {
        event.preventDefault();
        onResetWidth();
      }
    },
    [effectiveMax, effectiveMin, effectiveNow, onResetWidth, onResizeWidth],
  );

  return { resizing, stopResizing, handleResizerPointerDown, handleResizerKeyDown };
}
