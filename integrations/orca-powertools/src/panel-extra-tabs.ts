import { buildCollapsibleSection, buildPaceProgressBar, readFoldState, setBarPercent, writeFoldState } from './panel-charts.ts'
import { badgeTone, compactDefined, createMorphIconButton, el, panelIcon, setPanelTip } from './panel-dom.ts'
import { createMorphIcon } from './morph-icons.ts'
import { BUILTIN_ROLES } from './agent-roles.ts'
import { resolveEffectiveReviewSelection, reviewRoleId } from './review-selection.ts'
import type { OverviewSnapshot, QuotaAccountCard, ReviewRunRecord, ReviewScope, WorktreeTreeNode } from './protocol.ts'
import { effortName, UI_COPY } from './ui-copy.ts'
import { reviewTargets } from './review-targets.ts'

export interface ReviewCallbacks {
  onOpenWorkspaceReviews(): void
  onStartReview(input: {
    scope: ReviewScope
    focusNote: string
    agent?: string
    model?: string
    effort?: string
    effortMode?: 'inherit' | 'agent-default' | 'explicit'
    targetWorktreeId?: string
    allowPremium?: boolean
    originSessionId?: string
  }): Promise<unknown> | void
  onOpenLocation(file: string, line: number, reviewId: string): void
  onSendToMain(reviewId: string, findingIds: string[], sessionId?: string): void
  onRereview(reviewId: string, extraNote: string, explicit?: boolean): void
}

const SCOPES = Object.entries(UI_COPY.reviewScope) as Array<[ReviewScope, string]>
const ALL_EFFORTS = Object.keys(UI_COPY.effort)
const MODEL_PAGE = 28

function agentLabel(id: string, fallback?: string): string {
  return (UI_COPY.reviewAgent as Record<string, string>)[id] ?? (fallback || id)
}

export function reviewBadge(run: Pick<ReviewRunRecord, 'status' | 'verdict'>): { label: string; tone: string } {
  if (run.status === 'running') return { label: UI_COPY.reviewStatus.running, tone: 'accent' }
  if (run.status === 'failed' && run.verdict === 'PENDING') return { label: UI_COPY.reviewStatus.failed, tone: 'danger' }
  const v = UI_COPY.reviewVerdict[run.verdict]
  return v ? { label: v.label, tone: v.tone === 'muted' ? 'neutral' : v.tone } : { label: UI_COPY.reviewStatus[run.status] ?? UI_COPY.unknown, tone: badgeTone(run.status) }
}

export function reviewScopeName(run: Pick<ReviewRunRecord, 'scope' | 'scopeLabel' | 'externalDiscovered'>): string {
  const base = UI_COPY.reviewScope[run.scope] ?? run.scopeLabel
  return run.externalDiscovered ? `${base}（外部会话）` : base
}

// 发回主对话的禁用条件与工作台一致：有违规、无问题、未勾选时禁用，并就地写明原因。
export const sendBlockReason = reviewTargets.findingReason

