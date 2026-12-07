import type { MouseEvent, ReactNode } from "react";
import { useI18n } from "../../i18n";
import { MorphIcon, Pressable } from "../buttons";
import { useTooltip } from "../overlays";
import { useCopy } from "../readouts";

function KeyValueCopyButton({ value }: { value: string }) {
  const { t } = useI18n();
  const { copied, failed, copy } = useCopy();
  const label = failed ? t("common.copyFailed") : copied ? t("common.copied") : t("common.v2.kv.copyValue", { value });
  const tip = useTooltip<HTMLButtonElement>(label, false);

  const handleClick = (event: MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    void copy(value);
  };

  return (
    <>
      <Pressable
        ref={tip.ref}
        className="ui-kv-copy"
        data-copied={copied ? "true" : undefined}
        data-failed={failed ? "true" : undefined}
        aria-label={label}
        {...tip.bind}
        onClick={handleClick}
      >
        <MorphIcon name={copied ? "check" : "copy"} hovered={tip.engaged} />
      </Pressable>
      {tip.node}
    </>
  );
}

export function KeyValueRow({
  label,
  value,
  icon,
  mono = false,
  tone,
  copyValue,
  end,
}: {
  label: string;
  value: ReactNode;
  icon?: ReactNode;
  mono?: boolean;
  tone?: "ok" | "warn" | "danger" | "muted";
  copyValue?: string;
  end?: ReactNode;
}) {
  return (
    <div className="ui-kv-row" data-tone={tone} data-mono={mono ? "true" : undefined}>
      <span className="ui-kv-label">{label}</span>
      <span className="ui-kv-value">
        {icon ? <span className="ui-kv-icon">{icon}</span> : null}
        <span className="ui-kv-value-text">{value}</span>
        {copyValue ? <KeyValueCopyButton value={copyValue} /> : null}
        {end ? <span className="ui-kv-end">{end}</span> : null}
      </span>
    </div>
  );
}
