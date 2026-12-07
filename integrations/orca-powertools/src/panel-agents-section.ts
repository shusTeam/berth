import { badgeTone, compactDefined, createIconButton, el, formatRelTime, setPanelTip } from './panel-dom.ts'
import type { AgentFeedSegment, AgentLiveRow, OverviewSnapshot, SessionSubagentItem, SubagentTaskRow } from './protocol.ts'
import { filterAndStratifyAgents } from './agent-stratify.ts'
import { UI_COPY } from './ui-copy.ts'

/** 展开行里的实时流视图：只保留片段与失败原因。 */
export type AgentDetailView = { segments: AgentFeedSegment[]; ok?: false; error?: string }

const REVIEW_TAG_RE = /^\s*\[\[ORCA_REVIEW_READONLY[^\]]*\]\]\s*/

/** 会话标题的展示名：跨模型审查子会话的标题以只读标记开头，展示时换成人话。 */
export function displayAgentTitle(raw: string): string {
  const title = String(raw || '')
  if (!REVIEW_TAG_RE.test(title)) return title
  const rest = title.replace(REVIEW_TAG_RE, '').trim()
  return rest ? `跨模型审查：${rest}` : '跨模型审查'
}

type InspectTarget = { id: string; sessionId?: string; dispatchId?: string; terminalHandle?: string; kind?: 'chat' | 'terminal' | 'worker' }
type FocusTarget = { terminalId?: string; terminalHandle?: string; sessionId?: string; dispatchId?: string; workspaceId?: string; title?: string }

export interface AgentSectionCallbacks {
  getUiState(): {
    agentScope: 'workspace' | 'all'
    expandedAgentId: string
    expandedDetail: AgentDetailView | null
    detailLoading: boolean
    // 每个条目的手动展开/收起覆盖；键含存活态，状态变化后回到默认规则。
    agentOpen?: Record<string, boolean>
  }
  onToggleScope(s: 'workspace' | 'all'): void
  onFocusAgent(opts: FocusTarget, inspectFallback?: InspectTarget): void
  onInspectAgent(agent: InspectTarget): void
  onSubagentAction?(input: {
    dispatchId: string
    action: 'open' | 'review' | 'handoff' | 'answer' | 'stop' | 'release'
    text?: string
    questionMessageId?: string
    reviewScope?: 'diff'
    allowPremium?: boolean
  }): Promise<unknown> | void
}

// 超过该时长没有新动态的活跃条目默认收起为单行。
export const AGENT_STALE_MS = 10 * 60_000

type EntryState = AgentLiveRow['state'] | SessionSubagentItem['state']

function sourceLabel(source: SessionSubagentItem['source']): string {
  return UI_COPY.agentSource[source] ?? UI_COPY.unknown
}

function stateLabel(state: EntryState): string {
  return (UI_COPY.agentState as Record<string, string>)[state] ?? UI_COPY.unknown
}

function statusDot(state: string, label: string): HTMLElement {
  const dot = el('span', 'pt-dot')
  dot.dataset.tone = badgeTone(state)
  setPanelTip(dot, label)
  return dot
}

function isLiveState(state: EntryState): boolean {
  return state === 'working' || state === 'waiting' || state === 'blocked'
}

