import type { PortBandOccupancy, PortSlot } from "../api/types";
import { t, useI18n } from "../i18n";
import { moveWithin } from "../ui/useChartPreview";

export function getPortStateLabel(kind: PortSlot["kind"]): string {
  switch (kind) {
    case "managed":
      return t("common.port.state.managed");
    case "starting":
      return t("common.port.state.starting");
    case "unregistered":
      return t("common.port.state.unregistered");
    case "external":
      return t("common.port.state.external");
    case "conflict":
      return t("common.port.state.conflict");
    case "reserved":
      return t("common.port.state.reserved");
  }
}

export function listenerKey(slot: PortSlot) {
  const owner = slot.container_id || slot.container_name
    ? "docker:" + (slot.container_id || slot.container_name)
    : slot.project_id && slot.service_name
      ? slot.project_id + "/" + slot.service_name
      : String(slot.pid);
  return [slot.group_key ?? "unknown", slot.port, owner].join("|");
}

function compactOwner(label: string): string {
  const cleaned = label.replace(/\s*\(docker\)\s*$/i, "").trim();
  const slashIdx = cleaned.indexOf("/");
  if (slashIdx > 0 && cleaned.length > 25) {
    return cleaned.slice(0, slashIdx + 1) + cleaned.slice(slashIdx + 1, slashIdx + 17) + "…";
  }
  return cleaned;
}

export function PortBandStrip({
  bands,
  selectedKey,
  driftPorts,
  onSelectSlot,
}: {
  bands: PortBandOccupancy[];
  selectedKey?: string | null;
  driftPorts?: ReadonlySet<number>;
  onSelectSlot: (slot: PortSlot) => void;
}) {
  const { t } = useI18n();
  const activeBands = bands.filter((b) => b.slots.length > 0);
  const idleBands = bands.filter((b) => b.slots.length === 0);

  if (activeBands.length === 0) {
    return <div className="port-idle-footnote">{t("common.port.noActiveBands")}</div>;
  }

  return (
    <section className="port-band-strip" aria-label={t("common.port.stripAria")}>
      <div className="port-band-list">
        {activeBands.map(({ band, slots }) => (
          <div className="port-band-active-row" key={band.id}>
            <div className="port-band-meta">
              <strong>{band.label}</strong>
              <span className="tabular-nums">
                {band.start}–{band.end}
              </span>
            </div>
            <div className="port-band-chips" onKeyDown={(event) => moveWithin(event, "button")}>
              {slots.map((slot, index) => {
                const key = listenerKey(slot);
                const chipState =
                  slot.kind === "conflict"
                    ? "conflict"
                    : driftPorts?.has(slot.port)
                      ? "drift"
                      : slot.protected
                        ? "protected"
                        : slot.kind;
                return (
                  <button
                    type="button"
                    key={`${band.id}/${key}`}
                    tabIndex={index === 0 ? 0 : -1}
                    className="port-chip ctrl-focus"
                    data-state={chipState}
                    data-selected={selectedKey === key ? "true" : undefined}
                    aria-label={`:${slot.port} ${slot.owner_label} (${getPortStateLabel(slot.kind)})`}
                    onClick={() => onSelectSlot(slot)}
                  >
                    <span className="port-chip-dot" aria-hidden="true" />
                    <code className="tabular-nums">:{slot.port}</code>
                    <span className="port-chip-owner">{compactOwner(slot.owner_label)}</span>
                  </button>
                );
              })}
            </div>
          </div>
        ))}
      </div>
      {idleBands.length > 0 ? (
        <div className="port-idle-footnote">
          {t("common.port.idleBandsPrefix", {
            list: idleBands.map(({ band }) => `${band.label} (${band.start}–${band.end})`).join(" · "),
          })}
        </div>
      ) : null}
    </section>
  );
}
