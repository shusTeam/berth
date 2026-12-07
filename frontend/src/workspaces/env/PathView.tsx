import { useMemo, useState } from "react";
import { berthApi, classifyError, type StructuredUIError } from "../../api/client";
import type { PlacementItem } from "../../api/types";
import { useI18n } from "../../i18n";
import { useFeedback } from "../../state/feedback";
import { useSpace } from "../../state/space";
import { ActionButton } from "../../ui/buttons";
import { DataTable, Toolbar, EdgeView, ToolbarSpacer, type DataTableColumn, type DataTableGroup } from "../../ui/data";
import { PathChip, StatusBadge } from "../../ui/readouts";
import { EmptyState, FeedbackBanner, Tooltip } from "../../ui/overlays";
import { textOrUnknown } from "./envUtils";

type TranslateFn = ReturnType<typeof useI18n>["t"];

function pathKindLabel(kind: string, translate: TranslateFn): string {
  if (kind === "path") return translate("settings.v2.env.kindPath");
  if (kind === "env") return translate("settings.v2.env.kindEnv");
  if (kind === "dup") return translate("settings.v2.env.kindDup");
  return kind;
}

export function PathView() {
  const { t } = useI18n();
  const spaceStore = useSpace();
  const feedbackStore = useFeedback();
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [localError, setLocalError] = useState<StructuredUIError | null>(null);
  const pathIssues = (spaceStore.storage?.placement.items ?? []).filter(
    (item) => item.kind === "path" || item.kind === "env" || item.kind === "dup",
  );

  const columns = useMemo<DataTableColumn<PlacementItem>[]>(
    () => [
      {
        key: "label",
        header: t("settings.v2.env.colPathItem"),
        width: "minmax(161px,1fr)",
        render: (item) => <strong>{item.label}</strong>,
        sortValue: (item) => item.label,
      },
      {
        key: "kind",
        header: t("settings.plugins.colType"),
        width: "91px",
        render: (item) => <span className="ev-layer-pill">{pathKindLabel(item.kind, t)}</span>,
      },
      {
        key: "path",
        header: t("settings.v2.env.colPathOrValue"),
        width: "minmax(181px,1.3fr)",
        render: (item) => {
          const detail = [item.current_path, ...(item.details ?? [])].filter(Boolean).join(" · ");
          return item.current_path ? (
            <Tooltip label={detail}>
              <PathChip path={item.current_path} maxChars={39} />
            </Tooltip>
          ) : (
            <Tooltip label={detail || t("common.unknown")}>
              <span className="ev-ellipsis">{textOrUnknown((item.details ?? [])[0])}</span>
            </Tooltip>
          );
        },
      },
      {
        key: "status",
        header: t("settings.plugins.colStatus"),
        width: "81px",
        align: "right",
        render: (item) => <StatusBadge tone={item.problem ? "warn" : "ok"} label={item.problem ? t("settings.env.needsCleanup") : t("settings.common.normal")} />,
      },
    ],
    [t],
  );

  const groups = useMemo<DataTableGroup[]>(() => {
    const kinds = Array.from(new Set(pathIssues.map((item) => item.kind)));
    return kinds.map((kind) => {
      const rows = pathIssues.filter((item) => item.kind === kind);
      return {
        key: kind,
        label: pathKindLabel(kind, t),
        rowIds: rows.map((item) => item.id),
      };
    });
  }, [pathIssues, t]);

  const clean = (kind: "path" | "env") => {
    const key = kind === "path" ? "cleanPath" : "cleanEnv";
    setBusyKey(key);
    setLocalError(null);
    const request = kind === "path" ? berthApi.cleanUserPath() : berthApi.cleanUserEnvDuplicates();
    void request
      .then(() => spaceStore.refreshStorage(true))
      .then(() => feedbackStore.showToast(kind === "path" ? t("settings.env.toastPathCleaned") : t("settings.env.toastEnvCleaned")))
      .catch((e) => setLocalError(classifyError(e as Error)))
      .finally(() => setBusyKey(null));
  };

  return (
    <EdgeView
      toolbar={
        <Toolbar ariaLabel={t("settings.v2.env.pathToolbarAria")}>
          <StatusBadge
            tone={pathIssues.some((item) => item.problem) ? "warn" : "ok"}
            label={pathIssues.length === 0 ? t("settings.v2.env.pathHealthyBadge") : t("settings.v2.env.pathIssueCount", { count: pathIssues.length })}
          />
          <ToolbarSpacer />
          <span data-toolbar-overflow="secondary" data-toolbar-label={t("settings.env.cleanEnvBtn")}>
            <ActionButton size="sm" variant="ghost" busy={busyKey === "cleanEnv"} onClick={() => clean("env")}>
              {t("settings.env.cleanEnvBtn")}
            </ActionButton>
          </span>
          <ActionButton size="sm" variant="primary" busy={busyKey === "cleanPath"} onClick={() => clean("path")}>
            {t("settings.env.cleanPathBtn")}
          </ActionButton>
        </Toolbar>
      }
    >
      <FeedbackBanner error={localError} onDismiss={() => setLocalError(null)} />
      <DataTable
        ariaLabel={t("settings.overview.pathAndEnv")}
        columns={columns}
        rows={pathIssues}
        groups={groups}
        getRowId={(item) => item.id}
        empty={<EmptyState summary={t("settings.env.pathEmpty")} actionLabel={t("ssh.import.rescanBtn")} onAction={() => void spaceStore.refreshStorage(true)} />}
        contextMenu={(rows) => {
          const item = rows[0];
          if (!item) return [];
          const detail = [item.current_path, ...(item.details ?? [])].filter(Boolean).join("\n");
          return detail
            ? [
                {
                  label: t("settings.v2.env.copyFullContent"),
                  icon: "copy" as const,
                  action: () => void navigator.clipboard.writeText(detail).catch(() => undefined),
                },
              ]
            : [];
        }}
      />
    </EdgeView>
  );
}
