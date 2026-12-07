import { statSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { AgentLiveRow, AgentRoleProfile, OpenQuestion, OrchestrationSnapshot, SubagentTaskRow } from './protocol.ts'
import { BUILTIN_ROLES, readInlineMarker } from './agent-roles.ts'
import { readColumns, sessionKey, withReadDb } from './orca-db.ts'
import { defaultAgentDbPath, statDbStamp, type SqliteDb } from './session-journal.ts'
import { cleanReportText, parseDbTimestampMs, parseDispatch, parseDone, textValue, type DoneReport } from './orchestration-facts-parse.ts'
export { cleanReportText, normalizeOrchestrationState, parseDbTimestampMs } from './orchestration-facts-parse.ts'

export type OrchestrationDispatchFact = Omit<SubagentTaskRow, 'state' | 'title'> & {
  title?: string
  assigneeHandle?: string
  workerState?: string
  workerStage?: string
  uiState: AgentLiveRow['state']
  failed?: boolean
  creatorDispatchId?: string
  depth?: number
  retryOf?: string
  followUpOf?: string
  terminationReason?: string
  taskParentId?: string
  spec?: string
  setup?: string
  requested?: { agent?: string; model?: string; effort?: string }
  effective?: { agent?: string; model?: string; effort?: string }
}
export interface OrchestrationRunFact {
  id: string
  objective: string
  coordinatorSessionId: string
  updatedAt: number
  tasks: { id: string; title: string; status: string }[]
}
export interface OrchestrationFacts {
  available: boolean
  stamp: string
  mtimeMs: number
  byDispatchId: ReadonlyMap<string, OrchestrationDispatchFact>
  bySessionId: ReadonlyMap<string, OrchestrationDispatchFact>
  byParentSessionId: ReadonlyMap<string, OrchestrationDispatchFact[]>
  runs?: OrchestrationRunFact[]
  error?: string
}
export function defaultOrchestrationDbPath(): string {
  const override = process.env.ORCA_PT_ORCHESTRATION_DB_PATH?.trim()
  if (override) return override
  const base = process.platform === 'win32' ? process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming')
    : process.platform === 'darwin' ? path.join(os.homedir(), 'Library', 'Application Support') : path.join(os.homedir(), '.config')
  return path.join(base, 'orca', 'orchestration.db')
}
export const EMPTY_ORCHESTRATION_FACTS: OrchestrationFacts = {
  available: false, stamp: '0', mtimeMs: 0, byDispatchId: new Map(), bySessionId: new Map(), byParentSessionId: new Map()
}
const SETTLED = "'succeeded','completed','done','failed','stopped','released','cancelled','canceled','abandoned'"
const WINDOW_MS = 14 * 86_400_000
const ROLES_DEFAULT = BUILTIN_ROLES
type FactsCache = { key: string; identity: string; seq: number; reports: Map<string, DoneReport>; facts: OrchestrationFacts; inline?: { key: string; facts: OrchestrationFacts } }
const caches = new Map<string, FactsCache>()

function readReports(db: SqliteDb, sameFile: boolean, past?: FactsCache) {
  const reports = new Map<string, DoneReport>()
  if (!readColumns(db, 'messages').has('sequence')) return { reports, seq: 0 }
  const latest = db.prepare('SELECT MAX(sequence) AS seq FROM messages').get()?.seq
  const seq = Number(latest ?? 0)
  const after = sameFile && past && seq >= past.seq ? past.seq : 0
  if (after && past) for (const entry of past.reports) reports.set(...entry)
  for (const row of db.prepare("SELECT subject, body, payload FROM messages WHERE type = 'worker_done' AND sequence > ? ORDER BY sequence ASC").all(after)) {
    const report = parseDone(row)
    if (!report) continue
    reports.delete(report.dispatchId)
    reports.set(report.dispatchId, report)
    if (reports.size > 500) {
      const oldest = reports.keys().next().value
      if (oldest) reports.delete(oldest)
    }
  }
  return { reports, seq }
}
function readQuestions(db: SqliteDb): Map<string, OpenQuestion> {
  const questions = new Map<string, OpenQuestion>()
  if (!readColumns(db, 'question_threads').has('dispatch_id')) return questions
  const join = readColumns(db, 'messages').has('id')
  const rows = db.prepare(
    'SELECT q.dispatch_id, q.message_id, q.created_at, ' + (join ? 'm.subject, m.body' : 'NULL AS subject, NULL AS body') +
    ' FROM question_threads q ' + (join ? 'LEFT JOIN messages m ON m.id = q.message_id ' : '') +
    " WHERE q.answered_at IS NULL AND q.closed_at IS NULL AND LOWER(COALESCE(q.status, '')) NOT IN ('answered','closed','done') ORDER BY q.created_at ASC"
  ).all()
  for (const row of rows) {
    if (typeof row.dispatch_id !== 'string' || typeof row.message_id !== 'string') continue
    questions.set(row.dispatch_id, { messageId: row.message_id, subject: cleanReportText(textValue(row.subject)), body: cleanReportText(textValue(row.body)), createdAt: parseDbTimestampMs(row.created_at) })
  }
  return questions
}
function readRuns(db: SqliteDb): OrchestrationRunFact[] {
  const cols = readColumns(db, 'runs')
  if (!cols.has('coordinator_orca_session_id')) return []
  const runRows = db.prepare('SELECT id, objective, coordinator_orca_session_id, updated_at FROM runs WHERE coordinator_orca_session_id IS NOT NULL ' + (cols.has('status') ? "AND LOWER(COALESCE(status,'')) NOT IN (" + SETTLED + ') ' : '') + 'ORDER BY updated_at DESC').all()
  const allTasks = db.prepare('SELECT id, run_id, task_title, display_name, status FROM tasks ORDER BY created_at, id').all()
  const byRun = new Map<string, OrchestrationRunFact['tasks']>()
  for (const task of allTasks) {
    if (typeof task.id !== 'string' || typeof task.run_id !== 'string') continue
    const items = byRun.get(task.run_id) ?? []
    items.push({ id: task.id, title: cleanReportText(textValue(task.display_name) || textValue(task.task_title)), status: textValue(task.status).toLowerCase() })
    byRun.set(task.run_id, items)
  }
  return runRows.flatMap(row => {
    if (typeof row.id !== 'string' || typeof row.coordinator_orca_session_id !== 'string') return []
    const tasks = byRun.get(row.id) ?? []
    if (!tasks.some(task => !SETTLED.includes("'" + task.status + "'"))) return []
    return [{ id: row.id, coordinatorSessionId: sessionKey(row.coordinator_orca_session_id), objective: cleanReportText(textValue(row.objective)), updatedAt: parseDbTimestampMs(row.updated_at), tasks }]
  })
}
function readDispatches(db: SqliteDb, now: number) {
  const dc = readColumns(db, 'dispatch_contexts'), wd = readColumns(db, 'worker_dispatches'), t = readColumns(db, 'tasks'), run = readColumns(db, 'runs')
  const opt = (table: string, columns: Set<string>, name: string, alias = name) => (columns.has(name) ? table + '.' + name : 'NULL') + ' AS ' + alias
  const extras = [opt('wd', wd, 'state', 'wd_state'), opt('wd', wd, 'stage', 'wd_stage'), opt('wd', wd, 'updated_at', 'wd_updated_at'),
    ...['start_options', 'last_error', 'worktree_id', 'agent_terminal_handle'].map(name => opt('wd', wd, name)),
    ...['creator_dispatch_id', 'depth', 'retry_of_dispatch_id', 'follow_up_of_dispatch_id', 'termination_reason', 'last_failure', 'progress_note', 'progress_updated_at'].map(name => opt('dc', dc, name)),
    ...['display_name', 'task_title', 'spec', 'deps', 'parent_id'].map(name => opt('t', t, name)),
    opt('r', run, 'objective', 'run_objective'), opt('r', run, 'coordinator_orca_session_id', 'run_coordinator_session_id')]
  const age = 'COALESCE(' + (wd.has('updated_at') ? 'wd.updated_at, ' : '') + 'dc.completed_at, dc.dispatched_at, dc.created_at, 0)'
  const cutoff = now - WINDOW_MS
  return db.prepare('SELECT dc.id AS dispatch_id, dc.run_id, dc.task_id, dc.assignee_handle, dc.assignee_orca_session_id, dc.creator_orca_session_id, dc.status AS dc_status, dc.dispatched_at, dc.completed_at, dc.created_at, dc.last_heartbeat_at, ' + extras.join(', ') +
    ' FROM dispatch_contexts dc ' + (wd.size ? 'LEFT JOIN worker_dispatches wd ON wd.dispatch_id = dc.id ' : '') +
    (t.size ? 'LEFT JOIN tasks t ON t.id = dc.task_id ' : '') + (run.size ? 'LEFT JOIN runs r ON r.id = dc.run_id ' : '') +
    " WHERE LOWER(COALESCE(" + (wd.has('state') ? 'wd.state, ' : '') + "dc.status,'')) NOT IN (" + SETTLED + ') OR CASE WHEN typeof(' + age + ") IN ('integer','real') THEN " + age + ' ELSE UNIXEPOCH(' + age + ') * 1000 END >= ?' +
    ' ORDER BY COALESCE(dc.dispatched_at, dc.created_at, 0) DESC').all(cutoff)
}
function readInlineSessions(sessionDbPath: string, ids: Set<string>) {
  const active = new Map<string, { startedAt: number; nativeDispatch: boolean }>()
  if (!ids.size || statDbStamp(sessionDbPath) === '0') return active
  try {
    withReadDb(sessionDbPath, db => {
      const state = db.prepare('SELECT epoch, last_activity_at FROM journal_chat_state WHERE session_id = ? ORDER BY last_activity_at DESC LIMIT 1')
      const query = db.prepare("SELECT sequence, lifecycle_state, payload_json, kind FROM journal_items WHERE session_id = ? AND epoch = ? AND hidden = 0 AND (kind = 'turn' OR (json_valid(payload_json) AND (instr(payload_json, 'ORCA_PT_INLINE') > 0 OR json_extract(payload_json, '$.body.name') IN ('invoke_subagent', 'run_workflow')))) ORDER BY ordinal DESC LIMIT 120")
      for (const id of ids) {
        const epoch = state.get(id)?.epoch
        if (typeof epoch !== 'string') continue
        let nativeDispatch = false
        let running: boolean | undefined
        for (const row of query.all(id, epoch)) {
          if (row.kind === 'turn' && running === undefined) running = ['running', 'pending'].includes(String(row.lifecycle_state))
          const payload = typeof row.payload_json === 'string' ? row.payload_json : ''
          if (row.kind === 'tool-call' && /"name"\s*:\s*"(?:invoke_subagent|run_workflow)"/.test(payload)) nativeDispatch = true
          if (readInlineMarker(payload)?.roleId !== 'frontend') continue
          const startedAt = Number(/"observedAt"\s*:\s*(\d+)/.exec(payload)?.[1] ?? 0)
          if (running !== false) active.set(id, { startedAt, nativeDispatch })
          break
        }
      }
    })
  } catch { /* 编排主事实仍可用 */ }
  return active
}
function overlayInlineSessions(entry: FactsCache, sessionDbPath: string): OrchestrationFacts {
  const key = sessionDbPath + ':' + statDbStamp(sessionDbPath)
  if (entry.inline?.key === key) return entry.inline.facts
  const facts = entry.facts
  const inline = readInlineSessions(sessionDbPath, new Set(facts.byParentSessionId.keys()))
  const flagged = new Map<string, OrchestrationDispatchFact>()
  for (const [sid, detected] of inline) for (const fact of facts.byParentSessionId.get(sid) ?? []) {
    if (fact.startedAt >= detected.startedAt && (fact.roleId === 'frontend' || detected.nativeDispatch)) flagged.set(fact.dispatchId, { ...fact, suspectedSubcontract: true })
  }
  const replace = (fact: OrchestrationDispatchFact) => flagged.get(fact.dispatchId) ?? fact
  const view = flagged.size ? { ...facts, stamp: facts.stamp + ':' + [...flagged.keys()].join(','),
    byDispatchId: new Map([...facts.byDispatchId].map(([id, fact]) => [id, replace(fact)])),
    bySessionId: new Map([...facts.bySessionId].map(([id, fact]) => [id, replace(fact)])),
    byParentSessionId: new Map([...facts.byParentSessionId].map(([id, children]) => [id, children.map(replace)])) } : facts
  entry.inline = { key, facts: view }
  return view
}
export function loadOrchestrationFacts(dbPath = defaultOrchestrationDbPath(), roles: Record<string, AgentRoleProfile> = ROLES_DEFAULT, now = Date.now(), sessionDbPath = defaultAgentDbPath()): OrchestrationFacts {
  try {
    const stat = statSync(dbPath)
    const identity = [stat.dev, stat.ino, stat.birthtimeMs].join(':')
    const stamp = statDbStamp(dbPath)
    const key = [identity, stamp, JSON.stringify(roles), Math.floor(now / 3_600_000)].join(':')
    const past = caches.get(dbPath)
    if (past?.key === key) return overlayInlineSessions(past, sessionDbPath)
    const next = withReadDb(dbPath, db => {
      db.prepare('BEGIN').run()
      const { reports, seq } = readReports(db, past?.identity === identity, past)
      const questions = readQuestions(db)
      const runs = readRuns(db)
      const byDispatchId = new Map<string, OrchestrationDispatchFact>()
      const bySessionId = new Map<string, OrchestrationDispatchFact>()
      const byParentSessionId = new Map<string, OrchestrationDispatchFact[]>()
      for (const row of readDispatches(db, now)) {
        const id = textValue(row.dispatch_id)
        if (!id) continue
        const fact = parseDispatch(row, roles, reports.get(id), questions.get(id))
        byDispatchId.set(id, fact)
        if (fact.sessionId) {
          const previous = bySessionId.get(fact.sessionId)
          if (!previous || (previous.uiState === 'done' && fact.uiState !== 'done')) bySessionId.set(fact.sessionId, fact)
        }
        if (fact.parentSessionId) {
          const children = byParentSessionId.get(fact.parentSessionId) ?? []
          children.push(fact)
          byParentSessionId.set(fact.parentSessionId, children)
        }
      }
      db.prepare('COMMIT').run()
      return { key, identity, seq, reports, facts: { available: true, stamp, mtimeMs: stat.mtimeMs, byDispatchId, bySessionId, byParentSessionId, runs } }
    })
    caches.delete(dbPath)
    caches.set(dbPath, next)
    if (caches.size > 8) { const oldest = caches.keys().next().value; if (oldest) caches.delete(oldest) }
    return overlayInlineSessions(next, sessionDbPath)
  } catch (error) {
    return { ...EMPTY_ORCHESTRATION_FACTS, error: '无法读取编排数据库：' + (error instanceof Error ? error.message : String(error)) }
  }
}
export function toSubagentTask(fact: OrchestrationDispatchFact): SubagentTaskRow {
  const { uiState, failed, workerStage, workerState, assigneeHandle, creatorDispatchId, depth, retryOf, followUpOf, terminationReason, taskParentId, spec, setup, requested, effective, ...row } = fact
  return { ...row, title: fact.title || fact.taskId || fact.dispatchId, state: failed ? 'failed' : uiState === 'blocked' ? 'waiting' : uiState }
}
export type { OrchestrationSnapshot }
