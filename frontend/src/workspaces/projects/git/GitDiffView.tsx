import { useMemo, useState, type ReactNode } from "react";
import type { StructuredUIError } from "../../../api/client";
import type { GitFileDiffResult } from "../../../api/types";
import { PluginActionSlot } from "../../../features/plugins/PluginActionSlot";
import { ActionButton } from "../../../ui/buttons";
import { SegmentedPicker } from "../../../ui/form";
import { StatusBadge } from "../../../ui/readouts";
import { EmptyState, SkeletonPanel } from "../../../ui/overlays";
import { VirtualList } from "../../../ui/data";
import { useI18n } from "../../../i18n";

export interface SideBySideRow {
  kind: "meta" | "hunk" | "pair";
  text?: string;
  leftNo?: number;
  leftText?: string;
  leftKind?: "ctx" | "del" | "empty";
  rightNo?: number;
  rightText?: string;
  rightKind?: "ctx" | "add" | "empty";
}

/** 将 unified patch 解析为左右并排对比行，便于 2K/4K 宽屏和独立窗口阅读。 */
export function buildSideBySideRows(lines: string[]): SideBySideRow[] {
  const rows: SideBySideRow[] = [];
  let leftLine = 0;
  let rightLine = 0;
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    if (line.startsWith("@@")) {
      const m = line.match(/^@@\s+-(\d+)(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@/);
      if (m) {
        leftLine = Number.parseInt(m[1], 10);
        rightLine = Number.parseInt(m[2], 10);
      }
      rows.push({ kind: "hunk", text: line });
      i++;
      continue;
    }
    if (line.startsWith("+++") || line.startsWith("---") || line.startsWith("diff ") || line.startsWith("index ")) {
      rows.push({ kind: "meta", text: line });
      i++;
      continue;
    }
    if (line.startsWith("-") || line.startsWith("+")) {
      const dels: { no: number; text: string }[] = [];
      const adds: { no: number; text: string }[] = [];
      while (i < lines.length && (lines[i].startsWith("-") || lines[i].startsWith("+"))) {
        if (lines[i].startsWith("-")) {
          dels.push({ no: leftLine++, text: lines[i].slice(1) });
        } else {
          adds.push({ no: rightLine++, text: lines[i].slice(1) });
        }
        i++;
      }
      const maxLen = Math.max(dels.length, adds.length);
      for (let k = 0; k < maxLen; k++) {
        const d = dels[k];
        const a = adds[k];
        rows.push({
          kind: "pair",
          leftNo: d?.no,
          leftText: d ? d.text : "",
          leftKind: d ? "del" : "empty",
          rightNo: a?.no,
          rightText: a ? a.text : "",
          rightKind: a ? "add" : "empty",
        });
      }
      continue;
    }
    const content = line.startsWith(" ") ? line.slice(1) : line;
    rows.push({
      kind: "pair",
      leftNo: leftLine > 0 ? leftLine++ : undefined,
      leftText: content,
      leftKind: "ctx",
      rightNo: rightLine > 0 ? rightLine++ : undefined,
      rightText: content,
      rightKind: "ctx",
    });
    i++;
  }
  return rows;
}

/**
 * 现代原生风格 Git Diff 预览原语（全走 tokens.css 语义变量）：
 * 供工作区实时预览、提交详情与 Worktree 对比统一复用，内置 git_diff 增强插件挂点，
 * 独立窗口与高分宽屏下支持「并排 / 统一」两种对比模式并自动吃满剩余高度。
 */
