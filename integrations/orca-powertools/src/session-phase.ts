import type { SessionPhase, SessionPhaseInfo, SessionRequestState, SessionSubagentItem } from './protocol-session.ts'
import { isTurnRunning, type ParsedJournalItem, type ParsedJournalTurn } from './session-journal.ts'
import {
  COMPACTING_PRESENTATIONS,
  PHASE_META,
  PHASE_TOOL_NAMES,
  RETRY_STATUS_RE,
  TRANSIENT_ERROR_RE,
  isSearchToolName,
  matchSubagentToolRule
} from './session-signals.ts'

const REQUEST_PENDING_PHASES = new Set<SessionPhase>(['queued', 'awaiting-first-token', 'retrying', 'stalled'])
const REQUEST_STREAMING_PHASES = new Set<SessionPhase>(['thinking', 'streaming', 'compacting'])

// 只有轮次在途且当前由模型侧推进时才标记请求态；工具执行、等待确认与子代理等待不算模型请求。
export function requestStateOf(phase: SessionPhase, turnRunning: boolean): SessionRequestState | undefined {
  if (!turnRunning) return undefined
  if (REQUEST_PENDING_PHASES.has(phase)) return 'pending'
  if (REQUEST_STREAMING_PHASES.has(phase)) return 'streaming'
  return undefined
}

export interface RevisionRecord {
  revision: number
  observedAt: number
}

export interface DerivePhaseInput {
  turn: ParsedJournalTurn | null
  items: ParsedJournalItem[]
  liveSubagents: SessionSubagentItem[]
  prevRevisions: ReadonlyMap<string, RevisionRecord>
  now: number
  cliAgentState?: string
}

function phaseResult(
  phase: SessionPhase,
  sinceAt: number,
  lastEventAt: number,
  opts?: { detail?: string; turnStartedAt?: number; turnRequestedAt?: number; retryAttempt?: number; retryMax?: number }
): SessionPhaseInfo {
  const meta = PHASE_META[phase]
  return {
    phase,
    label: meta.label,
    orbMode: meta.orbMode,
    sinceAt,
    lastEventAt,
    ...(opts?.detail ? { detail: opts.detail } : {}),
    ...(opts?.turnStartedAt ? { turnStartedAt: opts.turnStartedAt } : {}),
    ...(opts?.turnRequestedAt ? { turnRequestedAt: opts.turnRequestedAt } : {}),
    ...(opts?.retryAttempt !== undefined ? { retryAttempt: opts.retryAttempt } : {}),
    ...(opts?.retryMax !== undefined ? { retryMax: opts.retryMax } : {})
  }
}

export function deriveSessionPhase(input: DerivePhaseInput): {
  phase: SessionPhaseInfo
  nextRevisions: Map<string, RevisionRecord>
} {
  const out = derivePhaseCore(input)
  const running = input.turn ? isTurnRunning(input.turn) : input.cliAgentState === 'working'
  const request = requestStateOf(out.phase.phase, running)
  return request ? { ...out, phase: { ...out.phase, request } } : out
}