export function createReviewView(cb: ReviewCallbacks) {
  const root = el('div', 'pt-pane pt-reviews')
  let scope: ReviewScope = 'diff'
  let overrideAgent = ''
  let overrideModel = ''
  let targetWorktreeId = ''
  const wtLabels = new Map<string, string>()
  let allowPremium = false
  let wtMenuOpen = false
  let effortMode: 'inherit' | 'agent-default' | 'explicit' = 'inherit'
  let overrideEffort = ''
  let modelMenuOpen = false
  let modelShowAll = false
  let modelControlSig = ''
  let starting = false
  let selectedId = ''
  let selectedTargetSid = ''
  let boundRunId = ''
  let currentRun: ReviewRunRecord | undefined
  const checkedIds = new Set<string>()
  let lastListSig = ''
  let lastDetailSig = ''
  let lastSnapRef: OverviewSnapshot | null = null

  const ctrlSec = el('section', 'pt-sec')
  const top = el('div', 'pt-sec-head')
  const expand = el('button', 'pt-btn pt-btn-sm', '在工作台中打开')
  expand.addEventListener('click', cb.onOpenWorkspaceReviews)
  top.append(el('span', 'pt-sec-title', '跨模型分级只读审查'), expand)
  ctrlSec.appendChild(top)
  const scopeSeg = el('div', 'pt-seg pt-review-scope')
  const scopeBtns = new Map<ReviewScope, HTMLButtonElement>()
  for (const [id, lbl] of SCOPES) {
    const b = el('button', 'pt-seg-btn', lbl)
    b.setAttribute('aria-pressed', id === scope ? 'true' : 'false')
    b.addEventListener('click', () => {
      scope = id; allowPremium = false
      for (const [k, btn] of scopeBtns.entries()) btn.setAttribute('aria-pressed', k === scope ? 'true' : 'false')
      if (lastSnapRef) renderModelControls(lastSnapRef)
    })
    scopeBtns.set(id, b)
    scopeSeg.appendChild(b)
  }

  const modTrigger = el('button', 'pt-disclosure')
  const modelNameEl = el('span', 'pt-item-title', '跟随预设')
  const effortNameEl = el('span', 'pt-meta pt-mono')
  const modelChevron = createMorphIcon('chevron', { sizePx: 13 })
  modTrigger.setAttribute('aria-expanded', 'false')
  modTrigger.setAttribute('aria-controls', 'pt-review-models')
  modTrigger.append(modelNameEl, effortNameEl, modelChevron.el)
  const modDrawer = el('div', 'pt-disclosure-body')
  modDrawer.id = 'pt-review-models'
  modDrawer.hidden = true
  const agentSeg = el('div', 'pt-seg pt-seg-wrap')
  const effSeg = el('div', 'pt-seg pt-seg-wrap')
  const modelSearch = el('input', 'pt-input')
  const modelList = el('div', 'pt-model-picker-list')
  modTrigger.addEventListener('click', () => {
    setModelMenu(!modelMenuOpen)
    if (lastSnapRef) renderModelControls(lastSnapRef)
  })
  modelSearch.addEventListener('input', () => { if (lastSnapRef) fillModelList(lastSnapRef) })

  function setModelMenu(open: boolean): void {
    modelMenuOpen = open
    modDrawer.hidden = !open
    modTrigger.setAttribute('aria-expanded', String(open))
    modelChevron.setState(open)
  }
  function flattenWorktrees(nodes: WorktreeTreeNode[] | undefined, out: WorktreeTreeNode[] = [], seen = new Set<string>()): WorktreeTreeNode[] {
    for (const node of nodes || []) {
      if (!node?.worktreeId || seen.has(node.worktreeId)) continue
      seen.add(node.worktreeId)
      out.push(node)
      flattenWorktrees(node.children, out, seen)
    }
    return out
  }
  function presetFor(snap: OverviewSnapshot, activeScope: ReviewScope) {
    const roleId = reviewRoleId(activeScope)
    return snap.roles?.roles?.[roleId] ?? BUILTIN_ROLES[roleId]
  }
  function catalogFor(snap: OverviewSnapshot, agent: string) {
    const group = (snap.modelCatalog?.agents || []).find((g) => g.agent === agent)
    return group?.models?.length ? group.models : agent === 'codex' ? (snap.modelCatalog?.models || []) : []
  }

  function fillModelList(snap: OverviewSnapshot): void {
    const sel = resolveEffectiveReviewSelection({ preset: presetFor(snap, scope), overrideAgent: overrideAgent || undefined, overrideModel: overrideModel || undefined, effortMode })
    const catalog = catalogFor(snap, sel.agent)
    const needle = modelSearch.value.trim().toLowerCase()
    const defaultLbl = sel.agentChanged ? '跟随代理默认' : `跟随预设 (${sel.preset.model || '代理默认'})`
    const first = el('button', 'pt-pick-item', defaultLbl)
    first.setAttribute('aria-selected', overrideModel === '' ? 'true' : 'false')
    first.addEventListener('click', () => { overrideModel = ''; effortMode = 'inherit'; overrideEffort = ''; setModelMenu(false); renderModelControls(snap) })
    const matches = catalog.filter((m) => !needle || m.slug.toLowerCase().includes(needle) || m.displayName.toLowerCase().includes(needle))
    const visible = modelShowAll || needle ? matches : matches.slice(0, MODEL_PAGE)
    const items: HTMLElement[] = [first]
    for (const m of visible) {
      const b = el('button', 'pt-pick-item')
      b.setAttribute('aria-selected', overrideModel === m.slug ? 'true' : 'false')
      const nameEl = el('span', 'pt-ellipsis', m.displayName)
      b.append(nameEl, el('span', 'pt-meta pt-mono', m.group))
      setPanelTip(b, [m.displayName, m.slug].join('\n'))
      b.addEventListener('click', () => {
        overrideModel = m.slug
        if (effortMode === 'explicit' && m.efforts.length && !m.efforts.includes(overrideEffort)) { effortMode = 'inherit'; overrideEffort = '' }
        setModelMenu(false); renderModelControls(snap)
      })
      items.push(b)
    }
    if (visible.length < matches.length) {
      const more = el('button', 'pt-pick-item pt-pick-more', `显示其余 ${matches.length - visible.length} 个模型`)
      more.addEventListener('click', () => { modelShowAll = true; fillModelList(snap) })
      items.push(more)
    }
    if (!matches.length) items.push(el('div', 'pt-meta pt-pick-empty', needle ? '没有匹配的模型' : '该代理暂无可选模型目录'))
    modelList.replaceChildren(...items)
  }

  function renderModelControls(snap: OverviewSnapshot): void {
    const presetRole = presetFor(snap, scope)
    const baseSel = resolveEffectiveReviewSelection({ preset: presetRole, overrideAgent: overrideAgent || undefined, overrideModel: overrideModel || undefined, effortMode })
    const activeAgent = baseSel.agent
    const catalog = catalogFor(snap, activeAgent)
    const entry = baseSel.model ? catalog.find((m) => m.slug === baseSel.model) : undefined
    // 目录里查不到的模型给出完整档位，与工作台审查页一致。
    const effList = entry?.efforts?.length ? entry.efforts : ALL_EFFORTS
    if (baseSel.effortRequiresModel || (effortMode === 'explicit' && overrideEffort && !effList.includes(overrideEffort))) {
      effortMode = 'inherit'
      overrideEffort = ''
    }
    const sel = resolveEffectiveReviewSelection({
      preset: presetRole,
      overrideAgent: overrideAgent || undefined, overrideModel: overrideModel || undefined,
      overrideEffort: effortMode === 'explicit' ? overrideEffort : undefined,
      effortMode, supportedEfforts: entry?.efforts
    })
    const preset = sel.preset
    const agentName = agentLabel(activeAgent)
    const modelDisplay = overrideModel
      ? `${agentName} / ${sel.model}`
      : sel.agentChanged ? `${agentName} / 代理默认` : `跟随预设 (${agentName} / ${preset.model || '代理默认'})`
    modelNameEl.textContent = modelDisplay
    setPanelTip(modelNameEl, `${agentName} / ${sel.model || '代理默认'}`)
    const effText = sel.effortRequiresModel || effortMode === 'agent-default' || !sel.effort ? '代理默认' : effortName(sel.effort)
    effortNameEl.textContent = effText
    setPanelTip(effortNameEl, `思考档位：${effText}${sel.effort ? `（${sel.effort}）` : ''}`)

    const wtNodes = flattenWorktrees(snap.orchestration?.tree)
    for (const n of wtNodes) wtLabels.set(n.worktreeId, `${n.displayName}${n.branch ? ` (${n.branch})` : ''}`)
    const wtUnavailable = Boolean(snap.orchestration?.error || snap.orchestration?.available === false || !wtNodes.length)
    const wtMissing = Boolean(targetWorktreeId && !wtNodes.some((n) => n.worktreeId === targetWorktreeId))
    const matchedWt = wtNodes.find((n) => n.worktreeId === targetWorktreeId)
    wtLabelEl.textContent = wtMissing
      ? `目标：${wtLabels.get(targetWorktreeId) || targetWorktreeId}（${wtUnavailable ? '列表暂不可用' : '目标已失效'}）`
      : matchedWt ? `目标：${matchedWt.displayName}` : '目标：当前工作区'
    if (wtMenuOpen) {
      const choices: Array<[string, string]> = [['', '当前工作区'], ...wtNodes.map((n): [string, string] => [n.worktreeId, wtLabels.get(n.worktreeId) || n.displayName])]
      if (wtMissing) choices.push([targetWorktreeId, `${wtLabels.get(targetWorktreeId) || targetWorktreeId}（${wtUnavailable ? '列表暂不可用' : '目标已失效'}）`])
      wtList.replaceChildren(...choices.map(([id, text]) => {
        const opt = el('button', 'pt-pick-item', text)
        opt.setAttribute('aria-selected', targetWorktreeId === id ? 'true' : 'false')
        opt.addEventListener('click', () => { targetWorktreeId = id; wtMenuOpen = false; wtDrawer.hidden = true; wtTrigger.setAttribute('aria-expanded', 'false'); wtChevron.setState(false); renderModelControls(snap) })
        return opt
      }))
    }
    const premAgents = snap.roles?.costGuard?.premiumAgents ?? ['claude']
    const freeModes = snap.roles?.costGuard?.premiumFreeModes ?? ['plan-review']
    const needsRoleAck = !freeModes.includes(presetRole.mode) && premAgents.includes(presetRole.agent) && !presetRole.premiumAck
    const needPrem = !needsRoleAck && !freeModes.includes(presetRole.mode) && premAgents.includes(activeAgent) && (activeAgent !== preset.agent || sel.model !== preset.model)
    const blockHint = wtMissing
      ? (wtUnavailable ? '工作树列表暂不可用，已保留目标（稍候恢复或重选）' : '所选目标工作树已失效，请重新选择')
      : needsRoleAck ? `${agentLabel(preset.agent)} 需先在设置确认高额度用途` : ''
    roleAckHint.hidden = !blockHint
    roleAckHint.textContent = blockHint
    premBtn.hidden = !needPrem
    premBtn.setAttribute('aria-checked', allowPremium ? 'true' : 'false')
    premText.textContent = `${agentName} 为高额度代理，确认本次用于改动/专项审查`
    if (!starting) startBtn.disabled = Boolean(blockHint) || (needPrem && !allowPremium)
    const sig = JSON.stringify([scope, targetWorktreeId, wtUnavailable, wtMissing, wtMenuOpen, wtNodes.map((n) => n.worktreeId), catalog.length, entry?.slug, entry?.efforts, preset, activeAgent, overrideAgent, overrideModel, effortMode, overrideEffort, modelMenuOpen, needsRoleAck, needPrem, allowPremium, snap.modelCatalog?.agents?.map((g) => g.agent)])
    if (sig === modelControlSig) return
    modelControlSig = sig

    const agentList: Array<[string, string]> = [['', `预设 (${agentLabel(preset.agent)})`]]
    const seen = new Set<string>([''])
    for (const [id, lbl] of Object.entries(UI_COPY.reviewAgent)) { seen.add(id); agentList.push([id, lbl]) }
    for (const g of snap.modelCatalog?.agents || []) {
      if (g?.agent && !seen.has(g.agent)) { seen.add(g.agent); agentList.push([g.agent, g.label || g.agent]) }
    }
    agentSeg.replaceChildren(...agentList.map(([id, lbl]) => {
      const b = el('button', 'pt-seg-btn', lbl)
      b.setAttribute('aria-pressed', overrideAgent === id ? 'true' : 'false')
      b.addEventListener('click', () => {
        overrideAgent = id; overrideModel = ''; effortMode = 'inherit'; overrideEffort = ''; modelShowAll = false; allowPremium = false
        renderModelControls(snap)
      })
      return b
    }))

    const effBtns: HTMLButtonElement[] = []
    const defaultEffVal = !sel.effortRequiresModel && !sel.agentChanged && (!entry?.efforts?.length || entry.efforts.includes(preset.effort)) ? preset.effort : ''
    const defaultEffLbl = sel.effortRequiresModel ? '代理默认（需先选模型）' : sel.agentChanged ? '跟随代理默认' : `跟随预设 (${defaultEffVal ? effortName(defaultEffVal) : '代理默认'})`
    const makeEff = (mode: 'inherit' | 'agent-default' | 'explicit', val: string, label: string) => {
      const b = el('button', 'pt-seg-btn', label)
      b.setAttribute('aria-pressed', effortMode === mode && (mode !== 'explicit' || overrideEffort === val) ? 'true' : 'false')
      if (sel.effortRequiresModel && mode !== 'inherit') {
        b.disabled = true
        setPanelTip(b, '请先选择具体模型后再指定思考档位')
      } else if (mode === 'explicit') setPanelTip(b, val)
      b.addEventListener('click', () => { effortMode = mode; overrideEffort = val; renderModelControls(snap) })
      effBtns.push(b)
    }
    makeEff('inherit', '', defaultEffLbl)
    makeEff('agent-default', '', '代理默认')
    for (const ef of effList) makeEff('explicit', ef, effortName(ef))
    effSeg.replaceChildren(...effBtns)

    if (!modelMenuOpen) return
    modelSearch.placeholder = `搜索 ${agentName} 可用模型`
    modelSearch.setAttribute('aria-label', `搜索 ${agentName} 可用模型`)
    fillModelList(snap)
    if (modDrawer.firstElementChild !== agentSeg) modDrawer.replaceChildren(agentSeg, modelSearch, modelList, effSeg)
  }

  const wtTrigger = el('button', 'pt-disclosure')
  const wtLabelEl = el('span', 'pt-item-title', '目标：当前工作区')
  const wtChevron = createMorphIcon('chevron', { sizePx: 13 })
  wtTrigger.setAttribute('aria-expanded', 'false')
  wtTrigger.append(wtLabelEl, wtChevron.el)
  const wtDrawer = el('div', 'pt-disclosure-body')
  wtDrawer.hidden = true
  const wtList = el('div', 'pt-model-picker-list')
  wtDrawer.appendChild(wtList)
  wtTrigger.addEventListener('click', () => {
    wtMenuOpen = !wtMenuOpen
    wtDrawer.hidden = !wtMenuOpen
    wtTrigger.setAttribute('aria-expanded', String(wtMenuOpen))
    wtChevron.setState(wtMenuOpen)
    if (lastSnapRef) renderModelControls(lastSnapRef)
  })

  const roleAckHint = el('div', 'pt-meta pt-role-ack-reason')
  roleAckHint.hidden = true
  const premBtn = el('button', 'pt-btn pt-btn-sm pt-prem-check')
  premBtn.setAttribute('role', 'checkbox')
  premBtn.setAttribute('aria-checked', 'false')
  premBtn.hidden = true
  const premText = el('span', '', '高额度确认')
  premBtn.append(panelIcon('check'), premText)
  premBtn.addEventListener('click', () => {
    allowPremium = !allowPremium
    if (lastSnapRef) renderModelControls(lastSnapRef)
  })

  const focusIn = el('input', 'pt-input')
  focusIn.placeholder = '可选关注重点'
  focusIn.setAttribute('aria-label', '审查关注重点')
  const startBtn = el('button', 'pt-btn pt-btn-primary', '发起跨模型审查')
  startBtn.addEventListener('click', () => {
    if (starting) return
    const payload = compactDefined({
      scope,
      focusNote: focusIn.value,
      targetWorktreeId: targetWorktreeId || undefined,
      allowPremium: allowPremium || undefined,
      agent: overrideAgent || undefined,
      model: overrideModel || undefined,
      effortMode,
      effort: effortMode === 'explicit' ? overrideEffort : (effortMode === 'agent-default' ? '' : undefined),
      originSessionId: lastSnapRef?.activeSession?.sessionId || undefined
    }) as Parameters<ReviewCallbacks['onStartReview']>[0]
    starting = true
    startBtn.disabled = true
    startBtn.setAttribute('aria-busy', 'true')
    startBtn.textContent = '正在发起审查…'
    void Promise.resolve(cb.onStartReview(payload)).catch(() => undefined).finally(() => {
      starting = false
      allowPremium = false
      startBtn.disabled = false
      startBtn.removeAttribute('aria-busy')
      startBtn.textContent = '发起跨模型审查'
      if (lastSnapRef) renderModelControls(lastSnapRef)
    })
  })
  ctrlSec.append(scopeSeg, wtTrigger, wtDrawer, modTrigger, modDrawer, focusIn, roleAckHint, premBtn, startBtn)

  // 详情区：可变内容放 detailBody 重建；输入框与按钮常驻，只更新状态，聚焦时不被打断。
  const runsSec = el('section', 'pt-sec')
  const detailSec = el('section', 'pt-sec')
  const detailBody = el('div', 'pt-review-detail')
  const targetBox = el('div', 'pt-review-target')
  const targetSearch = el('input', 'pt-input')
  targetSearch.placeholder = '搜索目标主对话'
  targetSearch.setAttribute('aria-label', '搜索目标主对话')
  const targetList = el('div', 'pt-model-picker-list pt-target-list')
  targetBox.append(el('span', 'pt-meta', '发回目标主对话'), targetSearch, targetList)
  targetSearch.addEventListener('input', () => { if (lastSnapRef && currentRun) fillTargets(currentRun, lastSnapRef) })
  const extraIn = el('input', 'pt-input')
  extraIn.placeholder = '复审补充要求'
  extraIn.setAttribute('aria-label', '复审补充要求')
  const actions = el('div', 'pt-row-inline')
  const sendBtn = el('button', 'pt-btn pt-btn-sm', '发回主对话')
  const reBtn = el('button', 'pt-btn pt-btn-sm', '同线程复审')
  const sendReason = el('span', 'pt-meta pt-send-reason')
  actions.append(sendBtn, reBtn, sendReason)
  sendBtn.addEventListener('click', () => {
    if (!currentRun || sendBtn.disabled || !selectedTargetSid) return
    cb.onSendToMain(currentRun.id, Array.from(checkedIds), selectedTargetSid)
  })
  reBtn.addEventListener('click', () => { if (currentRun) cb.onRereview(currentRun.id, extraIn.value, true) })
  detailSec.append(detailBody, targetBox, extraIn, actions)
  root.append(ctrlSec, runsSec, detailSec)

  function syncSendState(run: ReviewRunRecord): void {
    const count = lastSnapRef ? mainTargets(run, lastSnapRef).length : 0
    const reason = reviewTargets.targetReason(run, count, selectedTargetSid) || sendBlockReason(run, checkedIds.size)
    sendBtn.disabled = Boolean(reason)
    sendReason.textContent = reason
    sendReason.hidden = !reason
  }
  function mainTargets(run: ReviewRunRecord, snap: OverviewSnapshot) {
    return reviewTargets.eligible(run, snap.agents || [])
  }
  function fillTargets(run: ReviewRunRecord, snap: OverviewSnapshot): void {
    const mains = mainTargets(run, snap)
    selectedTargetSid = reviewTargets.select(mains, selectedTargetSid, run.originSessionId, snap.activeSession?.sessionId)
    syncSendState(run)
    targetBox.hidden = mains.length < 2
    if (mains.length < 2) return
    const needle = targetSearch.value.trim().toLowerCase()
    const rows = mains.filter((m) => !needle || m.title.toLowerCase().includes(needle))
    targetList.replaceChildren(...(rows.length ? rows.map((m) => {
      const b = el('button', 'pt-pick-item')
      b.setAttribute('aria-selected', selectedTargetSid === m.sessionId ? 'true' : 'false')
      b.append(el('span', 'pt-ellipsis', m.title), el('span', 'pt-meta pt-mono', m.agent))
      setPanelTip(b, m.title)
      b.addEventListener('click', () => { selectedTargetSid = m.sessionId || ''; fillTargets(run, snap) })
      return b
    }) : [el('div', 'pt-meta pt-pick-empty', '没有匹配的主对话')]))
  }

  function renderRunDetail(run: ReviewRunRecord | undefined, snap: OverviewSnapshot): void {
    currentRun = run
    detailSec.hidden = false
    targetBox.hidden = true
    extraIn.hidden = !run
    actions.hidden = !run
    if (!run) {
      detailBody.replaceChildren(el('div', 'pt-meta', '暂无审查记录'))
      return
    }
    const validIds = new Set(run.findings.map((f) => f.id))
    for (const id of Array.from(checkedIds)) if (!validIds.has(id)) checkedIds.delete(id)
    if (boundRunId !== run.id) { checkedIds.clear(); boundRunId = run.id; selectedTargetSid = '' }

    const head = el('div', 'pt-row-between')
    const badge = reviewBadge(run)
    const vb = el('span', 'pt-badge', badge.label)
    vb.setAttribute('data-tone', badge.tone)
    setPanelTip(vb, `${run.verdict} / ${run.status}`)
    head.append(el('span', 'pt-sec-title', `${reviewScopeName(run)} / 第 ${run.round} 轮`), vb)

    const roStatus = run.readonlyCheckStatus
      ? ({ verified: '只读已核验', violated: '只读违规', not_applicable: '不适用只读检查', unavailable: '只读核验不可用' }[run.readonlyCheckStatus] || '')
      : ''
    const metaLine = [run.agent ? agentLabel(run.agent) : '', run.model, run.effort ? `(${effortName(run.effort)})` : '', run.externalDiscovered ? '外部发现' : '', roStatus].filter(Boolean).join(' / ')
    const out: HTMLElement[] = [head, el('div', 'pt-meta', metaLine), el('div', 'pt-meta pt-wrap', run.errorMessage || run.summary || (run.status === 'running' ? '正在分析上下文…' : '暂无摘要'))]
    if (run.readonlyCheckReason && run.readonlyCheckStatus !== 'verified') out.push(el('div', 'pt-meta', `只读说明：${run.readonlyCheckReason}`))
    if (run.readonlyViolatedFiles && run.readonlyViolatedFiles.length > 0) {
      out.push(el('div', 'pt-callout', `只读合规警报（改动 ${run.readonlyViolatedFiles.length} 个文件）：${run.readonlyViolatedFiles.join(', ')}`))
    }
    if (run.reviewScope) {
      const sc = run.reviewScope
      const parts = Object.entries(UI_COPY.reviewCoverage).flatMap(([key, term]) => {
        const length = sc[key as keyof typeof sc]?.length
        return length ? [`${term.label} ${length}`] : []
      })
      if (parts.length > 0) out.push(el('div', 'pt-meta pt-mono', `覆盖范围：${parts.join(' / ')}`))
    }
    if (run.findings.length > 0) {
      const fList = el('div', 'pt-row-list')
      for (const f of run.findings) {
        const row = el('div', 'pt-item-row pt-finding-row')
        row.dataset.severity = f.severity
        const chk = el('button', 'pt-check-pill')
        chk.appendChild(panelIcon('check'))
        setPanelTip(chk, '选择审查项：' + f.title)
        chk.setAttribute('role', 'checkbox')
        chk.setAttribute('aria-checked', checkedIds.has(f.id) ? 'true' : 'false')
        chk.addEventListener('click', () => {
          const on = !checkedIds.has(f.id)
          if (on) checkedIds.add(f.id)
          else checkedIds.delete(f.id)
          chk.setAttribute('aria-checked', on ? 'true' : 'false')
          syncSendState(run)
        })
        const main = el('div', 'pt-item-main')
        const loc = f.file ? `${f.file}${f.line ? `:${f.line}` : ''}` : ''
        const title = el('span', 'pt-item-title')
        const idTag = !/^f-\d+$/.test(f.id) ? `${f.id} ` : ''
        title.append(el('span', 'pt-finding-severity pt-mono', `${idTag}${f.severity}`), document.createTextNode(' ' + f.title))
        setPanelTip(title, [f.title, f.impact, f.evidence].filter(Boolean).join('\n'))
        main.append(title, el('span', 'pt-item-sub pt-mono', loc || f.evidence || f.impact))
        row.append(chk, main)
        if (f.file) {
          const openB = el('button', 'pt-btn pt-btn-sm pt-btn-ghost', '定位')
          openB.addEventListener('click', () => cb.onOpenLocation(f.file!, f.line || 1, run.id))
          row.appendChild(openB)
        }
        fList.appendChild(row)
      }
      out.push(fList)
    }
    detailBody.replaceChildren(...out)
    fillTargets(run, snap)

    const violated = Boolean(run.readonlyViolatedFiles && run.readonlyViolatedFiles.length > 0)
    const passClosed = run.status === 'completed' && run.verdict === 'PASS' && run.findings.every((f) => f.severity === 'P2' || f.resolved)
    const reachedLimit = run.round >= run.maxRounds
    reBtn.textContent = violated ? '只读违规已作废' : passClosed ? '继续同线程复查' : reachedLimit ? '显式追加复查' : '同线程复审'
    reBtn.disabled = violated || run.status !== 'completed' || (!run.reviewSessionId && !run.dispatchId)
  }

  return {
    el: root,
    dispose() { modelChevron.dispose(); wtChevron.dispose() },
    update(snap: OverviewSnapshot) {
      lastSnapRef = snap
      renderModelControls(snap)
      const runs = snap.reviews || []
      if (!selectedId || !runs.some((r) => r.id === selectedId)) selectedId = runs[0]?.id || ''
      const curRun = runs.find((r) => r.id === selectedId)
      const listSig = JSON.stringify([runs.map((r) => [r.id, r.status, r.verdict, r.round, r.model, r.scope]), selectedId])
      if (listSig !== lastListSig) {
        lastListSig = listSig
        const rNodes: HTMLElement[] = [el('span', 'pt-sec-title', `工作区审查记录 (${runs.length})`)]
        const rList = el('div', 'pt-row-list')
        for (const r of runs.slice(0, 7)) {
          const row = el('div', 'pt-item-row')
          const main = el('div', 'pt-item-main')
          const badge = reviewBadge(r)
          main.append(el('span', 'pt-item-title', `${reviewScopeName(r)}（${badge.label}）`), el('span', 'pt-item-sub', `${r.model} / 第 ${r.round} 轮`))
          const pick = el('button', 'pt-btn pt-btn-sm pt-btn-ghost', r.id === selectedId ? '当前' : '查看')
          pick.addEventListener('click', () => {
            selectedId = r.id; checkedIds.clear(); lastListSig = ''; lastDetailSig = ''; this.update(snap)
          })
          row.append(main, pick)
          rList.appendChild(row)
        }
        if (runs.length > 0) rNodes.push(rList)
        runsSec.replaceChildren(...rNodes)
      }
      const targets = curRun ? mainTargets(curRun, snap).map((a) => [a.sessionId, a.title, a.agent]) : []
      const detailSig = JSON.stringify([curRun, snap.activeSession?.sessionId, targets])
      if (detailSig === lastDetailSig) return
      lastDetailSig = detailSig
      renderRunDetail(curRun, snap)
    }
  }
}

