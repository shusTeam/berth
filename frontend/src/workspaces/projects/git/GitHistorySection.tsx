import { berthApi, classifyError } from "../../../api/client";
import { useSettingsStore } from "../../../state/settings";
import { IconButton, Pressable } from "../../../ui/buttons";
import { VirtualList } from "../../../ui/data";
import { EmptyState, FeedbackBanner, SkeletonPanel, Tooltip } from "../../../ui/overlays";
import { PluginActionSlot } from "../../../features/plugins/PluginActionSlot";
import { RelativeTime } from "../../../ui/readouts";
import { buildGitGraphLayout, laneColor, outgoingEdgeColor, type GraphRowLayout } from "./graph";
import { GitCommitViewer } from "./GitCommitViewer";
import type { GitPanelController } from "./types";
import { useI18n } from "../../../i18n";

const GRAPH_PAGE_SIZE = 60;
const GRAPH_ROW_H = 31;
const GRAPH_LANE_W = 14;
const GRAPH_X_OFFSET = 8;

function laneX(lane: number) {
  return GRAPH_X_OFFSET + lane * GRAPH_LANE_W;
}

function GraphRow({
  row,
  selected,
  ctl,
  middleClickNewWindow,
}: {
  row: GraphRowLayout;
  selected: boolean;
  ctl: GitPanelController;
  middleClickNewWindow: boolean;
}) {
  const { t } = useI18n();
  const { node } = row;
  const svgWidth = Math.max(1, row.maxCols) * GRAPH_LANE_W + GRAPH_X_OFFSET;
  const cy = 15.5;
  const activate = () => ctl.setSelectedHash(selected ? null : node.hash);
  const cx = laneX(row.col);
  return (
    <div
      className="pj-git-graph-row"
      role="listitem"
      data-selected={selected ? "true" : undefined}
      data-merge={row.isMerge ? "true" : undefined}
    >
      <Pressable
        className="pj-git-graph-trigger"
        pressed={selected}
        onClick={activate}
        onAuxClick={(event) => {
          if (event.button === 1 && middleClickNewWindow) {
            event.preventDefault();
            void berthApi.openGitDiffWindow(ctl.path, node.hash, node.subject).catch((e) => ctl.setGraphError(classifyError(e as Error)));
          }
        }}
      >
        <svg className="pj-git-graph-svg" width={svgWidth} height={GRAPH_ROW_H} viewBox={`0 0 ${svgWidth} ${GRAPH_ROW_H}`} aria-hidden="true">
          {row.passThrough.map((lane) => (
            <line key={`pt:${lane}`} x1={laneX(lane)} y1={0} x2={laneX(lane)} y2={GRAPH_ROW_H} stroke={laneColor(lane)} strokeWidth={2} strokeLinecap="butt" />
          ))}
          {row.incoming.map((fromLane) => {
            const x1 = laneX(fromLane);
            const x2 = cx;
            const d = x1 === x2 ? `M ${x1} 0 L ${x2} ${cy}` : `M ${x1} 0 C ${x1} 9.3, ${x2} 6.2, ${x2} ${cy}`;
            return <path key={`in:${fromLane}`} d={d} fill="none" stroke={laneColor(fromLane)} strokeWidth={2} strokeLinecap="butt" />;
          })}
          {row.outgoing.map((toLane) => {
            const x1 = cx;
            const x2 = laneX(toLane);
            const d = x1 === x2 ? `M ${x1} ${cy} L ${x2} ${GRAPH_ROW_H}` : `M ${x1} ${cy} C ${x1} 24.8, ${x2} 21.7, ${x2} ${GRAPH_ROW_H}`;
            return <path key={`out:${toLane}`} d={d} fill="none" stroke={outgoingEdgeColor(row, toLane)} strokeWidth={2} strokeLinecap="butt" />;
          })}
          {row.isMerge ? (
            <g>
              <circle cx={cx} cy={cy} r={5} fill="var(--color-panel)" stroke={row.color} strokeWidth={2} />
              <circle cx={cx} cy={cy} r={2.2} fill={row.color} />
            </g>
          ) : row.isRoot ? (
            <circle cx={cx} cy={cy} r={4.2} fill="var(--color-panel)" stroke={row.color} strokeWidth={2} />
          ) : (
            <circle cx={cx} cy={cy} r={3.6} fill={row.color} stroke="var(--color-panel)" strokeWidth={1.5} />
          )}
        </svg>
        <Tooltip
          label={`${node.subject || t("projects.git.noCommitSubject")}${(node.refs ?? []).length > 0 ? ` [${(node.refs ?? []).join(", ")}]` : ""}`}
          shortcut={middleClickNewWindow ? t("projects.common.middleClickNewWin") : undefined}
        >
          <span className="pj-git-graph-main">
            {(node.refs ?? []).length > 0 ? (
              <span className="pj-git-graph-refs">
                {(node.refs ?? []).map((ref) => <span key={ref} className="pj-git-ref">{ref}</span>)}
              </span>
            ) : null}
            <span className="pj-git-graph-subject">{node.subject || t("projects.git.noCommitSubject")}</span>
          </span>
        </Tooltip>
        <span className="pj-git-graph-meta">
          <Tooltip label={t("projects.git.fullHashTip", { hash: node.hash })}>
            <span className="pj-git-graph-hash">{node.short_hash || node.hash.slice(0, 7)}</span>
          </Tooltip>
          <span>{node.author}</span>
          {node.timestamp ? <RelativeTime iso={node.timestamp} /> : null}
        </span>
      </Pressable>
      <span className="pj-git-graph-actions">
        <PluginActionSlot menu="git_commit" args={{ path: ctl.path, commit: node.hash, subject: node.subject }} onError={ctl.setGraphError} />
        <IconButton
          icon="external"
          label={t("projects.git.openCommitDiffLabel", { shortHash: node.short_hash || node.hash.slice(0, 7) })}
          shortcut={middleClickNewWindow ? t("projects.common.middleClickNewWin") : undefined}
          onClick={() =>
            void berthApi.openGitDiffWindow(ctl.path, node.hash, node.subject).catch((e) => ctl.setGraphError(classifyError(e as Error)))
          }
        />
      </span>
    </div>
  );
}

