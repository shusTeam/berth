;(function initWorkspaceStyles() {
  const WORKSPACE_SHADOW_CSS = `
    .pt-ws-page {
      position: fixed;
      inset: 37px 0 25px;
      pointer-events: auto;
      display: grid;
      grid-template-rows: auto minmax(0, 1fr);
      container: pt-workspace / inline-size;
      overflow: hidden;
      border-inline: 1px solid var(--pt-border);
      background: var(--pt-bg);
      color: var(--pt-fg);
      color-scheme: light;
      --pt-card-bg: color-mix(in srgb, var(--pt-surface) 51%, var(--pt-bg));
      --pt-tint: color-mix(in srgb, var(--pt-accent) 13%, var(--pt-card-bg));
      --pt-motion: 170ms cubic-bezier(.22, 1, .36, 1);
      --pt-data-font: "Cascadia Code", ui-monospace, Consolas, monospace;
    }
    :host([data-theme="dark"]) .pt-ws-page { color-scheme: dark; }
    .pt-ws-page *, .pt-ws-page *::before, .pt-ws-page *::after { box-sizing: border-box; }
    .pt-ws-page [hidden] { display: none !important; }
    .pt-ws-page :is(button,input,select,textarea,summary,[tabindex]):focus-visible {
      outline: 1px solid var(--pt-accent);
      outline-offset: 3px;
    }
    .pt-ws-page button:disabled { opacity: .46; cursor: default; }
    .pt-ws-page button:not(:disabled):active { opacity: .75; }
    .pt-ws-page .pt-btn { min-height: 29px; white-space: normal; height: auto; padding: 3px 9px; }
    .pt-ws-head {
      position: sticky;
      top: 0;
      z-index: 3;
      padding: 13px 19px;
      border-bottom: 1px solid transparent;
      background: var(--pt-bg);
      transition: border-color var(--pt-motion);
    }
    .pt-ws-head[data-scrolled="1"] { border-bottom-color: var(--pt-border); }
    .pt-ws-head-inner, .pt-ws-body-inner { width: 100%; max-width: 881px; margin-inline: auto; }
    .pt-ws-head-inner {
      display: flex;
      flex-direction: row;
      align-items: center;
      justify-content: space-between;
      flex-wrap: wrap;
      gap: 9px 15px;
    }
    .pt-ws-title-wrap, .pt-ws-head-tools, .pt-ws-actions, .pt-ws-inline {
      display: flex;
      align-items: center;
      gap: 7px;
      min-width: 0;
    }
    .pt-ws-head-tools, .pt-ws-actions, .pt-ws-inline { flex-wrap: wrap; }
    .pt-ws-h1 { margin: 0; font-size: 19px; font-weight: 650; }
    .pt-ws-brand-icon, .pt-ws-metric-icon {
      display: grid;
      place-items: center;
      flex: none;
      width: 31px;
      height: 31px;
      border-radius: 9px;
      corner-shape: squircle;
      color: var(--pt-accent);
      background: var(--pt-tint);
    }
    .pt-ws-metric-icon { width: 25px; height: 25px; border-radius: 7px; }
    .pt-ws-badge {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      padding: 1px 7px;
      border: 1px solid var(--pt-border);
      border-radius: 999px;
      font-size: 11px;
      line-height: 17px;
      white-space: nowrap;
    }
    .pt-ws-page [data-tone="ok"] { color: var(--pt-ok); }
    .pt-ws-page [data-tone="warn"] { color: var(--pt-warn); }
    .pt-ws-page [data-tone="danger"] { color: var(--pt-danger); }
    .pt-ws-page [data-tone="muted"] { color: var(--pt-muted); }
    .pt-ws-live::before, .pt-ws-status::before {
      content: "";
      width: 5px;
      height: 5px;
      flex: none;
      border-radius: 999px;
      background: currentColor;
    }
    .pt-ws-page .pt-ws-icon-btn {
      width: 29px;
      height: 29px;
      flex: none;
      padding: 0;
      border-radius: 999px;
      corner-shape: round;
      background: transparent;
    }
    .pt-ws-page .pt-ws-icon-btn:hover { background: var(--pt-subtle); }
    .pt-ws-page .pt-ws-tabs {
      position: relative;
      isolation: isolate;
      display: inline-flex;
      align-items: center;
      padding: 3px;
      gap: 3px;
      max-width: 100%;
      overflow: auto hidden;
      border: 1px solid var(--pt-border);
      border-radius: 999px;
      background: var(--pt-card-bg);
    }
    .pt-ws-tabs::-webkit-scrollbar { display: none; }
    .pt-ws-tab-track {
      display: none;
      position: absolute;
      top: 0;
      left: 0;
      width: var(--pt-tab-w, 0);
      height: var(--pt-tab-h, 0);
      transform: translate(var(--pt-tab-x, 0), var(--pt-tab-y, 0));
      z-index: -1;
      border: 1px solid var(--pt-border);
      border-radius: 999px;
      background: var(--pt-subtle);
      pointer-events: none;
      transition: transform var(--pt-motion), width var(--pt-motion), height var(--pt-motion);
    }
    .pt-ws-tabs[data-measured] .pt-ws-tab-track { display: block; }
    .pt-ws-tab, .pt-ws-seg-btn, .pt-ws-pick-row {
      border: 0;
      background: transparent;
      color: var(--pt-muted);
      cursor: pointer;
      font: inherit;
      transition: color var(--pt-motion), background-color var(--pt-motion);
    }
    .pt-ws-tab {
      flex: none;
      min-height: 25px;
      white-space: nowrap;
      padding: 3px 9px;
      border-radius: 999px;
    }
    .pt-ws-tab[aria-selected="true"] { color: var(--pt-fg); background: var(--pt-subtle); }
    .pt-ws-tab:hover, .pt-ws-seg-btn:hover { color: var(--pt-fg); }
    .pt-ws-page .pt-ws-tabs[data-measured] .pt-ws-tab[aria-selected="true"] { background: transparent; }
    .pt-ws-page .pt-ws-tab:focus-visible { outline-offset: -3px; }
    .pt-ws-scroll { min-width: 0; overflow: auto; padding: 0 19px 35px; scrollbar-gutter: stable; overscroll-behavior: contain; }
    .pt-ws-panel, .pt-ws-stack { display: flex; flex-direction: column; min-width: 0; gap: 13px; }
    .pt-ws-panel { padding-top: 13px; }
    .pt-ws-page .pt-card {
      min-width: 0;
      border: 1px solid var(--pt-border);
      border-radius: 11px;
      corner-shape: squircle;
      padding: 15px;
      background: var(--pt-card-bg);
    }
    .pt-ws-card-head, .pt-ws-card-actions {
      display: flex;
      align-items: center;
      justify-content: space-between;
      flex-wrap: wrap;
      gap: 7px 13px;
    }
    .pt-ws-page :is(h2,h3,p) { margin: 0; }
    .pt-ws-page h2 { font-size: 15px; font-weight: 650; }
    .pt-ws-page h3 { font-size: 13px; font-weight: 600; }
    .pt-ws-desc { color: var(--pt-muted); font-size: 11px; line-height: 1.45; overflow-wrap: anywhere; }
    .pt-ws-copy { display: grid; gap: 3px; min-width: 0; }
    .pt-ws-label { font-weight: 500; }
    .pt-ws-input, .pt-ws-textarea {
      min-width: 0;
      width: 100%;
      padding: 5px 9px;
      border: 1px solid var(--pt-border);
      border-radius: 7px;
      background: var(--pt-bg);
      color: var(--pt-fg);
      font: inherit;
    }
    .pt-ws-textarea { min-height: 73px; resize: vertical; }
    .pt-ws-input[type="checkbox"] { width: auto; min-height: auto; }
    .pt-ws-page :is(.pt-ws-input,.pt-ws-textarea):focus-visible { outline-offset: 1px; }
    .pt-ws-input:not([type="checkbox"]) { min-height: 31px; }
    .pt-ws-seg { display: inline-flex; gap: 3px; padding: 3px; max-width: 100%; flex-wrap: wrap; border-radius: 7px; background: var(--pt-subtle); }
    .pt-ws-seg-btn { min-height: 25px; white-space: nowrap; padding: 3px 9px; border-radius: 5px; font-size: 11px; }
    .pt-ws-seg-btn[aria-pressed="true"] { background: var(--pt-bg); color: var(--pt-fg); }
    .pt-ws-num { font-variant-numeric: tabular-nums; font-family: var(--pt-data-font); }
    .pt-ws-empty { color: var(--pt-muted); padding: 11px 0; }
    .pt-ws-empty-search { display: grid; justify-items: center; gap: 9px; text-align: center; }
    .pt-ws-toggle {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 11px;
      width: 100%;
      padding: 5px 0;
      background: transparent;
      border: 0;
      border-radius: 5px;
      color: var(--pt-fg);
      font: inherit;
      text-align: start;
      cursor: pointer;
    }
    .pt-ws-title-wrap .pt-ws-toggle { width: auto; flex: none; padding: 0; border-radius: 999px; }
    .pt-ws-switch {
      display: inline-flex;
      align-items: center;
      flex: none;
      width: 35px;
      height: 19px;
      padding: 3px;
      border-radius: 999px;
      background: var(--pt-subtle);
      box-shadow: inset 0 0 0 1px var(--pt-border);
      transition: background-color var(--pt-motion);
    }
    .pt-ws-switch::after {
      content: "";
      width: 13px;
      height: 13px;
      border-radius: 999px;
      background: var(--pt-muted);
      transition: transform var(--pt-motion), background-color var(--pt-motion);
    }
    .pt-ws-toggle:hover .pt-ws-switch { outline: 1px solid var(--pt-muted); }
    .pt-ws-toggle[aria-checked="true"] .pt-ws-switch { background: var(--pt-accent); }
    .pt-ws-toggle[aria-checked="true"] .pt-ws-switch::after {
      transform: translateX(calc(100% + 3px));
      background: var(--pt-accent-fg);
    }
    .pt-ws-filter, .pt-ws-settings-nav {
      position: sticky;
      top: 0;
      z-index: 2;
      margin-top: -13px;
      padding: 11px 0;
      background: var(--pt-bg);
      border-bottom: 1px solid var(--pt-border);
    }
    .pt-ws-filter select { width: auto; }
    .pt-ws-kpi-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 11px; }
    .pt-ws-page .pt-ws-kpi {
      display: flex;
      flex-direction: column;
      gap: 5px;
      background: linear-gradient(132deg, var(--pt-tint), transparent 49%), var(--pt-card-bg);
    }
    .pt-ws-kpi-val { font: 600 25px/1.2 var(--pt-data-font); overflow-wrap: anywhere; }
    .pt-ws-kpi .pt-ws-desc { line-height: 1.6; }
    .pt-ws-spark { display: block; width: 100%; height: 35px; margin-top: auto; color: var(--pt-accent); }
    .pt-ws-spark-area { fill: color-mix(in srgb, currentColor 11%, transparent); }
    .pt-ws-heat {
      display: grid;
      grid-auto-flow: column;
      grid-template: repeat(7, 15px) / repeat(8, 15px);
      gap: 5px;
      width: fit-content;
    }
    .pt-ws-heat-cell {
      display: inline-block;
      width: 15px;
      height: 15px;
      border: 0;
      padding: 0;
      border-radius: 3px;
      background: color-mix(in srgb, var(--pt-accent) var(--pt-heat, 0%), var(--pt-subtle));
    }
    .pt-ws-heat-cell[data-level="1"] { --pt-heat: 26%; }
    .pt-ws-heat-cell[data-level="2"] { --pt-heat: 47%; }
    .pt-ws-heat-cell[data-level="3"] { --pt-heat: 68%; }
    .pt-ws-heat-cell[data-level="4"] { --pt-heat: 92%; }
    .pt-ws-heat-body { display: grid; grid-template-columns: auto minmax(0, 1fr); gap: 25px; align-items: center; margin-top: 11px; }
    .pt-ws-heat-calendar { width: fit-content; }
    .pt-ws-heat-dates { justify-content: space-between; gap: 11px; margin-bottom: 5px; }
    .pt-ws-heat-legend { margin-top: 7px; }
    .pt-ws-heat-summary { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 7px; }
    .pt-ws-heat-stat { display: grid; align-content: start; gap: 3px; padding: 9px 11px; border-radius: 7px; corner-shape: squircle; background: var(--pt-subtle); }
    .pt-ws-heat-stat strong { overflow-wrap: anywhere; }
    .pt-ws-heat-note { grid-column: 1 / -1; }
    .pt-ws-legend { display: grid; gap: 3px; min-width: 0; }
    .pt-ws-legend button { justify-content: flex-start; }
    .pt-ws-legend button strong { margin-inline-start: auto; }
    .pt-ws-donut-layout { display: flex; align-items: center; gap: 15px; padding-top: 11px; flex-wrap: wrap; }
    .pt-ws-donut-layout .pt-ws-legend { flex: 1 1 131px; }
    .pt-ws-donut { display: block; width: 131px; height: 131px; flex: none; }
    .pt-ws-donut-track { stroke: var(--pt-subtle); }
    .pt-ws-donut-segment { stroke: var(--pt-series); }
    .pt-ws-series-dot { width: 9px; height: 9px; border-radius: 999px; background: var(--pt-series); flex: none; }
    .pt-ws-legend-name { min-width: 0; overflow-wrap: anywhere; }
    .pt-ws-overflow { overflow: auto; }
    .pt-ws-model-table { width: 100%; min-width: 521px; border-collapse: collapse; margin-top: 7px; }
    .pt-ws-model-table :is(th,td) { text-align: end; padding: 5px 7px; border-bottom: 1px solid var(--pt-border); }
    .pt-ws-model-table :is(th,td):first-child { text-align: start; padding-inline-start: 0; }
    .pt-ws-model-table th { color: var(--pt-muted); white-space: nowrap; font-size: 11px; font-weight: 500; }
    .pt-ws-model-table tr:last-child td { border-bottom: 0; }
    .pt-ws-model-table td:first-child button { text-align: start; overflow-wrap: anywhere; }
    .pt-ws-model-table tr[data-selected="1"] { background: var(--pt-tint); }
    .pt-ws-context-meter { min-width: 131px; flex: 1; }
    .pt-ws-quotas-grid, .pt-ws-fields {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 11px;
    }
    .pt-ws-quota-window { display: grid; gap: 5px; padding: 9px 0; border-top: 1px solid var(--pt-border); }
    .pt-ws-quota-balance { font-size: 25px; font-weight: 600; overflow-wrap: anywhere; }
    .pt-ws-quota-meter { position: relative; }
    .pt-ws-meter-bar { height: 5px; border-radius: 999px; overflow: hidden; background: var(--pt-subtle); }
    .pt-ws-quota-meter .pt-ws-meter-bar { height: 7px; margin: 0; }
    .pt-ws-meter-fill { height: 100%; width: var(--pt-remaining, 0%); border-radius: inherit; background: var(--pt-ok); }
    .pt-ws-meter-fill[data-tone="warn"] { background: var(--pt-warn); }
    .pt-ws-meter-fill[data-tone="danger"] { background: var(--pt-danger); }
    .pt-ws-pace-tick {
      position: absolute;
      top: -3px;
      bottom: -3px;
      left: clamp(0%, var(--pt-pace, 0%), calc(100% - 1px));
      width: 1px;
      background: var(--pt-fg);
      box-shadow: 0 0 0 1px var(--pt-bg);
      pointer-events: none;
    }
    .pt-ws-summary { display: flex; align-items: center; gap: 7px; width: 100%; padding: 0; border: 0; background: transparent; color: inherit; text-align: start; font: inherit; cursor: pointer; }
    .pt-ws-summary svg { transition: transform var(--pt-motion); }
    [aria-expanded="true"].pt-ws-summary svg { transform: rotate(90deg); }
    .pt-ws-review-layout { display: grid; grid-template-columns: minmax(161px, 1fr) minmax(0, 2fr); gap: 13px; align-items: start; }
    .pt-ws-review-history { gap: 5px; max-height: 371px; overflow: auto; }
    .pt-ws-review-detail { overflow-wrap: anywhere; }
    .pt-ws-review-summary, .pt-ws-prose { white-space: pre-wrap; overflow-wrap: anywhere; }
    .pt-ws-review-finding { display: grid; gap: 7px; border-top: 1px solid var(--pt-border); padding-top: 11px; }
    .pt-ws-review-finding label { font-weight: 600; }
    .pt-ws-review-finding input { accent-color: var(--pt-accent); margin: 0; }
    .pt-ws-form-field { display: grid; gap: 5px; min-width: 0; color: var(--pt-muted); }
    .pt-ws-select { position: relative; min-width: 0; width: 100%; }
    .pt-ws-inline > .pt-ws-select, .pt-ws-card-head > .pt-ws-select { width: auto; min-width: 111px; }
    .pt-ws-page .pt-ws-select-trigger {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 7px;
      width: 100%;
      min-height: 31px;
      padding: 5px 9px;
      border: 1px solid var(--pt-border);
      border-radius: 7px;
      background: var(--pt-bg);
      color: var(--pt-fg);
      font: inherit;
      text-align: start;
      cursor: default;
      transition: border-color 120ms ease, background-color 120ms ease;
    }
    .pt-ws-page .pt-ws-select-trigger:hover:not(:disabled) {
      border-color: color-mix(in srgb, var(--pt-fg) 23%, transparent);
      background: var(--pt-subtle);
    }
    .pt-ws-page .pt-ws-select-trigger[aria-expanded="true"] { border-color: var(--pt-accent); }
    .pt-ws-select-label { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .pt-ws-select-chevron { display: inline-flex; flex: none; color: var(--pt-muted); transition: transform 135ms ease, color 120ms ease; }
    .pt-ws-page .pt-ws-select-trigger:is(:hover, :focus-visible):not(:disabled) .pt-ws-select-chevron { color: var(--pt-fg); transform: translateY(1px); }
    .pt-ws-page .pt-ws-select-trigger:active:not(:disabled) .pt-ws-select-chevron { transform: translateY(1px) scale(0.95); }
    .pt-ws-select[data-open="1"] .pt-ws-select-chevron { color: var(--pt-fg); }
    .pt-ws-page .pt-ws-select[data-open="1"] .pt-ws-select-trigger:is(:hover, :focus-visible):not(:disabled) .pt-ws-select-chevron { transform: translateY(-1px); }
    .pt-ws-page .pt-ws-select[data-open="1"] .pt-ws-select-trigger:active:not(:disabled) .pt-ws-select-chevron { transform: translateY(-1px) scale(0.95); }
    .pt-ws-select-list {
      position: absolute;
      z-index: 9;
      inset: calc(100% + 3px) 0 auto;
      min-width: 100%;
      display: grid;
      gap: 3px;
      max-height: 199px;
      overflow: auto;
      padding: 5px;
      border: 1px solid var(--pt-border);
      border-radius: 7px;
      background: var(--pt-bg);
      box-shadow: 0 7px 19px color-mix(in srgb, var(--pt-fg) 15%, transparent);
    }
    .pt-ws-page .pt-ws-select-opt {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 7px;
      width: 100%;
      padding: 5px 7px;
      border: 0;
      border-radius: 5px;
      background: transparent;
      color: var(--pt-fg);
      font: inherit;
      text-align: start;
      cursor: default;
    }
    .pt-ws-select-opt-text { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .pt-ws-select-check { display: inline-flex; flex: none; opacity: 0; color: var(--pt-accent); }
    .pt-ws-page .pt-ws-select-opt:hover, .pt-ws-page .pt-ws-select-opt:focus-visible { background: var(--pt-subtle); }
    .pt-ws-page .pt-ws-select-opt[aria-selected="true"] {
      background: color-mix(in srgb, var(--pt-accent) 13%, var(--pt-subtle));
      font-weight: 550;
    }
    .pt-ws-page .pt-ws-select-opt[aria-selected="true"] .pt-ws-select-check { opacity: 1; }
    .pt-ws-model-picker { position: relative; min-width: 0; }
    .pt-ws-combo-wrap { position: relative; display: flex; align-items: center; min-width: 0; width: 100%; }
    .pt-ws-combo-wrap .pt-ws-input { padding-right: 29px; min-height: 31px; }
    .pt-ws-page .pt-ws-combo-toggle {
      position: absolute;
      right: 1px;
      top: 1px;
      bottom: 1px;
      width: 27px;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      border: 0;
      border-radius: 5px;
      background: transparent;
      color: var(--pt-muted);
      cursor: default;
      transition: color 120ms ease, background-color 120ms ease;
    }
    .pt-ws-page .pt-ws-combo-toggle svg { transition: transform 135ms ease, color 120ms ease; }
    .pt-ws-page .pt-ws-combo-toggle:is(:hover, :focus-visible) { color: var(--pt-fg); background: var(--pt-subtle); }
    .pt-ws-page .pt-ws-combo-toggle:is(:hover, :focus-visible) svg { transform: translateY(1px); }
    .pt-ws-page .pt-ws-combo-toggle:active svg { transform: translateY(1px) scale(0.95); }
    .pt-ws-model-picker[data-open="1"] .pt-ws-combo-toggle svg { color: var(--pt-fg); }
    .pt-ws-page .pt-ws-model-picker[data-open="1"] .pt-ws-combo-toggle:is(:hover, :focus-visible) svg { transform: translateY(-1px); }
    .pt-ws-page .pt-ws-model-picker[data-open="1"] .pt-ws-combo-toggle:active svg { transform: translateY(-1px) scale(0.95); }
    .pt-ws-cat-list { display: grid; gap: 3px; min-width: 0; max-height: 199px; overflow: auto; padding: 5px; border: 1px solid var(--pt-border); border-radius: 7px; background: var(--pt-bg); }
    .pt-ws-model-picker .pt-ws-cat-list {
      position: absolute;
      z-index: 9;
      inset: calc(100% + 3px) 0 auto;
      box-shadow: 0 7px 19px color-mix(in srgb, var(--pt-fg) 13%, transparent);
    }
    .pt-ws-pick-row {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 7px;
      width: 100%;
      padding: 7px 9px;
      border-radius: 7px;
      color: var(--pt-fg);
      text-align: start;
      overflow-wrap: anywhere;
    }
    .pt-ws-pick-row:hover, .pt-ws-pick-row[aria-pressed="true"] { background: var(--pt-subtle); }
    .pt-ws-pick-row[aria-selected="true"] { background: color-mix(in srgb, var(--pt-accent) 11%, var(--pt-subtle)); }
    .pt-ws-pick-row small { text-align: end; }
    .pt-ws-provider-url { overflow-wrap: anywhere; }
    .pt-ws-provider-manual input { flex: 1 1 131px; }
    .pt-ws-search-wrap {
      flex: 1 1 181px;
      max-width: 271px;
      display: flex;
      align-items: center;
      gap: 5px;
      border: 1px solid var(--pt-border);
      border-radius: 7px;
      padding-inline: 9px 3px;
      background: var(--pt-card-bg);
      color: var(--pt-muted);
    }
    .pt-ws-search-wrap:focus-within { border-color: var(--pt-accent); }
    .pt-ws-page .pt-ws-search-wrap .pt-ws-input { padding: 0; border: 0; background: transparent; outline: none; }
    .pt-ws-search-wrap input::-webkit-search-cancel-button { display: none; }
    .pt-ws-page .pt-ws-search-wrap .pt-ws-icon-btn { width: 23px; min-height: 23px; height: 23px; border: 0; }
    .pt-ws-settings-group > h2 { padding-bottom: 11px; }
    .pt-ws-settings-row, .pt-ws-settings-subrow { padding: 9px 0; border-top: 1px solid var(--pt-border); }
    .pt-ws-settings-row:last-child { padding-bottom: 0; }
    .pt-ws-settings-subgroup { padding-left: 13px; border-left: 1px solid var(--pt-border); margin: 5px 0; }
    .pt-ws-settings-subgroup > :first-child { border-top: 0; }
    .pt-ws-settings-row .pt-ws-toggle:hover .pt-ws-label { color: var(--pt-accent); }
    .pt-ws-setting-text { display: grid; gap: 3px; flex: 1 1 221px; min-width: 0; text-align: start; }
    .pt-ws-setting-text .pt-ws-label { color: var(--pt-fg); }
    .pt-ws-settings-subrow[data-disabled="1"] .pt-ws-setting-text > :not(.pt-ws-setting-hint) { opacity: .55; }
    .pt-ws-setting-hint { color: var(--pt-warn); }
    .pt-ws-change-list { display: grid; gap: 5px; padding: 9px 11px; border-radius: 7px; background: var(--pt-subtle); }
    .pt-ws-change-row { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 3px 11px; }
    .pt-ws-inline-field { display: flex; align-items: center; gap: 7px; min-width: 0; }
    .pt-ws-inline-field .pt-ws-input { flex: 1 1 181px; }
    .pt-ws-disabled-reason { min-width: 0; }
    .pt-ws-select-chevron svg, .pt-ws-page .pt-ws-combo-toggle svg { display: block; flex: none; width: 13px; height: 13px; }
    .pt-ws-page .pt-ws-combo-toggle { z-index: 1; }
    /* 列表滚动条沿用 Shadow 内按需显隐规则（悬停或 data-pt-scrolling 时才显示），这里只防止滚动穿透 */
    .pt-ws-select-list, .pt-ws-cat-list, .pt-ws-review-history { overscroll-behavior: contain; }
    .pt-ws-profile-block { display: grid; gap: 7px; min-width: 0; width: 100%; }
    .pt-ws-profile-grid {
      display: grid;
      grid-template-columns: minmax(111px, 131px) minmax(181px, 1fr) minmax(111px, 131px);
      gap: 9px;
      align-items: end;
    }
    .pt-ws-settings-row .pt-ws-model-picker { width: 100%; }
    .pt-ws-session-head { display: flex; align-items: center; gap: 13px; }
    .pt-ws-orb-wrap { position: relative; flex: none; width: 57px; height: 57px; display: grid; place-items: center; border-radius: 999px; background: var(--pt-subtle); }
    .pt-ws-orb-canvas { display: block; width: 57px; height: 57px; pointer-events: none; }
    .pt-ws-session-copy { display: grid; gap: 5px; min-width: 0; flex: 1; }
    .pt-ws-session-meta { display: flex; align-items: center; flex-wrap: wrap; gap: 5px 9px; }
    @container pt-workspace (max-width: 601px) {
      .pt-ws-head, .pt-ws-scroll { padding-inline: 11px; }
      .pt-ws-page .pt-ws-kpi-grid, .pt-ws-review-layout, .pt-ws-quotas-grid, .pt-ws-heat-body, .pt-ws-profile-grid { grid-template-columns: 1fr; }
      .pt-ws-search-wrap { max-width: none; }
    }
    @container pt-workspace (max-width: 361px) {
      .pt-ws-fields { grid-template-columns: 1fr; }
    }
    @media (prefers-reduced-motion: reduce) {
      .pt-ws-page *, .pt-ws-page *::before, .pt-ws-page *::after { transition: none !important; animation: none !important; }
    }
  `

  if (globalThis.__orcaPtStyles && typeof globalThis.__orcaPtStyles.SHADOW_CSS === 'string') {
    globalThis.__orcaPtStyles.SHADOW_CSS = `${globalThis.__orcaPtStyles.SHADOW_CSS}\n${WORKSPACE_SHADOW_CSS}`
  }
  globalThis.__orcaPtWorkspaceCss = WORKSPACE_SHADOW_CSS
})()
