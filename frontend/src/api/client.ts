export {
  classifyError,
  closeToolWindow,
  consumePendingDockBackForWindow,
  currentToolSession,
  detectClientPlatform,
  dockToolWindowToMain,
  getToolWindowState,
  getWindowSessionKey,
  minimiseToolWindow,
  onDesktopEvent,
  setToolWindowPinned,
  syncFramelessWindowResizable,
  toggleToolWindowMaximise,
  type DockBackPayload,
  type StructuredUIError,
  type ToolWindowState,
  type UIErrorKind,
  type WindowSizeTier,
} from "./transport";

export { normalizeRuntime, normalizeServiceStatus, normalizeTray } from "./normalizers";
export type * as DesktopContract from "./types.gen";
export type { TreemapNode } from "./viewModels";

import { hostsApi } from "./hostsApi";
import { actionApi, projectsApi } from "./projectsApi";
import { runtimeApi } from "./runtimeApi";
import { spaceApi } from "./spaceApi";
import { systemApi } from "./systemApi";

export { hostsApi, projectsApi, runtimeApi, spaceApi, systemApi, actionApi };

export const berthApi = {
  ...systemApi,
  ...runtimeApi,
  ...spaceApi,
  ...projectsApi,
  ...hostsApi,
};
