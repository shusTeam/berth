import { parseRecordJson, readColumns, sessionAddress, sessionKey, withReadDb } from './orca-db.ts'
import { record } from './agent-roles.ts'
import { defaultOrchestrationDbPath } from './orchestration-facts.ts'
import { matchesWorkspaceFilter } from './review-cli.ts'
import { defaultAgentDbPath } from './session-journal.ts'
import type { AgentRoleProfile, CostGuardConfig, OrchContext } from './protocol.ts'
import { DEFAULT_COST_GUARD } from './agent-roles.ts'

export const ORCH_MODEL_RE = /^gemini-pro-orchestrator(?:-[a-z0-9]+)*$/
function asText(raw: unknown): string | undefined { return typeof raw === 'string' && raw.trim() ? raw.trim() : undefined }
function isOrch(provider?: string, model?: string): boolean { return provider === 'antigravity' && Boolean(model && ORCH_MODEL_RE.test(model)) }
export interface OrchContextInput { callerSessionId?: string; workspaceId?: string; workspacePath?: string }
export interface OrchContextDeps { env?: NodeJS.ProcessEnv; sessionDbPath?: string; orchestrationDbPath?: string; now?: () => number }
export function readOrchContext(input: OrchContextInput, deps: OrchContextDeps = {}): OrchContext {
  const env = deps.env ?? process.env
  const id = sessionKey(input.callerSessionId || env.ORCA_AGENT_SESSION_ID || '')
  const context: OrchContext = {
    ...(id ? { callerSessionId: id } : {}),
    callerSource: input.callerSessionId ? 'explicit' : id ? 'env' : 'unknown',
    isOrch: null, phase: 'unknown', worker: { isWorker: /^structworker_/.test(env.ORCA_TERMINAL_HANDLE ?? ''), depth: 0 },
    confidence: 'unknown', reasons: []
  }
  if (context.worker.isWorker) context.worker.depth = 1
  try {
    withReadDb(deps.sessionDbPath ?? env.ORCA_PT_SESSION_DB_PATH ?? defaultAgentDbPath(), db => {
      let rows = id ? db.prepare('SELECT session_id, record_json FROM agent_session_records WHERE session_id IN (?, ?)').all(id, sessionAddress(id)) : input.workspaceId ? db.prepare(
        "SELECT session_id, record_json FROM agent_session_records WHERE json_valid(record_json) AND json_extract(record_json, '$.location.workspaceId') = ?"
      ).all(input.workspaceId) : []
      if (!id && !rows.length && input.workspacePath) {
        rows = db.prepare(
          "SELECT session_id, record_json FROM agent_session_records WHERE json_valid(record_json) AND json_extract(record_json, '$.location.workspaceId') IS NOT NULL ORDER BY rowid DESC LIMIT 200"
        ).all()
      }
      const profiles = rows.flatMap(row => {
        if (typeof row.session_id !== 'string') return []
        const rec = parseRecordJson(row.record_json)
        const locationId = asText(record(rec.location)?.workspaceId)
        if ((input.workspaceId || input.workspacePath) && locationId && !matchesWorkspaceFilter(locationId, input.workspaceId, input.workspacePath)) return []
        const lastTurn = record(rec.lastTurn)
        const provider = asText(rec.provider) ?? (id ? asText(env.ORCA_SHARED_TOOL_PROCESS_PROVIDER) : undefined)
        const model = asText(record(rec.options)?.model) ?? asText(lastTurn?.model) ?? asText(record(rec.launchedAccount)?.model)
        const rawAt = lastTurn?.at ?? lastTurn?.updatedAt ?? lastTurn?.startedAt
        const at = typeof rawAt === 'number' ? rawAt : typeof rawAt === 'string' ? Date.parse(rawAt) : 0
        const active = ['running', 'pending'].includes(String(lastTurn?.state)) || at >= (deps.now?.() ?? Date.now()) - 600_000
        return id || active ? [{ id: row.session_id, provider, model, isOrch: isOrch(provider, model) }] : []
      })
      if (!profiles.length) { context.reasons.push('caller_not_found'); return }
      // 工作区猜测只确认独立的非 orch 会话，不能代表可能在运行的 orch 发起授权。
      if (!id && profiles.some(row => row.isOrch)) { context.reasons.push('workspace_has_orch'); return }
      const profile = profiles[0]
      if (!id && profiles.length > 1) {
        context.isOrch = false
        context.reasons.push('workspace_multiple_non_orch')
        return
      }
      context.callerSessionId = sessionKey(profile.id)
      context.callerSource = id ? context.callerSource : 'workspace'
      context.confidence = id ? 'high' : 'low'
      context.isOrch = profile.isOrch
      if (profile.provider) context.provider = profile.provider
      if (profile.model) context.model = profile.model
      if (!id) context.reasons.push('caller_inferred_from_workspace')
      if (!profile.isOrch) return
      context.phase = 'planning'
      const cols = readColumns(db, 'journal_items')
      const sort = cols.has('ordinal') ? 'ordinal' : 'sequence'
      const hidden = cols.has('hidden') ? 'AND hidden = 0' : ''
      const state = db.prepare('SELECT epoch FROM journal_chat_state WHERE session_id = ? ORDER BY last_activity_at DESC LIMIT 1').get(profile.id)
      if (typeof state?.epoch !== 'string') return
      const phase = db.prepare(
        "SELECT sequence, json_extract(payload_json, '$.body.name') AS name, json_extract(payload_json, '$.body.state') AS state FROM journal_items WHERE session_id = ? AND epoch = ? " + hidden +
        " AND kind = 'tool-call' AND json_valid(payload_json) AND json_extract(payload_json, '$.body.name') IN ('enter_plan_mode', 'exit_plan_mode') ORDER BY " + sort + ' DESC LIMIT 1'
      ).get(profile.id, state.epoch)
      if (typeof phase?.sequence === 'number') context.phaseSeq = phase.sequence
      if (phase?.name === 'exit_plan_mode' && !['running', 'failed', 'pending'].includes(String(phase.state))) context.phase = 'executing'
    })
  } catch {
    context.reasons.push('session_db_unavailable')
    context.phase = 'unknown'
    context.isOrch = null
  }
  const session = context.callerSessionId
  if (session) {
    try {
      withReadDb(deps.orchestrationDbPath ?? env.ORCA_PT_ORCHESTRATION_DB_PATH ?? defaultOrchestrationDbPath(), db => {
        const cols = readColumns(db, 'dispatch_contexts')
        const depth = cols.has('depth') ? 'depth' : 'NULL AS depth'
        const row = db.prepare('SELECT id, ' + depth + ' FROM dispatch_contexts WHERE assignee_orca_session_id IN (?, ?) ORDER BY created_at DESC LIMIT 1').get(session, sessionAddress(session))
        if (typeof row?.id === 'string') context.worker = { isWorker: true, depth: typeof row.depth === 'number' && row.depth > 0 ? row.depth : 1, creatorDispatchId: row.id }
      })
    } catch { context.reasons.push('orchestration_db_unavailable') }
  }
  return context
}

