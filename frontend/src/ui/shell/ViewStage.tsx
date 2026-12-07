import { Activity, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { MOTION_MS } from "../tokens";
import { prefersReducedMotion } from "../overlays";

export function ViewStage({
  activeKey,
  className,
  children,
}: {
  activeKey: string;
  className?: string;
  children: ReactNode;
}) {
  const [stage, setStage] = useState(() => ({ active: activeKey, previous: null as string | null, visited: [activeKey] }));
  const committed = useRef(new Map<string, ReactNode>());
  useLayoutEffect(() => {
    committed.current.set(activeKey, children);
  }, [activeKey, children]);
  useLayoutEffect(() => {
    if (stage.active === activeKey) return;
    setStage((current) => ({
      active: activeKey,
      previous: prefersReducedMotion() ? null : current.active,
      visited: current.visited.includes(activeKey) ? current.visited : [...current.visited, activeKey],
    }));
  }, [activeKey, stage.active]);
  useEffect(() => {
    if (!stage.previous) return;
    const media = window.matchMedia?.("(prefers-reduced-motion: reduce)");
    const previousKey = stage.previous;
    const finish = () => setStage((current) => current.previous === previousKey ? { ...current, previous: null } : current);
    const timer = window.setTimeout(finish, MOTION_MS.exit);
    media?.addEventListener?.("change", finish);
    return () => {
      window.clearTimeout(timer);
      media?.removeEventListener?.("change", finish);
    };
  }, [stage]);
  return (
    <div className="view-stage">
      {(stage.visited.includes(activeKey) ? stage.visited : [...stage.visited, activeKey]).map((key) => {
        const active = key === activeKey;
        const exiting = !active && key === stage.previous;
        return (
          <Activity key={key} mode={active || exiting ? "visible" : "hidden"}>
            <div
              className={className}
              data-view-stage={active ? "active" : exiting ? "exit" : "hidden"}
              aria-hidden={!active}
              inert={!active}
            >
              {active ? children : committed.current.get(key)}
            </div>
          </Activity>
        );
      })}
    </div>
  );
}
