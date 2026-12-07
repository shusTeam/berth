import { buildAgentsFoldContent, type AgentDetailView } from './panel-agents-section.ts'
import { buildCollapsibleSection, buildDotMatrixBar, buildMiniQuotaPill, buildMiniSparkSvg, clampPercent, percentText, readFoldState, writeFoldState } from './panel-charts.ts'
import { badgeTone, createIconButton, el, formatRelTime, panelIcon, setPanelTip } from './panel-dom.ts'
import { createStatusOrb } from './panel-orb.ts'
import type { ActiveSessionOverview, OverviewSnapshot, SessionPhaseInfo, SessionStepItem, WorkspacePageTab } from './protocol.ts'
import { PHASE_META } from './session-signals.ts'
import { UI_COPY } from './ui-copy.ts'

export interface OverviewUiState {
  agentScope: 'workspace' | 'all'
  expandedAgentId: string
  expandedDetail: AgentDetailView | null
  detailLoading: boolean
  offlineToolsOpen: boolean
  manualTranslateOpen: boolean
  agentOpen?: Record<string, boolean>
}

type FocusTarget = { terminalId?: string; terminalHandle?: string; sessionId?: string; dispatchId?: string; workspaceId?: string; title?: string }
type InspectTarget = { id: string; sessionId?: string; dispatchId?: string; terminalHandle?: string; kind?: 'chat' | 'terminal' | 'worker' }

export interface OverviewCallbacks {
  getUiState(): OverviewUiState
  onToggleScope(s: 'workspace' | 'all'): void
  onFocusAgent(opts: FocusTarget, inspectFallback?: InspectTarget): void
  onInspectAgent(agent: InspectTarget): void
  onSwitchTab(tab: 'overview' | 'review' | 'quota'): void
  onManualTranslate(text: string): Promise<{ ok: boolean; translatedText?: string; consentRequired?: boolean; error?: string }>
  onPatchShortcut(): Promise<unknown> | void
  onReconnectCdp(): Promise<unknown> | void
  onDismissEmergency(): void
  onOpenWorkspace?(tab: WorkspacePageTab): void
  onSubagentAction?(input: {
    dispatchId: string
    action: 'open' | 'review' | 'handoff' | 'answer' | 'stop' | 'release'
    text?: string
    questionMessageId?: string
    reviewScope?: 'diff'
    allowPremium?: boolean
  }): Promise<unknown> | void
}

const STEP_STATE = {
  done: ['check', '已完成'],
  in_progress: ['running', '进行中'],
  pending: ['pending', '待处理'],
  failed: ['failed', '失败'],
  skipped: ['skipped', '已跳过']
} as const satisfies Record<SessionStepItem['status'], readonly [Parameters<typeof panelIcon>[0], string]>

function statusDot(state: string, label: string): HTMLElement {
  const dot = el('span', 'pt-dot')
  dot.dataset.tone = badgeTone(state)
  setPanelTip(dot, label)
  return dot
}

