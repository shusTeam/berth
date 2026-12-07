import { useEffect, useState } from "react";
import { MorphIcon, type IconName } from "../buttons";

const failedPaths = new Set<string>();

/** 重置失败图标缓存，仅供单元测试使用。 */
export function resetAppIconFailures() {
  failedPaths.clear();
}

/** 查询给定路径当前是否已命中 404 失败回退集合。 */
export function hasAppIconFailed(path?: string): boolean {
  const trimmed = path?.trim() ?? "";
  return trimmed ? failedPaths.has(trimmed) : false;
}

/**
 * 通过 Wails 只读路由 `/_berth/icon?p=` 加载本机程序图标；
 * 路径缺失或返回 404 后自动记住失败并永久回退到 MorphIcon，避免重复请求（ADR 0054）。
 */
export function AppIcon({
  path,
  fallback = "runtime",
  size = "sm",
  className,
  alt,
}: {
  path?: string;
  fallback?: IconName;
  size?: "sm" | "md";
  className?: string;
  alt?: string;
}) {
  const trimmed = path?.trim() ?? "";
  const [failed, setFailed] = useState(() => Boolean(trimmed && failedPaths.has(trimmed)));

  useEffect(() => {
    setFailed(Boolean(trimmed && failedPaths.has(trimmed)));
  }, [trimmed]);

  if (!trimmed || failed) {
    return (
      <span
        className={className ? `ui-app-icon ui-app-icon-fallback ${className}` : "ui-app-icon ui-app-icon-fallback"}
        data-size={size}
        aria-hidden={alt ? undefined : true}
        aria-label={alt || undefined}
      >
        <MorphIcon name={fallback} />
      </span>
    );
  }

  return (
    <span
      className={className ? `ui-app-icon ${className}` : "ui-app-icon"}
      data-size={size}
    >
      <img
        className="ui-app-icon-img"
        src={`/_berth/icon?p=${encodeURIComponent(trimmed)}`}
        alt={alt ?? ""}
        decoding="async"
        loading="lazy"
        onError={() => {
          failedPaths.add(trimmed);
          setFailed(true);
        }}
      />
    </span>
  );
}
