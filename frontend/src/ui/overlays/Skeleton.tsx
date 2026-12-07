import { type StructuredUIError } from "../../api/client";
import { EmptyState } from "./EmptyState";
import { useI18n } from "../../i18n";

export type SkeletonVariant =
  | "rows"
  | "cards"
  | "volumes"
  | "workbench"
  | "terminal"
  | "table"
  | "git-workbench"
  | "git-diff"
  | "git-graph"
  | "db-workbench"
  | "db-grid"
  | "form-card";

function SkelBar({ width, title = false, className = "" }: { width: string; title?: boolean; className?: string }) {
  return <span className={["ui-skel-bar", title ? "ui-skel-bar-title" : "", "ui-skel-shimmer", className].filter(Boolean).join(" ")} style={{ width }} />;
}

function SkelPill() {
  return <span className="ui-skel-pill ui-skel-shimmer" />;
}

function SkelDot() {
  return <span className="ui-skel-dot ui-skel-shimmer" />;
}

export function SkeletonRows({ rows = 3 }: { rows?: number }) {
  const { t } = useI18n();
  const widths = ["53%", "41%", "61%", "47%", "57%"];
  return (
    <div className="ui-skel-rows" role="status" aria-label={t("common.v2.skeleton.rows")}>
      {Array.from({ length: rows }).map((_, idx) => (
        <div key={idx} className="ui-skel-row" aria-hidden="true">
          <SkelDot />
          <SkelBar title width={widths[idx % widths.length]} />
          <SkelPill />
        </div>
      ))}
    </div>
  );
}

function SkeletonCardRows({ rows }: { rows: number }) {
  const { t } = useI18n();
  return (
    <div className="ui-skel-rows" role="status" aria-label={t("common.v2.skeleton.cards")}>
      {Array.from({ length: rows }).map((_, idx) => (
        <div key={idx} className="ui-skel-card-row" aria-hidden="true">
          <span className="ui-skel-tile ui-skel-shimmer" />
          <div className="ui-skel-stack">
            <SkelBar title width={idx % 2 === 0 ? "45%" : "37%"} />
            <SkelBar width="65%" />
          </div>
          <SkelPill />
        </div>
      ))}
    </div>
  );
}

function SkeletonTable({ rows }: { rows: number }) {
  const { t } = useI18n();
  const nameWidths = ["59%", "47%", "67%", "53%"];
  return (
    <div className="ui-skel-table" role="status" aria-label={t("common.skeleton.table")}>
      <div className="ui-skel-table-head" aria-hidden="true">
        <SkelBar width="37%" />
        <SkelBar width="45%" />
        <SkelBar width="55%" />
        <SkelBar width="49%" />
      </div>
      {Array.from({ length: rows }).map((_, idx) => (
        <div key={idx} className="ui-skel-table-row" aria-hidden="true">
          <SkelBar title width={nameWidths[idx % nameWidths.length]} />
          <SkelBar width="55%" />
          <SkelBar width="65%" />
          <SkelPill />
        </div>
      ))}
    </div>
  );
}

function SkeletonDiff({ rows, detached }: { rows: number; detached: boolean }) {
  const { t } = useI18n();
  const widths = ["71%", "49%", "83%", "61%", "39%", "75%"];
  return (
    <div className="ui-skel-diff" data-detached={detached ? "true" : undefined} role="status" aria-label={t("common.skeleton.gitDiff")}>
      <div className="ui-skel-diff-head" aria-hidden="true">
        <SkelBar title width="33%" />
        <span className="ui-skel-spacer" />
        <SkelPill />
      </div>
      <div className="ui-skel-diff-lines" aria-hidden="true">
        {Array.from({ length: Math.max(4, rows) }).map((_, idx) =>
          detached ? (
            <div key={idx} className="ui-skel-diff-sbs-row">
              <div className="ui-skel-diff-line">
                <SkelBar width="75%" />
                <SkelBar width={widths[idx % widths.length]} />
              </div>
              <div className="ui-skel-diff-line">
                <SkelBar width="75%" />
                <SkelBar width={widths[(idx + 2) % widths.length]} />
              </div>
            </div>
          ) : (
            <div key={idx} className="ui-skel-diff-line">
              <SkelBar width="75%" />
              <SkelBar width={widths[idx % widths.length]} />
            </div>
          ),
        )}
      </div>
    </div>
  );
}

function SkeletonDbGrid({ rows }: { rows: number }) {
  const { t } = useI18n();
  return (
    <div className="ui-skel-db-grid" role="status" aria-label={t("common.skeleton.dbGrid")}>
      <div className="ui-skel-db-grid-row ui-skel-db-grid-head" aria-hidden="true">
        {[0, 1, 2, 3].map((c) => <SkelBar key={c} width="55%" />)}
      </div>
      {Array.from({ length: Math.max(3, rows) }).map((_, r) => (
        <div key={r} className="ui-skel-db-grid-row" aria-hidden="true">
          {[0, 1, 2, 3].map((c) => <SkelBar key={c} width={(r + c) % 2 === 0 ? "69%" : "47%"} />)}
        </div>
      ))}
    </div>
  );
}

