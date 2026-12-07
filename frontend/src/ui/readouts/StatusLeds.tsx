import { useI18n } from "../../i18n";
import { Tooltip } from "../overlays";

export type StatusLedTone = "ok" | "warn" | "danger" | "off";

export interface StatusLedItem {
  tone: StatusLedTone;
  label: string;
}

export function StatusLeds({
  leds,
  size = "md",
}: {
  leds: StatusLedItem[];
  size?: "sm" | "md" | "lg";
}) {
  const { t } = useI18n();
  const toneLabel = (tone: StatusLedTone) => {
    switch (tone) {
      case "ok":
        return t("common.v2.leds.ok");
      case "warn":
        return t("common.v2.leds.warn");
      case "danger":
        return t("common.v2.leds.danger");
      case "off":
        return t("common.v2.leds.off");
    }
  };
  const summary = leds.map((led) => `${led.label} ${toneLabel(led.tone)}`).join(t("common.v2.leds.listSep"));
  return (
    <span className="ui-status-leds" data-size={size} role="img" aria-label={t("common.v2.leds.aria", { summary })}>
      {leds.map((led, index) => (
        <Tooltip key={`${led.label}-${index}`} label={t("common.v2.leds.itemTip", { label: led.label, state: toneLabel(led.tone) })} className="ui-status-led-tip">
          <span className="ui-status-led" data-tone={led.tone} aria-hidden="true" />
        </Tooltip>
      ))}
    </span>
  );
}
