import { useMemo, useState } from "react";
import type { GitCommitNode } from "../../../api/types";
import { useI18n } from "../../../i18n";
import { ActionButton, MorphIcon, Pressable } from "../../../ui/buttons";
import { InlineCollapse } from "../../../ui/data";
import { buildGitGraphLayout, laneColor, outgoingEdgeColor } from "./graph";

const MINI_ROW_H = 27;
const MINI_CY = 13.5;
const MINI_LANE_W = 12;
const MINI_X_OFFSET = 7;

function miniLaneX(lane: number): number {
  return MINI_X_OFFSET + lane * MINI_LANE_W;
}

/** 工作副本底部的紧凑提交与合并历史线（sunken 折叠变体 + 无断线 SVG 泳道）。 */
export function GitMiniGraph({
  nodes,
  defaultOpen,
  onSelectCommit,
  onOpenHistory,
}: {
  nodes: readonly GitCommitNode[];
  defaultOpen: boolean;
  onSelectCommit: (hash: string) => void;
  onOpenHistory: () => void;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(defaultOpen);
  const rows = useMemo(() => buildGitGraphLayout(nodes.slice(0, 6)), [nodes]);

  if (rows.length === 0) return null;

  return (
    <section className="pj-git-mini" aria-label={t("projects.v2.gitMiniHistoryTitle")}>
      <div className="pj-git-subsection-head">
        <Pressable className="pj-git-mini-toggle" pressed={open} onClick={() => setOpen((cur) => !cur)}>
          <MorphIcon name={open ? "chevron-down" : "chevron-right"} />
          <span>{t("projects.v2.gitMiniHistoryTitle")}</span>
        </Pressable>
        <ActionButton size="sm" variant="ghost" onClick={onOpenHistory}>
          {t("projects.v2.gitMiniHistoryOpenAll")}
        </ActionButton>
      </div>
      <InlineCollapse open={open} variant="sunken">
        <div className="pj-git-mini-list" role="list">
          {rows.map((row) => {
            const { node } = row;
            const svgWidth = Math.max(1, row.maxCols) * MINI_LANE_W + MINI_X_OFFSET;
            const cx = miniLaneX(row.col);
            return (
              <Pressable
                key={node.hash}
                className="pj-git-mini-row"
                role="listitem"
                data-merge={row.isMerge ? "true" : undefined}
                onClick={() => onSelectCommit(node.hash)}
              >
                <svg className="pj-git-mini-svg" width={svgWidth} height={MINI_ROW_H} viewBox={`0 0 ${svgWidth} ${MINI_ROW_H}`} aria-hidden="true">
                  {row.passThrough.map((lane) => (
                    <line
                      key={`pt:${lane}`}
                      x1={miniLaneX(lane)}
                      y1={0}
                      x2={miniLaneX(lane)}
                      y2={MINI_ROW_H}
                      stroke={laneColor(lane)}
                      strokeWidth={2}
                      strokeLinecap="butt"
                    />
                  ))}
                  {row.incoming.map((fromLane) => {
                    const x1 = miniLaneX(fromLane);
                    const d = x1 === cx ? `M ${x1} 0 L ${cx} ${MINI_CY}` : `M ${x1} 0 C ${x1} 8.1, ${cx} 5.4, ${cx} ${MINI_CY}`;
                    return <path key={`in:${fromLane}`} d={d} fill="none" stroke={laneColor(fromLane)} strokeWidth={2} strokeLinecap="butt" />;
                  })}
                  {row.outgoing.map((toLane) => {
                    const x2 = miniLaneX(toLane);
                    const d = cx === x2 ? `M ${cx} ${MINI_CY} L ${x2} ${MINI_ROW_H}` : `M ${cx} ${MINI_CY} C ${cx} 21.6, ${x2} 18.9, ${x2} ${MINI_ROW_H}`;
                    return <path key={`out:${toLane}`} d={d} fill="none" stroke={outgoingEdgeColor(row, toLane)} strokeWidth={2} strokeLinecap="butt" />;
                  })}
                  {row.isMerge ? (
                    <g>
                      <circle cx={cx} cy={MINI_CY} r={4.5} fill="var(--mat-sunken)" stroke={row.color} strokeWidth={2} />
                      <circle cx={cx} cy={MINI_CY} r={2} fill={row.color} />
                    </g>
                  ) : row.isRoot ? (
                    <circle cx={cx} cy={MINI_CY} r={3.8} fill="var(--mat-sunken)" stroke={row.color} strokeWidth={2} />
                  ) : (
                    <circle cx={cx} cy={MINI_CY} r={3.2} fill={row.color} stroke="var(--mat-sunken)" strokeWidth={1.5} />
                  )}
                </svg>
                <span className="pj-git-mini-subject">{node.subject || t("projects.git.noCommitSubject")}</span>
                <span className="pj-git-graph-hash">{node.short_hash || node.hash.slice(0, 7)}</span>
              </Pressable>
            );
          })}
        </div>
      </InlineCollapse>
    </section>
  );
}
