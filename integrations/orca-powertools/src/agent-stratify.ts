import type { AgentLiveRow } from './protocol.ts'
import type { ActiveSessionOverview, SessionAgentLayers, SessionSubagentItem } from './protocol-session.ts'

type StratifySession = (Pick<ActiveSessionOverview, 'sessionId' | 'subagents' | 'recentTools'> & {
  layers?: Pick<SessionAgentLayers, 'runningToolCount'>
}) | null | undefined

export interface StratifiedAgents {
  l2Items: Array<{ subagent?: SessionSubagentItem; worker?: AgentLiveRow; live: boolean }>
  l3Items: Array<{ worker: AgentLiveRow; live: boolean }>
  layers: SessionAgentLayers
}

function rowToSubagentState(state: AgentLiveRow['state']): SessionSubagentItem['state'] {
  if (state === 'working') return 'working'
  if (state === 'waiting' || state === 'blocked') return 'waiting'
  return 'done'
}

function rowKey(row: AgentLiveRow): string {
  return row.sessionId ? `s:${row.sessionId}` : row.dispatchId ? `d:${row.dispatchId}` : `i:${row.id}`
}

// 第二层（当前会话的子代理）与第三层（同工作区并行会话）分层：
// 1) 父会话为当前会话的行一律归入第二层，避免子代理被重复算成并行会话；
// 2) 同一会话/派发只计一次；3) 并发数只计 working，等待确认/排队单独计入 waitingCount。
export function filterAndStratifyAgents(activeSession: StratifySession, scopedAgents: AgentLiveRow[], allAgents: AgentLiveRow[]): StratifiedAgents {
  const activeSid = activeSession?.sessionId || ''
  const subs = activeSession?.subagents ?? []
  const l2Sids = new Set(subs.map((s) => s.childSessionId).filter((x): x is string => Boolean(x)))
  const l2Disps = new Set(subs.map((s) => s.dispatchId).filter((x): x is string => Boolean(x)))

  const bySid = new Map<string, AgentLiveRow>()
  const byDisp = new Map<string, AgentLiveRow>()
  for (const ag of allAgents) {
    if (ag.sessionId && !bySid.has(ag.sessionId)) bySid.set(ag.sessionId, ag)
    if (ag.dispatchId && !byDisp.has(ag.dispatchId)) byDisp.set(ag.dispatchId, ag)
  }

  const usedRows = new Set<AgentLiveRow>()
  const l2Items: StratifiedAgents['l2Items'] = subs.map((s) => {
    const sidRow = s.childSessionId ? bySid.get(s.childSessionId) : undefined
    let worker = s.dispatchId
      ? (byDisp.get(s.dispatchId) ?? (sidRow && (!sidRow.dispatchId || sidRow.dispatchId === s.dispatchId) ? sidRow : undefined))
      : sidRow
    if (worker) usedRows.add(worker)
    if (!worker && s.dispatchId) {
      worker = {
        id: s.canonicalId || `dispatch:${s.dispatchId}`,
        dispatchId: s.dispatchId,
        ...(s.taskId ? { taskId: s.taskId } : {}),
        ...(s.parentSessionId ? { parentSessionId: s.parentSessionId } : {}),
        kind: 'worker',
        title: s.role,
        agent: s.modelOrType || 'worker',
        roleLabel: '编排子代理',
        state: s.state === 'working' ? 'working' : s.state === 'waiting' ? 'waiting' : 'done',
        latestStepText: s.latestAction || '',
        startedAt: s.startedAt || s.updatedAt,
        updatedAt: s.updatedAt,
        isWorker: true,
        canSendMain: false
      }
    }
    const live = s.state === 'working' || s.state === 'waiting'
    return { subagent: s, ...(worker ? { worker } : {}), live }
  })

  const isChildOfActive = (ag: AgentLiveRow): boolean => Boolean(
    activeSid && ((ag.sessionId && l2Sids.has(ag.sessionId)) || (ag.dispatchId && l2Disps.has(ag.dispatchId)) || ag.parentSessionId === activeSid)
  )

  const seen = new Set<string>()
  if (activeSid) seen.add(`s:${activeSid}`)
  for (const s of subs) {
    if (s.childSessionId) seen.add(`s:${s.childSessionId}`)
    if (s.dispatchId) seen.add(`d:${s.dispatchId}`)
  }
  // 子代理名单未覆盖、但编排/CLI 明确记录父会话为当前会话的行，补进第二层。
  for (const ag of allAgents) {
    if (!activeSid || ag.parentSessionId !== activeSid || usedRows.has(ag) || seen.has(rowKey(ag))) continue
    if (ag.dispatchId && seen.has(`d:${ag.dispatchId}`)) continue
    seen.add(rowKey(ag))
    if (ag.dispatchId) seen.add(`d:${ag.dispatchId}`)
    const state = rowToSubagentState(ag.state)
    l2Items.push({
      subagent: {
        id: ag.id,
        source: ag.isWorker || ag.dispatchId ? 'orca-worker' : 'claude-task',
        role: ag.title,
        ...(ag.model || ag.agent ? { modelOrType: ag.model || ag.agent } : {}),
        state,
        ...(ag.latestStepText ? (state === 'done' ? { finalReport: ag.latestStepText } : { latestAction: ag.latestStepText }) : {}),
        ...(ag.sessionId ? { childSessionId: ag.sessionId } : {}),
        ...(ag.dispatchId ? { dispatchId: ag.dispatchId } : {}),
        parentSessionId: activeSid,
        startedAt: ag.startedAt,
        updatedAt: ag.updatedAt || ag.startedAt
      },
      worker: ag,
      live: state !== 'done'
    })
  }

  const l3Items: StratifiedAgents['l3Items'] = []
  for (const ag of scopedAgents) {
    if (activeSid && ag.sessionId === activeSid) continue
    if (isChildOfActive(ag)) continue
    const key = rowKey(ag)
    if (seen.has(key) || (ag.dispatchId && seen.has(`d:${ag.dispatchId}`))) continue
    seen.add(key)
    if (ag.dispatchId) seen.add(`d:${ag.dispatchId}`)
    const live = ag.state === 'working' || ag.state === 'waiting' || ag.state === 'blocked'
    l3Items.push({ worker: ag, live })
  }

  const runningToolCount = typeof activeSession?.layers?.runningToolCount === 'number'
    ? activeSession.layers.runningToolCount
    : (activeSession?.recentTools ?? []).filter((t) => t.state === 'running').length
  const l2Working = l2Items.filter((i) => i.subagent?.state === 'working').length
  const l2Waiting = l2Items.filter((i) => i.subagent?.state === 'waiting').length
  const l3Working = l3Items.filter((i) => i.worker.state === 'working').length
  const l3Waiting = l3Items.filter((i) => i.worker.state === 'waiting' || i.worker.state === 'blocked').length

  return {
    l2Items,
    l3Items,
    layers: { runningToolCount, activeSubagentCount: l2Working, activeParallelCount: l3Working, waitingCount: l2Waiting + l3Waiting }
  }
}
