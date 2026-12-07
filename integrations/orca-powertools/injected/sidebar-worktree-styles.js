;(function initOrcaSidebarWorktreeStyles() {
  if (typeof globalThis === 'undefined') return

  const PAGE_CSS = [
    '[data-orca-pt-tree-cover="1"] { visibility: hidden !important; pointer-events: none !important; }',
    '.orca-pt-wt-chip { position: static; display: inline-flex; align-items: center; gap: 3px; flex: 0 1 auto; min-width: 0; max-width: 117px; height: 17px; padding: 0 5px; border-radius: 5px; corner-shape: squircle; border: 1px solid color-mix(in srgb, var(--foreground, #f0f0f0) 11%, transparent); background: color-mix(in srgb, var(--foreground, #f0f0f0) 6%, transparent); color: var(--muted-foreground, #8f8d85); font-family: var(--app-font-family, inherit); font-size: 11px; line-height: 15px; font-variant-numeric: tabular-nums; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; pointer-events: none; margin-left: auto; }',
    '.orca-pt-wt-chip[data-tone="accent"] { border-color: color-mix(in srgb, var(--primary, #4c8df6) 32%, transparent); color: var(--foreground, #eceae3); }',
    '.orca-pt-wt-chip[data-tone="warn"] { border-color: color-mix(in srgb, #e09f3e 42%, transparent); color: #e09f3e; }',
    '.orca-pt-wt-chip[data-tone="danger"] { border-color: color-mix(in srgb, var(--destructive, #e56468) 42%, transparent); color: var(--destructive, #e56468); }',
    '.orca-pt-wt-dot { width: 7px; height: 7px; border-radius: 999px; flex: none; background: var(--muted-foreground, #8f8d85); }',
    '.orca-pt-wt-chip[data-tone="accent"] .orca-pt-wt-dot { background: var(--primary, #4c8df6); }',
    '.orca-pt-wt-chip[data-tone="ok"] .orca-pt-wt-dot { background: #339663; }',
    '.orca-pt-wt-chip[data-tone="warn"] .orca-pt-wt-dot { background: #e09f3e; }',
    '.orca-pt-wt-chip[data-tone="danger"] .orca-pt-wt-dot { background: var(--destructive, #e56468); }',
    '.orca-pt-wt-chip-txt { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }',
    '.orca-pt-sb-mode-toggle { position: relative; z-index: 5; flex: none; display: inline-flex; align-items: center; gap: 3px; height: 21px; padding: 0 7px; border-radius: 5px; corner-shape: squircle; border: 1px solid color-mix(in srgb, var(--foreground, #f0f0f0) 12%, transparent); background: transparent; color: var(--muted-foreground, #8f8d85); font-family: inherit; font-size: 11px; line-height: 19px; font-weight: 500; cursor: pointer; -webkit-app-region: no-drag; }',
    '.orca-pt-sb-mode-toggle:hover, .orca-pt-sb-mode-toggle[data-active="1"] { color: var(--foreground, #eceae3); background: color-mix(in srgb, var(--foreground, #f0f0f0) 9%, transparent); border-color: color-mix(in srgb, var(--foreground, #f0f0f0) 22%, transparent); }',
    '.orca-pt-sb-adopt-banner { display: flex; align-items: center; justify-content: space-between; gap: 5px; margin: 3px 5px 5px; padding: 5px 7px; border-radius: 7px; corner-shape: squircle; border: 1px solid color-mix(in srgb, var(--primary, #4c8df6) 28%, transparent); background: color-mix(in srgb, var(--primary, #4c8df6) 9%, transparent); color: var(--foreground, #eceae3); font-size: 11px; line-height: 15px; }',
    '.orca-pt-sb-adopt-copy { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; flex: 1; }',
    '.orca-pt-sb-adopt-acts { display: inline-flex; align-items: center; gap: 3px; flex: none; }',
    '.orca-pt-sb-adopt-btn { height: 21px; padding: 0 7px; border-radius: 5px; border: 1px solid color-mix(in srgb, var(--foreground, #f0f0f0) 14%, transparent); background: color-mix(in srgb, var(--foreground, #f0f0f0) 7%, transparent); color: inherit; font: inherit; font-size: 11px; cursor: pointer; }',
    '.orca-pt-sb-adopt-btn[data-primary="1"] { background: var(--primary, #4c8df6); color: var(--primary-foreground, #ffffff); border-color: transparent; }',
    '.orca-pt-sb-adopt-btn:hover { opacity: 0.9; }'
  ].join('\n')

  const SHADOW_CSS = [
    '.pt-tree-overlay { position: fixed; pointer-events: auto; display: flex; flex-direction: column; overflow: hidden; background: var(--pt-surface, #1e1e1c); color: var(--pt-fg, #eceae3); border-top: 1px solid var(--pt-border); z-index: 20; font-family: var(--app-font-family, inherit); font-size: 13px; box-sizing: border-box; }',
    '.pt-tree-bar { display: flex; align-items: center; justify-content: space-between; gap: 5px; padding: 5px 7px; border-bottom: 1px solid var(--pt-border); flex: none; }',
    '.pt-tree-filters { display: inline-flex; align-items: center; gap: 3px; min-width: 0; flex: 1; overflow-x: auto; }',
    '.pt-tree-filter { height: 21px; padding: 0 7px; border-radius: 5px; border: 1px solid transparent; background: transparent; color: var(--pt-muted); font: inherit; font-size: 11px; cursor: pointer; white-space: nowrap; }',
    '.pt-tree-filter:hover { color: var(--pt-fg); background: color-mix(in srgb, var(--pt-fg) 6%, transparent); }',
    '.pt-tree-filter[aria-pressed="true"] { color: var(--pt-fg); background: color-mix(in srgb, var(--pt-fg) 10%, transparent); border-color: var(--pt-border); font-weight: 500; }',
    '.pt-tree-scroll { flex: 1; min-height: 0; overflow-y: auto; padding: 5px 5px 11px; display: flex; flex-direction: column; gap: 1px; }',
    '.pt-tree-empty { padding: 15px 9px; font-size: 11px; color: var(--pt-muted); text-align: center; }',
    '.pt-tree-node { display: flex; align-items: center; gap: 5px; width: 100%; border: 0; border-radius: 7px; corner-shape: squircle; background: transparent; color: var(--pt-fg); text-align: left; font: inherit; cursor: pointer; box-sizing: border-box; padding-right: 7px; transition: background-color 110ms ease; }',
    '.pt-tree-node[data-kind="parent"] { height: 29px; padding-left: 7px; font-size: 13px; font-weight: 500; }',
    '.pt-tree-node[data-kind="child"] { height: 23px; padding-left: calc(9px + var(--pt-depth, 1) * 11px); font-size: 11px; color: var(--pt-fg); }',
    '.pt-tree-node:hover { background: color-mix(in srgb, var(--pt-fg) 8%, transparent); }',
    '.pt-tree-node[data-active="1"] { background: color-mix(in srgb, var(--pt-fg) 11%, transparent); }',
    '.pt-tree-node:focus-visible { outline: 1px solid var(--pt-blue); outline-offset: -1px; }',
    '.pt-tree-dot { width: 7px; height: 7px; border-radius: 999px; flex: none; background: var(--pt-muted); }',
    '.pt-tree-dot[data-tone="accent"] { background: var(--pt-blue); }',
    '.pt-tree-dot[data-tone="ok"] { background: var(--pt-ok); }',
    '.pt-tree-dot[data-tone="warn"] { background: var(--pt-warn); }',
    '.pt-tree-dot[data-tone="danger"] { background: var(--pt-danger); }',
    '.pt-tree-role { flex: none; display: inline-flex; align-items: center; justify-content: center; height: 17px; min-width: 17px; padding: 0 3px; border-radius: 3px; border: 1px solid var(--pt-border); background: var(--pt-subtle); color: var(--pt-muted); font-size: 11px; line-height: 15px; }',
    '.pt-tree-label { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }',
    '.pt-tree-meta { flex: none; font-size: 11px; color: var(--pt-muted); font-variant-numeric: tabular-nums; max-width: 79px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }',
    '.pt-tree-meter { width: 29px; height: 3px; border-radius: 999px; background: var(--pt-subtle); overflow: hidden; flex: none; }',
    '.pt-tree-meter-fill { display: block; height: 100%; width: var(--pt-pct, 0%); background: var(--pt-ok); border-radius: inherit; }',
    '.pt-tree-folded-done { display: flex; align-items: center; gap: 5px; height: 23px; padding: 0 7px 0 calc(9px + var(--pt-depth, 1) * 11px); border: 0; border-radius: 5px; background: transparent; color: var(--pt-muted); font: inherit; font-size: 11px; cursor: pointer; text-align: left; width: 100%; }',
    '.pt-tree-folded-done:hover { color: var(--pt-fg); background: color-mix(in srgb, var(--pt-fg) 6%, transparent); }'
  ].join('\n')

  globalThis.__orcaPtSidebarStyles = { PAGE_CSS, SHADOW_CSS }
})()