export function GitDiffView({
  projectDir,
  diff,
  loading,
  detached = false,
  actions,
  onError,
}: {
  projectDir: string;
  diff: GitFileDiffResult | null;
  loading?: boolean;
  detached?: boolean;
  actions?: ReactNode;
  onError?: (err: StructuredUIError) => void;
}) {
  const { t } = useI18n();
  const [viewMode, setViewMode] = useState<"unified" | "split">(() => (detached ? "split" : "unified"));

  const lines = useMemo(
    () => (diff?.patch ? diff.patch.replace(/\r\n/g, "\n").split("\n") : []),
    [diff?.patch],
  );
  const splitRows = useMemo(() => (viewMode === "split" ? buildSideBySideRows(lines) : []), [viewMode, lines]);

  if (loading) {
    return <SkeletonPanel variant="git-diff" rows={detached ? 8 : 5} detached={detached} />;
  }
  if (!diff) {
    return (
      <div className="pj-git-diff-pane" data-detached={detached ? "true" : undefined}>
        <EmptyState summary={t("projects.v2.selectDiffFile")} />
      </div>
    );
  }

  return (
    <div className="pj-git-diff-pane" data-detached={detached ? "true" : undefined}>
      <div className="pj-git-diff-head">
        <strong className="pj-git-diff-path">{diff.path}</strong>
        <StatusBadge
          tone={diff.staged ? "ok" : diff.untracked ? "info" : "warn"}
          label={diff.staged ? t("common.gitDiff.staged") : diff.untracked ? t("common.gitDiff.untracked") : t("common.gitDiff.unstaged")}
        />
        <span className="pj-spacer" />
        {!diff.binary && lines.length > 0 ? (
          <SegmentedPicker
            ariaLabel={t("common.gitDiff.modeAria")}
            value={viewMode}
            onChange={setViewMode}
            options={[
              { value: "unified", label: t("common.gitDiff.modeUnified") },
              { value: "split", label: t("common.gitDiff.modeSplit") },
            ]}
          />
        ) : null}
        <PluginActionSlot
          menu="git_diff"
          args={{ path: projectDir, file: diff.path, staged: diff.staged ? "1" : "0" }}
          onError={onError}
        />
        {actions}
      </div>

      {diff.binary ? (
        <EmptyState summary={t("common.gitDiff.binary")} />
      ) : lines.length === 0 ? (
        <EmptyState summary={t("common.gitDiff.empty")} />
      ) : viewMode === "split" ? (
        splitRows.length > 150 ? (
          <VirtualList
            className="pj-git-diff-scroll"
            role="region"
            ariaLabel={t("common.gitDiff.splitAria", { path: diff.path })}
            items={splitRows}
            itemHeight={22}
            getKey={(_, idx) => idx}
            renderItem={(row) =>
              row.kind === "hunk" || row.kind === "meta" ? (
                <div className="pj-git-diff-line" data-kind={row.kind}>
                  <span className="pj-git-diff-lineno" />
                  <span className="pj-git-diff-text">{row.text}</span>
                </div>
              ) : (
                <div className="pj-git-diff-sbs-row">
                  <div className="pj-git-diff-sbs-cell" data-kind={row.leftKind}>
                    <span className="pj-git-diff-lineno tabular-nums">{row.leftNo ?? ""}</span>
                    <span className="pj-git-diff-text">{row.leftText || " "}</span>
                  </div>
                  <div className="pj-git-diff-sbs-cell" data-kind={row.rightKind}>
                    <span className="pj-git-diff-lineno tabular-nums">{row.rightNo ?? ""}</span>
                    <span className="pj-git-diff-text">{row.rightText || " "}</span>
                  </div>
                </div>
              )
            }
          />
        ) : (
          <div className="pj-git-diff-scroll" role="region" aria-label={t("common.gitDiff.splitAria", { path: diff.path })}>
            {splitRows.map((row, idx) =>
              row.kind === "hunk" || row.kind === "meta" ? (
                <div key={idx} className="pj-git-diff-line" data-kind={row.kind}>
                  <span className="pj-git-diff-lineno" />
                  <span className="pj-git-diff-text">{row.text}</span>
                </div>
              ) : (
                <div key={idx} className="pj-git-diff-sbs-row">
                  <div className="pj-git-diff-sbs-cell" data-kind={row.leftKind}>
                    <span className="pj-git-diff-lineno tabular-nums">{row.leftNo ?? ""}</span>
                    <span className="pj-git-diff-text">{row.leftText || " "}</span>
                  </div>
                  <div className="pj-git-diff-sbs-cell" data-kind={row.rightKind}>
                    <span className="pj-git-diff-lineno tabular-nums">{row.rightNo ?? ""}</span>
                    <span className="pj-git-diff-text">{row.rightText || " "}</span>
                  </div>
                </div>
              ),
            )}
          </div>
        )
      ) : lines.length > 150 ? (
        <VirtualList
          className="pj-git-diff-scroll"
          role="region"
          ariaLabel={`${diff.path} Diff`}
          items={lines}
          itemHeight={22}
          getKey={(_, i) => i}
          renderItem={(line, i) => {
            let kind: "add" | "del" | "hunk" | "meta" | "ctx" = "ctx";
            if (line.startsWith("@@")) kind = "hunk";
            else if (line.startsWith("+++") || line.startsWith("---") || line.startsWith("diff ") || line.startsWith("index ")) kind = "meta";
            else if (line.startsWith("+")) kind = "add";
            else if (line.startsWith("-")) kind = "del";
            return (
              <div className="pj-git-diff-line" data-kind={kind}>
                <span className="pj-git-diff-lineno tabular-nums">{i + 1}</span>
                <span className="pj-git-diff-text">{line || " "}</span>
              </div>
            );
          }}
        />
      ) : (
        <div className="pj-git-diff-scroll" role="region" aria-label={`${diff.path} Diff`}>
          {lines.map((line, i) => {
            let kind: "add" | "del" | "hunk" | "meta" | "ctx" = "ctx";
            if (line.startsWith("@@")) kind = "hunk";
            else if (line.startsWith("+++") || line.startsWith("---") || line.startsWith("diff ") || line.startsWith("index ")) kind = "meta";
            else if (line.startsWith("+")) kind = "add";
            else if (line.startsWith("-")) kind = "del";
            return (
              <div key={i} className="pj-git-diff-line" data-kind={kind}>
                <span className="pj-git-diff-lineno tabular-nums">{i + 1}</span>
                <span className="pj-git-diff-text">{line || " "}</span>
              </div>
            );
          })}
        </div>
      )}

      {diff.truncated ? (
        <div className="pj-git-diff-foot">
          <span className="pj-note">{t("common.gitDiff.truncated")}</span>
          <ActionButton size="sm" variant="ghost" onClick={() => undefined} disabled>
            {t("common.gitDiff.rateLimited")}
          </ActionButton>
        </div>
      ) : null}
    </div>
  );
}
