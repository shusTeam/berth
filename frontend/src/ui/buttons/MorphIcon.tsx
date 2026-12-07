import { useEffect, useRef, useState } from "react";
import { isLowRender } from "../tokens";
import { type IconShape, type CubicSeg, type IconName, MORPH_SHAPES, DEDICATED_RENDER } from "./morphIconPaths";

function prefersReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/** 减少动态效果或低功耗渲染档下，图标直接呈现终态、不跑形变动画（ADR 0048）。 */
function skipIconMotion(): boolean {
  return prefersReducedMotion() || isLowRender();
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
  if (!hovered || skipIconMotion()) return shape;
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
    if (skipIconMotion()) {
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

  const hoverShift = hovered && !skipIconMotion();

  if (DEDICATED_RENDER[name]) {
    return (
      <svg className="ui-icon-svg" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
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
    <svg className="ui-icon-svg" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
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