export function createQuotaView(cb: { onRefreshTelemetry(): Promise<unknown> | void; onOpenWorkspaceProviders(): void }) {
  const root = el('div', 'pt-pane pt-quotas')
  let lastSig = ''
  let idleOpen = readFoldState('idle-accounts', false)
  let refreshing = false
  const top = el('section', 'pt-sec')
  const head = el('div', 'pt-sec-head')
  const refresh = createMorphIconButton({
    icon: 'refresh',
    label: '刷新渠道额度与速度',
    onClick: () => {
      if (refreshing) return
      refreshing = true
      refresh.btn.disabled = true
      refresh.btn.setAttribute('aria-busy', 'true')
      refresh.setActive(true)
      void Promise.resolve(cb.onRefreshTelemetry()).catch(() => undefined).finally(() => {
        refreshing = false
        refresh.btn.disabled = false
        refresh.btn.removeAttribute('aria-busy')
        refresh.setActive(false)
      })
    }
  })
  head.append(el('span', 'pt-sec-title', '全渠道周期额度'), refresh.btn)
  const manage = el('button', 'pt-btn pt-btn-sm', '在工作台中管理供应商')
  manage.addEventListener('click', cb.onOpenWorkspaceProviders)
  top.append(head, manage)
  const list = el('section', 'pt-sec pt-quota-list')
  const speeds = el('section', 'pt-sec')
  root.append(top, list, speeds)

  function accountCard(account: QuotaAccountCard): HTMLElement {
    const card = el('article', 'pt-quota-account')
    const heading = el('div', 'pt-sec-head')
    const name = el('strong', 'pt-item-title', account.name)
    setPanelTip(name, account.name)
    heading.appendChild(name)
    if (account.balanceText) heading.appendChild(el('span', 'pt-badge pt-balance-pill pt-mono', account.balanceText))
    card.append(heading, ...account.windows.map(buildPaceProgressBar))
    if (account.error || account.usageSummaryText) {
      const note = el('div', 'pt-meta pt-quota-note', account.error || account.usageSummaryText)
      if (account.error) note.dataset.tone = 'warn'
      card.appendChild(note)
    } else if (!account.windows.length && !account.balanceText) card.appendChild(el('div', 'pt-meta', '按量计量'))
    return card
  }

  return {
    el: root,
    dispose: refresh.dispose,
    update(snap: OverviewSnapshot) {
      const quotas = snap.telemetry?.quotas ?? []
      const models = (snap.telemetry?.byModel ?? []).slice(0, 6)
      const sig = JSON.stringify([quotas, models])
      if (sig === lastSig) return
      lastSig = sig
      // 全部账号都列出：启用中的直接展示，未启用/被接管的收进闲置分组（与工作台额度页同一口径）。
      const idle = quotas.filter((account) => !account.active)
      const cards = quotas.filter((account) => account.active).map(accountCard)
      if (!cards.length) cards.push(el('div', 'pt-meta', '暂无活跃渠道额度'))
      if (idle.length) cards.push(buildCollapsibleSection({
        id: 'idle-accounts', title: '闲置或未启用账号', badge: String(idle.length), open: idleOpen,
        onToggle() { idleOpen = !idleOpen; writeFoldState('idle-accounts', idleOpen) },
        children: idle.map(accountCard)
      }))
      list.replaceChildren(...cards)

      const heading = el('span', 'pt-sec-title', '模型输出速率快照')
      const speedList = el('div', 'pt-speed-list')
      const max = Math.max(0, ...models.map((model) => model.avgTps))
      for (const model of models) {
        const row = el('div', 'pt-speed-row')
        const name = el('span', 'pt-item-title', model.model)
        setPanelTip(name, [model.provider, model.model].filter(Boolean).join(' / '))
        const bar = el('div', 'pt-speed-track')
        const fill = el('span', 'pt-speed-fill')
        setBarPercent(fill, max > 0 ? model.avgTps * 100 / max : 0)
        bar.appendChild(fill)
        row.append(name, bar, el('span', 'pt-mono', model.avgTps.toFixed(1) + ' tok/s'))
        speedList.appendChild(row)
      }
      speeds.replaceChildren(heading, models.length ? speedList : el('div', 'pt-meta', '等待实时速率采样'))
    }
  }
}
