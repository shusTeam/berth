import { compactDefined, createIconButton, createMorphIconButton, el, getOrcaClient, installPanelScrollbars, installPanelTooltip } from './panel-dom.ts'
import { createQuotaView, createReviewView } from './panel-extra-tabs.ts'
import { createOverviewView, type OverviewUiState } from './panel-overview-tab.ts'
import type { AgentLiveDetail, CdpStatus, OverviewSnapshot, ReviewRunRecord, WorkspacePageTab } from './protocol.ts'
import { UI_COPY } from './ui-copy.ts'

type TabId = 'overview' | 'review' | 'quota'

const WORKSPACE_TABS: Record<TabId, WorkspacePageTab> = { overview: 'overview', review: 'collab', quota: 'quotas' }

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value))
}

const finite = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x)
const string = (x: unknown): x is string => typeof x === 'string'
const flag = (x: unknown): x is boolean => typeof x === 'boolean'
const oneOf = (x: unknown, ...values: string[]) => string(x) && values.includes(x)
const optional = (x: unknown, check: (field: unknown) => boolean) => x === undefined || check(x)
const every = (x: unknown, check: (item: unknown) => boolean) => Array.isArray(x) && x.every(check)

function isValidReviewRecord(raw: unknown): raw is ReviewRunRecord {
  return isPlainRecord(raw) && string(raw.id) && raw.id.length > 0
    && oneOf(raw.status, 'running', 'completed', 'failed') && oneOf(raw.verdict, 'PENDING', 'PASS', 'NEEDS_CHANGES', 'ERROR')
    && string(raw.scopeLabel) && string(raw.model) && string(raw.effort) && string(raw.summary)
    && optional(raw.agent, string) && optional(raw.launchState, (s) => oneOf(s, 'starting', 'started'))
    && optional(raw.readonlyCheckStatus, (s) => oneOf(s, 'verified', 'violated', 'not_applicable', 'unavailable'))
    && optional(raw.readonlyCheckReason, string) && optional(raw.externalDiscovered, flag)
    && finite(raw.round) && finite(raw.maxRounds) && optional(raw.originSessionId, string) && optional(raw.reviewSessionId, string)
    && every(raw.findings, (finding) => isPlainRecord(finding) && string(finding.id) && finding.id.length > 0
      && oneOf(finding.severity, 'P0', 'P1', 'P2') && string(finding.title) && string(finding.evidence)
      && string(finding.impact) && optional(finding.file, string) && optional(finding.line, finite) && optional(finding.resolved, flag))
}

function isValidPhase(raw: unknown): boolean {
  return isPlainRecord(raw) && string(raw.phase) && string(raw.label)
    && oneOf(raw.orbMode, 'idle', 'connecting', 'thinking', 'searching', 'tool', 'streaming', 'waiting', 'complete', 'error', 'stalled')
    && finite(raw.sinceAt) && finite(raw.lastEventAt)
    && optional(raw.detail, string) && optional(raw.turnStartedAt, finite) && optional(raw.turnRequestedAt, finite)
    && optional(raw.request, (r) => oneOf(r, 'pending', 'streaming'))
}

function isValidLayers(raw: unknown): boolean {
  return isPlainRecord(raw) && finite(raw.runningToolCount) && finite(raw.activeSubagentCount) && finite(raw.activeParallelCount)
    && optional(raw.waitingCount, finite)
}