export function buildAgentsFoldContent(
  snap: OverviewSnapshot,
  cb: AgentSectionCallbacks,
  buildSubFold: (opts: { id: string; title: string; badge?: string; children: HTMLElement[] }, fallback: boolean) => HTMLElement
): { children: HTMLElement[]; badge: string; badgeTone: 'accent' | 'neutral' } {
  const ui = cb.getUiState()
  const session = snap.activeSession
  const all = snap.allAgents ?? snap.agents
  const scoped = ui.agentScope === 'all' ? all : snap.agents
  const stratified = filterAndStratifyAgents(session, scoped, all)
  const now = Date.now()
  const tasks = snap.orchestration?.tasks || []
  const byDispatch = new Map<string, SubagentTaskRow>()
  const bySession = new Map<string, SubagentTaskRow>()
  for (const t of tasks) {
    if (t.dispatchId) byDispatch.set(t.dispatchId, t)
    if (t.sessionId) bySession.set(t.sessionId, t)
  }
  const diffRole = snap.roles?.roles?.['diff-review']
  const diffIsPremium = Boolean(diffRole && (snap.roles?.costGuard?.premiumAgents ?? ['claude']).includes(diffRole.agent) && !diffRole.premiumAck)

  const scope = el('div', 'pt-seg pt-agent-scope')
  for (const [id, label] of [['workspace', '当前工作区'], ['all', '全部工作区']] as const) {
    const btn = el('button', 'pt-seg-btn', label)
    btn.setAttribute('aria-pressed', String(ui.agentScope === id))
    btn.addEventListener('click', () => cb.onToggleScope(id))
    scope.appendChild(btn)
  }

  function renderAgentEntry(opts: {
    key: string
    title: string
    state: EntryState
    tag: string
    tagTip: string
    summary?: string
    report?: string
    at: number
    worker?: AgentLiveRow
    task?: SubagentTaskRow
  }): HTMLElement {
    const entry = el('div', 'pt-agent-entry')
    const row = el('div', 'pt-agent-row')
    const worker = opts.worker
    const task = opts.task
    const displayTitle = displayAgentTitle(opts.title)
    const live = isLiveState(opts.state)
    entry.dataset.live = live ? 'true' : 'false'
    const focusOpts: FocusTarget | null = worker && (worker.terminalId || worker.terminalHandle || worker.sessionId || worker.dispatchId || worker.workspaceId)
      ? compactDefined({
          terminalId: worker.terminalId,
          terminalHandle: worker.terminalHandle,
          sessionId: worker.sessionId,
          dispatchId: worker.dispatchId,
          workspaceId: worker.workspaceId,
          title: opts.title
        })
      : null
    const inspectOpts: InspectTarget | null = worker
      ? { id: worker.id, ...compactDefined({ sessionId: worker.sessionId, dispatchId: worker.dispatchId, terminalHandle: worker.terminalHandle, kind: worker.kind }) }
      : null

    const name = focusOpts
      ? el('button', 'pt-item-title pt-agent-title-btn', displayTitle)
      : el('span', 'pt-item-title', displayTitle)
    if (focusOpts) {
      name.addEventListener('click', () => cb.onFocusAgent(focusOpts, inspectOpts || undefined))
      setPanelTip(name, `在 Orca 中打开：${displayTitle}`)
    } else {
      setPanelTip(name, displayTitle)
    }
    const shortBranch = task?.branch?.replace(/^refs\/heads\//, '')
    const tagText = shortBranch ? `${opts.tag} / ${shortBranch}` : opts.tag
    const tag = el('span', 'pt-agent-tag pt-ellipsis', tagText)
    const filesNote = task?.filesModified?.length ? `改动 ${task.filesModified.length} 个文件` : ''
    setPanelTip(tag, [opts.tagTip, task?.worktreeLabel, filesNote].filter(Boolean).join(' / '))
    row.append(
      statusDot(opts.state, stateLabel(opts.state)),
      ...(task?.roleShort ? [el('span', 'pt-badge', task.roleShort)] : []),
      name,
      tag,
      el('span', 'pt-agent-time pt-mono', formatRelTime(opts.at))
    )

    // 活跃且近期有动态的条目默认展开动态行；停滞、已结束的默认收起；结束后只展示最终报告。
    const stale = live && opts.at > 0 && now - opts.at > AGENT_STALE_MS
    const openKey = `${opts.key}:${live ? 'live' : 'ended'}`
    const bodyText = live ? (opts.summary || '') : (opts.report || '')
    const defaultOpen = live && !stale && Boolean(bodyText)
    let open = ui.agentOpen?.[openKey] ?? defaultOpen
    const sub = el('div', live ? 'pt-agent-sub' : 'pt-agent-sub pt-agent-report', bodyText || (live ? '暂无最新动态' : '暂无最终报告'))
    sub.hidden = !open

    const actions = el('span', 'pt-agent-actions')
    if (focusOpts) actions.appendChild(createIconButton('focus', `在 Orca 中打开 ${displayTitle}`, () => cb.onFocusAgent(focusOpts, inspectOpts || undefined)))
    const expandedStream = Boolean(worker && ui.expandedAgentId === worker.id)
    if (live && worker && inspectOpts) {
      const inspect = createIconButton('inspect', expandedStream ? '收起实时流' : '查看实时流', () => cb.onInspectAgent(inspectOpts))
      inspect.setAttribute('aria-expanded', String(expandedStream))
      actions.appendChild(inspect)
    } else {
      const toggle = createIconButton('inspect', live ? '展开最新动态' : '查看最终报告', () => {
        open = !open
        sub.hidden = !open
        toggle.setAttribute('aria-expanded', String(open))
        if (ui.agentOpen) ui.agentOpen[openKey] = open
      })
      toggle.setAttribute('aria-expanded', String(open))
      actions.appendChild(toggle)
    }
    row.appendChild(actions)
    entry.append(row)
    if (task && (task.suspectedSubcontract || task.unauthorizedNested)) {
      const flags = el('div', 'pt-agent-flags')
      if (task.suspectedSubcontract) { const b = el('span', 'pt-badge', '疑似转包'); b.dataset.tone = 'danger'; flags.appendChild(b) }
      if (task.unauthorizedNested) { const b = el('span', 'pt-badge', '越权孙代理'); b.dataset.tone = 'danger'; flags.appendChild(b) }
      entry.appendChild(flags)
    }
    entry.append(sub)

    if (task && cb.onSubagentAction) {
      if (task.hasOpenQuestion && task.openQuestion) {
        const qBox = el('div', 'pt-agent-question')
        qBox.append(el('span', 'pt-meta', `待答：${task.openQuestion.subject || task.openQuestion.body}`))
        const qRow = el('div', 'pt-agent-q-row')
        const qInput = el('input', 'pt-input')
        qInput.placeholder = '输入回复…'
        qInput.setAttribute('aria-label', '回复子代理提问')
        const qBtn = el('button', 'pt-btn pt-btn-sm pt-btn-primary', '回复')
        qBtn.addEventListener('click', () => {
          const text = qInput.value.trim()
          if (!text) { qInput.focus(); return }
          qBtn.disabled = true
          void Promise.resolve(cb.onSubagentAction?.({
            dispatchId: task.dispatchId, action: 'answer', text, questionMessageId: task.openQuestion!.messageId
          })).catch(() => undefined).finally(() => { qBtn.disabled = false })
        })
        qRow.append(qInput, qBtn)
        qBox.appendChild(qRow)
        entry.appendChild(qBox)
      }
      const qBar = el('div', 'pt-agent-quick')
      const runAct = (btn: HTMLButtonElement, payload: Parameters<NonNullable<AgentSectionCallbacks['onSubagentAction']>>[0]) => {
        btn.disabled = true
        void Promise.resolve(cb.onSubagentAction?.(payload)).catch(() => undefined).finally(() => { btn.disabled = false })
      }
      if (task.worktreeId) {
        const openB = el('button', 'pt-btn pt-btn-sm pt-btn-ghost', '打开')
        openB.addEventListener('click', () => runAct(openB, { dispatchId: task.dispatchId, action: 'open' }))
        qBar.appendChild(openB)
      }
      if (task.worktreeId && task.roleMode === 'implement') {
        const revB = el('button', 'pt-btn pt-btn-sm pt-btn-ghost', '审查')
        let revConfirm = false
        revB.addEventListener('click', () => {
          if (diffIsPremium && !revConfirm) { revConfirm = true; revB.textContent = '确认高额度审查'; return }
          runAct(revB, { dispatchId: task.dispatchId, action: 'review', reviewScope: 'diff', ...(diffIsPremium ? { allowPremium: true } : {}) })
        })
        qBar.appendChild(revB)
      }
      if (task.state === 'done' && task.finalReport) {
        const handB = el('button', 'pt-btn pt-btn-sm pt-btn-ghost', '发回主对话')
        handB.addEventListener('click', () => runAct(handB, { dispatchId: task.dispatchId, action: 'handoff' }))
        qBar.appendChild(handB)
      }
      if (live) {
        const stopB = el('button', 'pt-btn pt-btn-sm pt-btn-ghost', '停止')
        let stopConfirm = false
        stopB.addEventListener('click', () => {
          if (!stopConfirm) { stopConfirm = true; stopB.textContent = '确认停止'; return }
          runAct(stopB, { dispatchId: task.dispatchId, action: 'stop' })
        })
        qBar.appendChild(stopB)
      }
      if (qBar.children.length > 0) entry.appendChild(qBar)
    }

    if (expandedStream) {
      const detailErr = Boolean(ui.expandedDetail && ui.expandedDetail.ok === false)
      const detail = ui.expandedDetail?.segments.slice(-3).map((segment) => {
        if (segment.kind === 'tools') return `工具 ${segment.tools.length} 项`
        if (segment.kind === 'terminal') return segment.lines.slice(-10).join('\n')
        return segment.text.slice(-500)
      }).join('\n\n')
      const boxText = ui.detailLoading ? '读取实时流…' : detailErr ? (ui.expandedDetail?.error || '读取实时流失败') : (detail || '暂无输出')
      const boxEl = el('div', 'pt-detail-box', boxText)
      if (detailErr && !ui.detailLoading) boxEl.setAttribute('data-tone', 'danger')
      entry.appendChild(boxEl)
    }
    return entry
  }

  const subEntry = (i: (typeof stratified.l2Items)[number]) => {
    const s = i.subagent!
    const source = sourceLabel(s.source)
    const task = (i.worker?.dispatchId ? byDispatch.get(i.worker.dispatchId) : undefined) ||
      byDispatch.get(s.canonicalId || s.id) || (s.childSessionId ? bySession.get(s.childSessionId) : undefined)
    return {
      at: s.updatedAt,
      live: s.state === 'working' || s.state === 'waiting',
      el: renderAgentEntry({
        key: s.canonicalId || s.id,
        title: s.role,
        state: s.state,
        tag: s.modelOrType || source,
        tagTip: [source, s.modelOrType].filter(Boolean).join(' / '),
        summary: s.latestAction,
        report: s.finalReport || (s.state === 'failed' ? s.latestAction : undefined),
        at: s.updatedAt,
        worker: i.worker,
        task
      })
    }
  }
  const workerEntry = ({ worker }: { worker: AgentLiveRow }) => {
    const task = (worker.dispatchId ? byDispatch.get(worker.dispatchId) : undefined) ||
      (worker.sessionId ? bySession.get(worker.sessionId) : undefined)
    return {
      at: worker.updatedAt || worker.startedAt,
      live: isLiveState(worker.state),
      el: renderAgentEntry({
        key: worker.id,
        title: worker.title,
        state: worker.state,
        tag: worker.model || worker.roleLabel || worker.agent,
        tagTip: [worker.roleLabel, worker.agent, worker.model, worker.workspaceLabel].filter(Boolean).join(' / '),
        summary: worker.latestStepText,
        report: worker.latestStepText,
        at: worker.updatedAt || worker.startedAt,
        worker,
        task
      })
    }
  }

  const l2 = stratified.l2Items.map(subEntry)
  const l3 = stratified.l3Items.map(workerEntry)
  const liveL2 = l2.filter((x) => x.live)
  const liveL3 = l3.filter((x) => x.live)
  const endedRows = [...l2.filter((x) => !x.live), ...l3.filter((x) => !x.live)].sort((a, b) => b.at - a.at).map((x) => x.el)

  const children: HTMLElement[] = [scope]
  if (liveL2.length) children.push(el('div', 'pt-agent-subhead', `当前会话子代理 (${liveL2.length})`), ...liveL2.map((x) => x.el))
  if (liveL3.length) children.push(el('div', 'pt-agent-subhead', `并行会话 (${liveL3.length})`), ...liveL3.map((x) => x.el))
  if (endedRows.length) children.push(buildSubFold({ id: 'ended', title: '已结束记录', badge: String(endedRows.length), children: endedRows }, false))
  if (!liveL2.length && !liveL3.length && !endedRows.length) children.push(el('div', 'pt-meta', '暂无子代理或并行会话'))

  const { activeSubagentCount, activeParallelCount, waitingCount = 0 } = stratified.layers
  const parts = [`子代理 ${activeSubagentCount}`, `并发 ${activeParallelCount}`]
  if (waitingCount > 0) parts.push(`等待 ${waitingCount}`)
  const anyLive = liveL2.length + liveL3.length > 0
  return { children, badge: anyLive ? parts.join(' / ') : '0', badgeTone: activeSubagentCount + activeParallelCount > 0 ? 'accent' : 'neutral' }
}
