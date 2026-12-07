import { record } from './agent-roles.ts'
import type { SessionPlanSummary, SessionStepItem, SessionToolTrailItem } from './protocol-session.ts'
import { sanitizeSessionText, stripWorkspacePrefix, type ParsedJournalItem, type SessionJournalSnapshot } from './session-journal.ts'
import { MONITOR_TOOL_NAMES, PLAN_TOOL_RULES, isSearchToolName, matchSubagentToolRule } from './session-signals.ts'

export function normalizeStepStatus(raw: unknown): SessionStepItem['status'] {
  const v = String(raw || '').toLowerCase()
  if (v === 'completed' || v === 'done') return 'done'
  if (v === 'in_progress' || v === 'working' || v === 'running') return 'in_progress'
  if (v === 'failed' || v === 'error') return 'failed'
  if (v === 'skipped') return 'skipped'
  return 'pending'
}

export function normalizeToolState(raw: unknown): 'running' | 'completed' | 'failed' {
  const v = String(raw || '').toLowerCase()
  if (v === 'failed' || v === 'error') return 'failed'
  if (v === 'completed' || v === 'done' || v === 'settled') return 'completed'
  return 'running'
}

export function summarizeToolCall(name: string, input: Record<string, unknown>, workspacePath?: string): string {
  const p = input.Path ?? input.path ?? input.file ?? input.filePath ?? input.TargetFile
  if (typeof p === 'string' && p.trim()) {
    const start = typeof input.StartLine === 'number' ? input.StartLine : undefined
    const end = typeof input.EndLine === 'number' ? input.EndLine : undefined
    const rng = start ? `:${start}${end && end !== start ? `-${end}` : ''}` : ''
    return sanitizeSessionText(`${stripWorkspacePrefix(p.trim(), workspacePath)}${rng}`).slice(0, 96)
  }
  const cmd = input.command ?? input.cmd ?? input.CommandLine
  if (typeof cmd === 'string' && cmd.trim()) {
    let s = sanitizeSessionText(cmd)
    if (s.startsWith("@'")) return 'node 内联脚本'
    for (let i = 0; i < 5; i += 1) {
      const prev = s
      s = s
        .replace(/^\$ErrorActionPreference\s*=\s*(?:'[^']*'|"[^"]*"|\w+)\s*;?\s*/i, '')
        .replace(/^\$(?:env:)?[A-Za-z_]\w*\s*=\s*(?:'[^']*'|"[^"]*")\s*;?\s*/, '')
        .replace(/^cmd\.exe\s+\/c\s+/i, '')
        .trim()
      if (s === prev) break
    }
    s = s.replace(/&\s+(?:\$orca|'[^']*orca\.cmd'|"[^"]*orca\.cmd")/gi, 'orca')
    s = s.replace(/['"]?([a-zA-Z]:[\\/][^\s'"]+)['"]?/g, (_m, p1) => stripWorkspacePrefix(p1, workspacePath))
    return s.slice(0, 96)
  }
  const query = input.query ?? input.pattern ?? input.Pattern
  if (typeof query === 'string' && query.trim()) return sanitizeSessionText(query).slice(0, 96)
  return sanitizeSessionText(String(input.toolSummary || input.Description || input.description || name || '工具调用')).slice(0, 96)
}

interface PlanAcc {
  steps: SessionStepItem[]
  source?: SessionPlanSummary['source']
  updatedAt: number
  turnItemId?: string
}

function applyPlanToolItems(items: ParsedJournalItem[]): PlanAcc | null {
  let steps: SessionStepItem[] = []
  let source: SessionPlanSummary['source'] | undefined
  let updatedAt = 0
  let turnItemId: string | undefined
  let touched = false

  for (const item of items) {
    if (item.kind !== 'tool-call') continue
    const name = String(item.body.name || '')
    const rule = PLAN_TOOL_RULES[name]
    if (!rule) continue
    const input = record(item.body.input) ?? {}
    const output = record(item.body.output) ?? {}
    const obsAt = item.observedAt || Date.now()

    if (rule.mode === 'replace' && rule.arrayKey) {
      let rawArr: unknown = input[rule.arrayKey]
      if (typeof rawArr === 'string') {
        try { rawArr = JSON.parse(rawArr) } catch { rawArr = null }
      }
      if (!Array.isArray(rawArr)) continue
      const parsed: SessionStepItem[] = []
      for (const entry of rawArr) {
        const rec = record(entry)
        if (!rec) continue
        const title = sanitizeSessionText(String(rec.title ?? rec.content ?? rec.step ?? ''))
        if (!title) continue
        parsed.push({
          ...(typeof rec.id === 'string' ? { id: rec.id } : {}),
          title,
          status: normalizeStepStatus(rec.status)
        })
      }
      steps = parsed
      source = rule.source
      updatedAt = obsAt
      turnItemId = item.turnItemId
      touched = true
      continue
    }

    if (rule.mode === 'upsert') {
      const title = sanitizeSessionText(String(input.subject ?? input.title ?? input.description ?? ''))
      if (!title) continue
      const id = String(input.taskId ?? output.taskId ?? output.id ?? input.id ?? `task-${item.sequence}`)
      const status = normalizeStepStatus(input.status ?? 'pending')
      const idx = steps.findIndex((s) => s.id === id)
      const nextStep: SessionStepItem = { id, title, status }
      if (idx >= 0) steps[idx] = nextStep
      else steps.push(nextStep)
      source = source || rule.source
      updatedAt = obsAt
      turnItemId = item.turnItemId
      touched = true
      continue
    }

    if (rule.mode === 'patch') {
      const id = String(input.taskId ?? input.id ?? '').trim()
      const rawStatus = String(input.status || '').toLowerCase()
      const idx = id ? steps.findIndex((s) => s.id === id) : -1
      if (rawStatus === (rule.deleteStatus || 'deleted')) {
        if (idx < 0) continue
        steps.splice(idx, 1)
        updatedAt = obsAt
        turnItemId = item.turnItemId
        touched = true
        continue
      }
      if (idx >= 0) {
        const cur = steps[idx]
        const nextTitle = input.subject || input.title ? sanitizeSessionText(String(input.subject ?? input.title)) : cur.title
        const nextStatus = input.status !== undefined ? normalizeStepStatus(input.status) : cur.status
        steps[idx] = { ...cur, title: nextTitle, status: nextStatus }
        updatedAt = obsAt
        turnItemId = item.turnItemId
        touched = true
      }
    }
  }

  return touched ? { steps, source, updatedAt, turnItemId } : null
}

function finalizePlanSteps(
  steps: SessionStepItem[],
  opts: { fromPriorTurn: boolean; interrupted: boolean; failedOutcome: boolean; sessionActive: boolean }
): { steps: SessionStepItem[]; paused: boolean } {
  const paused = Boolean(
    (opts.fromPriorTurn && !opts.sessionActive) || opts.interrupted || (!opts.sessionActive && steps.some((s) => s.status === 'in_progress'))
  )
  const out = steps.map((s) => {
    if (s.status !== 'in_progress') return s
    if (opts.failedOutcome) return { ...s, status: 'failed' as const }
    if (opts.interrupted || opts.fromPriorTurn || !opts.sessionActive) return { ...s, status: 'pending' as const }
    return s
  })
  return { steps: out, paused }
}

export function buildSessionPlanAndTools(
  journal: SessionJournalSnapshot,
  opts: { workspacePath?: string; sessionActive: boolean; now?: number }
): { plan: SessionPlanSummary | null; recentTools: SessionToolTrailItem[]; runningToolCount: number } {
  const turn = journal.currentTurn
  const interrupted = Boolean(turn && (turn.lifecycleState === 'interrupted' || turn.outcome === 'cancellation'))
  const failedOutcome = Boolean(turn && turn.outcome === 'failure')

  const acc = applyPlanToolItems(journal.planItems)
  const planTurnItemId = acc?.turnItemId ?? turn?.itemId
  const fromPriorTurn = Boolean(planTurnItemId && turn?.itemId && planTurnItemId !== turn.itemId)
  const now = opts.now ?? Date.now()
  const stale = Boolean(acc && !opts.sessionActive && now - (acc.updatedAt || journal.lastActivityAt) > 86_400_000)
  const nextTurnAt = fromPriorTurn ? (journal.nextTurnAfterPlanAt ?? turn?.requestedAt ?? turn?.startedAt ?? turn?.observedAt ?? journal.lastActivityAt) : 0
  const completed = acc?.steps.every(step => step.status === 'done' || step.status === 'skipped')
  const expired = completed && nextTurnAt > 0 && now - nextTurnAt > 600_000 && !stale

  let plan: SessionPlanSummary | null = null
  if (acc && acc.steps.length > 0 && !expired) {
    const fin = finalizePlanSteps(acc.steps, { fromPriorTurn, interrupted, failedOutcome, sessionActive: opts.sessionActive })
    const doneCount = fin.steps.filter((s) => s.status === 'done' || s.status === 'skipped').length
    plan = {
      planSource: 'local',
      ...(stale ? { stale: true } : {}),
      sessionId: journal.sessionId,
      sessionTitle: journal.title,
      provider: journal.provider,
      ...(planTurnItemId ? { turnItemId: planTurnItemId } : {}),
      ...(acc.source ? { source: acc.source } : {}),
      ...(fromPriorTurn ? { fromPriorTurn: true } : {}),
      ...(fin.paused ? { paused: true } : {}),
      steps: fin.steps,
      doneCount,
      totalCount: fin.steps.length,
      updatedAt: acc.updatedAt || journal.lastActivityAt || Date.now()
    }
  }

  const trailNewestFirst: SessionToolTrailItem[] = []
  let runningToolCount = 0

  for (let i = journal.items.length - 1; i >= 0; i -= 1) {
    const item = journal.items[i]
    if (item.kind !== 'tool-call') continue
    const name = String(item.body.name || 'tool')
    if (PLAN_TOOL_RULES[name] || matchSubagentToolRule(name)) continue
    const st = normalizeToolState(item.body.state)
    if (MONITOR_TOOL_NAMES.has(name) && st !== 'failed') continue
    if (st === 'running') runningToolCount += 1
    if (trailNewestFirst.length >= 8 && isSearchToolName(name)) continue

    const input = (item.body.input && typeof item.body.input === 'object' ? item.body.input : {}) as Record<string, unknown>
    const summary = summarizeToolCall(name, input, opts.workspacePath)
    const callId = String(item.body.callId || `tool-${item.sequence}`)
    const prev = trailNewestFirst[trailNewestFirst.length - 1]
    if (
      prev &&
      prev.name === name &&
      prev.state === 'completed' &&
      st === 'completed' &&
      isSearchToolName(name) &&
      (trailNewestFirst.length >= 2 || prev.summary === summary)
    ) {
      prev.count = (prev.count || 1) + 1
      prev.summary = prev.summary === summary ? `${summary} ×${prev.count}` : `${name} 等 ×${prev.count}`
      continue
    }
    if (trailNewestFirst.length < 8) {
      trailNewestFirst.push({
        id: callId,
        name,
        summary,
        state: st,
        ...(item.observedAt ? { updatedAt: item.observedAt } : {})
      })
    }
  }

  return { plan, recentTools: trailNewestFirst, runningToolCount }
}