function formatDurationClock(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return ''
  const sec = Math.floor(ms / 1000)
  const h = Math.floor(sec / 3600)
  const m = Math.floor((sec % 3600) / 60)
  const s = sec % 60
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`
}

function fallbackPhase(session: ActiveSessionOverview | null | undefined, updatedAt: number): SessionPhaseInfo {
  if (session?.phase) return session.phase
  if (!session) return { phase: 'idle', label: PHASE_META.idle.label, orbMode: 'idle', sinceAt: updatedAt, lastEventAt: updatedAt }
  const phase = session.sessionActive ? 'thinking' : 'complete'
  return {
    phase,
    label: PHASE_META[phase].label,
    orbMode: PHASE_META[phase].orbMode,
    sinceAt: updatedAt,
    lastEventAt: session.lastTurnCompletedAt || updatedAt
  }
}

// 未连接 Orca 页面时的一键恢复：重新连接与修补快捷方式（二次确认，需重启 Orca 生效）。
function createConnectionCard(cb: OverviewCallbacks) {
  const root = el('section', 'pt-sec pt-connect')
  root.dataset.ptOfflineRecovery = '1'
  const head = el('div', 'pt-connect-head')
  const dot = el('span', 'pt-dot')
  dot.dataset.tone = 'warn'
  head.append(dot, el('strong', 'pt-connect-title', UI_COPY.cdpStatus.disconnected))
  const desc = el('div', 'pt-meta', '推理展开、翻译与工作台暂不可用，侧栏仍可查看进度、额度与审查。')
  const actions = el('div', 'pt-row-inline')
  const reconnect = el('button', 'pt-btn pt-btn-sm pt-btn-primary', '重新连接')
  const patch = el('button', 'pt-btn pt-btn-sm', '修补快捷方式')
  const note = el('div', 'pt-meta pt-connect-note')
  note.hidden = true
  let confirmTimer = 0
  const resetConfirm = () => {
    if (confirmTimer) window.clearTimeout(confirmTimer)
    confirmTimer = 0
    patch.textContent = '修补快捷方式'
    patch.removeAttribute('data-confirm')
    note.hidden = true
  }
  const runBusy = (btn: HTMLButtonElement, label: string, run: () => Promise<unknown> | void) => {
    const idle = btn.textContent || ''
    btn.disabled = true
    btn.setAttribute('aria-busy', 'true')
    btn.textContent = label
    void Promise.resolve(run()).catch(() => undefined).finally(() => {
      btn.disabled = false
      btn.removeAttribute('aria-busy')
      btn.textContent = idle
    })
  }
  reconnect.addEventListener('click', () => runBusy(reconnect, '正在连接…', cb.onReconnectCdp))
  patch.addEventListener('click', () => {
    if (patch.getAttribute('data-confirm') !== '1') {
      patch.setAttribute('data-confirm', '1')
      patch.textContent = '再次点击确认修补'
      note.textContent = '将为 Orca 快捷方式加入调试端口参数，完成后需重启 Orca 才能生效。'
      note.hidden = false
      confirmTimer = window.setTimeout(resetConfirm, UI_COPY.feedback.confirmResetMs)
      return
    }
    resetConfirm()
    runBusy(patch, '正在修补…', cb.onPatchShortcut)
  })
  actions.append(reconnect, patch)
  root.append(head, desc, actions, note)
  root.hidden = true
  return {
    el: root,
    update(connected: boolean) {
      root.hidden = connected
      if (connected) resetConfirm()
    },
    dispose: resetConfirm
  }
}

function createEmergencySection(cb: OverviewCallbacks) {
  const root = el('section', 'pt-sec pt-emergency')
  const head = el('div', 'pt-sec-head')
  const dismiss = el('button', 'pt-btn pt-btn-sm pt-btn-ghost', '收起')
  dismiss.addEventListener('click', cb.onDismissEmergency)
  head.append(el('span', 'pt-sec-title', '应急试译'), dismiss)
  const source = el('textarea', 'pt-textarea')
  source.placeholder = '粘贴英文文本'
  source.setAttribute('aria-label', '试译原文')
  const translate = el('button', 'pt-btn pt-btn-sm', '应急试译')
  const output = el('div', 'pt-callout')
  output.hidden = true
  const openSettings = el('button', 'pt-btn pt-btn-sm pt-btn-ghost', '在工作台中打开设置')
  openSettings.hidden = true
  openSettings.addEventListener('click', () => cb.onOpenWorkspace?.('settings'))
  let connected = true
  translate.addEventListener('click', () => {
    const value = source.value.trim()
    if (!value) return
    output.hidden = false
    openSettings.hidden = true
    output.textContent = '正在翻译…'
    translate.disabled = true
    void cb.onManualTranslate(value).then((res) => {
      if (res.consentRequired) {
        output.textContent = connected
          ? '翻译外发授权未开启，请在工作台设置中开启后重试。'
          : `${UI_COPY.cdpStatus.disconnected}，请先用上方「重新连接」恢复连接，再到工作台设置中开启翻译外发授权。`
        openSettings.hidden = !connected || !cb.onOpenWorkspace
        return
      }
      output.textContent = res.ok ? res.translatedText || '无内容' : res.error || '翻译失败'
    }).catch((error) => { output.textContent = String(error) })
      .finally(() => { translate.disabled = false })
  })
  const actions = el('div', 'pt-row-inline')
  actions.append(translate, openSettings)
  root.append(head, source, actions, output)
  root.hidden = true
  return {
    el: root,
    update(isConnected: boolean, ui: OverviewUiState) {
      connected = isConnected
      root.hidden = !ui.manualTranslateOpen && !(ui.offlineToolsOpen && !isConnected)
    },
    focus() { root.hidden = false; source.focus() }
  }
}

function renderHero(snap: OverviewSnapshot, cb: OverviewCallbacks): HTMLElement[] {
  const session = snap.activeSession
  const tel = snap.telemetry
  const title = session?.title || '暂无活跃对话'
  let headline: HTMLElement
  if (session) {
    // 点击大标题经宿主切换到该对话标签页（与子代理标题同一 focus 通道）。
    headline = el('button', 'pt-session-title pt-session-title-btn', title)
    const workspaceId = session.workspaceId || snap.workspace.workspaceId
    headline.addEventListener('click', () => cb.onFocusAgent({ sessionId: session.sessionId, title: session.title, ...(workspaceId ? { workspaceId } : {}) }))
    setPanelTip(headline, `在 Orca 中打开：${session.title}`)
  } else {
    headline = el('h2', 'pt-session-title', title)
  }
  const metadata = el('div', 'pt-session-meta')
  const branch = el('span', 'pt-ellipsis pt-mono', snap.workspace.branch || '分支未知')
  if (snap.workspace.branch) setPanelTip(branch, snap.workspace.branch)
  metadata.appendChild(branch)
  if (session) {
    const phase = fallbackPhase(session, snap.updatedAt)
    const meta = PHASE_META[phase.phase] ?? PHASE_META.idle
    const status = el('span', 'pt-session-status')
    const dot = el('span', 'pt-dot')
    dot.dataset.tone = meta.tone
    setPanelTip(dot, phase.label)
    status.append(dot, el('span', '', phase.label))
    const eventTime = session.sessionActive ? phase.lastEventAt || session.plan?.updatedAt || snap.updatedAt : session.lastTurnCompletedAt
    metadata.append(status, el('span', 'pt-mono', formatRelTime(eventTime)))
  }

  const strip = el('div', 'pt-telemetry pt-mono')
  const stream = el('div', 'pt-telemetry-stream')
  const tps = tel?.latestTps
  stream.append(el('strong', '', tps == null ? '—' : tps.toFixed(1)), el('span', 'pt-meta', 'tok/s'))
  if (tel?.recentTpsSeries.length) stream.appendChild(buildMiniSparkSvg(tel.recentTpsSeries))
  strip.appendChild(stream)
  const cells = [
    ['TTFT', tel?.latestTtftMs == null ? '—' : `${Math.round(tel.latestTtftMs)}ms`],
    ['缓存命中', tel?.latestCacheHitPercent == null ? '—' : percentText(tel.latestCacheHitPercent)]
  ]
  if (tel?.activeContext?.usedPercent != null) cells.push(['上下文', percentText(tel.activeContext.usedPercent)])
  for (const [label, value] of cells) {
    const cell = el('div', 'pt-telemetry-cell')
    cell.append(el('span', 'pt-meta', label), el('strong', '', value))
    strip.appendChild(cell)
  }
  return [headline, metadata, strip]
}

export function createOverviewView(cb: OverviewCallbacks) {
  const root = el('div', 'pt-pane pt-overview')
  const connection = createConnectionCard(cb)
  const emergency = createEmergencySection(cb)
  const hero = el('section', 'pt-sec pt-session')
  const progress = el('div')
  const quota = el('div')
  const agents = el('div')
  root.append(connection.el, emergency.el, hero, progress, quota, agents)
  const openSections = new Map<string, boolean>()
  const signatures = new Map<HTMLElement, string>()

  const orb = createStatusOrb({ size: 39 })
  const phaseRow = el('div', 'pt-phase-bar')
  const phaseCopy = el('div', 'pt-phase-copy')
  const phaseLabelEl = el('div', 'pt-phase-label pt-ellipsis')
  const phaseDetailEl = el('div', 'pt-phase-detail pt-ellipsis')
  const phaseSide = el('div', 'pt-phase-side')
  const requestChip = el('span', 'pt-request-chip')
  const phaseTimerEl = el('div', 'pt-phase-timer pt-mono')
  phaseCopy.append(phaseLabelEl, phaseDetailEl)
  phaseSide.append(requestChip, phaseTimerEl)
  phaseRow.append(orb.el, phaseCopy, phaseSide)

  let latestPhase: SessionPhaseInfo | null = null
  let latestRunning = false
  let lastSessionKey = ''
  let tabActive = true
  let clockTimer = 0

  function refreshClock(): void {
    if (!latestPhase || !latestRunning) {
      phaseTimerEl.textContent = ''
      return
    }
    const now = Date.now()
    if (latestPhase.phase === 'stalled') {
      phaseTimerEl.textContent = `停滞 ${formatDurationClock(now - latestPhase.lastEventAt)}`
    } else if (latestPhase.phase === 'awaiting-first-token' || latestPhase.phase === 'queued') {
      const ref = latestPhase.turnStartedAt || latestPhase.turnRequestedAt || latestPhase.sinceAt
      phaseTimerEl.textContent = formatDurationClock(now - ref)
    } else if (latestPhase.turnStartedAt) {
      phaseTimerEl.textContent = formatDurationClock(now - latestPhase.turnStartedAt)
    } else {
      phaseTimerEl.textContent = formatDurationClock(now - latestPhase.sinceAt)
    }
  }

  function syncClockTimer(): void {
    if (latestRunning && tabActive && typeof window !== 'undefined' && typeof window.setInterval === 'function') {
      if (!clockTimer) clockTimer = window.setInterval(refreshClock, 1000)
    } else if (clockTimer && typeof window !== 'undefined' && typeof window.clearInterval === 'function') {
      window.clearInterval(clockTimer)
      clockTimer = 0
    }
  }

  function updatePart(node: HTMLElement, key: unknown, build: () => HTMLElement[]): void {
    const sig = JSON.stringify(key)
    if (sig === signatures.get(node)) return
    signatures.set(node, sig)
    node.replaceChildren(...build())
  }

  function fold(opts: Omit<Parameters<typeof buildCollapsibleSection>[0], 'open' | 'onToggle'>, fallback = true): HTMLElement {
    let open = openSections.get(opts.id) ?? readFoldState(opts.id, fallback)
    return buildCollapsibleSection({
      ...opts,
      open,
      onToggle() {
        open = !open
        openSections.set(opts.id, open)
        writeFoldState(opts.id, open)
      }
    })
  }

  function renderProgress(snap: OverviewSnapshot): HTMLElement {
    const session = snap.activeSession
    const plan = session?.plan
    const tools = session?.recentTools ?? []
    const phase = fallbackPhase(session, snap.updatedAt)
    const percent = plan?.totalCount ? clampPercent(plan.doneCount / plan.totalCount * 100) : undefined

    latestPhase = phase
    latestRunning = Boolean(session?.sessionActive)
    orb.update(phase, {
      ...(percent !== undefined ? { percent: Math.round(percent) } : {}),
      motionMode: snap.settings.progressOrbMotion,
      hidden: snap.settings.progressOrb === false
    })
    const meta = PHASE_META[phase.phase] ?? PHASE_META.idle
    phaseRow.dataset.tone = meta.tone
    phaseLabelEl.textContent = phase.label
    const detailText = phase.detail || (plan?.paused ? '步骤已暂停' : plan?.fromPriorTurn ? '沿用上一轮未完成计划' : '')
    phaseDetailEl.textContent = detailText
    phaseDetailEl.hidden = !detailText
    const requestText = phase.request ? UI_COPY.requestState[phase.request] : ''
    requestChip.textContent = requestText
    requestChip.hidden = !requestText
    if (phase.request) requestChip.dataset.request = phase.request
    else requestChip.removeAttribute('data-request')
    setPanelTip(phaseCopy, [phase.label, detailText, requestText].filter(Boolean).join('\n'))
    refreshClock()
    syncClockTimer()

    const children: HTMLElement[] = [phaseRow]
    const current = plan?.steps.find((step) => step.status === 'in_progress')
    const failed = plan?.steps.find((step) => step.status === 'failed')
    const complete = Boolean(plan?.totalCount && plan.doneCount >= plan.totalCount)
    if (plan?.totalCount && percent !== undefined) {
      const heading = el('div', 'pt-progress-heading')
      const headLabel = current?.title || failed?.title || (complete ? '步骤已完成' : plan.paused ? '计划已暂停' : '等待下一步')
      const phaseTitle = el('strong', 'pt-ellipsis', headLabel)
      setPanelTip(phaseTitle, headLabel)
      heading.append(phaseTitle)
      if (plan.planSource === 'orchestration-run') heading.append(el('span', 'pt-badge', '编排任务'))
      if (plan.stale && !session?.sessionActive) heading.append(el('span', 'pt-badge', '过期计划'))
      heading.append(el('strong', 'pt-mono', percentText(percent)))
      children.push(heading, buildDotMatrixBar(percent, failed ? 'danger' : complete ? 'ok' : session?.sessionActive ? 'accent' : 'neutral'))
    }

    if (plan?.steps.length) {
      const list = el('ul', 'pt-step-list')
      for (const step of plan.steps) {
        const [icon, label] = STEP_STATE[step.status]
        const row = el('li', 'pt-step')
        row.dataset.tone = badgeTone(step.status)
        setPanelTip(row, `${step.title}\n${label}`)
        row.append(panelIcon(icon), el('span', 'pt-ellipsis', step.title))
        list.appendChild(row)
      }
      if (plan.stale && !session?.sessionActive) {
        children.push(fold({ id: 'stale-plan', title: `过期计划 (${plan.doneCount}/${plan.totalCount})`, children: [list] }, false))
      } else {
        children.push(list)
      }
    }

    if (tools.length) {
      const trail = el('ul', 'pt-trail')
      for (const tool of tools) {
        const row = el('li', 'pt-trail-node')
        const label = tool.state === 'completed' ? '完成' : tool.state === 'failed' ? '失败' : '进行中'
        setPanelTip(row, [tool.name, tool.summary, label].filter(Boolean).join('\n'))
        row.append(statusDot(tool.state, label), el('span', 'pt-ellipsis', tool.summary || tool.name), el('span', 'pt-meta', label))
        trail.appendChild(row)
      }
      const running = session?.layers?.runningToolCount ?? 0
      children.push(fold({ id: 'tools', title: running > 0 ? `工具调用 (${tools.length}，进行中 ${running})` : `工具调用 (${tools.length})`, children: [trail] }, false))
    }

    return fold({
      id: 'progress',
      title: '任务进度',
      badge: plan?.totalCount ? `${plan.doneCount}/${plan.totalCount}` : phase.label,
      badgeTone: meta.tone,
      children
    })
  }

  function renderQuota(snap: OverviewSnapshot): HTMLElement {
    const quotas = (snap.telemetry?.quotas ?? []).filter((account) => account.active)
    const windows = quotas.flatMap((account) => account.windows)
    const lowest = windows.reduce<(typeof windows)[number] | undefined>((min, win) =>
      !min || win.remainingPercent < min.remainingPercent ? win : min, undefined)
    const children = quotas.map((account) => {
      const row = el('button', 'pt-ov-quota-row')
      const channel = el('span', 'pt-item-title', account.name)
      setPanelTip(channel, account.name)
      const readouts = el('span', 'pt-ov-quota-pills')
      if (account.windows.length) readouts.append(...account.windows.map(buildMiniQuotaPill))
      else {
        const balance = account.balanceText || account.usageSummaryText || account.error || '按量计量'
        const pill = el('span', 'pt-badge pt-balance-pill pt-mono', balance)
        setPanelTip(pill, balance)
        readouts.appendChild(pill)
      }
      row.append(channel, readouts)
      row.addEventListener('click', () => cb.onSwitchTab('quota'))
      return row
    })
    const actionEl = createIconButton('focus', '查看额度', () => cb.onSwitchTab('quota'))
    return fold({
      id: 'quota',
      title: '当前额度',
      badge: lowest ? percentText(lowest.remainingPercent) : quotas.length ? String(quotas.length) : '暂无',
      badgeTone: lowest?.tone,
      actionEl,
      children: children.length ? children : [el('div', 'pt-meta', '暂无活跃渠道额度')]
    })
  }

  function renderAgents(snap: OverviewSnapshot): HTMLElement {
    const built = buildAgentsFoldContent(snap, cb, fold)
    return fold({
      id: 'agents',
      title: '子代理与并发',
      badge: built.badge,
      badgeTone: built.badgeTone,
      children: built.children
    })
  }

  return {
    el: root,
    update(snap: OverviewSnapshot) {
      const ui = cb.getUiState()
      const session = snap.activeSession
      const tel = snap.telemetry
      // 换对话或本轮对话结束时清掉手动展开记录，子代理条目回到默认收起规则。
      const sessionKey = `${session?.sessionId || ''}:${session?.sessionActive ? 1 : 0}`
      if (sessionKey !== lastSessionKey) {
        lastSessionKey = sessionKey
        if (ui.agentOpen) for (const key of Object.keys(ui.agentOpen)) delete ui.agentOpen[key]
      }
      connection.update(snap.cdp.connected)
      emergency.update(snap.cdp.connected, ui)
      updatePart(hero, [
        session?.sessionId, session?.title, session?.sessionActive, session?.phase?.phase, session?.lastTurnCompletedAt, snap.workspace.branch,
        snap.workspace.workspaceId, Math.floor(snap.updatedAt / 60000), tel?.latestTps, tel?.recentTpsSeries, tel?.latestTtftMs,
        tel?.latestCacheHitPercent, tel?.activeContext?.usedPercent
      ], () => renderHero(snap, cb))
      updatePart(progress, [
        session?.plan, session?.recentTools, session?.sessionActive, session?.phase, session?.layers?.runningToolCount,
        snap.settings.progressOrb, snap.settings.progressOrbMotion
      ], () => [renderProgress(snap)])
      updatePart(quota, tel?.quotas ?? [], () => [renderQuota(snap)])
      updatePart(agents, [
        session?.sessionId, session?.sessionActive, session?.subagents, snap.agents, snap.allAgents,
        snap.orchestration?.tasks, snap.roles?.costGuard, snap.roles?.roles?.['diff-review']?.agent,
        ui.agentScope, ui.expandedAgentId, ui.detailLoading, ui.expandedDetail, Math.floor(snap.updatedAt / 60000)
      ], () => [renderAgents(snap)])
    },
    setActive(active: boolean) {
      const next = Boolean(active)
      if (tabActive === next) return
      tabActive = next
      syncClockTimer()
      orb.setPaused(!tabActive)
      if (tabActive) refreshClock()
    },
    focusManualTranslate: emergency.focus,
    dispose() {
      latestRunning = false
      tabActive = false
      syncClockTimer()
      connection.dispose()
      orb.dispose()
    }
  }
}
