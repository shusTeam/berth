// 24x24 SF Symbols 级高辨识度矢量图标库：
// 1. 状态切换图标对（sun/moon/system、play/stop、copy/check、link/unlink、chevron-right/chevron-down、menu/close、lock/unlock、maximise/restore）
//    采用固定 4 段三次贝塞尔连续坐标插值形变（无淡入淡出替换，支持中途反向衔接与减少动态效果）
// 2. 复杂工作区与功能图标（runtime、storage、fleet、layers、refresh、trash、search、logs、berth-mark）
//    采用标准圆弧与精细几何多路径绘制，并在 hover 时对局部笔画做微位移/旋转反馈
export type CubicSeg = [number, number, number, number, number, number, number, number];

export type IconShape = [CubicSeg, CubicSeg, CubicSeg, CubicSeg];

function lineSeg(x1: number, y1: number, x2: number, y2: number): CubicSeg {
  return [
    x1,
    y1,
    x1 + (x2 - x1) / 3,
    y1 + (y2 - y1) / 3,
    x1 + ((x2 - x1) * 2) / 3,
    y1 + ((y2 - y1) * 2) / 3,
    x2,
    y2,
  ];
}

function collapsePt(x: number, y: number): CubicSeg {
  return [x, y, x, y, x, y, x, y];
}

export type IconName =
  | "sun"
  | "moon"
  | "system"
  | "play"
  | "stop"
  | "chevron-right"
  | "chevron-down"
  | "menu"
  | "more"
  | "close"
  | "plus"
  | "check"
  | "copy"
  | "link"
  | "unlink"
  | "lock"
  | "unlock"
  | "pin"
  | "unpin"
  | "refresh"
  | "trash"
  | "search"
  | "logs"
  | "runtime"
  | "storage"
  | "fleet"
  | "layers"
  | "minimise"
  | "maximise"
  | "restore"
  | "pane-expand"
  | "pane-restore"
  | "berth-mark"
  | "external"
  | "dock-in"
  | "folder"
  | "pause"
  | "sidebar-open"
  | "sidebar-closed"
  | "dock-open"
  | "dock-closed"
  | "overview-open"
  | "overview-closed"
  | "container"
  | "database"
  | "terminal"
  | "globe"
  | "arrow-left"
  | "server"
  | "puzzle"
  | "code"
  | "shield"
  | "key"
  | "transfer"
  | "activity"
  | "split-h"
  | "split-v"
  | "star"
  | "star-filled"
  | "battery";

