import { isValidAgentId, readRoleMarker, sanitizeModelId } from './agent-roles.ts'
import { parseRecordJson, sessionKey } from './orca-db.ts'
import type { AgentRoleProfile, OpenQuestion, WorktreeMode } from './protocol.ts'
import type { OrchestrationDispatchFact } from './orchestration-facts.ts'
import { sanitizeSessionText } from './session-journal.ts'
import type { AgentLiveRow } from './protocol.ts'

export function normalizeOrchestrationState(w: {
  state?: unknown
  workerState?: unknown
  status?: unknown
  stage?: unknown
  outcome?: unknown
  liveness?: unknown
  terminalState?: unknown
  hasOpenQuestion?: boolean
}): AgentLiveRow['state'] {
  if (w.hasOpenQuestion) return 'waiting'
  const rawState = String(w.state || w.workerState || w.status || '').toLowerCase()
  const stage = String(w.stage || '').toLowerCase()
  const outcome = String(w.outcome || '').toLowerCase()
  const liveness = String(w.liveness || '').toLowerCase()
  const termState = String(w.terminalState || '').toLowerCase()

  if (rawState === 'waiting' || rawState === 'blocked' || rawState === 'question' || rawState === 'awaiting_reply') {
    return 'waiting'
  }
  if (
    rawState === 'succeeded' || rawState === 'completed' || rawState === 'done' || rawState === 'failed' ||
    rawState === 'stopped' || rawState === 'released' || rawState === 'cancelled' || rawState === 'canceled' ||
    stage === 'settled' || stage === 'process_stopped' ||
    outcome === 'succeeded' || outcome === 'failed'
  ) {
    return 'done'
  }
  if (
    rawState === 'working' || rawState === 'running' || rawState === 'dispatched' || rawState === 'starting' ||
    rawState === 'ready' || rawState === 'active' || outcome === 'in_progress' ||
    (liveness === 'live' && termState !== 'released')
  ) {
    return 'working'
  }
  return 'unknown'
}

export function parseDbTimestampMs(raw: unknown): number {
  if (typeof raw === 'number') return Number.isFinite(raw) && raw > 0 ? raw : 0
  if (typeof raw !== 'string') return 0
  const s = raw.trim()
  if (!s) return 0
  if (/^\d+(?:\.\d+)?$/.test(s)) {
    const n = Number(s)
    return Number.isFinite(n) && n > 0 ? n : 0
  }
  const iso = /^\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}/.test(s) && !/[zZ]|[+-]\d{2}:?\d{2}$/.test(s)
    ? s.replace(/\s+/, 'T') + 'Z'
    : s
  const ms = Date.parse(iso)
  return Number.isFinite(ms) && ms > 0 ? ms : 0
}

const REPORT_MARKER_RE = /<!--\s*ORCA_REVIEW_JSON[\s\S]*?(?:-->|$)/gi

export function cleanReportText(raw: string): string {
  return sanitizeSessionText(String(raw || '').replace(REPORT_MARKER_RE, '').replace(/[\u0000-\u0008\u000e-\u001f\u007f]/g, '')).slice(0, 600)
}


