import { useEffect, useRef, useState } from "react";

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
  | "star-filled";

const MORPH_SHAPES: Record<IconName, IconShape> = {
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
};

const DEDICATED_RENDER: Partial<Record<IconName, boolean>> = {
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

function prefersReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

function easeOutCubic(t: number): number {
  return 1 - Math.pow(1 - t, 3);
}

function interpolateShape(from: IconShape, to: IconShape, t: number): IconShape {
  const mapSeg = (sA: CubicSeg, sB: CubicSeg): CubicSeg => [
    sA[0] + (sB[0] - sA[0]) * t,
    sA[1] + (sB[1] - sA[1]) * t,
    sA[2] + (sB[2] - sA[2]) * t,
    sA[3] + (sB[3] - sA[3]) * t,
    sA[4] + (sB[4] - sA[4]) * t,
    sA[5] + (sB[5] - sA[5]) * t,
    sA[6] + (sB[6] - sA[6]) * t,
    sA[7] + (sB[7] - sA[7]) * t,
  ];
  return [
    mapSeg(from[0], to[0]),
    mapSeg(from[1], to[1]),
    mapSeg(from[2], to[2]),
    mapSeg(from[3], to[3]),
  ];
}

export function applyHoverDeformation(shape: IconShape, name: IconName, hovered: boolean): IconShape {
  if (!hovered || prefersReducedMotion()) return shape;
  const nudge = (seg: CubicSeg, dx: number, dy: number, scale = 1): CubicSeg => {
    const cx = 12;
    const cy = 12;
    const tr = (x: number, y: number): [number, number] => [
      cx + (x - cx) * scale + dx,
      cy + (y - cy) * scale + dy,
    ];
    const [x0, y0] = tr(seg[0], seg[1]);
    const [x1, y1] = tr(seg[2], seg[3]);
    const [x2, y2] = tr(seg[4], seg[5]);
    const [x3, y3] = tr(seg[6], seg[7]);
    return [x0, y0, x1, y1, x2, y2, x3, y3];
  };
  if (name === "moon") {
    const rad = (-11 * Math.PI) / 180;
    const cos = Math.cos(rad);
    const sin = Math.sin(rad);
    const rot = (seg: CubicSeg): CubicSeg => {
      const r = (x: number, y: number): [number, number] => {
        const dx = x - 12;
        const dy = y - 12;
        return [12 + dx * cos - dy * sin, 12 + dx * sin + dy * cos];
      };
      const [x0, y0] = r(seg[0], seg[1]);
      const [x1, y1] = r(seg[2], seg[3]);
      const [x2, y2] = r(seg[4], seg[5]);
      const [x3, y3] = r(seg[6], seg[7]);
      return [x0, y0, x1, y1, x2, y2, x3, y3];
    };
    return [rot(shape[0]), rot(shape[1]), rot(shape[2]), rot(shape[3])];
  }
  if (name === "play" || name === "chevron-right") {
    return [nudge(shape[0], 0.9, 0), nudge(shape[1], 0.9, 0), nudge(shape[2], 0.5, 0), shape[3]];
  }
  if (name === "arrow-left") {
    return [nudge(shape[0], -1.1, 0), nudge(shape[1], -1.1, 0), nudge(shape[2], -1.1, 0), shape[3]];
  }
  if (name === "sidebar-open" || name === "dock-closed" || name === "overview-closed") {
    return [shape[0], shape[1], shape[2], nudge(shape[3], -0.9, 0)];
  }
  if (name === "sidebar-closed" || name === "dock-open" || name === "overview-open") {
    return [shape[0], shape[1], shape[2], nudge(shape[3], 0.9, 0)];
  }
  if (name === "lock") {
    return [shape[0], shape[1], shape[2], nudge(shape[3], 0, -1.1)];
  }
  if (name === "unlock") {
    return [shape[0], shape[1], shape[2], nudge(shape[3], 0.5, -0.9)];
  }
  if (name === "trash") {
    return [nudge(shape[0], 0, -1.2), shape[1], shape[2], nudge(shape[3], 0, -1.2)];
  }
  if (name === "pane-expand") {
    return [
      nudge(shape[0], -0.6, -0.6),
      nudge(shape[1], 0.6, -0.6),
      nudge(shape[2], 0.6, 0.6),
      nudge(shape[3], -0.6, 0.6),
    ];
  }
  if (name === "pane-restore") {
    return [
      nudge(shape[0], 0.5, 0.5),
      nudge(shape[1], -0.5, 0.5),
      nudge(shape[2], -0.5, -0.5),
      nudge(shape[3], 0.5, -0.5),
    ];
  }
  return [
    nudge(shape[0], 0, 0, 1.07),
    nudge(shape[1], 0, 0, 1.07),
    nudge(shape[2], 0, 0, 1.07),
    nudge(shape[3], 0, 0, 1.07),
  ];
}

export function shapeToPathD(shape: IconShape): string {
  return shape
    .map(
      (s) =>
        `M ${s[0].toFixed(2)} ${s[1].toFixed(2)} C ${s[2].toFixed(2)} ${s[3].toFixed(2)} ${s[4].toFixed(2)} ${s[5].toFixed(2)} ${s[6].toFixed(2)} ${s[7].toFixed(2)}`,
    )
    .join(" ");
}

export interface MorphIconProps {
  name: IconName;
  hovered?: boolean;
  size?: number;
}

const SUN_RAYS = [
  [12, 3.1, 12, 4.8],
  [12, 19.2, 12, 20.9],
  [3.1, 12, 4.8, 12],
  [19.2, 12, 20.9, 12],
  [5.7, 5.7, 6.9, 6.9],
  [17.1, 17.1, 18.3, 18.3],
  [5.7, 18.3, 6.9, 17.1],
  [17.1, 6.9, 18.3, 5.7],
] as const;

export function MorphIcon({ name, hovered = false, size }: MorphIconProps) {
  const target = applyHoverDeformation(MORPH_SHAPES[name], name, hovered);
  const [current, setCurrent] = useState<IconShape>(() => target);
  const liveRef = useRef<IconShape>(target);

  useEffect(() => {
    const goal = applyHoverDeformation(MORPH_SHAPES[name], name, hovered);
    if (prefersReducedMotion()) {
      liveRef.current = goal;
      setCurrent(goal);
      return;
    }
    const startShape = liveRef.current;
    const startTime = performance.now();
    const duration = 210;
    let rafId = 0;

    const step = (now: number) => {
      const rawT = Math.min(1, (now - startTime) / duration);
      const eased = easeOutCubic(rawT);
      const next = interpolateShape(startShape, goal, eased);
      liveRef.current = next;
      setCurrent(next);
      if (rawT < 1) {
        rafId = requestAnimationFrame(step);
      }
    };
    rafId = requestAnimationFrame(step);
    return () => {
      if (rafId) cancelAnimationFrame(rafId);
    };
  }, [name, hovered]);

  const hoverShift = hovered && !prefersReducedMotion();

  if (DEDICATED_RENDER[name]) {
    return (
      <svg className="icon-svg" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        {name === "runtime" ? (
          <g style={{ transform: hoverShift ? "scale(1.06)" : "none", transformOrigin: "12px 12px", transition: "transform var(--motion-fast) var(--ease-standard)" }}>
            <rect x="3" y="4" width="18" height="16" rx="4" />
            <path d="M6.5 12h2.5l1.8-3.8 2.6 7.6 1.9-3.8h2.2" />
          </g>
        ) : null}
        {name === "storage" ? (
          <g style={{ transform: hoverShift ? "translateY(-0.6px)" : "none", transition: "transform var(--motion-fast) var(--ease-standard)" }}>
            <rect x="3.5" y="4.5" width="17" height="6" rx="2" />
            <rect x="3.5" y="13.5" width="17" height="6" rx="2" />
            <circle cx="7.5" cy="7.5" r="0.9" fill="currentColor" />
            <circle cx="7.5" cy="16.5" r="0.9" fill="currentColor" />
            <path d="M12 7.5h4.5M12 16.5h4.5" />
          </g>
        ) : null}
        {name === "fleet" ? (
          <g style={{ transform: hoverShift ? "scale(1.06)" : "none", transformOrigin: "12px 12px", transition: "transform var(--motion-fast) var(--ease-standard)" }}>
            <rect x="3.5" y="4" width="7" height="7" rx="2" />
            <rect x="13.5" y="4" width="7" height="7" rx="2" />
            <rect x="3.5" y="13" width="7" height="7" rx="2" />
            <rect x="13.5" y="13" width="7" height="7" rx="2" />
          </g>
        ) : null}
        {name === "layers" ? (
          <g style={{ transform: hoverShift ? "translateY(-0.8px)" : "none", transition: "transform var(--motion-fast) var(--ease-standard)" }}>
            <path d="M12 3.5 20.5 8 12 12.5 3.5 8 12 3.5Z" />
            <path d="M3.5 12.5 12 17l8.5-4.5" />
            <path d="M3.5 16.5 12 21l8.5-4.5" />
          </g>
        ) : null}
        {name === "refresh" ? (
          <g style={{ transform: hoverShift ? "rotate(28deg)" : "none", transformOrigin: "12px 12px", transition: "transform var(--motion-normal) var(--ease-standard)" }}>
            <path d="M19.5 9a8 8 0 1 0 .1 6.5" />
            <path d="M19.5 4v5h-5" />
          </g>
        ) : null}
        {name === "search" ? (
          <g style={{ transform: hoverShift ? "scale(1.07)" : "none", transformOrigin: "11px 11px", transition: "transform var(--motion-fast) var(--ease-standard)" }}>
            <circle cx="11" cy="11" r="6.5" />
            <path d="m16 16 4.2 4.2" />
          </g>
        ) : null}
        {name === "logs" ? (
          <g style={{ transform: hoverShift ? "translateX(0.6px)" : "none", transition: "transform var(--motion-fast) var(--ease-standard)" }}>
            <rect x="3.5" y="4.5" width="17" height="15" rx="3" />
            <path d="m7.5 9.5 3 2.5-3 2.5M12.5 14.5h4" />
          </g>
        ) : null}
        {name === "berth-mark" ? (
          <g fill="currentColor" stroke="none">
            <path d="M4 5.5h12.5l3.5 2.5-3.5 2.5H4z" />
            <path d="M4 11.5h9.5l3.5 2.5-3.5 2.5H4z" opacity="0.82" />
            <circle cx="19" cy="17.5" r="2.2" />
          </g>
        ) : null}
        {name === "external" ? (
          <g style={{ transform: hoverShift ? "translate(0.7px, -0.7px)" : "none", transition: "transform var(--motion-fast) var(--ease-standard)" }}>
            <path d="M14 4.5h5.5V10" />
            <path d="M19.5 4.5 11 13" />
            <path d="M11 6H6a1.8 1.8 0 0 0-1.8 1.8v10.2A1.8 1.8 0 0 0 6 19.8h10.2A1.8 1.8 0 0 0 18 18v-5" />
          </g>
        ) : null}
        {name === "dock-in" ? (
          <g style={{ transform: hoverShift ? "translate(-0.7px, 0.7px)" : "none", transition: "transform var(--motion-fast) var(--ease-standard)" }}>
            <path d="M14.5 13.5H9V8" />
            <path d="M19.2 4.8 9.4 14.6" />
            <path d="M11 5.2H6A1.8 1.8 0 0 0 4.2 7v11A1.8 1.8 0 0 0 6 19.8h11a1.8 1.8 0 0 0 1.8-1.8v-5" />
          </g>
        ) : null}
        {name === "folder" ? (
          <g style={{ transform: hoverShift ? "scale(1.06)" : "none", transformOrigin: "12px 12px", transition: "transform var(--motion-fast) var(--ease-standard)" }}>
            <path d="M3.5 7A1.8 1.8 0 0 1 5.3 5.2h4.1l2 2.3h7.3a1.8 1.8 0 0 1 1.8 1.8v8.7a1.8 1.8 0 0 1-1.8 1.8H5.3a1.8 1.8 0 0 1-1.8-1.8V7Z" />
          </g>
        ) : null}
        {name === "container" ? (
          <g style={{ transform: hoverShift ? "translateY(-0.8px)" : "none", transition: "transform var(--motion-fast) var(--ease-standard)" }}>
            <path d="M12 3.3 20 7.8v8.4l-8 4.5-8-4.5V7.8l8-4.5Z" />
            <path d="M4 7.8 12 12.2l8-4.4M12 12.2v8.5" />
          </g>
        ) : null}
        {name === "database" ? (
          <g style={{ transform: hoverShift ? "scale(1.05)" : "none", transformOrigin: "12px 12px", transition: "transform var(--motion-fast) var(--ease-standard)" }}>
            <ellipse cx="12" cy="6.2" rx="7" ry="2.7" />
            <path d="M5 6.2v11.6c0 1.5 3.1 2.7 7 2.7s7-1.2 7-2.7V6.2" />
            <path d="M5 12c0 1.5 3.1 2.7 7 2.7s7-1.2 7-2.7" />
          </g>
        ) : null}
        {name === "terminal" ? (
          <g style={{ transform: hoverShift ? "translateX(0.6px)" : "none", transition: "transform var(--motion-fast) var(--ease-standard)" }}>
            <rect x="3.5" y="4.5" width="17" height="15" rx="3.2" />
            <path d="m7.5 9.5 3 2.5-3 2.5M12.5 14.5h4.2" />
          </g>
        ) : null}
        {name === "globe" ? (
          <g style={{ transform: hoverShift ? "scale(1.06)" : "none", transformOrigin: "12px 12px", transition: "transform var(--motion-fast) var(--ease-standard)" }}>
            <circle cx="12" cy="12" r="8" />
            <path d="M4.2 12h15.6M12 4a12.5 12.5 0 0 1 3.3 8 12.5 12.5 0 0 1-3.3 8 12.5 12.5 0 0 1-3.3-8A12.5 12.5 0 0 1 12 4Z" />
          </g>
        ) : null}
        {name === "server" ? (
          <g style={{ transform: hoverShift ? "translateY(-0.7px)" : "none", transition: "transform var(--motion-fast) var(--ease-standard)" }}>
            <rect x="3.5" y="4" width="17" height="6.5" rx="2" />
            <rect x="3.5" y="13.5" width="17" height="6.5" rx="2" />
            <circle cx="7.5" cy="7.25" r="0.95" fill="currentColor" stroke="none" />
            <circle cx="7.5" cy="16.75" r="0.95" fill="currentColor" stroke="none" />
            <path d="M12.5 7.25h4.5M12.5 16.75h4.5" />
          </g>
        ) : null}
        {name === "puzzle" ? (
          <g style={{ transform: hoverShift ? "rotate(6deg) scale(1.05)" : "none", transformOrigin: "12px 12px", transition: "transform var(--motion-fast) var(--ease-standard)" }}>
            <path d="M9.5 5.5a2.2 2.2 0 1 1 5 0h3.2a1.8 1.8 0 0 1 1.8 1.8v3.2a2.2 2.2 0 1 0 0 4.5v3.2a1.8 1.8 0 0 1-1.8 1.8H6.3a1.8 1.8 0 0 1-1.8-1.8V7.3a1.8 1.8 0 0 1 1.8-1.8h3.2Z" />
          </g>
        ) : null}
        {name === "shield" ? (
          <g style={{ transform: hoverShift ? "translateY(-0.8px) scale(1.04)" : "none", transformOrigin: "12px 12px", transition: "transform var(--motion-fast) var(--ease-standard)" }}>
            <path d="M12 3.5 19 6.6v5.2c0 4.5-3 7.7-7 9-4-1.3-7-4.5-7-9V6.6L12 3.5Z" />
            <path d="m9.2 12.1 2 2 3.8-4" />
          </g>
        ) : null}
        {name === "key" ? (
          <g style={{ transform: hoverShift ? "rotate(-8deg) scale(1.04)" : "none", transformOrigin: "12px 12px", transition: "transform var(--motion-fast) var(--ease-standard)" }}>
            <circle cx="8" cy="15.5" r="4" />
            <path d="m11 12.5 8.5-8.5M16 7.5l2.5 2.5M18.5 5l2 2" />
          </g>
        ) : null}
        {name === "transfer" ? (
          <g style={{ transform: hoverShift ? "scaleX(1.07)" : "none", transformOrigin: "12px 12px", transition: "transform var(--motion-fast) var(--ease-standard)" }}>
            <path d="M4.5 8.5h15M15.8 5l3.7 3.5-3.7 3.5" />
            <path d="M19.5 15.5h-15M8.2 12l-3.7 3.5 3.7 3.5" />
          </g>
        ) : null}
        {name === "activity" ? (
          <g style={{ transform: hoverShift ? "scale(1.06)" : "none", transformOrigin: "12px 12px", transition: "transform var(--motion-fast) var(--ease-standard)" }}>
            <path d="M3.5 12h4l2.4-6 4.2 12 2.4-6h4" />
          </g>
        ) : null}
        {name === "star" || name === "star-filled" ? (
          <g style={{ transform: hoverShift ? "scale(1.08)" : "none", transformOrigin: "12px 12px", transition: "transform var(--motion-fast) var(--ease-standard)" }}>
            <polygon
              points="12 3.8 14.6 9.1 20.4 9.9 16.2 14 17.2 19.8 12 17 6.8 19.8 7.8 14 3.6 9.9 9.4 9.1 12 3.8"
              fill={name === "star-filled" ? "currentColor" : "none"}
            />
          </g>
        ) : null}
      </svg>
    );
  }

  const isThemeIcon = name === "sun" || name === "moon" || name === "system";

  return (
    <svg className="icon-svg" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {name === "split-h" || name === "split-v" ? (
        <rect x="4" y="5" width="16" height="14" rx="2.5" />
      ) : null}
      {name === "sidebar-open" || name === "sidebar-closed" ? (
        <rect
          x="4.5"
          y="5.5"
          width="5.5"
          height="13"
          rx="1"
          fill="currentColor"
          stroke="none"
          style={{
            opacity: name === "sidebar-open" ? 0.2 : 0,
            transition: "opacity var(--motion-fast) var(--ease-standard)",
          }}
        />
      ) : null}
      {name === "dock-open" || name === "dock-closed" ? (
        <rect
          x="14"
          y="5.5"
          width="5.5"
          height="13"
          rx="1"
          fill="currentColor"
          stroke="none"
          style={{
            opacity: name === "dock-open" ? 0.2 : 0,
            transition: "opacity var(--motion-fast) var(--ease-standard)",
          }}
        />
      ) : null}
      {name === "overview-open" || name === "overview-closed" ? (
        <rect
          x="13"
          y="7.5"
          width="4.5"
          height="7"
          rx="1.2"
          fill="currentColor"
          stroke="none"
          style={{
            opacity: name === "overview-open" ? 0.24 : 0,
            transition: "opacity var(--motion-fast) var(--ease-standard)",
          }}
        />
      ) : null}
      {name === "pane-expand" || name === "pane-restore" ? (
        <path
          d={current
            .map(
              (s) =>
                `M ${s[0].toFixed(2)} ${s[1].toFixed(2)} L ${s[2].toFixed(2)} ${s[3].toFixed(2)} L ${s[6].toFixed(2)} ${s[7].toFixed(2)}`,
            )
            .join(" ")}
        />
      ) : (
        <path d={shapeToPathD(current)} />
      )}
      {isThemeIcon ? (
        <g
          style={{
            opacity: name === "sun" ? 1 : 0,
            transform: name === "sun" ? (hoverShift ? "rotate(18deg) scale(1.04)" : "scale(1)") : "scale(0.65)",
            transformOrigin: "12px 12px",
            transition: "opacity var(--motion-fast) var(--ease-standard), transform var(--motion-normal) var(--ease-standard)",
          }}
        >
          {SUN_RAYS.map(([x1, y1, x2, y2], idx) => (
            <line key={idx} x1={x1} y1={y1} x2={x2} y2={y2} />
          ))}
        </g>
      ) : null}
      {isThemeIcon ? (
        <g
          style={{
            opacity: name === "system" ? 1 : 0,
            transform: name === "system" ? "scaleY(1)" : "scaleY(0.25)",
            transformOrigin: "12px 15.2px",
            transition: "opacity var(--motion-fast) var(--ease-standard), transform var(--motion-normal) var(--ease-standard)",
          }}
        >
          <line x1="12" y1="15.2" x2="12" y2="18.8" />
          <line x1="8.5" y1="18.8" x2="15.5" y2="18.8" />
        </g>
      ) : null}
      {name === "lock" || name === "unlock" ? <line x1="6" y1="11" x2="6" y2="19" /> : null}
      {name === "trash" ? (
        <g>
          <line x1="6.8" y1="6.5" x2="7.6" y2="19.5" />
          <line x1="10.2" y1="10.5" x2="10.2" y2="16.2" />
          <line x1="13.8" y1="10.5" x2="13.8" y2="16.2" />
        </g>
      ) : null}
      {name === "copy" ? <path d="M5.2 15.2V6.6A1.4 1.4 0 0 1 6.6 5.2h8.6" /> : null}
      {name === "restore" ? <path d="M8.8 8.5V5.8h9.4v9.4h-2.7" /> : null}
      {name === "sidebar-open" || name === "sidebar-closed" ? <line x1="19.5" y1="5.5" x2="19.5" y2="18.5" /> : null}
      {name === "dock-open" || name === "dock-closed" || name === "overview-open" || name === "overview-closed" ? (
        <line x1="4.5" y1="5.5" x2="4.5" y2="18.5" />
      ) : null}
    </svg>
  );
}

export function getShapeForTest(name: IconName): IconShape {
  return MORPH_SHAPES[name];
}
