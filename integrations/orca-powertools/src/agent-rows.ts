import path from 'node:path'
import { toStrictJson } from './json-safe.ts'
import { filterAgentsForWorkspace } from './active-turn-probe.ts'
import { loadOrchestrationFacts, normalizeOrchestrationState, type OrchestrationDispatchFact, type OrchestrationFacts } from './orchestration-facts.ts'
import { collectDescendantScope, loadWorktreePs, type AgentScope } from './worktree-lineage.ts'
import type { AgentLiveRow } from './protocol.ts'
import { asObjectList, isPlainRecord, sanitizeUiCopy } from './review-parser.ts'
import { PHASE_THRESHOLDS } from './session-signals.ts'

export interface HostAgentLike {
  terminalId: string | null
  title: string | null
  agent: string | null
  state: 'working' | 'blocked' | 'waiting' | 'done'
  stateStartedAt: number
  sessionId?: string | null
  task?: { title: string } | null
}

export interface SessionWorkerHint {
  dispatchId: string
  allDispatchIds?: string[]
  model?: string
  taskId?: string
  runId?: string
  parentSessionId?: string
  liveness?: string
  terminalHandle?: string
}

export function splitAgentAndModel(raw: string): { agent: string; model?: string } {
  const clean = String(raw || '').trim()
  if (!clean) return { agent: 'unknown' }
  const parts = clean.split('/').map((s) => s.trim()).filter(Boolean)
  if (parts.length <= 1) return { agent: clean }
  return { agent: parts[0], model: parts.slice(1).join('/') }
}

export function formatWorkspaceLabel(repo: unknown, workspace: unknown, rawWsId?: string): string {
  const r = typeof repo === 'string' ? sanitizeUiCopy(repo).trim() : ''
  const w = typeof workspace === 'string' ? sanitizeUiCopy(workspace).trim() : ''
  if (r && w) return `${r} / ${w}`
  if (w) return w
  if (r) return r
  const ws = String(rawWsId || '').trim()
  const fsPart = ws.includes('::') ? ws.slice(ws.indexOf('::') + 2) : ws
  const base = path.basename(fsPart.replace(/[/\\]+$/, ''))
  return sanitizeUiCopy(base || '')
}

export function summarizeAgentStepChinese(rawRole: string, rawText: string, state: string): string {
  const clean = sanitizeUiCopy(rawText).replace(/\s+/g, ' ').trim()
  if (state === 'blocked' || state === 'waiting') {
    return clean ? `等待确认：${clean.slice(0, 72)}` : '等待主人决策或确认'
  }
  if (!clean) {
    if (state === 'working') return rawRole === 'reasoning' ? '正在深入推理分析中' : '正在执行当前任务步骤'
    if (state === 'done') return '已完成本轮执行'
    return '待命'
  }
  if (rawRole === 'reasoning') return `推理思考：${clean.slice(0, 72)}`
  if (rawRole === 'tool' || rawRole === 'tool-call') return `调用工具：${clean.slice(0, 72)}`
  return clean.slice(0, 84)
}

export function mapWorkerStatusToUiState(w: Record<string, unknown>): AgentLiveRow['state'] {
  const proj = (w.projection ?? {}) as Record<string, unknown>
  return normalizeOrchestrationState({
    state: w.state,
    workerState: w.workerState,
    stage: w.stage,
    outcome: w.outcome ?? proj.outcome,
    liveness: w.liveness,
    terminalState: w.terminalState,
    hasOpenQuestion: Boolean(w.hasOpenQuestion)
  })
}

function roleFields(fact?: OrchestrationDispatchFact) {
  return fact ? { roleId: fact.roleId, roleMode: fact.roleMode, effort: fact.effort, worktreeMode: fact.worktreeMode, coordinatorWorktreeId: fact.coordinatorWorktreeId } : {}
}

