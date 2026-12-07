import { existsSync, statSync } from 'node:fs'
import os from 'node:os'
import { createAgyTranscriptReader } from './agy-transcript.ts'
import { toStrictJson } from './json-safe.ts'
import { defaultOrchestrationDbPath, EMPTY_ORCHESTRATION_FACTS, loadOrchestrationFacts, type OrchestrationFacts } from './orchestration-facts.ts'
import type { ActiveSessionOverview, SessionPhaseInfo, SessionPlanSummary, SessionSubagentItem } from './protocol-session.ts'
import { defaultAgentDbPath, isTurnRunning, loadSessionJournal, readSessionLastSequence, statDbStamp } from './session-journal.ts'
import { deriveSessionPhase, type RevisionRecord } from './session-phase.ts'
import { sessionKey } from './orca-db.ts'
import { buildSessionPlanAndTools } from './session-plan.ts'
import { PHASE_THRESHOLDS } from './session-signals.ts'
import { buildSubagentRegistry } from './subagent-registry.ts'

function computeNextTransitionAt(
  phase: SessionPhaseInfo,
  subagents: SessionSubagentItem[],
  childMtimes: ReadonlyMap<string, number>,
  now: number
): number {
  let nextAt = Number.POSITIVE_INFINITY
  const push = (ts: number): void => {
    if (ts > now && ts < nextAt) nextAt = ts
  }
  if (phase.phase === 'awaiting-first-token') {
    push(phase.lastEventAt + PHASE_THRESHOLDS.stalledFirstTokenMs)
  } else if ((phase.phase === 'thinking' || phase.phase === 'streaming') && !subagents.some((s) => s.state === 'working' || s.state === 'waiting')) {
    push(phase.lastEventAt + PHASE_THRESHOLDS.stalledThinkingMs)
  } else if (phase.phase === 'streaming') {
    push(phase.lastEventAt + 15_000)
  }
  for (const s of subagents) {
    if (s.state !== 'working' && s.state !== 'waiting') continue
    const refTs = s.updatedAt || s.startedAt || 0
    if (s.source === 'agy-subagent') {
      const childMtime = s.childSessionId ? (childMtimes.get(s.childSessionId) ?? 0) : 0
      if (childMtime > 0) {
        if (now - childMtime < PHASE_THRESHOLDS.settledTranscriptMs) push(childMtime + PHASE_THRESHOLDS.settledTranscriptMs)
        push(childMtime + PHASE_THRESHOLDS.retainedWorkerMaxAgeMs)
      } else {
        if (s.startedAt) push(s.startedAt + PHASE_THRESHOLDS.missingTranscriptWaitMs)
        if (refTs > 0) push(refTs + PHASE_THRESHOLDS.retainedWorkerMaxAgeMs)
      }
    } else if (s.startedAt && !s.dispatchId) {
      push(s.startedAt + PHASE_THRESHOLDS.missingTranscriptWaitMs)
    }
  }
  return nextAt
}

export interface SessionInspectorDeps {
  getFacts?: () => OrchestrationFacts
  dbPath?: string
  orchestrationDbPath?: string
  homeDir?: string
  mockMode: boolean
  log?: (msg: string) => void
  now?: () => number
}

export interface InspectSessionOptions {
  facts?: OrchestrationFacts
  cliAgentState?: string
  cliStateBySid?: ReadonlyMap<string, string>
}

