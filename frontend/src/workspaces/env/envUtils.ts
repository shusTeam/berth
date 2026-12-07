import { useEffect, useState } from "react";
import { t } from "../../i18n";

export const CONFIG_LAYER_IDS = ["builtin", "sync", "user", "projects", "local"] as const;
export type ConfigLayerId = (typeof CONFIG_LAYER_IDS)[number];
export type ConfigLayerFilter = "all" | ConfigLayerId;

export function getConfigLayers(): { id: ConfigLayerId; label: string }[] {
  return [
    { id: "builtin", label: t("settings.env.layer.builtin.label") },
    { id: "sync", label: t("settings.env.layer.sync.label") },
    { id: "user", label: t("settings.env.layer.user.label") },
    { id: "projects", label: t("settings.env.layer.projects.label") },
    { id: "local", label: t("settings.env.layer.local.label") },
  ];
}

export function formatEffectiveValue(value: unknown): string {
  if (value === null || value === undefined || value === "") return t("common.unknown");
  if (Array.isArray(value)) return value.length > 0 ? value.join(", ") : t("common.unknown");
  if (typeof value === "object") {
    try {
      return JSON.stringify(value);
    } catch {
      return t("common.unknown");
    }
  }
  return String(value);
}

export function textOrUnknown(value: unknown): string {
  if (value === null || value === undefined) return t("common.unknown");
  const text = String(value).trim();
  return text ? text : t("common.unknown");
}

/** 观察自身容器宽度，用于按真实内容层宽度裁剪次要列，而不是按窗口宽度猜。 */
export function useObservedWidth<T extends HTMLElement>(initialWidth = 1201): [(node: T | null) => void, number] {
  const [node, setNode] = useState<T | null>(null);
  const [width, setWidth] = useState(initialWidth);
  useEffect(() => {
    if (!node) return undefined;
    const measure = () => setWidth(Math.round(node.getBoundingClientRect().width));
    measure();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    observer?.observe(node);
    return () => observer?.disconnect();
  }, [node]);
  return [setNode, width];
}

/** 从命令原始版本输出中提取第一个 x.y[.z] 片段；找不到时交给界面按原文截断显示。 */
export function extractVersionNumber(raw: string | undefined): string {
  const text = (raw ?? "").trim();
  if (!text) return t("common.unknown");
  return text.match(/\d+(?:\.\d+)+/)?.[0] ?? text;
}
