import { useState } from "react";
import type { DiskGauge, VolumeUsage } from "../api/types";
import { formatBytes, volumeSegments } from "../api/viewModels";
import { t, useI18n } from "../i18n";
import { moveWithin, useChartPreview } from "../ui/useChartPreview";
import { StatusBadge } from "../ui/primitives";
import { AttributionEditor } from "../workspaces/AttributionEditor";

function DriveIcon({ media }: { media: DiskGauge["media"] }) {
  const isHDD = media === "hdd";
  return (
    <svg className="volume-drive-svg" viewBox="0 0 45 51" fill="none" aria-hidden="true">
      <rect
        x="4.5"
        y="3.5"
        width="36"
        height="44"
        rx="7"
        fill="var(--mat-bezel-bg)"
        stroke="var(--mat-border-hover)"
        strokeWidth="1.2"
      />
      <rect
        x="7.5"
        y="6.5"
        width="30"
        height="31"
        rx="4"
        fill="var(--mat-sunken)"
        stroke="var(--mat-border-hairline)"
        strokeWidth="1"
      />
      {isHDD ? (
        <>
          <circle cx="22.5" cy="21" r="10.5" stroke="var(--color-muted)" strokeOpacity="0.55" strokeWidth="1.4" />
          <circle cx="22.5" cy="21" r="3.2" fill="var(--color-muted)" fillOpacity="0.65" />
          <path d="M15 31L21 23" stroke="var(--color-text)" strokeOpacity="0.7" strokeWidth="1.6" strokeLinecap="round" />
        </>
      ) : (
        <>
          <rect x="13" y="13" width="19" height="11" rx="2.5" fill="var(--color-accent-soft)" stroke="var(--color-accent)" strokeOpacity="0.55" strokeWidth="1.2" />
          <path d="M16 28.5H29" stroke="var(--color-muted)" strokeOpacity="0.55" strokeWidth="1.5" strokeLinecap="round" />
        </>
      )}
      <rect x="11" y="41.5" width="15" height="2.4" rx="1.2" fill="var(--color-muted)" fillOpacity="0.45" />
      <circle cx="32.5" cy="42.7" r="1.6" fill={isHDD ? "var(--color-warn)" : "var(--color-ok)"} />
    </svg>
  );
}

function describeDriveSpec(disk: DiskGauge, total: number): { cap: string; spec: string } {
  const cap = total > 0 ? formatBytes(total) : "";
  const spec =
    disk.media === "ssd"
      ? t("common.volume.media.ssd")
      : disk.media === "hdd"
        ? t("common.volume.media.hdd")
        : t("common.volume.media.local");
  return { cap, spec };
}

export function VolumeOverview({
  disks,
  usage,
  onDetails,
}: {
  disks: DiskGauge[];
  usage: VolumeUsage[];
  onDetails: (category: string, mount: string) => void;
}) {
  return (
    <div className="volume-list">
      {disks.map((disk) => (
        <VolumeRow key={disk.mount} disk={disk} usage={usage} onDetails={onDetails} />
      ))}
    </div>
  );
}

