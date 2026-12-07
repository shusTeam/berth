import type { placement_FastScanProgress, placement_FastScanResult } from "../../../api/types.gen";
import { formatBytes } from "../../../api/viewModels";
import { useI18n } from "../../../i18n";
import { ActionButton } from "../../../ui/buttons";
import { InlineActivity } from "../../../ui/overlays";
import { PathChip, TagPill } from "../../../ui/readouts";

export function FastScanStrip({
  status,
  root,
  progress,
  result,
  onCancel,
  onRescan,
  onClear,
}: {
  status: "idle" | "scanning" | "completed" | "cancelled" | "failed";
  root: string;
  progress: placement_FastScanProgress | null;
  result: placement_FastScanResult | null;
  onCancel: () => void;
  onRescan: () => void;
  onClear: () => void;
}) {
  const { t } = useI18n();
  if (status === "idle") return null;

  const cloudCount = result?.SkippedCloudCount ?? progress?.SkippedCloudCount ?? 0;
  const cloudBytes = result?.SkippedCloudBytes ?? progress?.SkippedCloudBytes ?? 0;
  const scannedFiles = progress?.ScannedFiles ?? result?.Tree?.FileCount ?? 0;
  const scannedDirs = progress?.ScannedDirs ?? result?.Tree?.DirCount ?? 0;
  const exclusiveBytes = progress?.ExclusiveBytes ?? result?.Tree?.ExclusiveBytes ?? 0;

  return (
    <section className="sp-fastscan-strip" aria-label={t("storage.v2.fastScan.treemapTitle")}>
      <div className="sp-fastscan-main">
        {status === "scanning" ? (
          <InlineActivity
            label={t("storage.v2.fastScan.scanningLabel")}
            detail={t("storage.v2.fastScan.progressCounts", {
              files: scannedFiles,
              dirs: scannedDirs,
              exclusive: formatBytes(exclusiveBytes),
            })}
          />
        ) : (
          <div className="sp-fastscan-summary">
            <TagPill
              tone={status === "failed" ? "danger" : status === "cancelled" ? "warn" : "ok"}
              label={
                status === "failed"
                  ? t("storage.v2.fastScan.failedTitle")
                  : status === "cancelled"
                    ? t("storage.v2.fastScan.cancelledTitle")
                    : t("storage.v2.fastScan.completedTitle", { ms: result?.DurationMs ?? 0 })
              }
            />
            {root ? <PathChip path={root} maxChars={45} /> : null}
            {result?.Partial ? (
              <TagPill
                tone="warn"
                label={t("storage.v2.fastScan.cloudPartialTag", {
                  perm: result.SkippedPermissionCount,
                  errs: result.SkippedErrorCount,
                })}
              />
            ) : null}
          </div>
        )}
        <div className="sp-fastscan-actions">
          {status === "scanning" ? (
            <ActionButton size="sm" variant="secondary" icon="stop" onClick={onCancel}>
              {t("storage.v2.fastScan.cancelBtn")}
            </ActionButton>
          ) : (
            <>
              <ActionButton size="sm" variant="ghost" icon="refresh" onClick={onRescan}>
                {t("storage.v2.fastScan.rescanBtn")}
              </ActionButton>
              <ActionButton size="sm" variant="ghost" onClick={onClear}>
                {t("storage.v2.fastScan.clearBtn")}
              </ActionButton>
            </>
          )}
        </div>
      </div>

      {cloudCount > 0 ? (
        <div className="sp-fastscan-cloud-note">
          <TagPill tone="muted" label={t("storage.v2.treemap.kindCloud")} />
          <span>{t("storage.v2.fastScan.cloudSkippedNotice", { count: cloudCount, bytes: formatBytes(cloudBytes) })}</span>
        </div>
      ) : null}
    </section>
  );
}
