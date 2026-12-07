import type { AgyChildTranscriptState, AgyParentBindingsResult } from './agy-transcript.ts'
import type { OrchestrationDispatchFact, OrchestrationFacts } from './orchestration-facts.ts'
import type { AgentLiveRow } from './protocol.ts'
import type { SessionSubagentItem } from './protocol-session.ts'
export { filterAndStratifyAgents } from './agent-stratify.ts'
import { isTurnRunning, sanitizeSessionText, type ParsedJournalItem, type SessionJournalSnapshot } from './session-journal.ts'
import { matchSubagentToolRule, PHASE_THRESHOLDS } from './session-signals.ts'

export interface SubagentRegistryInput {
  journal: SessionJournalSnapshot
  parentBindings: AgyParentBindingsResult
  inspectChild: (childUuid: string, opts: { launchedAt: number; now: number; killed?: boolean }) => AgyChildTranscriptState | null
  facts: OrchestrationFacts
  now: number
}

const UUID_EXTRACT_RE = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i

function cleanRole(v: unknown, fallback: string): string {
  const s = sanitizeSessionText(String(v ?? '').trim().replace(/^"(.*)"$/, '$1')).slice(0, 56)
  return s || fallback
}

function mapFactState(factState: AgentLiveRow['state']): SessionSubagentItem['state'] {
  if (factState === 'waiting' || factState === 'blocked') return 'waiting'
  if (factState === 'done') return 'done'
  return 'working'
}

const GENERIC_ROLES = new Set(['子代理', 'invoke_subagent', 'Agy 子代理', 'run_workflow'])

function factNotes(fact: OrchestrationDispatchFact | undefined, state: SessionSubagentItem['state']): Partial<SessionSubagentItem> {
  if (!fact) return {}
  const live = state === 'working' || state === 'waiting'
  return {
    worktreeId: fact.worktreeId, worktreeLabel: fact.worktreeLabel, branch: fact.branch, runId: fact.runId,
    modelOrType: fact.model, roleId: fact.roleId, roleMode: fact.roleMode, filesModified: fact.filesModified,
    hasOpenQuestion: fact.hasOpenQuestion, openQuestion: fact.openQuestion, lastError: fact.lastError,
    suspectedSubcontract: fact.suspectedSubcontract, unauthorizedNested: fact.unauthorizedNested,
    ...(live && fact.progressNote ? { latestAction: fact.progressNote } : {}),
    ...(!live && fact.finalReport ? { finalReport: fact.finalReport } : {})
  }
}

export interface NativeSubagentBlock {
  id: string
  label: string
  state: string
  startedAt?: number
  settledAt?: number
  lastMessage?: string
}

const positiveNum = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : undefined)

export function readNativeSubagentBlock(item: ParsedJournalItem): NativeSubagentBlock | null {
  const blocks = Array.isArray(item.body.blocks) ? item.body.blocks : []
  for (const raw of blocks) {
    if (!raw || typeof raw !== 'object') continue
    const b = raw as Record<string, unknown>
    if (b.type !== 'subagent' || typeof b.id !== 'string' || !UUID_EXTRACT_RE.test(b.id)) continue
    const lastMessage = typeof b.lastMessage === 'string' ? sanitizeSessionText(b.lastMessage).slice(0, 600) : ''
    const startedAt = positiveNum(b.startedAt)
    const settledAt = positiveNum(b.settledAt)
    return {
      id: b.id.trim(),
      label: cleanRole(b.label, ''),
      state: String(b.state || '').toLowerCase(),
      ...(startedAt ? { startedAt } : {}),
      ...(settledAt ? { settledAt } : {}),
      ...(lastMessage ? { lastMessage } : {})
    }
  }
  return null
}

const NATIVE_DONE_STATES = new Set(['completed', 'complete', 'succeeded', 'success', 'done', 'settled', 'cancelled', 'canceled', 'killed', 'stopped', 'interrupted', 'exited'])
const NATIVE_WAIT_STATES = new Set(['waiting', 'blocked', 'queued', 'pending', 'awaiting', 'question'])

export function mapNativeState(raw: string, settledAt?: number): SessionSubagentItem['state'] {
  if (/fail|error/.test(raw)) return 'failed'
  if (NATIVE_DONE_STATES.has(raw) || settledAt) return 'done'
  if (NATIVE_WAIT_STATES.has(raw)) return 'waiting'
  return 'working'
}