function isValidSession(raw: unknown): boolean {
  if (!isPlainRecord(raw) || !string(raw.sessionId) || !string(raw.title) || !string(raw.provider) || !flag(raw.sessionActive)
    || !optional(raw.lastTurnCompletedAt, finite) || !optional(raw.providerConversationId, string)
    || !optional(raw.phase, isValidPhase) || !optional(raw.layers, isValidLayers)) return false
  const plan = raw.plan
  return (plan === null || (isPlainRecord(plan) && finite(plan.doneCount) && finite(plan.totalCount) && finite(plan.updatedAt)
    && every(plan.steps, (step) => isPlainRecord(step) && string(step.title)
      && oneOf(step.status, 'done', 'in_progress', 'pending', 'failed', 'skipped'))))
    && every(raw.recentTools, (tool) => isPlainRecord(tool) && string(tool.name) && string(tool.summary)
      && oneOf(tool.state, 'running', 'completed', 'failed'))
    && every(raw.subagents, (agent) => isPlainRecord(agent) && string(agent.role) && finite(agent.updatedAt)
      && optional(agent.modelOrType, string) && optional(agent.latestAction, string) && optional(agent.childSessionId, string)
      && optional(agent.finalReport, string)
      && oneOf(agent.source, 'orca-worker', 'claude-task', 'codex-agent', 'agy-subagent', 'external-api')
      && oneOf(agent.state, 'working', 'waiting', 'done', 'failed'))
}

function isValidQuotaWindow(raw: unknown): boolean {
  if (!isPlainRecord(raw) || !string(raw.label) || !finite(raw.remainingPercent) || !oneOf(raw.tone, 'ok', 'warn', 'danger')
    || !optional(raw.resetText, string) || !optional(raw.windowKind, (kind) => oneOf(kind, '5h', 'weekly', 'monthly', 'other'))) return false
  const pace = raw.pace
  return pace === undefined || (isPlainRecord(pace) && finite(pace.dayIndex) && finite(pace.totalCycleDays)
    && finite(pace.expectedRemainingPercent) && finite(pace.deltaPercent) && finite(pace.dailyBudgetPercent)
    && oneOf(pace.status, 'untouched', 'early', 'surplus', 'steady', 'fast')
    && optional(pace.projectedDaysLeft, finite) && optional(pace.willLastUntilReset, flag))
}

function isValidTelemetry(raw: unknown): boolean {
  return isPlainRecord(raw) && finite(raw.updatedAt) && optional(raw.latestTps, finite) && optional(raw.latestTtftMs, finite)
    && optional(raw.latestCacheHitPercent, finite) && every(raw.recentTpsSeries, finite)
    && every(raw.byModel, (model) => isPlainRecord(model) && string(model.model) && string(model.provider) && finite(model.avgTps))
    && every(raw.quotas, (quota) => isPlainRecord(quota) && string(quota.name) && flag(quota.active)
      && oneOf(quota.source, 'custom-api', 'orca-official', 'direct-harness', 'magpie') && optional(quota.balanceText, string)
      && optional(quota.usageSummaryText, string) && optional(quota.error, string) && every(quota.windows, isValidQuotaWindow))
    && optional(raw.activeContext, (context) => isPlainRecord(context) && optional(context.sessionId, string) && optional(context.usedPercent, finite))
}

function isValidAgent(raw: unknown): boolean {
  return isPlainRecord(raw) && string(raw.id) && string(raw.title) && string(raw.roleLabel) && string(raw.agent)
    && finite(raw.startedAt) && finite(raw.updatedAt) && string(raw.latestStepText)
    && oneOf(raw.state, 'working', 'blocked', 'waiting', 'done', 'unknown')
    && optional(raw.model, string) && optional(raw.sessionId, string) && optional(raw.terminalId, string)
    && optional(raw.terminalHandle, string) && optional(raw.dispatchId, string) && optional(raw.canSendMain, flag)
    && optional(raw.kind, (kind) => oneOf(kind, 'chat', 'terminal', 'worker'))
}

function isValidAgentDetail(raw: unknown): raw is AgentLiveDetail & { ok?: boolean; error?: string } {
  if (!isPlainRecord(raw) || !optional(raw.ok, flag) || !optional(raw.error, string)) return false
  if (raw.ok === false && raw.segments === undefined) return true
  return every(raw.segments, (segment) => isPlainRecord(segment)
    && (segment.kind === 'tools' ? Array.isArray(segment.tools)
      : segment.kind === 'terminal' ? every(segment.lines, string)
      : oneOf(segment.kind, 'user', 'assistant', 'thinking') && string(segment.text)))
}

