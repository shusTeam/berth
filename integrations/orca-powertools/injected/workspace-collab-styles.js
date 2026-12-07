;(function initWorkspaceCollabStyles() {
  const COLLAB_CSS = `
    .pt-ws-collab-banner {
      display: grid;
      gap: 5px;
      padding: 9px 11px;
      border: 1px solid var(--pt-border);
      border-radius: 7px;
      corner-shape: squircle;
      background: var(--pt-subtle);
    }
    .pt-ws-collab-banner[data-tone="warn"] {
      border-color: color-mix(in srgb, var(--pt-warn) 41%, var(--pt-border));
      background: color-mix(in srgb, var(--pt-warn) 9%, var(--pt-card-bg));
    }
    .pt-ws-collab-banner[data-tone="danger"] {
      border-color: color-mix(in srgb, var(--pt-danger) 41%, var(--pt-border));
      background: color-mix(in srgb, var(--pt-danger) 9%, var(--pt-card-bg));
    }
    .pt-ws-collab-banner[data-tone="ok"] {
      border-color: color-mix(in srgb, var(--pt-ok) 41%, var(--pt-border));
      background: color-mix(in srgb, var(--pt-ok) 9%, var(--pt-card-bg));
    }
    .pt-ws-collab-code {
      margin: 0;
      padding: 9px 11px;
      border: 1px solid var(--pt-border);
      border-radius: 7px;
      background: var(--pt-bg);
      color: var(--pt-fg);
      font-family: var(--pt-data-font);
      font-size: 11px;
      line-height: 15px;
      white-space: pre-wrap;
      overflow-wrap: anywhere;
      max-height: 181px;
      overflow: auto;
    }
    .pt-ws-collab-task-list, .pt-ws-collab-adopt-list, .pt-ws-roles-list {
      display: grid;
      gap: 9px;
    }
    .pt-ws-collab-task, .pt-ws-role-card {
      display: grid;
      gap: 7px;
      padding-top: 11px;
      border-top: 1px solid var(--pt-border);
      min-width: 0;
    }
    .pt-ws-collab-task:first-child, .pt-ws-role-card:first-child {
      padding-top: 0;
      border-top: 0;
    }
    .pt-ws-collab-adopt-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 9px;
      flex-wrap: wrap;
      padding: 7px 9px;
      border: 1px solid var(--pt-border);
      border-radius: 7px;
      background: var(--pt-subtle);
    }
    .pt-ws-card[data-highlight="1"], .pt-card[data-highlight="1"] {
      border-color: var(--pt-accent);
    }
    .pt-ws-collab-role-tag {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      flex: none;
      min-width: 19px;
      height: 19px;
      padding: 0 5px;
      border-radius: 5px;
      border: 1px solid var(--pt-border);
      background: var(--pt-subtle);
      font-size: 11px;
      line-height: 15px;
    }
    .pt-ws-collab-question, .pt-ws-collab-cleanup {
      display: grid;
      gap: 7px;
      padding: 9px 11px;
      border: 1px solid var(--pt-border);
      border-radius: 7px;
      background: var(--pt-subtle);
    }
    .pt-ws-collab-question {
      border-color: color-mix(in srgb, var(--pt-warn) 41%, var(--pt-border));
      background: color-mix(in srgb, var(--pt-warn) 9%, var(--pt-card-bg));
    }
    .pt-ws-collab-check {
      display: inline-flex;
      align-items: center;
      gap: 7px;
      font-size: 13px;
      cursor: pointer;
    }
    .pt-ws-collab-check input { margin: 0; }
    .pt-ws-role-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(161px, 1fr));
      gap: 9px;
      align-items: end;
    }
    .pt-ws-alias-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 7px;
      flex-wrap: wrap;
      padding: 5px 9px;
      border: 1px solid var(--pt-border);
      border-radius: 7px;
      background: var(--pt-subtle);
    }
    .pt-ws-collab-split {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 9px;
      flex-wrap: wrap;
    }
    @container pt-workspace (max-width: 601px) {
      .pt-ws-role-grid { grid-template-columns: 1fr; }
    }
  `

  if (globalThis.__orcaPtStyles && typeof globalThis.__orcaPtStyles.SHADOW_CSS === 'string') {
    globalThis.__orcaPtStyles.SHADOW_CSS = `${globalThis.__orcaPtStyles.SHADOW_CSS}\n${COLLAB_CSS}`
  }
})()
