import { useEffect, useState } from "react";
import { Slider as BaseSlider } from "@base-ui/react/slider";

/** 滑动条：基于 Base UI Slider 的无原生控件数值调节器。 */
export function Slider({ value, min, max, step = 1, label, unit = "", disabled, onChange, onCommit }: {
  value: number;
  min: number;
  max: number;
  step?: number;
  label: string;
  unit?: string;
  disabled?: boolean;
  onChange?: (next: number) => void;
  onCommit?: (next: number) => void;
}) {
  const [draft, setDraft] = useState(value);
  useEffect(() => {
    setDraft(value);
  }, [value]);

  return (
    <div className="ui-slider-wrap">
      <BaseSlider.Root<number>
        className="ui-slider-root"
        value={draft}
        min={min}
        max={max}
        step={step}
        disabled={disabled}
        aria-label={label}
        onValueChange={(next) => {
          setDraft(next);
          onChange?.(next);
        }}
        onValueCommitted={(next) => {
          const num = typeof next === "number" ? next : next[0] ?? draft;
          setDraft(num);
          onCommit?.(num);
        }}
      >
        <BaseSlider.Control className="ui-slider-control">
          <BaseSlider.Track className="ui-slider-track">
            <BaseSlider.Indicator className="ui-slider-indicator" />
            <BaseSlider.Thumb className="ui-slider-thumb ui-focus" />
          </BaseSlider.Track>
        </BaseSlider.Control>
      </BaseSlider.Root>
      <span className="ui-slider-readout">{draft}{unit}</span>
    </div>
  );
}