export function textValue(raw: unknown): string { return typeof raw === 'string' ? raw.trim() : '' }
function stringArray(raw: unknown, max: number): string[] | undefined {
  let value = raw
  if (typeof value === 'string') try { value = JSON.parse(value) } catch { return }
  if (!Array.isArray(value) || !value.every(item => typeof item === 'string')) return
  return value.slice(0, max).map(item => sanitizeSessionText(item).slice(0, 2048)).filter(Boolean)
}
export interface DoneReport {
  dispatchId: string
  finalReport?: string
  filesModified?: string[]
  outcome?: string
}
export function parseDone(row: Record<string, unknown>): DoneReport | undefined {
  const payload = parseRecordJson(row.payload)
  const dispatchId = textValue(payload.dispatchId)
  if (!dispatchId) return
  return { dispatchId, finalReport: cleanReportText(textValue(row.body) || textValue(row.subject)) || undefined,
    filesModified: stringArray(payload.filesModified, 200), outcome: textValue(payload.outcome) || undefined }
}
function readLaunch(raw: unknown) {
  const fields = parseRecordJson(raw)
  const model = sanitizeModelId(fields.model) ?? undefined
  return { agent: isValidAgentId(fields.agent) ? fields.agent : undefined, model, effort: typeof fields.effort === 'string' ? fields.effort : undefined }
}
function readMode(raw: unknown): WorktreeMode | undefined {
  return raw === 'new-child' || raw === 'new-top-level' || raw === 'current' ? raw : textValue(raw) ? 'existing' : undefined
}
export function parseDispatch(row: Record<string, unknown>, roles: Record<string, AgentRoleProfile>, report?: DoneReport, question?: OpenQuestion): OrchestrationDispatchFact {
  const options = parseRecordJson(row.start_options)
  const launch = parseRecordJson(options.launch)
  const requested = readLaunch(launch.requested)
  const effective = readLaunch(launch.effective)
  const agent = effective.agent || requested.agent || ''
  const model = effective.model ?? requested.model
  const effort = effective.effort ?? requested.effort
  const spec = textValue(row.spec)
  const marker = readRoleMarker(spec)
  const hintedMode = marker?.mode || (spec.includes('ORCA_REVIEW_READONLY') ? 'diff-review' : 'implement')
  const matched = Object.values(roles).find(role => role.mode === hintedMode && role.agent === agent && role.model === model && role.effort === (effort ?? ''))
  const roleId = marker?.roleId || (hintedMode !== 'implement' ? hintedMode : matched?.id || 'implement-unknown')
  const role = Object.hasOwn(roles, roleId) ? roles[roleId] : undefined
  const rawStatus = textValue(row.dc_status).toLowerCase()
  const workerState = textValue(row.wd_state).toLowerCase() || undefined
  const workerStage = textValue(row.wd_stage).toLowerCase() || undefined
  const hasOpenQuestion = Boolean(question)
  const dispatchState = normalizeOrchestrationState({ state: rawStatus })
  const uiState = normalizeOrchestrationState({ state: dispatchState === 'done' ? rawStatus : workerState || rawStatus, stage: workerStage, outcome: report?.outcome, hasOpenQuestion })
  const startedAt = parseDbTimestampMs(row.dispatched_at ?? row.created_at)
  const updatedAt = Math.max(startedAt, ...[row.completed_at, row.wd_updated_at, row.progress_updated_at, row.last_heartbeat_at].map(parseDbTimestampMs))
  const depth = typeof row.depth === 'number' ? row.depth : undefined
  const creatorDispatchId = textValue(row.creator_dispatch_id) || undefined
  const failure = parseRecordJson(row.last_failure)
  const lastError = cleanReportText(textValue(row.last_error) || textValue(failure.message) || textValue(row.last_failure)).slice(0, 300)
  const opt = (value: unknown) => textValue(value) || undefined
  return {
    dispatchId: textValue(row.dispatch_id), taskId: textValue(row.task_id), runId: textValue(row.run_id),
    sessionId: sessionKey(textValue(row.assignee_orca_session_id)) || undefined, parentSessionId: sessionKey(textValue(row.creator_orca_session_id)) || undefined,
    title: cleanReportText(textValue(row.display_name) || textValue(row.task_title) || textValue(row.assignee_handle)) || undefined,
    roleId, roleMode: hintedMode, roleLabel: role?.label || '执行代理', roleShort: role?.short || '执', agent: agent || role?.agent || '', model, effort,
    worktreeId: opt(row.worktree_id), worktreeLabel: opt(options.name), worktreeMode: readMode(options.worktree),
    baseBranch: opt(options.baseBranch), setup: opt(options.setup), requested, effective,
    assigneeHandle: opt(row.assignee_handle), terminalHandle: opt(row.agent_terminal_handle),
    rawStatus, workerState, workerStage, uiState, failed: [report?.outcome, workerState, rawStatus].some(state => state === 'failed' || state === 'abandoned'), startedAt, updatedAt,
    creatorDispatchId, depth, retryOf: opt(row.retry_of_dispatch_id), followUpOf: opt(row.follow_up_of_dispatch_id), terminationReason: opt(row.termination_reason),
    taskParentId: opt(row.parent_id), deps: stringArray(row.deps, 200), spec,
    runObjective: cleanReportText(textValue(row.run_objective)) || undefined,
    runCoordinatorSessionId: sessionKey(textValue(row.run_coordinator_session_id)) || undefined,
    hasOpenQuestion, openQuestion: question, progressNote: cleanReportText(textValue(row.progress_note)).slice(0, 120) || undefined,
    finalReport: report?.finalReport, filesModified: report?.filesModified, outcome: report?.outcome, lastError: lastError || undefined,
    unauthorizedNested: (creatorDispatchId || (depth ?? 0) > 1) && (!role?.nested?.allow || (depth ?? 2) > (role.nested.maxDepth ?? 1)) ? true : undefined,
    forceParallelReason: marker?.extraTag === 'force-parallel' ? cleanReportText(spec.split('\n')[1] || '').replace(/^并行理由：/, '') || undefined : undefined
  }
}