export function createSessionInspector(deps: SessionInspectorDeps) {
  const agyReader = createAgyTranscriptReader()
  const revisionHistory = new Map<string, Map<string, RevisionRecord>>()
  const planTransitions = new WeakMap<ActiveSessionOverview, number>()
  let lastSessionCache: { sessionId: string; key: string; nextTransitionAt: number; result: ActiveSessionOverview } | null = null

  function resolveOrchDbPath(): string {
    if (deps.orchestrationDbPath) return deps.orchestrationDbPath
    const envPath = process.env.ORCA_PT_ORCHESTRATION_DB_PATH?.trim()
    if (envPath) return envPath
    if (deps.dbPath || deps.mockMode) return ''
    return defaultOrchestrationDbPath()
  }

  function resolveOrchFacts(): OrchestrationFacts {
    if (deps.getFacts) return deps.getFacts()
    const p = resolveOrchDbPath()
    return p ? loadOrchestrationFacts(p, undefined, deps.now?.(), resolveDbPath()) : EMPTY_ORCHESTRATION_FACTS
  }

  function resolveDbPath(): string {
    return deps.dbPath ?? (process.env.ORCA_PT_SESSION_DB_PATH?.trim() || (deps.mockMode ? '' : defaultAgentDbPath()))
  }

  function inspectSession(
    preferredSessionId?: string,
    workspaceId?: string,
    workspacePath?: string,
    opts?: InspectSessionOptions
  ): ActiveSessionOverview | null {
    const dbPath = resolveDbPath()
    if (!dbPath || !existsSync(dbPath)) return null
    const now = deps.now ? deps.now() : Date.now()
    const homeDir = deps.homeDir ?? os.homedir()
    const journal = loadSessionJournal(dbPath, preferredSessionId, workspaceId, workspacePath)
    if (!journal) return null

    const facts = opts?.facts ?? resolveOrchFacts()
    const parentBindings = journal.parentConvId
      ? agyReader.readParentBindings(journal.parentConvId, homeDir)
      : { stamp: '0', pairsNewestFirst: [], unpairedCallIds: [], unpairedCount: 0 }

    const itemChildIds = journal.items
      .filter((it) => it.kind === 'tool-call')
      .flatMap((it) => {
        const s = typeof it.body.output === 'string' ? it.body.output : it.body.output ? JSON.stringify(it.body.output) : ''
        const m = s.match(/"(?:conversationId|sessionId)"\s*:\s*"([0-9a-f-]{36})"/i)
        return m ? [m[1]] : []
      })
    const childStampIds = Array.from(new Set([...parentBindings.pairsNewestFirst.map((p) => p.childId), ...itemChildIds]))
    const childStamp = agyReader.statChildStamps(childStampIds, homeDir)
    const dbStamp = statDbStamp(dbPath)
    const resolvedCliState = opts?.cliAgentState || opts?.cliStateBySid?.get(journal.sessionId) || ''
    const workspaceStamp = (facts.byParentSessionId.get(sessionKey(journal.sessionId)) ?? []).map(fact => [fact.worktreeId, fact.worktreeLabel, fact.branch].join(':')).join('|')
    const cacheKey = `${journal.epoch || ''}:${journal.lastSequence}:${dbStamp}:${parentBindings.stamp}:${childStamp}:${facts.stamp}:${resolvedCliState}:${workspaceStamp}`

    if (lastSessionCache && lastSessionCache.sessionId === journal.sessionId && lastSessionCache.key === cacheKey && now < lastSessionCache.nextTransitionAt) {
      return lastSessionCache.result
    }

    const turn = journal.currentTurn
    const turnRunning = turn ? isTurnRunning(turn) : resolvedCliState === 'working'

    const childMtimes = new Map<string, number>()
    const { subagents, liveSubagents } = buildSubagentRegistry({
      journal,
      parentBindings,
      inspectChild: (cid, o) => {
        const tr = agyReader.inspectChildTranscript(cid, homeDir, o)
        if (tr?.mtimeMs) childMtimes.set(cid, tr.mtimeMs)
        return tr
      },
      facts,
      now
    })

    const sessionActive = turnRunning || liveSubagents.length > 0
    const { plan: localPlan, recentTools, runningToolCount } = buildSessionPlanAndTools(journal, {
      workspacePath,
      sessionActive: turnRunning, now
    })
    const run = journal.planItems.length ? undefined : facts.runs?.find(candidate => candidate.coordinatorSessionId === sessionKey(journal.sessionId))
    let plan = localPlan
    if (!plan && run) {
      const steps: SessionPlanSummary['steps'] = run.tasks.map(task => ({ id: task.id, title: task.title || task.id,
        status: ['completed', 'succeeded', 'done'].includes(task.status) ? 'done' : ['failed', 'stopped'].includes(task.status) ? 'failed' : ['dispatched', 'running', 'working'].includes(task.status) ? 'in_progress' : 'pending' }))
      plan = { sessionId: journal.sessionId, sessionTitle: journal.title, provider: journal.provider,
        planSource: 'orchestration-run', steps, doneCount: steps.filter(step => step.status === 'done').length, totalCount: steps.length, updatedAt: run.updatedAt }
    }

    const prevRevMap = revisionHistory.get(journal.sessionId) ?? new Map<string, RevisionRecord>()
    const { phase, nextRevisions } = deriveSessionPhase({
      turn,
      items: journal.items,
      liveSubagents,
      prevRevisions: prevRevMap,
      now,
      cliAgentState: resolvedCliState
    })
    revisionHistory.set(journal.sessionId, nextRevisions)
    if (revisionHistory.size > 24) {
      const oldest = revisionHistory.keys().next().value
      if (oldest) revisionHistory.delete(oldest)
    }

    const result = toStrictJson<ActiveSessionOverview>({
      sessionId: journal.sessionId,
      ...(journal.parentConvId ? { providerConversationId: journal.parentConvId } : {}),
      ...(journal.workspaceId ? { workspaceId: journal.workspaceId } : {}),
      title: journal.title,
      provider: journal.provider,
      ...(journal.model ? { model: journal.model } : {}),
      sessionActive,
      turnItemId: turn?.itemId,
      lastSequence: journal.lastSequence,
      lastTurnCompletedAt: turn?.completedAt,
      phase,
      layers: {
        runningToolCount,
        activeSubagentCount: liveSubagents.filter((s) => s.state === 'working').length,
        activeParallelCount: 0,
        waitingCount: liveSubagents.filter((s) => s.state === 'waiting').length
      },
      plan,
      subagents,
      recentTools
    })
    const nextPlanTransition = Math.min(...[localPlan && !turnRunning ? localPlan.updatedAt + 86_400_000 : 0,
      localPlan?.fromPriorTurn && localPlan.doneCount === localPlan.totalCount ? (journal.nextTurnAfterPlanAt ?? turn?.requestedAt ?? turn?.startedAt ?? turn?.observedAt ?? 0) + 600_000 : 0].filter(at => at > now))
    if (Number.isFinite(nextPlanTransition)) planTransitions.set(result, nextPlanTransition)
    lastSessionCache = {
      sessionId: journal.sessionId,
      key: cacheKey,
      nextTransitionAt: Math.min(computeNextTransitionAt(phase, subagents, childMtimes, now), nextPlanTransition),
      result
    }
    return result
  }

  function readLastSequence(sessionId: string): { lastSequence: number; epoch: string; lastActivityAt: number } | null {
    const dbPath = resolveDbPath()
    return dbPath ? readSessionLastSequence(dbPath, sessionId) : null
  }

  function buildProbeStamp(session: ActiveSessionOverview | null): string {
    if (!session) return ''
    const homeDir = deps.homeDir ?? os.homedir()
    const seq = readLastSequence(session.sessionId)
    const childIds = session.subagents.map((s) => s.childSessionId || '').filter(Boolean)
    const childStamp = agyReader.statChildStamps(childIds, homeDir)
    const orchPath = resolveOrchDbPath()
    const orchStamp = statDbStamp(orchPath)
    return `${seq?.epoch || ''}:${seq?.lastSequence ?? session.lastSequence ?? 0}:${statDbStamp(resolveDbPath())}:${childStamp}:${orchStamp}`
  }

  return { inspectSession, readLastSequence, buildProbeStamp, readPlanTransition: (session: ActiveSessionOverview) => planTransitions.get(session) }
}
