import { useCallback, useEffect, useMemo, useState } from "react";
import { berthApi, classifyError, type StructuredUIError } from "../../../api/client";
import type { GitCommitDetail, GitCommitFileStat } from "../../../api/types";
import { ActionButton, IconButton } from "../../../ui/buttons";
import { DataTable } from "../../../ui/data";
import { CopyPill, RelativeTime, StatusBadge, type BadgeTone } from "../../../ui/readouts";
import { EmptyState, FeedbackBanner, SkeletonPanel } from "../../../ui/overlays";
import { useI18n, type MessageKey } from "../../../i18n";

export type DiffLineKind = "add" | "del" | "hunk" | "meta" | "ctx";

export function classifyDiffLine(line: string): DiffLineKind {
  if (
    line.startsWith("diff --git ") ||
    line.startsWith("index ") ||
    line.startsWith("+++ ") ||
    line.startsWith("--- ") ||
    line.startsWith("new file mode") ||
    line.startsWith("deleted file mode") ||
    line.startsWith("rename from ") ||
    line.startsWith("rename to ")
  ) {
    return "meta";
  }
  if (line.startsWith("@@")) return "hunk";
  if (line.startsWith("+")) return "add";
  if (line.startsWith("-")) return "del";
  return "ctx";
}

function describeCommitFileStatus(
  status: string,
  translate: (key: MessageKey) => string,
): { label: string; tone: BadgeTone } {
  const s = status.trim().toUpperCase();
  if (s === "A" || s === "ADDED") return { label: translate("common.git.status.added"), tone: "ok" };
  if (s === "D" || s === "DELETED") return { label: translate("common.git.status.deleted"), tone: "danger" };
  if (s.startsWith("R")) return { label: translate("common.git.status.renamed"), tone: "info" };
  if (s.startsWith("C")) return { label: translate("common.git.status.copied"), tone: "info" };
  return { label: s || translate("common.git.status.modified"), tone: "warn" };
}

/** Git 提交详情与 Unified Diff 着色查看器（支持就地展开或独立对比窗口）。 */
export function GitCommitViewer({
  projectDir,
  hash,
  detached = false,
  onClose,
  onPopout,
}: {
  projectDir: string;
  hash: string;
  detached?: boolean;
  onClose?: () => void;
  onPopout?: () => void;
}) {
  const { t } = useI18n();
  const [detail, setDetail] = useState<GitCommitDetail | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<StructuredUIError | null>(null);

  const loadCommit = useCallback(() => {
    if (!projectDir || !hash) return () => undefined;
    let active = true;
    setLoading(true);
    setError(null);
    void berthApi
      .getProjectGitCommit(projectDir, hash)
      .then((res) => {
        if (active) setDetail(res);
      })
      .catch((cause) => {
        if (active) setError(classifyError(cause as Error));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [projectDir, hash]);

  useEffect(() => loadCommit(), [loadCommit]);

  const patchLines = useMemo(() => {
    if (!detail?.patch) return [];
    return detail.patch.split(/\r?\n/);
  }, [detail?.patch]);

  if (!projectDir || !hash) {
    return <EmptyState summary={t("common.git.selectCommit")} />;
  }

  return (
    <div className="pj-diff-view-shell" data-detached={detached ? "true" : undefined}>
      <FeedbackBanner error={error} onDismiss={() => setError(null)} />

      {loading && !detail ? <SkeletonPanel variant="git-diff" rows={6} detached={detached} /> : null}

      {detail ? (
        <>
          <div className="pj-diff-view-header">
            <div className="pj-stack">
              <div className="pj-row">
                <strong className="pj-diff-view-title">{detail.subject || t("common.git.noCommitMessage")}</strong>
                {(detail.refs ?? []).map((ref) => (
                  <span key={ref} className="pj-git-ref">
                    {ref}
                  </span>
                ))}
              </div>
              <div className="pj-diff-view-meta">
                <CopyPill value={detail.hash} label={detail.short_hash || detail.hash.slice(0, 7)} />
                {detail.parents && detail.parents.length > 1 ? (
                  <StatusBadge tone="info" label={t("projects.v2.gitMergeParentsBadge", { count: detail.parents.length })} />
                ) : null}
                {detail.parents && detail.parents.length > 0 ? (
                  <span className="pj-diff-view-parents">
                    <span className="pj-note">{t("projects.v2.gitParentLabel")}</span>
                    {detail.parents.map((parentHash) => (
                      <CopyPill key={parentHash} value={parentHash} label={parentHash.slice(0, 7)} />
                    ))}
                  </span>
                ) : null}
                <span>
                  {detail.author}
                  {detail.email ? ` <${detail.email}>` : ""}
                </span>
                {detail.timestamp ? <RelativeTime iso={detail.timestamp} /> : null}
                <span className="tabular-nums">{t("common.git.changedFilesCount", { count: detail.files.length })}</span>
              </div>
            </div>
            <div className="pj-row">
              {!detached && onPopout ? (
                <ActionButton size="sm" variant="ghost" icon="external" onClick={onPopout}>
                  {t("common.git.popoutDiff")}
                </ActionButton>
              ) : null}
              <IconButton icon="refresh" label={t("common.git.refreshCommit")} busy={loading} onClick={() => void loadCommit()} />
              {!detached && onClose ? (
                <IconButton icon="close" label={t("common.git.closeCommit")} onClick={onClose} />
              ) : null}
            </div>
          </div>

          {detail.body?.trim() ? <pre className="pj-diff-view-body">{detail.body.trim()}</pre> : null}

          {detail.files.length > 0 ? (
            <DataTable<GitCommitFileStat>
              ariaLabel={t("projects.v2.commitChangedFilesAria")}
              rows={detail.files}
              getRowId={(file) => `${file.status}:${file.path}`}
              compact
              columns={[
                {
                  key: "status",
                  header: t("common.git.colChange"),
                  width: "var(--col-status)",
                  render: (file) => {
                    const st = describeCommitFileStatus(file.status, t);
                    return <StatusBadge tone={st.tone} label={st.label} />;
                  },
                },
                {
                  key: "path",
                  header: t("common.git.colFilePath"),
                  width: "minmax(0, 1fr)",
                  mono: true,
                  render: (file) => <code>{file.path}</code>,
                },
                {
                  key: "additions",
                  header: t("common.git.colAdditions"),
                  width: "var(--table-num-w)",
                  align: "right",
                  mono: true,
                  sortValue: (file) => file.additions,
                  render: (file) => <span className="pj-diff-view-stat-add">+{file.additions}</span>,
                },
                {
                  key: "deletions",
                  header: t("common.git.colDeletions"),
                  width: "var(--table-num-w)",
                  align: "right",
                  mono: true,
                  sortValue: (file) => file.deletions,
                  render: (file) => <span className="pj-diff-view-stat-del">-{file.deletions}</span>,
                },
              ]}
            />
          ) : null}

          {patchLines.length > 0 ? (
            <div
              className="pj-diff-view-patch"
              data-detached={detached ? "true" : undefined}
              role="region"
              aria-label={t("common.git.patchAria")}
            >
              {patchLines.map((line, idx) => (
                <code key={idx} className="pj-diff-view-line" data-kind={classifyDiffLine(line)}>
                  {line || " "}
                </code>
              ))}
            </div>
          ) : (
            <EmptyState summary={t("common.git.noTextDiff")} />
          )}

          {detail.truncated ? (
            <div className="pj-note">{t("common.git.patchTruncated")}</div>
          ) : null}
        </>
      ) : null}
    </div>
  );
}
