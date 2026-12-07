import { useState, type CSSProperties, type MouseEvent, type ReactNode } from "react";
import type { DiskGauge, VolumeUsage } from "../../../api/types";
import { formatBytes, volumeSegments } from "../../../api/viewModels";
import { useChartPreview } from "./useChartPreview";
import { moveWithin } from "../../../ui/form";
import { PathChip, Readout, StatusBadge } from "../../../ui/readouts";
import { EmptyState } from "../../../ui/overlays";
import { Pressable } from "../../../ui/buttons";
import { AttributionEditor } from "../../../features/attribution/AttributionEditor";
import { useI18n } from "../../../i18n";

function DriveIcon({ media }: { media: DiskGauge["media"] }) {
  const isHDD = media === "hdd";
  return (
    <svg className="sp-drive-svg" viewBox="0 0 45 51" fill="none" aria-hidden="true">
      <rect
        x="4.5"
        y="3.5"
        width="36"
        height="44"
        rx="7"
        fill="var(--mat-field)"
        stroke="var(--mat-border-hover)"
        strokeWidth="1.2"
      />
      <rect
        x="8.5"
        y="8.5"
        width="28"
        height="27"
        rx="4"
        fill="var(--mat-sunken)"
        stroke="var(--mat-border-hairline)"
        strokeWidth="1"
      />
      {isHDD ? (
        <>
          <circle cx="22.5" cy="21" r="9.5" stroke="var(--color-muted)" strokeOpacity="0.55" strokeWidth="1.4" />
          <circle cx="22.5" cy="21" r="3.2" fill="var(--color-muted)" fillOpacity="0.65" />
          <path d="M15 30L21 23" stroke="var(--color-text)" strokeOpacity="0.7" strokeWidth="1.6" strokeLinecap="round" />
        </>
      ) : (
        <>
          <rect x="14" y="14" width="17" height="9" rx="2" fill="var(--color-accent-soft)" stroke="var(--color-accent)" strokeOpacity="0.45" strokeWidth="1" />
          <path d="M16 28.5H29" stroke="var(--color-muted)" strokeOpacity="0.55" strokeWidth="1.5" strokeLinecap="round" />
        </>
      )}
      <rect x="11" y="41.5" width="15" height="2.4" rx="1.2" fill="var(--color-muted)" fillOpacity="0.45" />
      <circle cx="32.5" cy="42.7" r="1.6" fill={isHDD ? "var(--color-warn)" : "var(--color-ok)"} />
    </svg>
  );
}

function describeDriveSpec(disk: DiskGauge, t: ReturnType<typeof useI18n>["t"]): string {
  return disk.media === "ssd" ? t("common.volume.media.ssd") : disk.media === "hdd" ? t("common.volume.media.hdd") : t("common.volume.media.local");
}

function volumeShortName(mount: string): string {
  const trimmed = mount.trim().replace(/[\\/]+$/, "");
  if (/^[A-Za-z]:$/.test(trimmed)) return trimmed.toUpperCase();
  const leaf = trimmed.split(/[\\/]/).filter(Boolean).pop();
  return leaf || mount;
}

export function VolumeOverview({
  disks,
  usage,
  onDetails,
  renderActions,
  onContextMenu,
}: {
  disks: DiskGauge[];
  usage: VolumeUsage[];
  onDetails: (category: string, mount: string) => void;
  renderActions?: (disk: DiskGauge) => ReactNode;
  onContextMenu?: (disk: DiskGauge, event: MouseEvent<HTMLElement>) => void;
}) {
  const { t } = useI18n();
  if (disks.length === 0) {
    return (
      <div className="sp-centered-empty">
        <EmptyState title={t("storage.v2.volume.emptyTitle")} summary={t("storage.v2.volume.emptySummary")} icon="storage" />
      </div>
    );
  }
  return (
    <div className="sp-volume-list">
      {disks.map((disk) => (
        <VolumeRow key={disk.mount} disk={disk} usage={usage} onDetails={onDetails} renderActions={renderActions} onContextMenu={onContextMenu} />
      ))}
    </div>
  );
}

