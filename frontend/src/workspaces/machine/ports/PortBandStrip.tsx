import type { PortSlot } from "../../../api/types";
import { useI18n } from "../../../i18n";
import { Pressable } from "../../../ui/buttons";

const TONE_BY_KIND: Record<PortSlot["kind"], "ok" | "warn" | "danger" | "neutral"> = {
  managed: "ok",
  starting: "warn",
  unregistered: "warn",
  external: "neutral",
  conflict: "danger",
  reserved: "neutral",
};

/** 端口槽位带：只呈现当前过滤后的端口，颜色仅在冲突/未登记等非正常态出现。 */
export function PortBandStrip({
  slots,
  selectedPort,
  onSelect,
}: {
  slots: PortSlot[];
  selectedPort?: number | null;
  onSelect?: (slot: PortSlot) => void;
}) {
  const { t } = useI18n();
  const sorted = [...slots].sort((a, b) => a.port - b.port);
  if (sorted.length === 0) return null;
  return (
    <div className="mc-port-strip" role="list" aria-label={t("runtime.v2.ports.bandStripAria")}>
      {sorted.map((slot) => {
        const tone = TONE_BY_KIND[slot.kind] ?? "neutral";
        const item = (
          <>
            <span className="mc-port-chip-port tabular-nums">:{slot.port}</span>
            <span className="mc-port-chip-owner">{slot.owner_label || t("runtime.common.unknown")}</span>
          </>
        );
        return onSelect ? (
          <Pressable
            key={`${slot.port}:${slot.pid}`}
            role="listitem"
            className="mc-port-chip"
            data-tone={tone}
            data-active={selectedPort === slot.port ? "true" : undefined}
            title={`${slot.owner_label || t("runtime.common.unknown")} · PID ${slot.pid}`}
            onClick={() => onSelect(slot)}
          >
            {item}
          </Pressable>
        ) : (
          <span key={`${slot.port}:${slot.pid}`} role="listitem" className="mc-port-chip" data-tone={tone}>
            {item}
          </span>
        );
      })}
    </div>
  );
}