function derivePhaseCore(input: DerivePhaseInput): {
  phase: SessionPhaseInfo
  nextRevisions: Map<string, RevisionRecord>
} {
  const { turn, items, liveSubagents, prevRevisions, now, cliAgentState } = input
  const nextRevisions = new Map<string, RevisionRecord>()
  for (const item of items) {
    if (item.itemId) nextRevisions.set(item.itemId, { revision: item.revision, observedAt: item.observedAt || now })
  }

  const baseTimes = {
    ...(turn?.startedAt ? { turnStartedAt: turn.startedAt } : {}),
    ...(turn?.requestedAt ? { turnRequestedAt: turn.requestedAt } : {})
  }

  if (!turn) {
    if (cliAgentState === 'working') {
      return { phase: phaseResult('thinking', now, now), nextRevisions }
    }
    return { phase: phaseResult('idle', now, now), nextRevisions }
  }

  const turnRefTime = turn.startedAt || turn.requestedAt || turn.observedAt || now
  const lastNonUserItem = [...items].reverse().find((it) => !(it.kind === 'message' && it.messageRole === 'user'))
  const lastEventAt = Math.max(turnRefTime, lastNonUserItem?.observedAt || 0)

  const unresolvedQuestion = [...items].reverse().find((it) => it.kind === 'question' && it.body.resolution === undefined)
  if (unresolvedQuestion) {
    const qText = typeof unresolvedQuestion.body.question === 'string' ? unresolvedQuestion.body.question.slice(0, 64) : undefined
    return {
      phase: phaseResult('awaiting-user', unresolvedQuestion.observedAt || lastEventAt, lastEventAt, { detail: qText, ...baseTimes }),
      nextRevisions
    }
  }

  const isTerminalTurn = !isTurnRunning(turn) && turn.lifecycleState !== ''
  if (isTerminalTurn || turn.completedAt !== undefined) {
    if (liveSubagents.length > 0) {
      return {
        phase: phaseResult('subagent-wait', liveSubagents[0].updatedAt || lastEventAt, lastEventAt, {
          detail: `${liveSubagents.length} 个子代理运行中`,
          ...baseTimes
        }),
        nextRevisions
      }
    }
    if (turn.outcome === 'failure') {
      return { phase: phaseResult('error', turn.completedAt || lastEventAt, lastEventAt, baseTimes), nextRevisions }
    }
    if (turn.lifecycleState === 'interrupted' || turn.outcome === 'cancellation') {
      return { phase: phaseResult('interrupted', turn.completedAt || lastEventAt, lastEventAt, baseTimes), nextRevisions }
    }
    return { phase: phaseResult('complete', turn.completedAt || lastEventAt, lastEventAt, baseTimes), nextRevisions }
  }

  // Running turn classification
  const lastStatus = [...items].reverse().find((it) => it.kind === 'status')
  if (lastStatus && (!lastNonUserItem || lastStatus.sequence >= lastNonUserItem.sequence - 1)) {
    const presentation = String(lastStatus.body.presentation || '').toLowerCase()
    const pfKind = String((lastStatus.body.providerFrame as { kind?: string } | undefined)?.kind || '').toLowerCase()
    const statusText = String(lastStatus.body.text || '')
    const retryMatch = statusText.match(RETRY_STATUS_RE)
    if (retryMatch || pfKind === 'notification:error' || TRANSIENT_ERROR_RE.test(statusText)) {
      return {
        phase: phaseResult('retrying', lastStatus.observedAt || lastEventAt, lastEventAt, {
          detail: retryMatch ? `第 ${retryMatch[1]}/${retryMatch[2]} 次重试` : statusText.slice(0, 64) || undefined,
          retryAttempt: retryMatch ? Number(retryMatch[1]) : undefined,
          retryMax: retryMatch ? Number(retryMatch[2]) : undefined,
          ...baseTimes
        }),
        nextRevisions
      }
    }
    if (COMPACTING_PRESENTATIONS.has(presentation)) {
      return {
        phase: phaseResult('compacting', lastStatus.observedAt || lastEventAt, lastEventAt, baseTimes),
        nextRevisions
      }
    }
  }

  const responseItems = items.filter((it) => it.kind !== 'status' && !(it.kind === 'message' && it.messageRole === 'user'))
  if (turn.requestedAt && !turn.startedAt && responseItems.length === 0) {
    return { phase: phaseResult('queued', turn.requestedAt, turn.requestedAt, baseTimes), nextRevisions }
  }

  const runningTools = items.filter(
    (it) => it.kind === 'tool-call' && String(it.body.state || 'running').toLowerCase() === 'running' && !matchSubagentToolRule(String(it.body.name || ''))
  )
  if (runningTools.length > 0) {
    const latestRunning = runningTools[runningTools.length - 1]
    const tName = String(latestRunning.body.name || 'tool')
    if (tName === 'enter_plan_mode') {
      return { phase: phaseResult('thinking', latestRunning.observedAt || lastEventAt, lastEventAt, { detail: '规划方案中', ...baseTimes }), nextRevisions }
    }
    const allSearch = runningTools.every((t) => isSearchToolName(String(t.body.name || '')))
    const phase: SessionPhase = allSearch ? 'searching' : 'tool'
    return {
      phase: phaseResult(phase, latestRunning.observedAt || lastEventAt, lastEventAt, {
        detail: runningTools.length > 1 ? `${tName} 等 ${runningTools.length} 项` : tName,
        ...baseTimes
      }),
      nextRevisions
    }
  }

  if (responseItems.length === 0) {
    if (now - turnRefTime >= 120_000) {
      return {
        phase: phaseResult('stalled', turnRefTime, turnRefTime, { detail: '等待首字超时', ...baseTimes }),
        nextRevisions
      }
    }
    return { phase: phaseResult('awaiting-first-token', turnRefTime, turnRefTime, baseTimes), nextRevisions }
  }

  const latest = responseItems[responseItems.length - 1]
  const latestAt = latest.observedAt || lastEventAt
  const prevRev = latest.itemId ? prevRevisions.get(latest.itemId) : undefined
  const revGrew = Boolean(prevRev && latest.revision > prevRev.revision)

  if (latest.kind === 'message' && latest.messageRole === 'reasoning') {
    if (!revGrew && now - latestAt >= 90_000 && liveSubagents.length === 0) {
      return { phase: phaseResult('stalled', latestAt, latestAt, { detail: '思考停滞', ...baseTimes }), nextRevisions }
    }
    return { phase: phaseResult('thinking', latestAt, latestAt, baseTimes), nextRevisions }
  }

  if (latest.kind === 'message' && latest.messageRole === 'assistant') {
    if (liveSubagents.length > 0 && now - latestAt >= 15_000 && !revGrew) {
      return {
        phase: phaseResult('subagent-wait', liveSubagents[0].updatedAt || latestAt, latestAt, {
          detail: `${liveSubagents.length} 个子代理运行中`,
          ...baseTimes
        }),
        nextRevisions
      }
    }
    if (!revGrew && now - latestAt >= 90_000 && liveSubagents.length === 0) {
      return { phase: phaseResult('stalled', latestAt, latestAt, { detail: '生成停滞', ...baseTimes }), nextRevisions }
    }
    return { phase: phaseResult('streaming', latestAt, latestAt, baseTimes), nextRevisions }
  }

  if (liveSubagents.length > 0) {
    return {
      phase: phaseResult('subagent-wait', liveSubagents[0].updatedAt || latestAt, latestAt, {
        detail: `${liveSubagents.length} 个子代理运行中`,
        ...baseTimes
      }),
      nextRevisions
    }
  }

  if (latest.kind === 'tool-call' && !PHASE_TOOL_NAMES.has(String(latest.body.name || ''))) {
    if (now - latestAt >= 120_000) {
      return { phase: phaseResult('stalled', latestAt, latestAt, { detail: '工具后等待超时', ...baseTimes }), nextRevisions }
    }
    return {
      phase: phaseResult('awaiting-first-token', latestAt, latestAt, { detail: '工具完成后等待模型', ...baseTimes }),
      nextRevisions
    }
  }

  return { phase: phaseResult('thinking', latestAt, latestAt, baseTimes), nextRevisions }
}