export function buildMergedAgentRows(options: {
  cliAgents: Array<Record<string, unknown>>
  cliWorkers: Array<Record<string, unknown>>
  hostAgents: HostAgentLike[]
  workspaceTerminals?: Array<{ id: string; title?: string }>
  activeReviewSids: ReadonlySet<string>
  filterWorkspaceId?: string
  filterWorkspacePath?: string
  sessionWorkerHints?: ReadonlyMap<string, SessionWorkerHint>
  orchestrationFacts?: OrchestrationFacts
  scope?: AgentScope
  now?: number
}): AgentLiveRow[] {
  const rows: AgentLiveRow[] = []
  const now = options.now ?? Date.now()
  const facts = options.orchestrationFacts
  const seenIds = new Set<string>()
  const mergedDispatchIds = new Set<string>()
  const hostTerminals = options.workspaceTerminals ?? []
  const workspaceLabels = new Map<string, string>()

  for (const item of options.cliAgents) {
    const wid = typeof item.worktreeId === 'string' ? item.worktreeId : ''
    if (wid) {
      const lbl = formatWorkspaceLabel(item.repo, item.workspace, wid)
      if (lbl) workspaceLabels.set(wid, lbl)
    }
  }

  for (const item of options.cliAgents) {
    const sid = typeof item.orcaSessionId === 'string' ? item.orcaSessionId : ''
    const worktreeId = typeof item.worktreeId === 'string' ? item.worktreeId : undefined
    if (sid) seenIds.add(sid)
    const rowKind: AgentLiveRow['kind'] =
      String(item.kind || 'chat').toLowerCase() === 'terminal' ? 'terminal' : 'chat'
    const title = sanitizeUiCopy(String(item.title || item.agent || '对话代理'))
    const hint = sid ? options.sessionWorkerHints?.get(sid) : undefined
    const fact = sid ? facts?.bySessionId.get(sid) : undefined
    if (hint) {
      mergedDispatchIds.add(hint.dispatchId)
      for (const did of hint.allDispatchIds ?? []) mergedDispatchIds.add(did)
    }
    if (fact) mergedDispatchIds.add(fact.dispatchId)
    const isReviewOwned = options.activeReviewSids.has(sid)
    const isWorker = Boolean(hint || fact) || isReviewOwned
    const rawState = String(item.state || 'unknown').toLowerCase()
    const mappedState: AgentLiveRow['state'] =
      rawState === 'working' || rawState === 'blocked' || rawState === 'waiting' || rawState === 'done'
        ? (rawState as AgentLiveRow['state'])
        : 'unknown'
    const hostMatch = options.hostAgents.find((h) => h.sessionId === sid)
    const termHandle =
      (typeof item.terminal === 'string' && item.terminal.trim()) ||
      (typeof item.handle === 'string' && item.handle.trim()) ||
      hint?.terminalHandle ||
      fact?.terminalHandle ||
      hostMatch?.terminalId ||
      undefined
    const agentInfo = splitAgentAndModel(String(item.agent || 'unknown'))
    const model =
      fact?.model || hint?.model ||
      (typeof item.model === 'string' && item.model.trim() ? item.model.trim() : undefined) ||
      agentInfo.model
    const wsLabel = worktreeId ? workspaceLabels.get(worktreeId) || formatWorkspaceLabel(item.repo, item.workspace, worktreeId) : ''
    const resolvedDisp = hint?.dispatchId || fact?.dispatchId
    const resolvedTask = hint?.taskId || fact?.taskId
    const resolvedRun = hint?.runId || fact?.runId
    const resolvedParent = hint?.parentSessionId || fact?.parentSessionId
    const updatedAt = Number(item.updatedAt || fact?.updatedAt || now)
    const startedAt = fact?.startedAt || Number(item.startedAt || updatedAt)
    const sendChannel = rowKind === 'chat' && sid ? 'chat' : termHandle ? 'terminal' : resolvedDisp ? 'worker' : 'none'
    rows.push(
      toStrictJson({
        id: sid || termHandle || `cli-ag-${rows.length + 1}`,
        ...(sid ? { sessionId: sid } : {}),
        ...(hostMatch?.terminalId ? { terminalId: hostMatch.terminalId } : {}),
        ...(termHandle ? { terminalHandle: termHandle } : {}),
        ...(worktreeId ? { workspaceId: worktreeId } : {}),
        ...(wsLabel ? { workspaceLabel: wsLabel } : {}),
        kind: rowKind,
        title: fact?.title && title === (item.agent || '对话代理') ? fact.title : title,
        agent: fact?.agent || agentInfo.agent,
        ...(model ? { model } : {}),
        ...roleFields(fact),
        roleLabel: fact?.roleLabel ?? (rowKind === 'terminal' ? '终端代理' : '主对话代理'),
        state: mappedState,
        latestStepText: summarizeAgentStepChinese(
          '',
          typeof item.lastAssistantMessage === 'string' ? item.lastAssistantMessage : '',
          mappedState
        ),
        startedAt,
        updatedAt,
        isWorker,
        canSendMain: !isWorker && (rowKind === 'chat' ? Boolean(sid) : Boolean(termHandle)),
        canSend: sendChannel !== 'none',
        sendChannel,
        canSteer: sendChannel !== 'none',
        ...(resolvedDisp ? { dispatchId: resolvedDisp } : {}),
        ...(resolvedTask ? { taskId: resolvedTask } : {}),
        ...(resolvedRun ? { runId: resolvedRun } : {}),
        ...(resolvedParent ? { parentSessionId: resolvedParent } : {}),
        ...(hint?.liveness ? { liveness: hint.liveness } : {})
      })
    )
  }

  for (const w of options.cliWorkers) {
    const dispatchId = String(w.dispatchId || '')
    const fact = dispatchId ? facts?.byDispatchId.get(dispatchId) : undefined
    if (dispatchId && mergedDispatchIds.has(dispatchId)) continue
    if (fact?.sessionId && seenIds.has(fact.sessionId)) continue
    const workspace = typeof w.workspace === 'string' ? w.workspace : fact?.worktreeId
    const mappedState = normalizeOrchestrationState({
      ...w,
      stage: w.stage ?? fact?.workerStage,
      status: fact?.rawStatus,
      hasOpenQuestion: fact?.hasOpenQuestion || Boolean(w.hasOpenQuestion)
    })
    const termState = String(w.terminalState || '').toLowerCase()
    const liveness = String(w.liveness || '').toLowerCase()
    const terminalHandle = (typeof w.terminal === 'string' && w.terminal.trim() ? w.terminal.trim() : undefined) || fact?.terminalHandle
    const updatedAt = typeof w.updatedAt === 'number' ? w.updatedAt : typeof w.settledAt === 'number' ? w.settledAt : fact?.updatedAt || (typeof w.startedAt === 'number' ? w.startedAt : 0)
    const ageMs = updatedAt > 0 ? Math.max(0, now - updatedAt) : Number.POSITIVE_INFINITY
    if (mappedState === 'done' && (termState === 'released' || (liveness === 'exited' && ageMs > PHASE_THRESHOLDS.retainedWorkerMaxAgeMs) || (!terminalHandle && liveness !== 'live'))) continue
    const matchedHostTerm =
      hostTerminals.find((t) => terminalHandle && (t.id === terminalHandle || t.title?.includes(terminalHandle))) ??
      options.hostAgents.find((h) => terminalHandle && h.title?.includes(terminalHandle))
    const focusTerminalId =
      matchedHostTerm && 'id' in matchedHostTerm
        ? matchedHostTerm.id
        : matchedHostTerm && 'terminalId' in matchedHostTerm
          ? (matchedHostTerm.terminalId ?? undefined)
          : undefined
    const agentInfo = splitAgentAndModel(String(w.agent || 'unknown'))
    const wsLabel = workspace ? workspaceLabels.get(workspace) || formatWorkspaceLabel(undefined, undefined, workspace) : ''
    const sendChannel = dispatchId ? 'worker' : terminalHandle ? 'terminal' : 'none'

    rows.push(
      toStrictJson({
        id: dispatchId || fact?.sessionId || `worker-${rows.length + 1}`,
        ...(fact?.sessionId ? { sessionId: fact.sessionId } : {}),
        ...(fact?.parentSessionId ? { parentSessionId: fact.parentSessionId } : {}),
        ...(focusTerminalId ? { terminalId: focusTerminalId } : {}),
        ...(terminalHandle ? { terminalHandle } : {}),
        ...(workspace ? { workspaceId: workspace } : {}),
        ...(wsLabel ? { workspaceLabel: wsLabel } : {}),
        kind: 'worker',
        title: fact?.title || sanitizeUiCopy(`编排 Worker ${dispatchId || ''}`),
        agent: agentInfo.agent,
        ...(fact?.model || agentInfo.model ? { model: fact?.model || agentInfo.model } : {}),
        ...roleFields(fact),
        roleLabel: fact?.roleLabel ?? '终端代理',
        state: mappedState,
        latestStepText: summarizeAgentStepChinese(
          '',
          `状态 ${String(w.outcome || w.state || fact?.rawStatus || '未知')}，活性 ${String(w.liveness || '未知')}`,
          mappedState
        ),
        startedAt: fact?.startedAt || (typeof w.startedAt === 'number' ? w.startedAt : typeof w.createdAt === 'number' ? w.createdAt : 0),
        updatedAt,
        isWorker: true,
        canSendMain: false,
        canSend: sendChannel !== 'none',
        sendChannel,
        canSteer: sendChannel !== 'none',
        ...(typeof w.liveness === 'string' ? { liveness: w.liveness } : {}),
        ...(dispatchId ? { dispatchId } : {}),
        ...(typeof w.taskId === 'string' && w.taskId ? { taskId: w.taskId } : fact?.taskId ? { taskId: fact.taskId } : {})
      })
    )
  }

  for (const ag of options.hostAgents) {
    if (options.cliAgents.length > 0) {
      if (!ag.terminalId || rows.some((r) => r.terminalId === ag.terminalId)) continue
    }
    const sid = ag.sessionId || undefined
    if (sid && seenIds.has(sid)) continue
    const title = sanitizeUiCopy(ag.title || ag.agent || '当前终端代理')
    const fact = sid ? facts?.bySessionId.get(sid) : undefined
    const isWorker = Boolean(fact || (sid && (options.activeReviewSids.has(sid) || options.sessionWorkerHints?.has(sid))))
    const sendChannel = sid ? 'chat' : 'none'
    rows.push(
      toStrictJson({
        id: ag.terminalId || sid || `ag-${rows.length + 1}`,
        ...(sid ? { sessionId: sid } : {}),
        ...(ag.terminalId ? { terminalId: ag.terminalId } : {}),
        ...(options.filterWorkspaceId ? { workspaceId: options.filterWorkspaceId } : {}),
        kind: ag.terminalId ? 'terminal' : 'chat',
        title,
        agent: ag.agent || 'unknown',
        ...roleFields(fact),
        roleLabel: fact?.roleLabel ?? (ag.terminalId ? '终端代理' : '主对话代理'),
        ...(fact ? { dispatchId: fact.dispatchId, parentSessionId: fact.parentSessionId, model: fact.model, workspaceId: fact.worktreeId || options.filterWorkspaceId } : {}),
        state: ag.state,
        latestStepText: summarizeAgentStepChinese('', ag.task?.title || '', ag.state),
        startedAt: ag.stateStartedAt,
        updatedAt: ag.stateStartedAt,
        isWorker,
        canSendMain: !isWorker && Boolean(sid || ag.terminalId),
        canSend: sendChannel !== 'none',
        sendChannel,
        canSteer: sendChannel !== 'none'
      })
    )
  }

  return filterAgentsForWorkspace(rows, options.filterWorkspaceId, options.filterWorkspacePath, options.scope?.activeSessionId, options.scope)
}