export function SkeletonPanel({
  rows = 3,
  variant = "rows",
  detached = false,
  error,
  onRetry,
}: {
  rows?: number;
  variant?: SkeletonVariant;
  detached?: boolean;
  /** 首次读取失败时传入：不再停在骨架，改为说明原因并给出重试入口。 */
  error?: StructuredUIError | null;
  onRetry?: () => void;
}) {
  const { t } = useI18n();
  if (error) {
    return (
      <div role="alert">
        <EmptyState
          summary={t("common.skeleton.readFailed", { message: error.message })}
          actionLabel={onRetry ? t("common.retry") : undefined}
          onAction={onRetry}
        />
      </div>
    );
  }

  if (variant === "cards") return <SkeletonCardRows rows={rows} />;

  if (variant === "volumes") {
    return (
      <div className="ui-skel-volumes" role="status" aria-label={t("common.skeleton.volumes")}>
        {Array.from({ length: Math.max(1, rows) }).map((_, idx) => (
          <div key={idx} className="ui-skel-volume-row" aria-hidden="true">
            <div className="ui-skel-volume-top">
              <SkelBar title width="21%" />
              <SkelBar width="33%" />
            </div>
            <span className="ui-skel-volume-meter ui-skel-shimmer" />
            <div className="ui-skel-volume-legend">
              <SkelBar width="15%" />
              <SkelBar width="19%" />
              <SkelBar width="13%" />
            </div>
          </div>
        ))}
      </div>
    );
  }

  if (variant === "workbench") {
    return (
      <div className="ui-skel-workbench" role="status" aria-label={t("common.skeleton.workbench")}>
        {[0, 1, 2].map((col) => (
          <div key={col} className="ui-skel-workbench-col" aria-hidden="true">
            <SkelBar width="45%" />
            <div className="ui-skel-workbench-node">
              <SkelBar title width="65%" />
              <SkelBar width="85%" />
            </div>
          </div>
        ))}
      </div>
    );
  }

  if (variant === "terminal") {
    return (
      <div className="ui-skel-terminal" role="status" aria-label={t("common.skeleton.terminal")}>
        <div className="ui-skel-stack" aria-hidden="true">
          <SkelBar width="69%" />
          <SkelBar width="51%" />
          <SkelBar width="77%" />
        </div>
      </div>
    );
  }

  if (variant === "table") return <SkeletonTable rows={rows} />;
  if (variant === "git-diff") return <SkeletonDiff rows={rows} detached={detached} />;

  if (variant === "git-graph") {
    const widths = ["65%", "51%", "73%", "45%"];
    return (
      <div className="ui-skel-rows" role="status" aria-label={t("common.skeleton.gitGraph")}>
        {Array.from({ length: rows }).map((_, idx) => (
          <div key={idx} className="ui-skel-row" aria-hidden="true">
            <span className="ui-skel-graph-node ui-skel-shimmer" />
            <div className="ui-skel-stack">
              <SkelBar title width={widths[idx % widths.length]} />
              <SkelBar width="35%" />
            </div>
            <SkelPill />
          </div>
        ))}
      </div>
    );
  }

  if (variant === "git-workbench") {
    return (
      <div className="ui-skel-workbench-root" data-detached={detached ? "true" : undefined} role="status" aria-label={t("common.skeleton.gitWorkbench")}>
        <div className="ui-skel-toolbar" aria-hidden="true">
          <SkelPill />
          <SkelPill />
          <span className="ui-skel-spacer" />
          <SkelPill />
          <SkelPill />
        </div>
        <div className="ui-skel-workbench-split" aria-hidden="true">
          <div className="ui-skel-side">
            {[0, 1, 2, 3, 4].map((i) => (
              <div key={i} className="ui-skel-side-item">
                <SkelBar width={i % 2 === 0 ? "59%" : "47%"} />
              </div>
            ))}
          </div>
          <div className="ui-skel-main">
            <SkeletonRows rows={3} />
            <SkeletonDiff rows={detached ? 8 : 5} detached={detached} />
          </div>
        </div>
      </div>
    );
  }

  if (variant === "db-grid") return <SkeletonDbGrid rows={rows} />;

  if (variant === "db-workbench") {
    return (
      <div className="ui-skel-workbench-root" data-detached={detached ? "true" : undefined} role="status" aria-label={t("common.skeleton.dbWorkbench")}>
        <div className="ui-skel-toolbar" aria-hidden="true">
          <SkelPill />
          <SkelBar width="29%" />
          <span className="ui-skel-spacer" />
          <SkelPill />
        </div>
        {detached ? (
          <div className="ui-skel-workbench-split" aria-hidden="true">
            <div className="ui-skel-side">
              {[0, 1, 2, 3, 4].map((i) => (
                <div key={i} className="ui-skel-side-item">
                  <SkelBar width={i % 2 === 0 ? "65%" : "49%"} />
                </div>
              ))}
            </div>
            <div className="ui-skel-main">
              <SkeletonDbGrid rows={6} />
            </div>
          </div>
        ) : (
          <SkeletonCardRows rows={rows} />
        )}
      </div>
    );
  }

  if (variant === "form-card") {
    return (
      <div className="ui-skel-form" role="status" aria-label={t("common.skeleton.formCard")}>
        <div className="ui-skel-row" aria-hidden="true">
          <SkelBar title width="27%" />
          <SkelPill />
        </div>
        {Array.from({ length: rows }).map((_, idx) => (
          <div key={idx} className="ui-skel-row" aria-hidden="true">
            <div className="ui-skel-stack">
              <SkelBar title width={idx % 2 === 0 ? "39%" : "31%"} />
              <SkelBar width="57%" />
            </div>
            <SkelPill />
          </div>
        ))}
      </div>
    );
  }

  return <SkeletonRows rows={rows} />;
}
