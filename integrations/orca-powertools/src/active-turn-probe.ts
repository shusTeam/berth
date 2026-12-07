import type { ActiveSessionOverview, AgentLiveRow } from './protocol.ts'
import type { AgentScope } from './worktree-lineage.ts'
import { sessionKey } from './orca-db.ts'
import { matchesWorkspaceFilter } from './review-cli.ts'
import { PHASE_THRESHOLDS } from './session-signals.ts'
import { fireAndForget } from './fire-and-forget.ts'

export function filterAgentsForWorkspace(
  allAgents: AgentLiveRow[],
  workspaceId?: string,
  workspacePath?: string,
  activeSessionId?: string,
  scope?: AgentScope
): AgentLiveRow[] {
  if (!workspaceId && !workspacePath) return allAgents
  return allAgents.filter((a) => {
    const sid = sessionKey(a.sessionId || '')
    const parent = sessionKey(a.parentSessionId || '')
    if ((sid && sid === activeSessionId) || (parent && parent === activeSessionId) || scope?.descendantSessionIds.has(parent) || scope?.descendantSessionIds.has(sid)) return true
    return Boolean(a.workspaceId && (scope?.descendantWorktreeIds.has(a.workspaceId) || matchesWorkspaceFilter(a.workspaceId, workspaceId, workspacePath)))
  })
}

export interface ActiveTurnProbeDeps {
  mockMode: boolean
  intervalMs?: number
  readProbeStamp: (session: ActiveSessionOverview) => string
  readPlanTransition?: (session: ActiveSessionOverview) => number | undefined
  onChanged: () => Promise<unknown> | unknown
  now?: () => number
}

function timeBoundaryKey(session: ActiveSessionOverview, now: number): string {
  const phase = session.phase.phase
  const sinceLast = Math.max(0, now - session.phase.lastEventAt)
  if (phase === 'awaiting-first-token') {
    return sinceLast >= PHASE_THRESHOLDS.stalledFirstTokenMs ? 'aft:1' : ''
  }
  if ((phase === 'thinking' || phase === 'streaming') && session.layers.activeSubagentCount === 0) {
    return sinceLast >= PHASE_THRESHOLDS.stalledThinkingMs ? 'stall:1' : ''
  }
  if (phase === 'streaming' && session.layers.activeSubagentCount > 0 && sinceLast >= 15_000) {
    return 'subwait:1'
  }
  const liveAgy = session.subagents.filter(
    (sub) => sub.source === 'agy-subagent' && (sub.state === 'working' || sub.state === 'waiting')
  )
  if (liveAgy.length > 0) {
    const oldestTs = liveAgy.reduce((min, sub) => {
      const ts = sub.updatedAt || sub.startedAt || 0
      return ts > 0 && (min === 0 || ts < min) ? ts : min
    }, 0)
    if (oldestTs > 0 && Math.max(0, now - oldestTs) >= PHASE_THRESHOLDS.retainedWorkerMaxAgeMs) {
      return 'subexp:1'
    }
  }
  return ''
}

function sessionAnchorKey(session: ActiveSessionOverview): string {
  return `${session.sessionId}:${session.phase.phase}:${session.phase.lastEventAt}:${session.layers.activeSubagentCount}`
}

export function createActiveTurnProbe(deps: ActiveTurnProbeDeps) {
  const visibleSources = new Set<string>()
  let timer: ReturnType<typeof setInterval> | null = null
  let planTimer: ReturnType<typeof setTimeout> | undefined
  let trackedSession: ActiveSessionOverview | null = null
  let lastStamp = ''
  let lastAnchor = ''
  let consumedBoundary = ''
  let disposed = false
  let checking = false

  function isVisible(): boolean {
    return visibleSources.size > 0
  }

  function needsPolling(): boolean {
    if (disposed || deps.mockMode || !isVisible() || !trackedSession) return false
    return trackedSession.sessionActive || trackedSession.layers.activeSubagentCount > 0
  }

  function stopTimer(): void {
    if (timer) {
      clearInterval(timer)
      timer = null
    }
  }

  async function tick(): Promise<void> {
    if (checking || !needsPolling() || !trackedSession) {
      if (!needsPolling()) stopTimer()
      return
    }
    checking = true
    try {
      const now = deps.now ? deps.now() : Date.now()
      const stamp = deps.readProbeStamp(trackedSession)
      const boundary = timeBoundaryKey(trackedSession, now)
      const boundaryTripped = Boolean(boundary && boundary !== consumedBoundary)
      if (stamp !== lastStamp || boundaryTripped) {
        const preAnchor = sessionAnchorKey(trackedSession)
        lastStamp = stamp
        await deps.onChanged()
        if (boundaryTripped && trackedSession && sessionAnchorKey(trackedSession) === preAnchor) {
          consumedBoundary = boundary
        }
      }
    } catch {
    } finally {
      checking = false
    }
  }

  function ensurePlanTimer(): void {
    clearTimeout(planTimer)
    planTimer = undefined
    if (disposed || deps.mockMode || !isVisible() || !trackedSession) return
    const at = deps.readPlanTransition?.(trackedSession)
    if (at === undefined) return
    const now = deps.now?.() ?? Date.now()
    planTimer = setTimeout(() => { fireAndForget('activeTurnProbe.planTransition', deps.onChanged) }, Math.max(0, at - now))
  }

  function ensureTimer(): void {
    ensurePlanTimer()
    if (!needsPolling()) {
      stopTimer()
      return
    }
    if (timer) return
    timer = setInterval(() => { fireAndForget('activeTurnProbe.tick', tick) }, Math.max(250, deps.intervalMs ?? 1000))
  }

  function setVisibility(source: string, visible: boolean): void {
    if (!source) return
    if (visible) visibleSources.add(source)
    else visibleSources.delete(source)
    ensureTimer()
  }

  function clearVisibilityPrefix(prefix: string): void {
    if (!prefix) return
    for (const key of Array.from(visibleSources)) {
      if (key === prefix || key.startsWith(prefix)) visibleSources.delete(key)
    }
    ensureTimer()
  }

  function syncSession(session: ActiveSessionOverview | null | undefined): void {
    trackedSession = session ?? null
    if (trackedSession) {
      lastStamp = deps.readProbeStamp(trackedSession)
      const nextAnchor = sessionAnchorKey(trackedSession)
      if (nextAnchor !== lastAnchor) {
        lastAnchor = nextAnchor
        consumedBoundary = ''
      }
    } else {
      lastStamp = ''
      lastAnchor = ''
      consumedBoundary = ''
    }
    ensureTimer()
  }

  function dispose(): void {
    disposed = true
    stopTimer()
    clearTimeout(planTimer)
    visibleSources.clear()
    trackedSession = null
    lastAnchor = ''
    consumedBoundary = ''
  }

  return {
    setVisibility,
    clearVisibilityPrefix,
    syncSession,
    tick,
    isRunning: () => timer !== null,
    dispose
  }
}
