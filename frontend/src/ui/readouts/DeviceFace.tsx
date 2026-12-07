import { useI18n } from "../../i18n";
import { SegMeter } from "./SegMeter";
import { StatusLeds, type StatusLedItem, type StatusLedTone } from "./StatusLeds";

export interface DeviceBay {
  label: string;
  percent: number | null;
}

function bayTone(percent: number | null): StatusLedTone {
  if (percent == null || !Number.isFinite(percent)) return "off";
  if (percent >= 90) return "danger";
  if (percent >= 80) return "warn";
  return "ok";
}

export function DeviceFace({
  leds,
  name,
  lines,
  bays,
}: {
  leds: StatusLedItem[];
  name: string;
  lines: string[];
  bays?: DeviceBay[];
}) {
  const { t } = useI18n();
  return (
    <section className="ui-device-face" aria-label={t("common.v2.deviceFace.aria", { name })}>
      <StatusLeds leds={leds} size="lg" />
      <div className="ui-device-face-id">
        <strong>{name}</strong>
        {lines.slice(0, 2).map((line) => (
          <span key={line}>{line}</span>
        ))}
      </div>
      {bays && bays.length > 0 ? (
        <div className="ui-device-bays">
          {bays.map((bay) => (
            <div className="ui-device-bay" key={bay.label}>
              <span className="ui-device-bay-led" data-tone={bayTone(bay.percent)} aria-hidden="true" />
              <div className="ui-device-bay-body">
                <div className="ui-device-bay-top">
                  <span>{bay.label}</span>
                  <span>{bay.percent == null ? "--" : `${bay.percent}%`}</span>
                </div>
                <SegMeter value={bay.percent} />
              </div>
            </div>
          ))}
        </div>
      ) : null}
    </section>
  );
}
