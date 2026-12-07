import { useEffect, useState } from "react";
import { useI18n } from "../../i18n";
import { Tooltip } from "../overlays";
import { TextField } from "./fields";
import { Pressable } from "../buttons";

const SWATCH_DEFS = [
  { hex: "#2563eb", key: "common.color.oceanBlue" },
  { hex: "#4f46e5", key: "common.color.indigo" },
  { hex: "#0d9488", key: "common.color.pineGreen" },
  { hex: "#189a58", key: "common.color.emerald" },
  { hex: "#cb6e08", key: "common.color.amberGold" },
  { hex: "#ce2c31", key: "common.color.vermilion" },
] as const;

/** 颜色选择器：预设色板 + 十六进制输入，替代浏览器原生 <input type="color">。 */
export function ColorSwatchPicker({ value, onChange, label }: {
  value: string;
  onChange: (hex: string) => void;
  label: string;
}) {
  const { t } = useI18n();
  const [hexDraft, setHexDraft] = useState(value || "");
  useEffect(() => {
    setHexDraft(value || "");
  }, [value]);

  const commitHex = (raw: string) => {
    const trimmed = raw.trim();
    if (!trimmed) {
      onChange("");
      return;
    }
    const withHash = trimmed.startsWith("#") ? trimmed : `#${trimmed}`;
    if (/^#[0-9a-fA-F]{6}$/.test(withHash)) {
      onChange(withHash.toLowerCase());
    }
  };

  return (
    <div className="ui-color-picker-row" role="group" aria-label={label}>
      <div className="ui-color-swatches">
        {SWATCH_DEFS.map((sw) => {
          const swLabel = t(sw.key);
          return (
            <Tooltip key={sw.hex} label={swLabel}>
              <Pressable
                className="ui-accent-swatch"
                aria-label={swLabel}
                data-selected={value.toLowerCase() === sw.hex ? "true" : "false"}
                style={{ background: sw.hex }}
                onClick={() => onChange(sw.hex)}
              />
            </Tooltip>
          );
        })}
      </div>
      <TextField
        type="text"
        className="ui-hex-input"
        aria-label={t("common.color.hexLabel", { label })}
        placeholder="#2563eb"
        maxLength={7}
        value={hexDraft}
        onChange={(e) => {
          const next = e.target.value;
          setHexDraft(next);
          if (/^#[0-9a-fA-F]{6}$/.test(next.trim())) {
            onChange(next.trim().toLowerCase());
          }
        }}
        onBlur={(e) => commitHex(e.target.value)}
      />
    </div>
  );
}
