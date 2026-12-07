import { useState, type MouseEvent } from "react";
import { useI18n } from "../../i18n";
import { MorphIcon, Pressable } from "../buttons";
import { useCopy } from "./useCopy";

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
  const { t } = useI18n();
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
    ? t("common.copyFailed")
    : copied
      ? t("common.copyPill.copied", { value })
      : title ?? (onActivate ? t("common.copyPill.openOrCopy", { display, value }) : t("common.copyPill.clickToCopy", { value }));

  return (
    <Pressable
      className="ui-copy-pill tabular-nums"
      data-tone={tone}
      data-copied={copied ? "true" : undefined}
      data-failed={failed ? "true" : undefined}
      title={effectiveTitle}
      aria-label={effectiveTitle}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      onClick={handleClick}
    >
      <span className="ui-copy-pill-text">{display}</span>
      <span className="ui-copy-pill-icon" aria-hidden="true">
        <MorphIcon
          name={copied ? "check" : onActivate ? "external" : "copy"}
          hovered={hovered}
        />
      </span>
    </Pressable>
  );
}