export function isValidOverviewSnapshot(raw: unknown): raw is OverviewSnapshot {
  return isPlainRecord(raw) && finite(raw.updatedAt) && optional(raw.seq, finite)
    && optional(raw.pendingManualTranslate, flag)
    && isPlainRecord(raw.workspace) && string(raw.workspace.displayName) && optional(raw.workspace.branch, string)
    && isPlainRecord(raw.cdp) && flag(raw.cdp.connected) && isPlainRecord(raw.settings)
    && optional(raw.settings.translateMode, (mode) => oneOf(mode, 'replace', 'bilingual'))
    && every(raw.agents, isValidAgent) && optional(raw.allAgents, (agents) => every(agents, isValidAgent))
    && every(raw.reviews, isValidReviewRecord) && optional(raw.telemetry, isValidTelemetry)
    && (raw.activeSession === null || optional(raw.activeSession, isValidSession))
    && optional(raw.modelCatalog, (catalog) => isPlainRecord(catalog) && string(catalog.codexDefaultModel)
      && every(catalog.models, (model) => isPlainRecord(model) && string(model.slug) && string(model.displayName)
        && string(model.group) && every(model.efforts, string))
      && optional(catalog.agents, (groups) => every(groups, (group) => isPlainRecord(group) && string(group.agent) && string(group.label))))
}

export type ThemeScheme = 'light' | 'dark'
export interface ThemeRootLike {
  classList: { contains(token: string): boolean; add(token: string): void; remove(token: string): void }
  getAttribute?(name: string): string | null
}

/** 仅在明确为 light / dark 时切换主题类，未识别取值保持现状。 */
export function applyThemeScheme(
  scheme?: string,
  root: ThemeRootLike | null | undefined = typeof document !== 'undefined' ? document.documentElement : undefined
): void {
  if (!root || (scheme !== 'light' && scheme !== 'dark')) return
  if (scheme === 'light') { root.classList.remove('dark'); root.classList.add('light') }
  else { root.classList.remove('light'); root.classList.add('dark') }
}

/** 启动时按宿主的类、data-theme 与系统浅色偏好探测初始主题，其余回落为深色。 */
export function resolveInitialThemeScheme(
  root: ThemeRootLike | null | undefined,
  matchMedia?: (query: string) => { matches?: boolean } | null
): ThemeScheme {
  if (root?.classList.contains('light') || root?.getAttribute?.('data-theme') === 'light') return 'light'
  if (root?.classList.contains('dark') || root?.getAttribute?.('data-theme') === 'dark') return 'dark'
  try {
    if (matchMedia?.('(prefers-color-scheme: light)')?.matches) return 'light'
  } catch {}
  return 'dark'
}

