import { useEffect } from "react";
import type { WorkspaceKey } from "../ui/shell";

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target.isContentEditable;
}

export const WORKSPACE_ORDER: WorkspaceKey[] = [
  "overview",
  "projects",
  "machine",
  "hosts",
  "space",
  "env",
  "plugins",
  "settings",
  "activity",
];

/**
 * 全局快捷键（与原 App.tsx keydown 监听一致）：
 * Ctrl/⌘+K 命令面板、Esc 关面板/退右栏全屏、Ctrl/⌘+B 侧栏、
 * Ctrl/⌘+Shift+M 右栏全屏、Ctrl/⌘+\ 右栏开关、数字键直达工作区。
 */
export function useGlobalHotkeys(args: {
  platform?: string;
  paletteOpen: boolean;
  togglePalette: () => void;
  closePalette: () => void;
  paneFullscreen: boolean;
  exitPaneFullscreen: () => void;
  onToggleSidebar: () => void;
  rightPaneAllowed: boolean;
  onTogglePaneFullscreen: () => void;
  onToggleRightPane: () => void;
  navigate: (intent: { workspace: WorkspaceKey }) => void;
}): void {
  const {
    platform,
    paletteOpen,
    togglePalette,
    closePalette,
    paneFullscreen,
    exitPaneFullscreen,
    onToggleSidebar,
    rightPaneAllowed,
    onTogglePaneFullscreen,
    onToggleRightPane,
    navigate,
  } = args;

  useEffect(() => {
    const isMac = platform === "darwin" || (typeof navigator !== "undefined" && /mac/i.test(navigator.platform));
    const onKey = (e: KeyboardEvent) => {
      const hasMod = isMac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
      const keyLower = e.key.toLowerCase();

      if (hasMod && !e.altKey && keyLower === "k") {
        e.preventDefault();
        togglePalette();
        return;
      }

      if (e.key === "Escape" && paletteOpen) {
        e.preventDefault();
        closePalette();
        return;
      }

      if (e.key === "Escape" && paneFullscreen) {
        e.preventDefault();
        exitPaneFullscreen();
        return;
      }

      if (hasMod && !e.altKey && keyLower === "b") {
        e.preventDefault();
        onToggleSidebar();
        return;
      }

      if (hasMod && e.shiftKey && !e.altKey && keyLower === "m") {
        if (!rightPaneAllowed) return;
        e.preventDefault();
        onTogglePaneFullscreen();
        return;
      }

      if (hasMod && !e.altKey && (e.key === "\\" || e.key === "|")) {
        if (!rightPaneAllowed) return;
        e.preventDefault();
        onToggleRightPane();
        return;
      }

      if (e.key >= "1" && e.key <= "9") {
        const idx = Number(e.key) - 1;
        if ((hasMod && !e.altKey) || (e.altKey && !hasMod && !isEditableTarget(e.target))) {
          const targetWs = WORKSPACE_ORDER[idx];
          if (targetWs) {
            e.preventDefault();
            closePalette();
            navigate({ workspace: targetWs });
          }
        }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [
    paletteOpen,
    togglePalette,
    closePalette,
    paneFullscreen,
    exitPaneFullscreen,
    onToggleSidebar,
    rightPaneAllowed,
    onTogglePaneFullscreen,
    onToggleRightPane,
    navigate,
    platform,
  ]);
}
