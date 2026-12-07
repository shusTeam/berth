/** 右栏手风琴展开期间的轻量骨架屏（从 RightWorkbenchPane 原样拆出）。 */
export function RightWorkbenchSkeleton() {
  return (
    <div className="wb-pane-skeleton" aria-hidden="true">
      <div className="wb-pane-skel-pills">
        <span className="skel-pill skeleton-shimmer" />
        <span className="skel-pill skeleton-shimmer" />
        <span className="skel-pill skeleton-shimmer" />
      </div>
      <div className="wb-pane-skel-card">
        <div className="skel-row">
          <div className="skel-row-stack">
            <span className="skel-bar skel-bar-title skeleton-shimmer" />
            <span className="skel-bar skeleton-shimmer" />
          </div>
          <span className="skel-pill skeleton-shimmer" />
        </div>
        <div className="skel-row">
          <div className="skel-row-stack">
            <span className="skel-bar skel-bar-title skeleton-shimmer" />
            <span className="skel-bar skeleton-shimmer" />
          </div>
          <span className="skel-pill skeleton-shimmer" />
        </div>
      </div>
      <div className="wb-pane-skel-card">
        <div className="skel-table">
          <div className="skel-table-row">
            <span className="skel-bar skeleton-shimmer" />
            <span className="skel-bar skeleton-shimmer" />
            <span className="skel-bar skeleton-shimmer" />
            <span className="skel-pill skeleton-shimmer" />
          </div>
          <div className="skel-table-row">
            <span className="skel-bar skeleton-shimmer" />
            <span className="skel-bar skeleton-shimmer" />
            <span className="skel-bar skeleton-shimmer" />
            <span className="skel-pill skeleton-shimmer" />
          </div>
          <div className="skel-table-row">
            <span className="skel-bar skeleton-shimmer" />
            <span className="skel-bar skeleton-shimmer" />
            <span className="skel-bar skeleton-shimmer" />
            <span className="skel-pill skeleton-shimmer" />
          </div>
        </div>
      </div>
    </div>
  );
}
