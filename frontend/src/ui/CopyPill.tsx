import { useState, type MouseEvent } from "react";
import { MorphIcon } from "./MorphIcon";
import { COPY_FAILED_TEXT, useCopy } from "./useCopy";

export interface CopyPillProps {
  value: string;
  label?: string;
  title?: string;
  tone?: "neutral" | "accent" | "ok" | "warn";
  onActivate?: () => void;
}

export function CopyPill({
  value,
  label,
  title,
  tone = "neutral",
  onActivate,
}: CopyPillProps) {
  const { copied, failed, copy } = useCopy();
  const [hovered, setHovered] = useState(false);

  const handleClick = (event: MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    if (onActivate && !event.altKey) {
      onActivate();
      return;
    }
    void copy(value);
  };

  const display = label ?? value;
  const effectiveTitle = failed
    ? COPY_FAILED_TEXT
    : copied
      ? `已复制：${value}`
      : title ?? (onActivate ? `打开 ${display}（Alt+点击复制 ${value}）` : `点击复制 ${value}`);

  return (
    <button
      type="button"
      className="copy-pill ctrl-focus tabular-nums"
      data-tone={tone}
      data-copied={copied ? "true" : undefined}
      data-failed={failed ? "true" : undefined}
      title={effectiveTitle}
      aria-label={effectiveTitle}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      onClick={handleClick}
    >
      <span className="copy-pill-text">{display}</span>
      <span className="copy-pill-icon" aria-hidden="true">
        <MorphIcon
          name={copied ? "check" : onActivate ? "external" : "copy"}
          hovered={hovered}
        />
      </span>
    </button>
  );
}