export function GitHistorySection({ ctl }: { ctl: GitPanelController }) {
  const settingsStore = useSettingsStore();
  const { t } = useI18n();
  const graphLayout = buildGitGraphLayout(ctl.graphNodes);
  const selectedNode = ctl.graphNodes.find((node) => node.hash === ctl.selectedHash) ?? null;

  return (
    <div className="pj-git-history" data-has-detail={ctl.selectedHash ? "true" : undefined}>
      {ctl.graphError ? <FeedbackBanner error={ctl.graphError} onDismiss={() => ctl.setGraphError(null)} /> : null}
      {ctl.graphLoading && graphLayout.length === 0 ? (
        <div className="pj-git-graph-scroll"><SkeletonPanel variant="git-graph" rows={6} /></div>
      ) : graphLayout.length === 0 ? (
        <div className="pj-git-graph-scroll"><EmptyState summary={t("projects.git.emptyHistory")} /></div>
      ) : (
        <VirtualList
          className="pj-git-graph-scroll"
          role="list"
          ariaLabel={t("projects.git.graphListAria")}
          items={graphLayout}
          itemHeight={GRAPH_ROW_H}
          hasMore={ctl.hasMoreGraph}
          loadingMore={ctl.graphLoadingMore}
          onEndReached={() => void ctl.loadMoreGitGraph()}
          getKey={(row) => row.node.hash}
          footer={
            ctl.graphLoadingMore ? (
              <SkeletonPanel variant="git-graph" rows={2} />
            ) : !ctl.hasMoreGraph && graphLayout.length >= GRAPH_PAGE_SIZE ? (
              <div className="pj-git-graph-foot"><span className="pj-note tabular-nums">{t("projects.git.loadedAllCommits", { count: graphLayout.length })}</span></div>
            ) : null
          }
          renderItem={(row) => (
            <GraphRow
              row={row}
              ctl={ctl}
              selected={ctl.selectedHash === row.node.hash}
              middleClickNewWindow={settingsStore.middleClickNewWindow}
            />
          )}
        />
      )}

      {ctl.selectedHash ? (
        <div className="pj-git-commit-detail">
          <GitCommitViewer
            projectDir={ctl.path}
            hash={ctl.selectedHash}
            onClose={() => ctl.setSelectedHash(null)}
            onPopout={() =>
              void berthApi
                .openGitDiffWindow(ctl.path, ctl.selectedHash!, selectedNode?.subject ?? "")
                .catch((e) => ctl.setGraphError(classifyError(e as Error)))
            }
          />
        </div>
      ) : null}
    </div>
  );
}