function VolumeRow({
  disk,
  usage,
  onDetails,
}: {
  disk: DiskGauge;
  usage: VolumeUsage[];
  onDetails: (category: string, mount: string) => void;
}) {
  const { t } = useI18n();
  const preview = useChartPreview();
  const [sourceCategory, setSourceCategory] = useState("");
  const openDetails = (category: string) => {
    if (["project-data", "tool-data", "applications", "personal", "system", "trash"].includes(category)) {
      setSourceCategory((current) => (current === category ? "" : category));
    } else {
      onDetails(category, disk.mount);
    }
  };
  const mountKey = (mount: string) => mount.replace(/[\\/]+$/, "").toLowerCase();
  const sources = usage
    .filter((entry) => entry.category === sourceCategory && mountKey(entry.mount) === mountKey(disk.mount))
    .sort((a, b) => b.bytes - a.bytes);
  const { total, free, segments } = volumeSegments(disk, usage);
  const active = segments.find((item) => item.id === preview.active);

  let accBytes = 0;
  const positioned = segments.map((item) => {
    const startPct = total > 0 ? (accBytes / total) * 100 : 0;
    const widthPct = total > 0 ? (item.bytes / total) * 100 : 0;
    accBytes += item.bytes;
    const centerPct = Math.min(92, Math.max(8, startPct + widthPct / 2));
    return { ...item, widthPct, centerPct };
  });
  const activePos = positioned.find((item) => item.id === active?.id);
  const usedBytes = Math.max(0, total - free);
  const { cap, spec } = describeDriveSpec(disk, total);

  return (
    <section className="volume-row volume-drive-layout" aria-label={t("common.volume.rowAria", { mount: disk.mount })}>
      <div className="volume-drive-col">
        <DriveIcon media={disk.media} />
        {cap ? <span className="volume-drive-cap tabular-nums">{cap}</span> : null}
        <span className="volume-drive-spec">{spec}</span>
      </div>

      <div className="volume-drive-main">
        <div className="macos-storage-top">
          <div className="toolbar-row">
            <strong className="volume-mount-name">{disk.mount}</strong>
            {disk.low_space ? <StatusBadge tone="warn" label={t("common.volume.lowSpace")} /> : null}
          </div>
          <span className="macos-storage-readout tabular-nums" data-volume-reading>
            {activePos && total > 0 ? (
              <span className="volume-hover-readout">
                <span className="legend-dot volume-segment" data-category={activePos.id} />
                <strong>{activePos.label}</strong>
                <span>{formatBytes(activePos.bytes)}</span>
                <span className="collection-note">
                  ({((activePos.bytes / total) * 100).toLocaleString(undefined, { maximumSignificantDigits: 3 })}%)
                </span>
              </span>
            ) : (
              <span className="volume-used-summary">
                {t("common.volume.used")} <strong>{formatBytes(usedBytes)}</strong> / {formatBytes(total)}
              </span>
            )}
          </span>
        </div>

        <div className="volume-bar-stage">
          {activePos && total > 0 ? (
            <div
              className="volume-callout-anchor"
              style={{ transform: `translateX(${activePos.centerPct.toFixed(1)}%)` }}
              aria-hidden="true"
            >
              <div className="volume-callout tabular-nums">
                <span className="legend-dot volume-segment" data-category={activePos.id} />
                <strong>{activePos.label}</strong>
                <span>{formatBytes(activePos.bytes)}</span>
              </div>
            </div>
          ) : null}

          <div
            className="macos-storage-bar volume-bar"
            data-has-active={activePos ? "true" : undefined}
            aria-hidden="true"
            onPointerLeave={preview.leave}
          >
            {positioned.map((item) => {
              if (item.bytes <= 0) return null;
              const isAct = item.id === activePos?.id;
              const showFreeLabel = item.id === "free" && item.widthPct >= 14;
              return (
                <span
                  key={item.id}
                  className="volume-segment"
                  data-category={item.id}
                  data-active={isAct ? "true" : "false"}
                  data-clickable={item.details ? "true" : undefined}
                  style={{ flexBasis: `${item.widthPct}%` }}
                  onClick={item.details ? () => openDetails(item.id) : undefined}
                  {...preview.pointer(item.id)}
                >
                  {showFreeLabel ? (
                    <span className="volume-free-inline tabular-nums">{formatBytes(item.bytes)}</span>
                  ) : null}
                </span>
              );
            })}
          </div>
        </div>

        <ul
          className="macos-storage-legend"
          data-has-active={activePos ? "true" : undefined}
          onPointerLeave={preview.leave}
          onKeyDown={(event) => moveWithin(event, "button")}
        >
          {positioned.map((item) => {
            if (item.bytes <= 0 || item.id === "free") return null;
            const isAct = item.id === activePos?.id;
            return (
              <li
                key={item.id}
                className="legend-item"
                data-active={isAct ? "true" : "false"}
                {...preview.pointer(item.id)}
              >
                <span className="legend-dot volume-segment" data-category={item.id} />
                {item.details ? (
                  <button
                    type="button"
                    className="inline-link ctrl-focus"
                    title={`${item.label} · ${formatBytes(item.bytes)}`}
                    {...preview.focus(item.id)}
                    onClick={() => openDetails(item.id)}
                  >
                    {item.label}
                  </button>
                ) : (
                  <span title={`${item.label} · ${formatBytes(item.bytes)}`}>{item.label}</span>
                )}
              </li>
            );
          })}
        </ul>

        {sourceCategory ? (
          <ul className="volume-sources" aria-label={t("common.volume.sourcesAria")}>
            {sources.map((source) => (
              <li key={source.source}>
                <span title={source.source}>
                  {source.source}
                  {source.source ? <AttributionEditor subject={source.source} kind="directory" /> : null}
                </span>
                <strong className="tabular-nums">{formatBytes(source.bytes)}</strong>
              </li>
            ))}
          </ul>
        ) : null}
      </div>
    </section>
  );
}