export async function fetchAndMergeLiveAgents(options: {
  filterWorkspaceId?: string
  filterWorkspacePath?: string
  getHostAgents: (workspaceId?: string) => Promise<HostAgentLike[]>
  getWorkspaceContext: () => Promise<{ terminals?: Array<{ id: string; title?: string }> }>
  runOrcaCliJson: (args: string[]) => Promise<Record<string, unknown>>
  activeReviewSids: ReadonlySet<string>
  useCli: boolean
  sessionWorkerHints?: ReadonlyMap<string, SessionWorkerHint>
  activeSessionId?: string
  getFacts?: () => OrchestrationFacts
  onCliWorkersObserved?: (cliWorkers: Array<Record<string, unknown>>) => Promise<void>
}): Promise<AgentLiveRow[]> {
  const [hostAgents, wsCtx] = await Promise.all([
    options.getHostAgents(options.filterWorkspaceId).catch(() => []),
    options.getWorkspaceContext().catch(() => ({ terminals: [] as Array<{ id: string; title?: string }> }))
  ])
  let cliAgents: Array<Record<string, unknown>> = []
  let cliWorkers: Array<Record<string, unknown>> = []

  if (options.useCli) {
    try {
      const res = await options.runOrcaCliJson(['agent', 'list', '--environment', 'local', '--json'])
      cliAgents = asObjectList(isPlainRecord(res.result) ? res.result.agents : undefined)
    } catch {}
    try {
      const wres = await options.runOrcaCliJson(['orchestration', 'worker-list', '--environment', 'local', '--json'])
      cliWorkers = asObjectList(isPlainRecord(wres.result) ? wres.result.workers : undefined)
    } catch {}
    if (cliWorkers.length > 0 && options.onCliWorkersObserved) {
      await options.onCliWorkersObserved(cliWorkers).catch(() => undefined)
    }
  }

  const facts = options.getFacts?.() ?? (options.useCli ? loadOrchestrationFacts() : undefined)
  const scope = facts && (options.filterWorkspaceId || options.filterWorkspacePath) ? collectDescendantScope(options.activeSessionId, options.useCli ? await loadWorktreePs(options.runOrcaCliJson).catch(() => []) : [], facts, options.filterWorkspaceId, options.filterWorkspacePath) : undefined
  return buildMergedAgentRows({
    cliAgents,
    cliWorkers,
    hostAgents,
    workspaceTerminals: wsCtx.terminals,
    activeReviewSids: options.activeReviewSids,
    filterWorkspaceId: options.filterWorkspaceId,
    filterWorkspacePath: options.filterWorkspacePath,
    sessionWorkerHints: options.sessionWorkerHints,
    orchestrationFacts: facts,
    scope
  })
}
