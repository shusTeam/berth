import { useI18n } from "../../i18n";
import type { StatusLedTone } from "../readouts";

export interface LedListItem {
  label: string;
  tone?: StatusLedTone;
}

export function LedList({
  items,
  ariaLabel,
}: {
  items: LedListItem[];
  ariaLabel?: string;
}) {
  const { t } = useI18n();
  return (
    <div className="ui-led-list" role="list" aria-label={ariaLabel ?? t("common.v2.inspector.ledListAria")}>
      {items.map((item) => (
        <span className="ui-led-list-item" role="listitem" key={item.label}>
          <span className="ui-led-list-led" data-tone={item.tone ?? "off"} aria-hidden="true" />
          <span>{item.label}</span>
        </span>
      ))}
    </div>
  );
}
