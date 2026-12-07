import { useI18n } from "../../i18n";
import { Pressable } from "../buttons";

export interface MetricStripItem {
  key: string;
  label: string;
  value: string;
  sub?: string;
  tone?: "ok" | "warn" | "danger" | "neutral";
  progressPct?: number;
  onClick?: () => void;
}

/** 扁平指标条：宽容器四列一行、窄容器两列两行，格子之间只保留发丝线。 */
export function MetricStrip({ items, ariaLabel }: { items: MetricStripItem[]; ariaLabel?: string }) {
  const { t } = useI18n();
  return (
    <div className="ui-metric-strip-container">
      <div className="ui-metric-strip" role="group" aria-label={ariaLabel ?? t("common.metricStrip.ariaLabel")} data-count={Math.min(items.length, 4)}>
        {items.map((item) => {
          const inner = (
            <>
              <span className="ui-metric-strip-label">
                {item.tone ? <span className="ui-metric-strip-dot" data-tone={item.tone} aria-hidden="true" /> : null}
                <span>{item.label}</span>
              </span>
              <strong className="ui-metric-strip-value tabular-nums">{item.value}</strong>
              {item.progressPct !== undefined ? (
                <span className="ui-metric-strip-track" aria-hidden="true">
                  <span
                    className="ui-metric-strip-fill"
                    data-tone={item.tone ?? "neutral"}
                    style={{ width: `${Math.max(0, Math.min(100, item.progressPct)).toFixed(1)}%` }}
                  />
                </span>
              ) : item.sub ? (
                <span className="ui-metric-strip-sub">{item.sub}</span>
              ) : null}
            </>
          );
          return item.onClick ? (
            <Pressable key={item.key} className="ui-metric-strip-cell" onClick={item.onClick}>
              {inner}
            </Pressable>
          ) : (
            <div key={item.key} className="ui-metric-strip-cell">
              {inner}
            </div>
          );
        })}
      </div>
    </div>
  );
}