export const MORPH_SHAPES: Record<IconName, IconShape> = {
  pin: [
    lineSeg(8, 5, 16, 5),
    lineSeg(9, 5, 8, 13),
    lineSeg(7, 13, 17, 13),
    lineSeg(12, 13, 12, 20),
  ],
  unpin: [
    lineSeg(14, 4, 20, 10),
    lineSeg(14, 5, 8, 9),
    lineSeg(7, 8, 15, 16),
    lineSeg(11, 12, 5, 18),
  ],
  sun: [
    [12, 7.2, 14.65, 7.2, 16.8, 9.35, 16.8, 12],
    [16.8, 12, 16.8, 14.65, 14.65, 16.8, 12, 16.8],
    [12, 16.8, 9.35, 16.8, 7.2, 14.65, 7.2, 12],
    [7.2, 12, 7.2, 9.35, 9.35, 7.2, 12, 7.2],
  ],
  moon: [
    [13.2, 4.9, 8.7, 5.1, 5.2, 8.3, 5.2, 12.2],
    [5.2, 12.2, 5.2, 16.2, 8.4, 19.1, 12.4, 19.1],
    [12.4, 19.1, 15.5, 19.1, 18.1, 17.1, 19.1, 14.3],
    [19.1, 14.3, 14.2, 14.9, 10.6, 10.4, 13.2, 4.9],
  ],
  system: [
    lineSeg(4.5, 5.5, 19.5, 5.5),
    lineSeg(19.5, 5.5, 19.5, 15.2),
    lineSeg(19.5, 15.2, 4.5, 15.2),
    lineSeg(4.5, 15.2, 4.5, 5.5),
  ],
  play: [
    lineSeg(7.5, 5.2, 18.5, 12),
    lineSeg(18.5, 12, 7.5, 18.8),
    lineSeg(7.5, 18.8, 7.5, 5.2),
    collapsePt(7.5, 5.2),
  ],
  stop: [
    lineSeg(6.5, 6.5, 17.5, 6.5),
    lineSeg(17.5, 6.5, 17.5, 17.5),
    lineSeg(17.5, 17.5, 6.5, 17.5),
    lineSeg(6.5, 17.5, 6.5, 6.5),
  ],
  "chevron-right": [
    lineSeg(9, 6, 15, 12),
    lineSeg(15, 12, 9, 18),
    collapsePt(15, 12),
    collapsePt(9, 18),
  ],
  "chevron-down": [
    lineSeg(6, 9, 12, 15),
    lineSeg(12, 15, 18, 9),
    collapsePt(12, 15),
    collapsePt(18, 9),
  ],
  menu: [
    lineSeg(4.5, 7, 19.5, 7),
    lineSeg(4.5, 12, 19.5, 12),
    lineSeg(4.5, 17, 19.5, 17),
    collapsePt(12, 12),
  ],
  more: [
    collapsePt(5.5, 12),
    collapsePt(12, 12),
    collapsePt(18.5, 12),
    collapsePt(12, 12),
  ],
  close: [
    lineSeg(6.5, 6.5, 17.5, 17.5),
    collapsePt(12, 12),
    lineSeg(6.5, 17.5, 17.5, 6.5),
    collapsePt(12, 12),
  ],
  plus: [
    lineSeg(12, 5, 12, 19),
    lineSeg(5, 12, 19, 12),
    collapsePt(12, 12),
    collapsePt(12, 12),
  ],
  check: [
    lineSeg(5, 12.5, 9.8, 17.2),
    lineSeg(9.8, 17.2, 19, 7),
    collapsePt(9.8, 17.2),
    collapsePt(19, 7),
  ],
  copy: [
    lineSeg(8.8, 8.8, 18.8, 8.8),
    lineSeg(18.8, 8.8, 18.8, 18.8),
    lineSeg(18.8, 18.8, 8.8, 18.8),
    lineSeg(8.8, 18.8, 8.8, 8.8),
  ],
  link: [
    [9.5, 14.5, 6.5, 17.5, 4, 15, 6.5, 12],
    [6.5, 12, 8.8, 9.5, 11, 9.5, 13, 11.5],
    [14.5, 9.5, 17.5, 6.5, 20, 9, 17.5, 12],
    lineSeg(9.2, 14.8, 14.8, 9.2),
  ],
  unlink: [
    [8.5, 15.5, 5.5, 18.5, 3, 16, 5.5, 13],
    lineSeg(5.5, 7, 8, 9.5),
    [15.5, 8.5, 18.5, 5.5, 21, 8, 18.5, 11],
    lineSeg(16, 14.5, 18.5, 17),
  ],
  lock: [
    lineSeg(6, 11, 18, 11),
    lineSeg(18, 11, 18, 19),
    lineSeg(6, 19, 18, 19),
    [8, 11, 8, 5.5, 16, 5.5, 16, 11],
  ],
  unlock: [
    lineSeg(6, 11, 18, 11),
    lineSeg(18, 11, 18, 19),
    lineSeg(6, 19, 18, 19),
    [8, 11, 8, 5.5, 16, 4.5, 17.2, 7.5],
  ],
  minimise: [
    lineSeg(6, 12, 18, 12),
    collapsePt(12, 12),
    collapsePt(12, 12),
    collapsePt(12, 12),
  ],
  maximise: [
    lineSeg(6.5, 6.5, 17.5, 6.5),
    lineSeg(17.5, 6.5, 17.5, 17.5),
    lineSeg(17.5, 17.5, 6.5, 17.5),
    lineSeg(6.5, 17.5, 6.5, 6.5),
  ],
  restore: [
    lineSeg(5.8, 8.5, 15.5, 8.5),
    lineSeg(15.5, 8.5, 15.5, 18.2),
    lineSeg(15.5, 18.2, 5.8, 18.2),
    lineSeg(5.8, 18.2, 5.8, 8.5),
  ],
  "pane-expand": [
    [5.5, 9.5, 5.5, 5.5, 5.5, 5.5, 9.5, 5.5],
    [14.5, 5.5, 18.5, 5.5, 18.5, 5.5, 18.5, 9.5],
    [18.5, 14.5, 18.5, 18.5, 18.5, 18.5, 14.5, 18.5],
    [9.5, 18.5, 5.5, 18.5, 5.5, 18.5, 5.5, 14.5],
  ],
  "pane-restore": [
    [5.5, 9.5, 9.5, 9.5, 9.5, 9.5, 9.5, 5.5],
    [14.5, 5.5, 14.5, 9.5, 14.5, 9.5, 18.5, 9.5],
    [18.5, 14.5, 14.5, 14.5, 14.5, 14.5, 14.5, 18.5],
    [9.5, 18.5, 9.5, 14.5, 9.5, 14.5, 5.5, 14.5],
  ],
  refresh: [
    [18.5, 12, 18.5, 8, 15.5, 5, 12, 5],
    [12, 5, 8, 5, 5.5, 8.2, 5.5, 12],
    [5.5, 12, 5.5, 15.8, 8.5, 19, 12.8, 19],
    lineSeg(15.5, 4.5, 19, 7.8),
  ],
  trash: [
    lineSeg(4.5, 6.5, 19.5, 6.5),
    lineSeg(17.2, 6.5, 16.4, 19.5),
    lineSeg(7.6, 19.5, 16.4, 19.5),
    [9.5, 6.5, 9.5, 3.6, 14.5, 3.6, 14.5, 6.5],
  ],
  search: [
    [11, 5, 14.5, 5, 17, 7.5, 17, 11],
    [17, 11, 17, 14.5, 14.5, 17, 11, 17],
    [11, 17, 7.5, 17, 5, 14.5, 5, 11],
    lineSeg(15.5, 15.5, 19.5, 19.5),
  ],
  logs: [
    lineSeg(5, 7.5, 9.5, 12),
    lineSeg(9.5, 12, 5, 16.5),
    lineSeg(11.5, 16.5, 19, 16.5),
    collapsePt(19, 16.5),
  ],
  runtime: [
    lineSeg(3.5, 12, 7.5, 12),
    lineSeg(7.5, 12, 10, 6),
    lineSeg(10, 6, 13.8, 18),
    lineSeg(13.8, 18, 20.5, 12),
  ],
  storage: [
    lineSeg(4, 6, 20, 6),
    lineSeg(4, 12, 20, 12),
    lineSeg(4, 18, 20, 18),
    lineSeg(4, 6, 4, 18),
  ],
  fleet: [
    lineSeg(4, 5, 10, 5),
    lineSeg(14, 5, 20, 5),
    lineSeg(4, 14, 10, 14),
    lineSeg(14, 14, 20, 14),
  ],
  layers: [
    lineSeg(12, 4, 20, 8.5),
    lineSeg(20, 8.5, 12, 13),
    lineSeg(4, 13, 12, 17.5),
    lineSeg(12, 17.5, 20, 13),
  ],
  "berth-mark": [
    lineSeg(4, 7, 16, 7),
    lineSeg(4, 12, 20, 12),
    lineSeg(4, 17, 16, 17),
    collapsePt(12, 12),
  ],
  external: [
    lineSeg(14, 5, 19, 5),
    lineSeg(19, 5, 19, 10),
    lineSeg(10, 14, 19, 5),
    lineSeg(5, 9, 5, 19),
  ],
  "dock-in": [
    lineSeg(10, 19, 5, 19),
    lineSeg(5, 19, 5, 14),
    lineSeg(14, 10, 5, 19),
    lineSeg(19, 15, 19, 5),
  ],
  folder: [
    lineSeg(3.5, 6, 9.5, 6),
    lineSeg(9.5, 6, 11.5, 8.5),
    lineSeg(11.5, 8.5, 20.5, 8.5),
    lineSeg(3.5, 18.5, 20.5, 18.5),
  ],
  pause: [
    lineSeg(8.5, 5.5, 8.5, 18.5),
    lineSeg(15.5, 5.5, 15.5, 18.5),
    collapsePt(8.5, 12),
    collapsePt(15.5, 12),
  ],
  "sidebar-open": [
    lineSeg(4.5, 5.5, 19.5, 5.5),
    lineSeg(4.5, 18.5, 19.5, 18.5),
    lineSeg(4.5, 5.5, 4.5, 18.5),
    lineSeg(10, 5.5, 10, 18.5),
  ],
  "sidebar-closed": [
    lineSeg(4.5, 5.5, 19.5, 5.5),
    lineSeg(4.5, 18.5, 19.5, 18.5),
    lineSeg(4.5, 5.5, 4.5, 18.5),
    lineSeg(6.8, 5.5, 6.8, 18.5),
  ],
  "dock-open": [
    lineSeg(4.5, 5.5, 19.5, 5.5),
    lineSeg(4.5, 18.5, 19.5, 18.5),
    lineSeg(19.5, 5.5, 19.5, 18.5),
    lineSeg(14, 5.5, 14, 18.5),
  ],
  "dock-closed": [
    lineSeg(4.5, 5.5, 19.5, 5.5),
    lineSeg(4.5, 18.5, 19.5, 18.5),
    lineSeg(19.5, 5.5, 19.5, 18.5),
    lineSeg(17.2, 5.5, 17.2, 18.5),
  ],
  "overview-open": [
    lineSeg(4.5, 5.5, 19.5, 5.5),
    lineSeg(4.5, 18.5, 19.5, 18.5),
    lineSeg(19.5, 5.5, 19.5, 18.5),
    lineSeg(13, 7.5, 13, 14.5),
  ],
  "overview-closed": [
    lineSeg(4.5, 5.5, 19.5, 5.5),
    lineSeg(4.5, 18.5, 19.5, 18.5),
    lineSeg(19.5, 5.5, 19.5, 18.5),
    lineSeg(17.2, 7.5, 17.2, 14.5),
  ],
  container: [
    lineSeg(12, 3.5, 20, 8),
    lineSeg(20, 8, 20, 16),
    lineSeg(20, 16, 12, 20.5),
    lineSeg(12, 20.5, 4, 16),
  ],
  database: [
    lineSeg(5, 6.5, 19, 6.5),
    lineSeg(19, 6.5, 19, 17.5),
    lineSeg(19, 17.5, 5, 17.5),
    lineSeg(5, 17.5, 5, 6.5),
  ],
  terminal: [
    lineSeg(4, 5, 20, 5),
    lineSeg(20, 5, 20, 19),
    lineSeg(20, 19, 4, 19),
    lineSeg(4, 19, 4, 5),
  ],
  globe: [
    [12, 4, 16.4, 4, 20, 7.6, 20, 12],
    [20, 12, 20, 16.4, 16.4, 20, 12, 20],
    [12, 20, 7.6, 20, 4, 16.4, 4, 12],
    [4, 12, 4, 7.6, 7.6, 4, 12, 4],
  ],
  "arrow-left": [
    lineSeg(19, 12, 5, 12),
    lineSeg(11, 6, 5, 12),
    lineSeg(5, 12, 11, 18),
    collapsePt(11, 18),
  ],
  server: [
    lineSeg(4, 5, 20, 5),
    lineSeg(20, 5, 20, 19),
    lineSeg(20, 19, 4, 19),
    lineSeg(4, 19, 4, 5),
  ],
  puzzle: [
    lineSeg(5, 6, 19, 6),
    lineSeg(19, 6, 19, 19),
    lineSeg(19, 19, 5, 19),
    lineSeg(5, 19, 5, 6),
  ],
  code: [
    lineSeg(9, 7, 4, 12),
    lineSeg(4, 12, 9, 17),
    lineSeg(15, 7, 20, 12),
    lineSeg(20, 12, 15, 17),
  ],
  shield: [
    lineSeg(12, 3.8, 19, 6.8),
    lineSeg(19, 6.8, 17.5, 15.2),
    lineSeg(17.5, 15.2, 12, 20.2),
    lineSeg(12, 20.2, 5, 6.8),
  ],
  key: [
    lineSeg(8.5, 9, 12.5, 13),
    lineSeg(12.5, 13, 19.5, 6),
    lineSeg(16.5, 9, 18.8, 11.3),
    lineSeg(14, 11.5, 16.2, 13.7),
  ],
  transfer: [
    lineSeg(5, 9, 19, 9),
    lineSeg(15.5, 5.5, 19, 9),
    lineSeg(19, 15, 5, 15),
    lineSeg(8.5, 18.5, 5, 15),
  ],
  activity: [
    lineSeg(3.5, 12, 8.5, 12),
    lineSeg(8.5, 12, 10.8, 6.5),
    lineSeg(10.8, 6.5, 13.8, 17.5),
    lineSeg(13.8, 17.5, 20.5, 12),
  ],
  "split-h": [
    lineSeg(12, 5.2, 12, 18.8),
    collapsePt(12, 18.8),
    collapsePt(12, 12),
    collapsePt(12, 5.2),
  ],
  "split-v": [
    lineSeg(4.2, 12, 19.8, 12),
    collapsePt(19.8, 12),
    collapsePt(12, 12),
    collapsePt(4.2, 12),
  ],
  star: [
    lineSeg(12, 4, 14.8, 9.6),
    lineSeg(14.8, 9.6, 20, 10.4),
    lineSeg(20, 10.4, 16, 14.5),
    lineSeg(16, 14.5, 12, 4),
  ],
  "star-filled": [
    lineSeg(12, 4, 14.8, 9.6),
    lineSeg(14.8, 9.6, 20, 10.4),
    lineSeg(20, 10.4, 16, 14.5),
    lineSeg(16, 14.5, 12, 4),
  ],
  battery: [
    lineSeg(3.5, 7.2, 18.5, 7.2),
    lineSeg(18.5, 7.2, 18.5, 16.8),
    lineSeg(18.5, 16.8, 3.5, 16.8),
    lineSeg(3.5, 16.8, 3.5, 7.2),
  ],
};

export const DEDICATED_RENDER: Partial<Record<IconName, boolean>> = {
  runtime: true,
  storage: true,
  fleet: true,
  layers: true,
  refresh: true,
  search: true,
  logs: true,
  "berth-mark": true,
  external: true,
  "dock-in": true,
  folder: true,
  container: true,
  database: true,
  terminal: true,
  globe: true,
  server: true,
  puzzle: true,
  shield: true,
  key: true,
  transfer: true,
  activity: true,
  star: true,
  "star-filled": true,
};
