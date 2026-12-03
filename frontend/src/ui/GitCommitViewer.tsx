import { useCallback, useEffect, useMemo, useState } from "react";
import { berthApi, classifyError, type StructuredUIError } from "../api/client";
import type { GitCommitDetail } from "../api/types";
import { t, useI18n } from "../i18n";
import { CopyPill } from "./CopyPill";
import {
  ActionButton,
  EmptyState,
  FeedbackBanner,
  IconButton,
  RelativeTime,
  SkeletonPanel,
  StatusBadge,
  type BadgeTone,
} from "./primitives";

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

function describeCommitFileStatus(status: string): { label: string; tone: BadgeTone } {
  const s = status.trim().toUpperCase();
  if (s === "A" || s === "ADDED") return { label: t("common.git.status.added"), tone: "ok" };
  if (s === "D" || s === "DELETED") return { label: t("common.git.status.deleted"), tone: "danger" };
  if (s.startsWith("R")) return { label: t("common.git.status.renamed"), tone: "info" };
  if (s.startsWith("C")) return { label: t("common.git.status.copied"), tone: "info" };
  return { label: s || t("common.git.status.modified"), tone: "warn" };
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
    <div className="diff-view-shell" data-detached={detached ? "true" : undefined}>
      <FeedbackBanner error={error} onDismiss={() => setError(null)} />

      {loading && !detail ? <SkeletonPanel variant="git-diff" rows={6} detached={detached} /> : null}

      {detail ? (
        <>
          <div className="diff-view-header">
            <div className="workspace-stack">
              <div className="toolbar-row">
                <strong className="diff-view-title">{detail.subject || t("common.git.noCommitMessage")}</strong>
                {(detail.refs ?? []).map((ref) => (
                  <span key={ref} className="git-graph-ref">
                    {ref}
                  </span>
                ))}
              </div>
              <div className="diff-view-meta">
                <CopyPill value={detail.hash} label={detail.short_hash || detail.hash.slice(0, 7)} />
                <span>
                  {detail.author}
                  {detail.email ? ` <${detail.email}>` : ""}
                </span>
                {detail.timestamp ? <RelativeTime iso={detail.timestamp} /> : null}
                <span className="tabular-nums">{t("common.git.changedFilesCount", { count: detail.files.length })}</span>
              </div>
            </div>
            <div className="toolbar-row">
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

          {detail.body?.trim() ? <pre className="diff-view-body">{detail.body.trim()}</pre> : null}

          {detail.files.length > 0 ? (
            <div className="surface-card">
              <table className="data-table">
                <thead>
                  <tr>
                    <th className="col-center">{t("common.git.colChange")}</th>
                    <th>{t("common.git.colFilePath")}</th>
                    <th className="col-num">{t("common.git.colAdditions")}</th>
                    <th className="col-num">{t("common.git.colDeletions")}</th>
                  </tr>
                </thead>
                <tbody>
                  {detail.files.map((file) => {
                    const st = describeCommitFileStatus(file.status);
                    return (
                      <tr key={`${file.status}:${file.path}`}>
                        <td className="col-center">
                          <StatusBadge tone={st.tone} label={st.label} />
                        </td>
                        <td>
                          <code>{file.path}</code>
                        </td>
                        <td className="col-num diff-view-stat-add tabular-nums">+{file.additions}</td>
                        <td className="col-num diff-view-stat-del tabular-nums">-{file.deletions}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          ) : null}

          {patchLines.length > 0 ? (
            <div
              className="diff-view-patch"
              data-detached={detached ? "true" : undefined}
              role="region"
              aria-label={t("common.git.patchAria")}
            >
              {patchLines.map((line, idx) => (
                <code key={idx} className="diff-view-line" data-kind={classifyDiffLine(line)}>
                  {line || " "}
                </code>
              ))}
            </div>
          ) : (
            <EmptyState summary={t("common.git.noTextDiff")} />
          )}

          {detail.truncated ? (
            <div className="collection-note">{t("common.git.patchTruncated")}</div>
          ) : null}
        </>
      ) : null}
    </div>
  );
}