export function bootstrapHtmlPanel(): void {
  const host = document.querySelector('.pt-app') as HTMLElement | null
  if (!host) return
  const orca = getOrcaClient()

  let activeTab: TabId = 'overview'
  let latestSnap: OverviewSnapshot | null = null
  let lastAppliedSeq = 0
  let detailRequestId = 0
  let cancelRender: (() => void) | undefined
  let unloaded = false
  let toastTimer = 0
  let refreshing = false
  const disposers: Array<() => void> = []
  const addSub = (disposer: unknown) => {
    if (typeof disposer === 'function') disposers.push(disposer as () => void)
  }
  const uiState: OverviewUiState = {
    agentScope: 'workspace',
    expandedAgentId: '', expandedDetail: null, detailLoading: false,
    offlineToolsOpen: false, manualTranslateOpen: false, agentOpen: {}
  }

  const head = el('header', 'pt-head')
  const headTop = el('div', 'pt-head-top')
  const titleGrp = el('div', 'pt-title-group')
  const wsTitle = el('span', 'pt-ws-title', 'Powertools')
  const statusPill = el('span', 'pt-status-pill')
  const statusDot = el('span', 'pt-dot')
  const statusTxt = el('span', '', UI_COPY.cdpStatus.connecting)
  statusPill.append(statusDot, statusTxt)
  titleGrp.append(wsTitle, statusPill)

  const acts = el('div', 'pt-head-actions')
  const refBtn = createMorphIconButton({
    icon: 'refresh',
    label: '刷新状态',
    onClick: () => {
      if (!orca || refreshing) return
      refreshing = true
      refBtn.btn.disabled = true
      refBtn.btn.setAttribute('aria-busy', 'true')
      refBtn.setActive(true)
      void orca.plugin.request<OverviewSnapshot>('overview.refresh')
        .then((snap) => { queueSnap(snap); notify('success', '状态已刷新') })
        .catch((e) => notify('error', String(e)))
        .finally(() => {
          refreshing = false
          refBtn.btn.disabled = false
          refBtn.btn.removeAttribute('aria-busy')
          refBtn.setActive(false)
        })
    }
  })
  const expand = createIconButton('expand', '在工作台中打开', () => openWorkspace(WORKSPACE_TABS[activeTab]))
  const settings = createIconButton('settings', '在工作台中打开设置', () => openWorkspace('settings'))
  acts.append(refBtn.btn, expand, settings)
  headTop.append(titleGrp, acts)

  const tabBar = el('div', 'pt-tabs')
  tabBar.setAttribute('role', 'tablist')
  const tabBtns = new Map<TabId, HTMLButtonElement>()
  for (const [id, lbl] of [['overview', '概览'], ['quota', '额度'], ['review', '审查']] as const) {
    const b = el('button', 'pt-tab', lbl)
    b.setAttribute('role', 'tab')
    b.setAttribute('aria-selected', id === activeTab ? 'true' : 'false')
    b.addEventListener('click', () => switchTab(id))
    tabBtns.set(id, b)
    tabBar.appendChild(b)
  }
  head.append(headTop, tabBar)

  // 浮动提示：不占布局；成功自动消失，警告与错误常驻并带关闭按钮。
  const toastEl = el('div', 'pt-toast')
  toastEl.setAttribute('role', 'status')
  toastEl.hidden = true
  const toastText = el('span', 'pt-toast-text')
  const toastClose = el('button', 'pt-toast-close', '关闭')
  toastClose.addEventListener('click', () => hideToast())
  toastEl.append(toastText, toastClose)
  const body = el('main', 'pt-body')

  function hideToast(): void {
    if (toastTimer) window.clearTimeout(toastTimer)
    toastTimer = 0
    toastEl.hidden = true
  }

  function notify(tone: string, msg: string): void {
    if (unloaded) return
    const sticky = tone === 'error' || tone === 'warning'
    toastEl.setAttribute('data-tone', tone)
    toastEl.setAttribute('role', sticky ? 'alert' : 'status')
    toastText.textContent = msg
    toastClose.hidden = !sticky
    toastEl.hidden = false
    if (toastTimer) window.clearTimeout(toastTimer)
    toastTimer = sticky ? 0 : window.setTimeout(() => { toastTimer = 0; toastEl.hidden = true }, UI_COPY.feedback.successMs)
  }

  function openWorkspace(tab: WorkspacePageTab): void {
    if (!orca) return
    void orca.plugin.request('workspacePage.open', { tab }).then((result) => {
      if (isPlainRecord(result) && result.opened === true) return
      switchTab('overview')
      notify('warning', `${UI_COPY.cdpStatus.disconnected}，工作台暂时无法打开，请在概览中重新连接`)
    }).catch((error) => notify('error', String(error)))
  }

  async function reconnectCdp(): Promise<void> {
    if (!orca) return
    try {
      const status = await orca.plugin.request<CdpStatus>('cdp.reconnect')
      if (isPlainRecord(status) && status.connected === true) notify('success', UI_COPY.cdpStatus.connected)
      else notify('warning', (isPlainRecord(status) && typeof status.lastError === 'string' && status.lastError) || '仍未发现可连接的 Orca 调试端口，可修补快捷方式后重启 Orca')
      queueSnap(await orca.plugin.request<OverviewSnapshot>('overview.getState'))
    } catch (error) {
      notify('error', String(error))
    }
  }

  async function patchShortcut(): Promise<void> {
    if (!orca) return
    try {
      const r = await orca.plugin.request<{ ok?: boolean; message?: string; error?: string }>('cdp.patchShortcut', { apply: true })
      notify(r?.ok ? 'success' : 'warning', r?.ok ? `${r.message || '快捷方式已修补'}，重启 Orca 后生效` : r?.message || r?.error || '快捷方式修补未成功')
    } catch (error) {
      notify('error', String(error))
    }
  }

  function mergeReviewIntoSnap(rawRun: unknown): void {
    if (!isValidReviewRecord(rawRun) || !latestSnap) return
    const next = latestSnap.reviews.filter((r) => r.id !== rawRun.id)
    next.unshift(rawRun)
    latestSnap = { ...latestSnap, reviews: next }
    scheduleRender()
  }

  function inspectAgent(agent: { id: string; sessionId?: string; dispatchId?: string; terminalHandle?: string; kind?: 'chat' | 'terminal' | 'worker' }, forceOpen = false): void {
    const requestId = ++detailRequestId
    const closing = !forceOpen && uiState.expandedAgentId === agent.id
    uiState.expandedAgentId = closing ? '' : agent.id
    uiState.expandedDetail = null
    uiState.detailLoading = !closing && Boolean(orca)
    scheduleRender()
    if (closing || !orca) return
    void orca.plugin.request('agent.readDetail', compactDefined(agent)).then((detail) => {
      if (requestId !== detailRequestId) return
      if (isValidAgentDetail(detail)) {
        uiState.expandedDetail = {
          segments: Array.isArray(detail.segments) ? detail.segments : [],
          ...(detail.ok === false ? { ok: false, error: detail.error || '读取实时流失败' } : {})
        }
        if (detail.ok === false) notify('warning', detail.error || '读取实时流失败')
      } else {
        uiState.expandedDetail = { segments: [], ok: false, error: '实时流返回格式无效' }
        notify('error', '实时流返回格式无效')
      }
    }).catch((error) => {
      if (requestId === detailRequestId) {
        uiState.expandedDetail = { segments: [], ok: false, error: String(error) }
      }
      notify('error', String(error))
    }).finally(() => {
      if (requestId !== detailRequestId) return
      uiState.detailLoading = false
      scheduleRender()
    })
  }

  const overviewView = createOverviewView({
    getUiState: () => uiState,
    onToggleScope: (s) => { uiState.agentScope = s; scheduleRender() },
    onFocusAgent: (opts, inspectFallback) => {
      if (!orca) return
      void orca.plugin.request<{ ok?: boolean; focused?: boolean; closedTab?: boolean; workspaceOpened?: boolean; error?: string }>('agent.focus', compactDefined(opts)).then((res) => {
        if (res?.ok && res.focused) return
        notify('warning', res?.error || '未找到已打开的对话标签页或终端')
        if (res?.closedTab && inspectFallback) inspectAgent(inspectFallback, true)
      }).catch((error) => notify('error', String(error)))
    },
    onInspectAgent: (agent) => inspectAgent(agent, false),
    onSwitchTab: switchTab,
    onManualTranslate: (text) => orca?.plugin.request('translate.text', compactDefined({ text, mode: latestSnap?.settings.translateMode || 'replace', ephemeral: true })) ?? Promise.resolve({ ok: false, error: '主机未连接' }),
    onPatchShortcut: patchShortcut,
    onReconnectCdp: reconnectCdp,
    onOpenWorkspace: openWorkspace,
    onSubagentAction: async (input) => {
      if (!orca) return
      try {
        const res = await orca.plugin.request<{ ok?: boolean; message?: string; error?: string; reviewRun?: ReviewRunRecord }>('subagent.action', compactDefined(input))
        if (res?.ok) {
          notify('success', res.message || '操作已完成')
          if (res.reviewRun) mergeReviewIntoSnap(res.reviewRun)
          void orca.plugin.request<OverviewSnapshot>('overview.getState').then(queueSnap).catch(() => undefined)
        } else {
          notify('error', res?.error || '操作失败')
        }
      } catch (error) {
        notify('error', String(error))
      }
    },
    onDismissEmergency: () => { uiState.manualTranslateOpen = false; uiState.offlineToolsOpen = false; scheduleRender() }
  })

  const reviewView = createReviewView({
    onOpenWorkspaceReviews: () => openWorkspace('collab'),
    onStartReview: async (input) => {
      if (!orca) return
      try {
        const r = await orca.plugin.request<{ ok: boolean; run?: ReviewRunRecord; error?: string }>('review.start', compactDefined(input))
        if (!r?.ok) notify('error', r?.error || '发起审查失败')
        else notify('success', '已发起跨模型审查')
        if (r?.run) mergeReviewIntoSnap(r.run)
      } catch (e) {
        notify('error', String(e))
      }
    },
    onOpenLocation: (file, line, reviewId) => {
      if (!orca) return
      void orca.plugin.request<{ ok?: boolean; error?: string }>('review.openLocation', compactDefined({ file, line, reviewId }))
        .then((r) => { if (r && r.ok === false) notify('warning', r.error || '无法在 Orca 中定位该文件') })
        .catch((error) => notify('error', String(error)))
    },
    onSendToMain: (reviewId, findingIds, sessionId) => {
      if (!orca || !findingIds.length) return
      void orca.plugin.request<{ ok: boolean; message?: string; error?: string }>('review.sendToMain', compactDefined({ reviewId, findingIds, sessionId })).then((r) => {
        notify(r?.ok ? 'success' : 'error', r?.ok ? (r.message || '已将选中审查项与证据发回主对话') : r?.error || '发送失败')
      }).catch((error) => notify('error', String(error)))
    },
    onRereview: (reviewId, extraNote, explicit) => {
      if (!orca) return
      void orca.plugin.request<{ ok: boolean; run?: ReviewRunRecord; error?: string }>('review.rereview', compactDefined({ reviewId, extraNote, explicit: explicit ?? true })).then((r) => {
        if (!r?.ok) notify('error', r?.error || '同线程复审失败')
        if (r?.run) mergeReviewIntoSnap(r.run)
      }).catch((e) => notify('error', String(e)))
    }
  })

  const quotaView = createQuotaView({
    onRefreshTelemetry: async () => {
      if (!orca) return
      try {
        const r = await orca.plugin.request<{ ok?: boolean; error?: string }>('telemetry.refresh')
        if (r && r.ok === false) notify('warning', r.error || '额度刷新失败')
        else notify('success', '额度与速率已刷新')
      } catch (error) {
        notify('error', String(error))
      }
    },
    onOpenWorkspaceProviders: () => openWorkspace('providers')
  })

  const views: Record<TabId, { el: HTMLElement; update(s: OverviewSnapshot): void }> = {
    overview: overviewView, review: reviewView, quota: quotaView
  }
  for (const [id, v] of Object.entries(views) as Array<[TabId, typeof overviewView]>) {
    v.el.hidden = id !== activeTab
    body.appendChild(v.el)
  }
  host.append(head, toastEl, body)
  const stopTooltip = installPanelTooltip(host)
  const stopScrollbars = installPanelScrollbars(host)

  let lastOverviewVisible: boolean | null = null
  function syncOverviewVisibility(): void {
    const rectWidth = typeof host?.getBoundingClientRect === 'function' ? host.getBoundingClientRect().width : 1
    const visible = activeTab === 'overview' && !document.hidden && rectWidth > 0
    overviewView.setActive(visible)
    if (orca && visible !== lastOverviewVisible) {
      lastOverviewVisible = visible
      void orca.plugin.request('overview.visibility', { source: 'panel', visible }).catch(() => undefined)
    }
  }

  function switchTab(next: TabId): void {
    activeTab = next
    for (const [id, btn] of tabBtns.entries()) btn.setAttribute('aria-selected', id === activeTab ? 'true' : 'false')
    for (const [id, v] of Object.entries(views) as Array<[TabId, typeof overviewView]>) v.el.hidden = id !== activeTab
    syncOverviewVisibility()
    scheduleRender()
  }

  function renderNow(): void {
    if (!latestSnap) return
    wsTitle.textContent = latestSnap.workspace.displayName || '工作区'
    statusTxt.textContent = latestSnap.cdp.connected ? UI_COPY.cdpStatus.connected : UI_COPY.cdpStatus.disconnected
    statusDot.setAttribute('data-tone', latestSnap.cdp.connected ? 'ok' : 'warn')
    views[activeTab].update(latestSnap)
  }

  function scheduleRender(): void {
    if (cancelRender || unloaded) return
    const flush = () => {
      if (!cancelRender) return
      cancelRender()
      renderNow()
    }
    // A visible Electron webview can report itself hidden and throttle animation frames.
    const frame = window.requestAnimationFrame(flush)
    const timer = window.setTimeout(flush, 16)
    cancelRender = () => {
      window.cancelAnimationFrame(frame)
      window.clearTimeout(timer)
      cancelRender = undefined
    }
  }

  function queueSnap(rawSnap: unknown): void {
    if (!isValidOverviewSnapshot(rawSnap)) return
    const snap = rawSnap
    if (typeof snap.seq === 'number' && snap.seq < lastAppliedSeq) return
    if (typeof snap.seq === 'number') lastAppliedSeq = snap.seq
    if (snap.cdp.connected && !snap.pendingManualTranslate) {
      uiState.offlineToolsOpen = false
    }
    if (snap.pendingManualTranslate) {
      uiState.manualTranslateOpen = true
      switchTab('overview')
      overviewView.focusManualTranslate()
      void orca?.plugin.request('overview.consumeManualTranslateFlag').catch(() => undefined)
    }
    latestSnap = snap
    scheduleRender()
  }

  if (orca) {
    if (typeof document.addEventListener === 'function') {
      document.addEventListener('visibilitychange', syncOverviewVisibility)
      disposers.push(() => document.removeEventListener('visibilitychange', syncOverviewVisibility))
    }
    if (typeof ResizeObserver === 'function') {
      const ro = new ResizeObserver(syncOverviewVisibility)
      ro.observe(host)
      disposers.push(() => ro.disconnect())
    }
    disposers.push(() => {
      overviewView.setActive(false)
      lastOverviewVisible = false
      void orca.plugin.request('overview.visibility', { source: 'panel', visible: false }).catch(() => undefined)
    })
    syncOverviewVisibility()
    applyThemeScheme(resolveInitialThemeScheme(document.documentElement, typeof window !== 'undefined' ? window.matchMedia?.bind(window) : undefined))
    addSub(orca.on?.('theme', (t) => {
      if (!isPlainRecord(t)) return
      const candidate = [t.colorScheme, t.theme, t.scheme].find((v): v is string => typeof v === 'string')
      applyThemeScheme(candidate)
    }))
    void orca.plugin.request<unknown>('overview.getState').then(queueSnap).catch((e) => notify('error', String(e)))
    addSub(orca.plugin.on('state.updated', (s) => queueSnap(s)))
    addSub(orca.plugin.on('review.updated', (r) => mergeReviewIntoSnap(r)))
    addSub(orca.plugin.on('toast', (t) => {
      if (isPlainRecord(t) && typeof t.tone === 'string' && typeof t.message === 'string') notify(t.tone, t.message)
    }))
    addSub(orca.plugin.on('openManualTranslate', () => {
      uiState.manualTranslateOpen = true
      switchTab('overview')
      overviewView.focusManualTranslate()
      void orca.plugin.request('overview.consumeManualTranslateFlag').catch(() => undefined)
    }))
  }

  window.addEventListener('unload', () => {
    unloaded = true
    hideToast()
    for (const dispose of disposers.splice(0)) {
      try { dispose() } catch {}
    }
    cancelRender?.()
    refBtn.dispose()
    overviewView.dispose()
    reviewView.dispose()
    quotaView.dispose()
    stopScrollbars()
    stopTooltip()
  })
}

if (typeof document !== 'undefined') bootstrapHtmlPanel()
