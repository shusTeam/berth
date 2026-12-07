import "./shell.css";

export { ViewStage } from "./ViewStage";
export { WORKSPACE_TITLES } from "./workspace";
export type { WorkspaceKey, ThemeMode, NavSubItem, TitleBreadcrumb, TitleSubTab, TitleSubTabsMore } from "./workspace";
export { TitleBar } from "./TitleBar";
export { CompactWindowBar } from "./CompactWindowBar";
export { NavRail } from "./NavRail";
export { StatusBar } from "./StatusBar";
export { WindowThemeSync } from "./WindowThemeSync";
export {
  RIGHT_PANE_STORAGE_KEY,
  RIGHT_PANE_INSPECTOR_STORAGE_KEY,
  RIGHT_PANE_MIN_W,
  RIGHT_PANE_INSPECTOR_W,
  RIGHT_PANE_DEFAULT_W,
  RIGHT_PANE_XL_DEFAULT_W,
  RIGHT_PANE_KEYBOARD_STEP,
  snapOddPaneWidth,
  isInspectorContextKey,
  getRightPaneContextKey,
  contextKeyForEntityType,
  useRightWorkbenchController,
  RightWorkbenchPane,
} from "./RightWorkbenchPane";
export type { RightWorkbenchMode, RightPaneContextKey, RightWorkbenchTarget } from "./RightWorkbenchPane";
