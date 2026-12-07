import { useEffect, useMemo, useState } from "react";
import type { StructuredUIError } from "../../../api/client";
import { formatBytes, type RecycleItem } from "../../../api/viewModels";
import { useI18n } from "../../../i18n";
import { ActionButton } from "../../../ui/buttons";
import { Checkbox } from "../../../ui/form";
import { EmptyState, FeedbackBanner, OverlayDialog } from "../../../ui/overlays";
import { PathChip, StatusBadge, TagPill } from "../../../ui/readouts";

export function SafeTrashBatchDialog({
  open,
  items,
  busy,
  error,
  onCancel,
  onInspectLocks,
  onConfirm,
}: {
  open: boolean;
  items: RecycleItem[];
  busy: boolean;
  error: StructuredUIError | null;
  onCancel: () => void;
  onInspectLocks: (path: string) => void;
  onConfirm: (selected: RecycleItem[]) => void;
}) {
  const { t } = useI18n();
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());

  useEffect(() => {
    if (!open) return;
    setSelectedIds(new Set(items.filter((item) => item.grade === "safe").map((item) => item.id)));
  }, [open, items]);

  const orderedItems = useMemo(() => {
    const rank = { skip: 0, safe: 1, warn: 2 } as const;
    return [...items].sort((a, b) => rank[a.grade] - rank[b.grade]);
  }, [items]);

  const eligibleItems = useMemo(() => orderedItems.filter((item) => item.grade !== "skip"), [orderedItems]);
  const blockedItems = useMemo(() => orderedItems.filter((item) => item.grade === "skip"), [orderedItems]);
  const selectedItems = useMemo(
    () => eligibleItems.filter((item) => selectedIds.has(item.id)),
    [eligibleItems, selectedIds],
  );
  const selectedBytes = selectedItems.reduce((sum, item) => sum + item.bytes, 0);

  const toggle = (item: RecycleItem, checked: boolean) => {
    if (item.grade === "skip") return;
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (checked) next.add(item.id);
      else next.delete(item.id);
      return next;
    });
  };

  return (
    <OverlayDialog
      open={open}
      width="lg"
      label={t("storage.v2.batchTrash.dialogTitle")}
      title={t("storage.v2.batchTrash.dialogTitle")}
      onCancel={() => {
        if (!busy) onCancel();
      }}
      footer={
        <>
          <ActionButton size="sm" variant="ghost" disabled={busy} onClick={onCancel}>
            {t("common.cancel")}
          </ActionButton>
          <ActionButton
            size="sm"
            variant="danger"
            icon="trash"
            busy={busy}
            disabled={busy || selectedItems.length === 0}
            disabledReason={selectedItems.length === 0 ? t("storage.v2.batchTrash.needOneReason") : undefined}
            onClick={() => onConfirm(selectedItems)}
          >
            {t("storage.v2.batchTrash.confirmBtn", { count: selectedItems.length })}
          </ActionButton>
        </>
      }
    >
      <div className="sp-batch-stack">
        <div className="sp-batch-summary tabular-nums">
          <span>
            {t("storage.v2.batchTrash.summaryBar", {
              selected: selectedItems.length,
              eligible: eligibleItems.length,
              size: formatBytes(selectedBytes),
            })}
          </span>
        </div>

        {blockedItems.length > 0 ? (
          <div className="sp-batch-blocked-banner">
            <StatusBadge tone="danger" label={t("storage.v2.batchTrash.blockedTag")} />
            <span>{t("storage.v2.batchTrash.blockedNotice", { count: blockedItems.length })}</span>
          </div>
        ) : null}

        <FeedbackBanner error={error} />

        {orderedItems.length === 0 ? (
          <EmptyState summary={t("storage.v2.batchTrash.emptyItems")} />
        ) : (
          <div className="sp-batch-list">
            {orderedItems.map((item) => {
              const blocked = item.grade === "skip";
              return (
                <div key={item.id} className="sp-batch-row" data-blocked={blocked ? "true" : undefined}>
                  <Checkbox
                    label={t("storage.v2.batchTrash.selectAria", { title: item.title })}
                    disabled={blocked || busy}
                    checked={!blocked && selectedIds.has(item.id)}
                    onChange={(checked) => toggle(item, checked)}
                  />
                  <div className="sp-batch-row-main">
                    <div className="sp-batch-row-head">
                      <strong>{item.title}</strong>
                      {blocked ? (
                        <TagPill tone="danger" label={t("storage.v2.batchTrash.blockedTag")} />
                      ) : item.grade === "warn" ? (
                        <TagPill tone="warn" label={t("storage.v2.batchTrash.warnTag")} />
                      ) : (
                        <TagPill tone="ok" label={t("storage.v2.batchTrash.safeTag")} />
                      )}
                      {item.path ? <PathChip path={item.path} maxChars={45} /> : null}
                    </div>
                    {item.note ? <div className="sp-batch-row-note">{item.note}</div> : null}
                  </div>
                  <div className="sp-batch-row-tail">
                    <span className="tabular-nums sp-batch-size">{formatBytes(item.bytes)}</span>
                    {item.path ? (
                      <ActionButton size="sm" variant="ghost" icon="lock" onClick={() => onInspectLocks(item.path)}>
                        {t("runtime.v2.locks.triggerBtn")}
                      </ActionButton>
                    ) : null}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </OverlayDialog>
  );
}