function VolumeRow({
  disk,
  usage,
  onDetails,
  renderActions,
  onContextMenu,
}: {
  disk: DiskGauge;
  usage: VolumeUsage[];
  onDetails: (category: string, mount: string) => void;
  renderActions?: (disk: DiskGauge) => ReactNode;
  onContextMenu?: (disk: DiskGauge, event: MouseEvent<HTMLElement>) => void;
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
    const widthPct = total > 0 ? (item.bytes / total) * 100 : 0;
    accBytes += item.bytes;
    return { ...item, widthPct };
  });
  const activePos = positioned.find((item) => item.id === active?.id);
  const usedBytes = Math.max(0, total - free);
  const usedPct = total > 0 ? (usedBytes / total) * 100 : null;

  return (
    <section className="sp-volume-row" aria-label={t("common.volume.rowAria", { mount: disk.mount })} onContextMenu={onContextMenu ? (event) => onContextMenu(disk, event) : undefined}>
      <div className="sp-volume-drive-col">
        <DriveIcon media={disk.media} />
        <span className="sp-drive-spec">{describeDriveSpec(disk, t)}</span>
      </div>

      <div className="sp-volume-main">
        <div className="sp-volume-head">
          <div className="sp-volume-title-block">
            <strong className="sp-volume-name">{volumeShortName(disk.mount)}</strong>
            <PathChip path={disk.mount} maxChars={24} />
          </div>
          {disk.low_space ? <StatusBadge tone="warn" label={t("common.volume.lowSpace")} /> : null}
        </div>

        <div className="sp-volume-meter-row">
          <div className="sp-volume-bar-shell">
            <div
              className="sp-volume-bar"
              data-has-active={activePos ? "true" : undefined}
              aria-label={t("storage.v2.volume.usageBarAria", { mount: disk.mount })}
              role="img"
              onPointerLeave={preview.leave}
            >
              {positioned.map((item) => {
                if (item.bytes <= 0) return null;
                const isAct = item.id === activePos?.id;
                return (
                  <span
                    key={item.id}
                    className="sp-volume-segment"
                    data-category={item.id}
                    data-active={isAct ? "true" : "false"}
                    data-clickable={item.details ? "true" : undefined}
                    style={{ "--sp-segment-basis": `${item.widthPct}%` } as CSSProperties}
                    onClick={item.details ? () => openDetails(item.id) : undefined}
                    {...preview.pointer(item.id)}
                  >
                  </span>
                );
              })}
            </div>
          </div>

          <div className="sp-volume-readout">
            <Readout
              value={usedPct == null ? null : Math.round(usedPct)}
              unit="%"
              tone={disk.low_space ? "auto" : "muted"}
            />
            <span className="sp-volume-capacity-note tabular-nums">{t("common.chart.memUsed")} {formatBytes(usedBytes)} / {formatBytes(total)}</span>
          </div>

          <ul
            className="sp-volume-legend"
            data-has-active={activePos ? "true" : undefined}
            onPointerLeave={preview.leave}
            onKeyDown={(event) => moveWithin(event, ".ui-pressable")}
          >
            {positioned.map((item) => {
              if (item.bytes <= 0 || item.id === "free") return null;
              const isAct = item.id === activePos?.id;
              const label = `${item.label} ${formatBytes(item.bytes)}`;
              return (
                <li key={item.id} className="sp-volume-legend-item" data-category={item.id} data-active={isAct ? "true" : "false"} {...preview.pointer(item.id)}>
                  <span className="sp-volume-legend-dot" aria-hidden="true" />
                  {item.details ? (
                    <Pressable
                      className="sp-volume-legend-action"
                      title={label}
                      {...preview.focus(item.id)}
                      onClick={() => openDetails(item.id)}
                    >
                      {item.label}
                    </Pressable>
                  ) : (
                    <span title={label}>{item.label}</span>
                  )}
                </li>
              );
            })}
          </ul>
        </div>



        {sourceCategory ? (
          <ul className="sp-volume-sources" aria-label={t("common.volume.sourcesAria")}>
            {sources.map((source) => (
              <li key={source.source}>
                <span className="sp-volume-source-path" title={source.source}>
                  {source.source}
                  {source.source ? <AttributionEditor subject={source.source} kind="directory" /> : null}
                </span>
                <strong className="tabular-nums">{formatBytes(source.bytes)}</strong>
              </li>
            ))}
            {sources.length === 0 ? <li className="sp-muted">{t("storage.v2.volume.noAttributedDirs")}</li> : null}
          </ul>
        ) : null}
      </div>
      {renderActions ? <div className="sp-volume-row-actions">{renderActions(disk)}</div> : null}
    </section>
  );
}
