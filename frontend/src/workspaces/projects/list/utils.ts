import { useLayoutEffect, useRef, useState } from "react";
import type { ProjectSummary } from "../../../api/types";
import { t, type MessageKey } from "../../../i18n";

/** 读取项目列表自身容器宽度；列裁剪跟随右栏手风琴，而不是只看窗口宽度。 */
export function useElementWidth<T extends HTMLElement>() {
  const ref = useRef<T | null>(null);
  const [width, setWidth] = useState(() => (typeof window === "undefined" ? 1599 : window.innerWidth));

  useLayoutEffect(() => {
    const node = ref.current;
    if (!node) return undefined;
    const measure = () => setWidth(node.getBoundingClientRect().width);
    measure();
    if (typeof ResizeObserver === "undefined") return undefined;
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  return [ref, width] as const;
}

export function extractRepoSlug(remoteUrl?: string): string {
  if (!remoteUrl) return "";
  const sshMatch = remoteUrl.match(/^git@[^:]+:(.+?)(?:\.git)?$/);
  if (sshMatch) return sshMatch[1];
  return remoteUrl.replace(/^https?:\/\/[^/]+\//, "").replace(/\.git$/, "");
}

export function projectTechnology(project: ProjectSummary, translate: (key: MessageKey) => string = t): string {
  const versions = Object.keys(project.tool_versions ?? {});
  if (versions.length > 0) return versions.slice(0, 3).join(" · ");
  return project.kind || translate("projects.common.unknown");
}

export function projectPorts(project: ProjectSummary, services: { project_id: string; port?: number }[]): number[] {
  return [...new Set(services.filter((svc) => svc.project_id === project.id && (svc.port ?? 0) > 0).map((svc) => svc.port!))];
}