function nativeSourceOf(provider: string): SessionSubagentItem['source'] {
  const p = provider.toLowerCase()
  if (p.includes('claude')) return 'claude-task'
  if (p.includes('codex')) return 'codex-agent'
  return 'agy-subagent'
}

export function buildSubagentRegistry(input: SubagentRegistryInput): {
  subagents: SessionSubagentItem[]
  liveSubagents: SessionSubagentItem[]
} {
  const { journal, parentBindings, inspectChild, facts, now } = input
  const records: SessionSubagentItem[] = []
  const byCanonical = new Map<string, SessionSubagentItem>()
  const aliasMap = new Map<string, SessionSubagentItem>()

  const getAliases = (keys: {
    sessionId?: string
    dispatchId?: string
    childSessionId?: string
    toolCallId?: string
  }): string[] => {
    const out: string[] = []
    if (keys.dispatchId) out.push(`dispatch:${keys.dispatchId}`)
    if (keys.sessionId) out.push(`orca-session:${keys.sessionId}`)
    if (keys.childSessionId) out.push(`agy-conv:${keys.childSessionId}`)
    if (keys.toolCallId) out.push(`tool-call:${keys.toolCallId}`)
    return out
  }

  const upsert = (
    keys: { sessionId?: string; dispatchId?: string; childSessionId?: string; toolCallId?: string },
    patch: Omit<SessionSubagentItem, 'id' | 'canonicalId'> & { id?: string }
  ): SessionSubagentItem => {
    const aliases = getAliases(keys)
    const canonical = aliases[0] || `anon:${records.length + 1}`
    let existing: SessionSubagentItem | undefined = byCanonical.get(canonical)
    if (!existing) {
      for (const a of aliases) {
        const hit = aliasMap.get(a)
        if (!hit) continue
        if (hit.dispatchId && keys.dispatchId && hit.dispatchId !== keys.dispatchId) continue
        existing = hit
        break
      }
    }
    if (!existing) {
      const created: SessionSubagentItem = {
        ...patch,
        id: patch.id || canonical,
        canonicalId: canonical
      }
      records.push(created)
      byCanonical.set(canonical, created)
      for (const a of aliases) {
        const cur = aliasMap.get(a)
        if (!cur || !cur.dispatchId || !created.dispatchId || created.updatedAt >= cur.updatedAt) aliasMap.set(a, created)
      }
      return created
    }

    const oldCanon = existing.canonicalId
    const nextCanon =
      aliases[0] && (!oldCanon || aliases[0].startsWith('dispatch:') || (aliases[0].startsWith('orca-session:') && !oldCanon.startsWith('dispatch:')))
        ? aliases[0]
        : oldCanon || canonical
    if (oldCanon && oldCanon !== nextCanon) byCanonical.delete(oldCanon)
    byCanonical.set(nextCanon, existing)
    existing.canonicalId = nextCanon
    if (!existing.childSessionId && patch.childSessionId) existing.childSessionId = patch.childSessionId
    if (!existing.dispatchId && patch.dispatchId) existing.dispatchId = patch.dispatchId
    if (!existing.taskId && patch.taskId) existing.taskId = patch.taskId
    if (!existing.parentSessionId && patch.parentSessionId) existing.parentSessionId = patch.parentSessionId
    if (!existing.modelOrType && patch.modelOrType) existing.modelOrType = patch.modelOrType
    if (patch.source === 'orca-worker') existing.source = 'orca-worker'
    if (patch.role && (existing.role === '子代理' || existing.role === 'invoke_subagent')) existing.role = patch.role
    for (const key of ['worktreeId', 'worktreeLabel', 'branch', 'runId', 'roleId', 'roleMode', 'filesModified', 'hasOpenQuestion', 'openQuestion', 'lastError', 'suspectedSubcontract', 'unauthorizedNested', 'modelOrType'] as const) {
      if (patch[key] !== undefined) Object.assign(existing, { [key]: patch[key] })
    }
    if (patch.latestAction) existing.latestAction = patch.latestAction
    if (patch.finalReport) existing.finalReport = patch.finalReport
    if (patch.startedAt && (!existing.startedAt || patch.startedAt < existing.startedAt)) existing.startedAt = patch.startedAt
    const authoritativelyUpdates =
      patch.source === 'orca-worker' && existing.source !== 'orca-worker'
        ? true
        : patch.source === existing.source
          ? patch.updatedAt >= existing.updatedAt
          : existing.source === 'orca-worker'
            ? false
            : patch.updatedAt > existing.updatedAt
    if (authoritativelyUpdates) {
      existing.updatedAt = Math.max(existing.updatedAt, patch.updatedAt)
      existing.state = patch.state
    } else if (patch.updatedAt > existing.updatedAt) {
      existing.updatedAt = patch.updatedAt
    }
    if (patch.liveness) existing.liveness = patch.liveness
    for (const a of aliases) {
      const cur = aliasMap.get(a)
      if (!cur || !cur.dispatchId || !existing.dispatchId || existing.updatedAt >= cur.updatedAt) aliasMap.set(a, existing)
    }
    return existing
  }

  const killedTasks = new Set<string>()
  const killedConvs = new Set<string>()
  let lastTurnKillAllSeq = -1
  for (const item of journal.items) {
    if (item.kind !== 'tool-call') continue
    const name = String(item.body.name || '')
    const inp = (item.body.input && typeof item.body.input === 'object' ? item.body.input : {}) as Record<string, unknown>
    if (name === 'manage_subagents') {
      const action = String(inp.Action || inp.action || '')
      if (action === 'kill_all') lastTurnKillAllSeq = Math.max(lastTurnKillAllSeq, item.sequence)
      if (action === 'kill' && Array.isArray(inp.ConversationIds)) {
        for (const c of inp.ConversationIds) {
          const m = String(c).match(UUID_EXTRACT_RE)
          if (m) killedConvs.add(m[1])
        }
      }
    } else if (name === 'manage_task') {
      const action = String(inp.Action || inp.action || '')
      const tid = String(inp.TaskId || inp.taskId || '').trim()
      if (action === 'kill' && tid) killedTasks.add(tid)
    }
  }

  const agyChron = [...parentBindings.pairsNewestFirst].reverse()
  const unpairedSet = new Set(parentBindings.unpairedCallIds ?? [])
  const unpairedTailCount = Math.max(0, Number(parentBindings.unpairedCount ?? 0))
  const turnRunning = isTurnRunning(journal.currentTurn)
  const usedChildIds = new Set<string>()
  const matchedChildBySeq = new Map<number, string>()
  const subagentItems: Array<{
    item: ParsedJournalItem
    rule: NonNullable<ReturnType<typeof matchSubagentToolRule>>
    inp: Record<string, unknown>
    out: Record<string, unknown> | undefined
    outStr: string
    callId: string
    hasExplicitCallId: boolean
    toolState: string
    launchedAt: number
    killedBySeq: boolean
  }> = []

  for (const item of journal.items) {
    if (item.kind !== 'tool-call') continue
    const name = String(item.body.name || '')
    const rule = matchSubagentToolRule(name)
    if (!rule) continue
    const inp = (item.body.input && typeof item.body.input === 'object' ? item.body.input : {}) as Record<string, unknown>
    const out = item.body.output && typeof item.body.output === 'object' ? (item.body.output as Record<string, unknown>) : undefined
    const outStr = typeof item.body.output === 'string' ? item.body.output : out ? JSON.stringify(out) : ''
    const hasExplicitCallId = typeof item.body.callId === 'string' && item.body.callId.trim().length > 0
    const callId = hasExplicitCallId ? String(item.body.callId).trim() : `call-${item.sequence}`
    const toolState = String(item.body.state || 'running').toLowerCase()
    const launchedAt = item.observedAt || journal.lastActivityAt || now
    const killedBySeq = lastTurnKillAllSeq >= 0 && item.sequence < lastTurnKillAllSeq
    subagentItems.push({ item, rule, inp, out, outStr, callId, hasExplicitCallId, toolState, launchedAt, killedBySeq })

    const outUuidMatch = outStr.match(/"(?:conversationId|sessionId)"\s*:\s*"([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})"/i)
      || (typeof out?.conversationId === 'string' ? out.conversationId.match(UUID_EXTRACT_RE) : null)
    if (outUuidMatch) {
      matchedChildBySeq.set(item.sequence, outUuidMatch[1])
      usedChildIds.add(outUuidMatch[1])
    } else if (name === 'invoke_subagent' && hasExplicitCallId) {
      const byCallId = agyChron.find((b) => !usedChildIds.has(b.childId) && b.callId === callId)
      if (byCallId) {
        matchedChildBySeq.set(item.sequence, byCallId.childId)
        usedChildIds.add(byCallId.childId)
      }
    }
  }

  const unmatchedInvoke = subagentItems.filter(
    (entry) =>
      String(entry.item.body.name || '') === 'invoke_subagent' &&
      !matchedChildBySeq.has(entry.item.sequence) &&
      !(entry.toolState === 'running' && turnRunning) &&
      !(entry.hasExplicitCallId && unpairedSet.has(entry.callId))
  )
  const rawUnkilled = unmatchedInvoke.filter((entry) => !entry.killedBySeq)
  const unmatchedUnkilled = unpairedTailCount > 0 ? rawUnkilled.slice(0, Math.max(0, rawUnkilled.length - unpairedTailCount)) : rawUnkilled
  const unmatchedKilled = unmatchedInvoke.filter((entry) => entry.killedBySeq)
  const minUnkilledLaunch = unmatchedUnkilled.reduce((m, e) => (e.launchedAt > 0 && (m === 0 || e.launchedAt < m) ? e.launchedAt : m), 0)
  const settledBeforeLaunch = (childId: string, refTs: number): boolean => {
    if (refTs <= 0) return false
    const tr = inspectChild(childId, { launchedAt: 0, now, killed: false })
    return Boolean(tr && tr.state !== 'working' && tr.mtimeMs > 0 && tr.mtimeMs < refTs - 1500)
  }
  const unkilledCandidates = agyChron.filter((b) => !usedChildIds.has(b.childId) && !b.killed && !settledBeforeLaunch(b.childId, minUnkilledLaunch))
  const unkilledTail = unmatchedUnkilled.length > 0 ? unkilledCandidates.slice(-unmatchedUnkilled.length) : []
  for (let i = 0; i < unmatchedUnkilled.length; i += 1) {
    const entry = unmatchedUnkilled[i]
    const cand = unkilledTail.find((b) =>
      !usedChildIds.has(b.childId) &&
      !(entry.hasExplicitCallId && b.callId && b.callId !== entry.callId) &&
      !settledBeforeLaunch(b.childId, entry.launchedAt)
    )
    if (cand) {
      matchedChildBySeq.set(entry.item.sequence, cand.childId)
      usedChildIds.add(cand.childId)
    }
  }
  const killedCandidates = [
    ...agyChron.filter((b) => !usedChildIds.has(b.childId) && b.killed),
    ...agyChron.filter((b) => !usedChildIds.has(b.childId) && !b.killed)
  ]
  for (let i = 0; i < unmatchedKilled.length && i < killedCandidates.length; i += 1) {
    const cid = killedCandidates[i].childId
    matchedChildBySeq.set(unmatchedKilled[i].item.sequence, cid)
    usedChildIds.add(cid)
  }

  for (const entry of subagentItems) {
    const { item, rule, inp, out, callId, toolState, launchedAt, killedBySeq } = entry
    const name = String(item.body.name || '')
    const childUuid = matchedChildBySeq.get(item.sequence)
    const dispatchId = typeof out?.dispatchId === 'string' ? out.dispatchId : typeof inp.dispatchId === 'string' ? inp.dispatchId : undefined
    const role = cleanRole(inp.Role || inp.role || inp.subagent_type || inp.description || inp.TypeName, name)
    const modelOrType = cleanRole(inp.Model || inp.model || inp.TypeName || inp.subagent_type, '')
    const killed = Boolean(killedBySeq || (childUuid && (killedConvs.has(childUuid) || agyChron.find((b) => b.childId === childUuid)?.killed)))

    let state: SessionSubagentItem['state'] = 'working'
    let latestAction: string | undefined
    let finalReport: string | undefined
    let updatedAt = launchedAt

    if (killed) {
      state = 'done'
      latestAction = '已被主会话终止'
    } else if (childUuid && rule.source === 'agy-subagent') {
      const tr = inspectChild(childUuid, { launchedAt, now, killed })
      if (tr) {
        state = tr.state
        latestAction = tr.latestAction
        if (tr.state !== 'working' && tr.latestAction) finalReport = tr.latestAction
        if (tr.updatedAt) updatedAt = Math.max(updatedAt, tr.updatedAt)
      }
    } else if (toolState === 'failed' || toolState === 'error') {
      state = 'failed'
      latestAction = typeof out?.error === 'string' ? sanitizeSessionText(out.error).slice(0, 80) : '执行失败'
    } else if (rule.asyncFireAndForget || inp.run_in_background === true) {
      const hasTerminalOutput = Boolean(out && typeof out.status === 'string' && /^(completed|done|failed|error)$/i.test(out.status))
      if (hasTerminalOutput) {
        state = /fail|err/i.test(String(out?.status)) ? 'failed' : 'done'
      } else {
        const waitingRecent = launchedAt > 0 && now - launchedAt < PHASE_THRESHOLDS.missingTranscriptWaitMs
        state = toolState === 'running' || waitingRecent ? 'working' : 'done'
      }
      latestAction = state === 'working' ? sanitizeSessionText(String(inp.Prompt || inp.description || '后台运行中')).slice(0, 80) : undefined
    } else if (toolState === 'completed' || toolState === 'done') {
      state = 'done'
    } else {
      state = 'working'
      latestAction = sanitizeSessionText(String(inp.description || inp.prompt || '正在执行')).slice(0, 80)
    }

    const childFact = childUuid ? facts.bySessionId.get(childUuid) : dispatchId ? facts.byDispatchId.get(dispatchId) : undefined
    if (childFact && !killed) {
      state = childFact.rawStatus === 'failed' ? 'failed' : mapFactState(childFact.uiState)
      updatedAt = Math.max(updatedAt, childFact.updatedAt)
      const notes = factNotes(childFact, state)
      if (notes.latestAction) latestAction = notes.latestAction
      if (notes.finalReport) finalReport = notes.finalReport
    }

    upsert(
      { sessionId: childFact?.sessionId, dispatchId: dispatchId || childFact?.dispatchId, childSessionId: childUuid, toolCallId: callId },
      {
        source: childFact ? 'orca-worker' : rule.source,
        role: childFact?.title || role,
        ...(modelOrType ? { modelOrType } : {}),
        state,
        ...factNotes(childFact, state),
        ...(journal.inlineFrontendActive && (name === 'invoke_subagent' || name === 'run_workflow') ? { suspectedSubcontract: true } : {}),
        ...(latestAction ? { latestAction } : {}),
        ...(finalReport ? { finalReport } : {}),
        ...(childUuid ? { childSessionId: childUuid } : childFact?.sessionId ? { childSessionId: childFact.sessionId } : {}),
        ...(dispatchId || childFact?.dispatchId ? { dispatchId: dispatchId || childFact?.dispatchId } : {}),
        ...(childFact?.taskId ? { taskId: childFact.taskId } : {}),
        parentSessionId: journal.sessionId,
        toolCallId: callId,
        startedAt: launchedAt,
        updatedAt
      }
    )
  }

  // Carry over still-running async Agy subagents launched earlier in the same parent transcript
  for (const b of agyChron) {
    if (usedChildIds.has(b.childId) || b.killed || killedConvs.has(b.childId)) continue
    const tr = inspectChild(b.childId, { launchedAt: 0, now, killed: false })
    if (tr && tr.state === 'working') {
      upsert(
        { childSessionId: b.childId },
        {
          source: 'agy-subagent',
          role: b.role || 'Agy 子代理',
          state: 'working',
          ...(tr.latestAction ? { latestAction: tr.latestAction } : {}),
          childSessionId: b.childId,
          parentSessionId: journal.sessionId,
          updatedAt: tr.updatedAt || now
        }
      )
    }
  }

  for (const item of journal.agentStarts) {
    const dispatchId = typeof item.body.dispatchId === 'string' ? item.body.dispatchId.trim() : ''
    const worker = (item.body.worker && typeof item.body.worker === 'object' ? item.body.worker : {}) as Record<string, unknown>
    const party = (worker.party && typeof worker.party === 'object' ? worker.party : {}) as Record<string, unknown>
    const task = (item.body.task && typeof item.body.task === 'object' ? item.body.task : {}) as Record<string, unknown>
    const childSid = typeof party.orcaSessionId === 'string' ? party.orcaSessionId.trim() : undefined
    const termHandle = typeof party.terminalHandle === 'string' ? party.terminalHandle.trim() : undefined
    const taskId = typeof task.id === 'string' ? task.id.trim() : undefined
    const fact = (dispatchId ? facts.byDispatchId.get(dispatchId) : undefined) ?? (childSid ? facts.bySessionId.get(childSid) : undefined)
    const killed = Boolean((lastTurnKillAllSeq >= 0 && item.sequence < lastTurnKillAllSeq) || (taskId && killedTasks.has(taskId)))
    const sameRunningTurn = Boolean(
      item.turnItemId &&
      item.turnItemId === journal.currentTurn?.itemId &&
      turnRunning &&
      item.observedAt > 0 &&
      now - item.observedAt < 10 * 60_000
    )
    const state: SessionSubagentItem['state'] = killed
      ? 'done'
      : fact
        ? (fact.failed || fact.rawStatus === 'failed' ? 'failed' : mapFactState(fact.uiState))
        : (sameRunningTurn ? 'working' : 'done')

    upsert(
      { sessionId: childSid || fact?.sessionId, dispatchId: dispatchId || fact?.dispatchId },
      {
        source: 'orca-worker',
        role: fact?.title || cleanRole(worker.name || termHandle || dispatchId, '编排 Worker'),
        ...(typeof worker.agent === 'string' && worker.agent ? { modelOrType: sanitizeSessionText(worker.agent) } : {}),
        state,
        ...factNotes(fact, state),
        ...(childSid || fact?.sessionId ? { childSessionId: childSid || fact?.sessionId } : {}),
        ...(dispatchId || fact?.dispatchId ? { dispatchId: dispatchId || fact?.dispatchId } : {}),
        ...(taskId || fact?.taskId ? { taskId: taskId || fact?.taskId } : {}),
        parentSessionId: journal.sessionId,
        startedAt: fact?.startedAt || item.observedAt || now,
        updatedAt: fact?.updatedAt || item.observedAt || now
      }
    )
  }

  const parentFacts: OrchestrationDispatchFact[] = facts.byParentSessionId.get(journal.sessionId) ?? []
  for (const fact of parentFacts) {
    const isLiveFact = fact.uiState === 'working' || fact.uiState === 'waiting' || fact.uiState === 'blocked'
    const isRecent = fact.updatedAt > 0 && now - fact.updatedAt <= PHASE_THRESHOLDS.retainedWorkerMaxAgeMs
    const alreadySeen = aliasMap.has(`dispatch:${fact.dispatchId}`)
    if (!alreadySeen && !isLiveFact && !isRecent) continue
    const factState: SessionSubagentItem['state'] = fact.rawStatus === 'failed' ? 'failed' : mapFactState(fact.uiState)
    upsert(
      { sessionId: fact.sessionId, dispatchId: fact.dispatchId },
      {
        source: 'orca-worker',
        role: fact.title || fact.assigneeHandle || fact.dispatchId,
        state: factState,
        ...factNotes(fact, factState),
        ...(fact.sessionId ? { childSessionId: fact.sessionId } : {}),
        dispatchId: fact.dispatchId,
        taskId: fact.taskId,
        parentSessionId: journal.sessionId,
        startedAt: fact.startedAt,
        updatedAt: fact.updatedAt || now
      }
    )
  }

  // Orca 原生子代理卡片是跨 provider 的权威状态：覆盖转录启发式推断，并给出结束后的最终报告。
  const nativeSource = nativeSourceOf(journal.provider)
  for (const item of journal.nativeSubagents ?? []) {
    const block = readNativeSubagentBlock(item)
    if (!block) continue
    let state = mapNativeState(block.state, block.settledAt)
    if ((state === 'working' || state === 'waiting') && (killedConvs.has(block.id) || lastTurnKillAllSeq > item.sequence)) state = 'done'
    const updatedAt = Math.max(block.startedAt || 0, block.settledAt || 0, item.observedAt || 0) || now
    const live = state === 'working' || state === 'waiting'
    const rec = upsert(
      { childSessionId: block.id },
      {
        source: nativeSource,
        role: block.label || '子代理',
        state,
        ...(live && block.lastMessage ? { latestAction: block.lastMessage.slice(0, 120) } : {}),
        ...(!live && block.lastMessage ? { finalReport: block.lastMessage } : {}),
        childSessionId: block.id,
        parentSessionId: journal.sessionId,
        ...(block.startedAt ? { startedAt: block.startedAt } : {}),
        updatedAt
      }
    )
    if (rec.source !== 'orca-worker') {
      rec.state = state
      rec.updatedAt = Math.max(rec.updatedAt, updatedAt)
      if (block.label && GENERIC_ROLES.has(rec.role)) rec.role = block.label
      if (!live) delete rec.latestAction
    }
  }

  const isLiveState = (st: SessionSubagentItem['state']): boolean => st === 'working' || st === 'waiting'
  const live = records.filter((r) => isLiveState(r.state)).sort((a, b) => b.updatedAt - a.updatedAt)
  const ended = records.filter((r) => !isLiveState(r.state)).sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 5)
  return { subagents: [...live, ...ended], liveSubagents: live }
}