export interface DispatchFlags {
  forceParallel?: boolean
  reason?: string
  allowPremium?: boolean
  costGuard?: CostGuardConfig
  targetAgent?: string
  targetModel?: string
}
export function evaluateDispatchPolicy(role: AgentRoleProfile, effectiveAgent: string, effectiveModel: string, orchCtx: OrchContext, flags: DispatchFlags = {}) {
  const reject = (code: string, exitCode = 2) => ({ ok: false as const, code, exitCode })
  if (flags.forceParallel && Array.from(flags.reason?.trim() ?? '').length < 4) return reject('force_reason_required', 1)
  if (orchCtx.worker.isWorker) {
    if (!role.nested?.allow) return reject('nested_dispatch_blocked')
    if (orchCtx.worker.depth + 1 > (role.nested.maxDepth ?? 1)) return reject('depth_exceeded')
  }
  const whenOrch = role.whenOrch ?? (role.id === 'frontend' ? 'inline-preferred' : 'dispatch')
  if (role.mode === 'implement') {
    if (orchCtx.isOrch) {
      if (whenOrch === 'inline-only') return reject('orch_inline_only')
      if (!flags.forceParallel && (whenOrch === 'inline-preferred' || (role.id === 'frontend' && orchCtx.phase === 'executing'))) return reject('orch_inline_preferred')
    } else if (orchCtx.isOrch === null && (whenOrch === 'inline-only' || (!flags.forceParallel && (role.id === 'frontend' || whenOrch !== 'dispatch')))) {
      return reject(orchCtx.reasons.includes('session_db_unavailable') ? 'orch_probe_unavailable' : 'orch_caller_unknown', 3)
    }
  }
  const cost = flags.costGuard ?? DEFAULT_COST_GUARD
  if (!cost.premiumFreeModes.includes(role.mode)) {
    if (cost.premiumAgents.includes(role.agent) && !role.premiumAck) return reject('premium_ack_required')
    if (cost.premiumAgents.includes(effectiveAgent) && (effectiveAgent !== role.agent || effectiveModel !== role.model) && !flags.allowPremium) return reject('premium_agent_blocked')
  }
  const sameModelReview = role.mode !== 'implement' && effectiveAgent === (flags.targetAgent ?? orchCtx.provider) && Boolean(effectiveModel) && effectiveModel === (flags.targetModel ?? orchCtx.model)
  return { ok: true as const, warnings: sameModelReview ? ['same_model_review'] : [] }
}
