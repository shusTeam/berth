;(function initWorkspaceOverviewStyles() {
  // 概览看板专用样式：指标卡、53 周热力图、模型健康、环形分布与模型表。
  const OVERVIEW_CSS = `
    .pt-ov-filter { display: flex; align-items: center; flex-wrap: wrap; gap: 7px 9px; }
    .pt-ov-filter > .pt-ws-select { width: auto; min-width: 131px; }
    .pt-ov-range { min-width: 0; }
    .pt-ov-kpi-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 11px; }
    .pt-ws-page .pt-ov-kpi { display: flex; flex-direction: column; gap: 5px; min-width: 0; }
    .pt-ov-kpi-head { display: flex; align-items: center; justify-content: space-between; gap: 7px; color: var(--pt-muted); }
    .pt-ws-page .pt-ov-kpi-title { font-size: 13px; font-weight: 500; color: var(--pt-muted); }
    .pt-ov-kpi-icon { display: inline-grid; place-items: center; color: var(--pt-muted); }
    .pt-ov-kpi-value { margin-top: 3px; }
    .pt-ov-kpi-details { display: grid; gap: 3px; min-height: 35px; align-content: start; }
    .pt-ov-line { display: block; min-width: 0; overflow-wrap: anywhere; }
    .pt-ov-status-line { display: flex; flex-wrap: wrap; gap: 3px 11px; }
    .pt-ov-status { display: inline-flex; align-items: center; gap: 5px; }
    .pt-ov-status::before { content: ""; width: 7px; height: 7px; border-radius: 999px; background: currentColor; flex: none; }
    .pt-ov-status[data-tone="ok"] { color: var(--pt-ok); }
    .pt-ov-status[data-tone="danger"] { color: var(--pt-danger); }
    .pt-ov-status[data-tone="muted"] { color: var(--pt-muted); }
    .pt-ov-spark { display: block; width: 100%; height: 35px; margin-top: auto; color: var(--pt-accent); }
    .pt-ov-spark-area { fill: color-mix(in srgb, currentColor 11%, transparent); }
    .pt-ov-heat-card { display: grid; gap: 11px; }
    .pt-ov-heat-grid {
      display: grid;
      grid-template-rows: repeat(7, auto);
      grid-auto-flow: column;
      grid-auto-columns: minmax(0, 1fr);
      gap: 3px;
    }
    .pt-ov-heat-cell {
      aspect-ratio: 1;
      min-width: 0;
      border-radius: 3px;
      background: color-mix(in srgb, var(--pt-accent) var(--pt-heat, 0%), var(--pt-subtle));
    }
    .pt-ov-heat-cell[data-level="1"] { --pt-heat: 29%; }
    .pt-ov-heat-cell[data-level="2"] { --pt-heat: 49%; }
    .pt-ov-heat-cell[data-level="3"] { --pt-heat: 71%; }
    .pt-ov-heat-cell[data-level="4"] { --pt-heat: 93%; }
    .pt-ov-heat-cell[data-future="1"] { visibility: hidden; }
    .pt-ov-heat-axis { display: flex; justify-content: space-between; gap: 7px; }
    .pt-ov-health { display: grid; gap: 7px; margin-top: 11px; }
    .pt-ov-health-row { display: grid; grid-template-columns: minmax(91px, 181px) minmax(0, 1fr) 45px; align-items: center; gap: 13px; }
    .pt-ov-health-name { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .pt-ov-health-rail { display: grid; grid-template-columns: repeat(32, minmax(0, 1fr)); gap: 3px; }
    .pt-ov-health-cell { height: 15px; min-width: 0; border-radius: 3px; background: var(--pt-subtle); }
    .pt-ov-health-cell[data-state="ok"] { background: color-mix(in srgb, var(--pt-ok) 79%, var(--pt-card-bg)); }
    .pt-ov-health-cell[data-state="error"] { background: var(--pt-danger); }
    .pt-ov-health-rate { text-align: end; }
    .pt-ov-rings { display: flex; justify-content: space-around; flex-wrap: wrap; gap: 19px; padding-block: 15px 7px; }
    .pt-ov-ring { position: relative; margin: 0; width: 161px; height: 161px; flex: none; }
    .pt-ov-ring-svg { display: block; width: 100%; height: 100%; }
    .pt-ov-ring-track { stroke: var(--pt-subtle); }
    .pt-ov-ring-seg { stroke: var(--pt-series, var(--pt-muted)); }
    .pt-ov-ring-center {
      position: absolute;
      inset: 0;
      display: grid;
      place-content: center;
      justify-items: center;
      gap: 1px;
      text-align: center;
      pointer-events: none;
    }
    .pt-ov-ring-total { font: 600 19px/1.2 var(--pt-data-font); }
    .pt-ov-note { text-align: center; }
    .pt-ov-legend { display: grid; gap: 1px; max-width: 641px; margin: 11px auto 0; }
    .pt-ov-legend-row { display: grid; grid-template-columns: minmax(0, 1fr) 89px 89px; align-items: center; gap: 11px; padding: 5px 3px; }
    .pt-ov-legend[data-columns="4"] .pt-ov-legend-row { grid-template-columns: minmax(0, 1fr) 79px 89px 89px; }
    .pt-ov-legend-row > :not(:first-child) { text-align: end; }
    .pt-ov-legend-name { display: inline-flex; align-items: center; gap: 7px; min-width: 0; }
    .pt-ov-dot { width: 7px; height: 7px; border-radius: 999px; background: var(--pt-series, var(--pt-muted)); flex: none; }
    .pt-ov-ellipsis { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .pt-ov-table-wrap { overflow: auto; margin-top: 7px; }
    .pt-ov-table { width: 100%; min-width: 621px; border-collapse: collapse; }
    .pt-ov-table :is(th, td) { padding: 7px 9px; text-align: end; white-space: nowrap; border-bottom: 1px solid var(--pt-border); }
    .pt-ov-table :is(th, td):first-child { text-align: start; padding-inline-start: 0; max-width: 241px; }
    .pt-ov-table th { color: var(--pt-muted); font-size: 11px; font-weight: 500; }
    .pt-ov-table tr:last-child td { border-bottom: 0; }
    .pt-ov-table td[data-tone="ok"] { color: var(--pt-ok); }
    .pt-ov-table td[data-tone="warn"] { color: var(--pt-warn); }
    .pt-ov-kpi-details [data-tone="ok"] { color: var(--pt-ok); }
    .pt-ov-kpi-details [data-tone="warn"] { color: var(--pt-warn); }
    @container pt-workspace (max-width: 601px) {
      .pt-ov-kpi-grid { grid-template-columns: 1fr; }
      .pt-ov-health-row { grid-template-columns: minmax(0, 1fr) 45px; }
      .pt-ov-health-rail { grid-column: 1 / -1; grid-row: 2; }
      .pt-ov-legend-row { grid-template-columns: minmax(0, 1fr) 71px 71px; }
    }
  `

  if (globalThis.__orcaPtStyles && typeof globalThis.__orcaPtStyles.SHADOW_CSS === 'string') {
    globalThis.__orcaPtStyles.SHADOW_CSS = `${globalThis.__orcaPtStyles.SHADOW_CSS}\n${OVERVIEW_CSS}`
  }
})()
