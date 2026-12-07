import { existsSync, statSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { readInlineMarker } from './agent-roles.ts'
import { matchesWorkspaceFilter } from './review-cli.ts'

export function statDbStamp(dbPath: string): string {
  if (!dbPath || !existsSync(dbPath)) return '0'
  const parts: string[] = []
  for (const p of [dbPath, `${dbPath}-wal`]) {
    try {
      if (existsSync(p)) {
        const st = statSync(p)
        parts.push(`${st.mtimeMs}:${st.size}`)
      }
    } catch {}
  }
  return parts.join('+') || '0'
}

export type SqliteDb = {
  prepare(sql: string): {
    run(...args: unknown[]): unknown
    get(...args: unknown[]): Record<string, unknown> | undefined
    all(...args: unknown[]): Array<Record<string, unknown>>
  }
  close(): void
}

export function getSqliteCtor(): (new (p: string, opts?: { readOnly?: boolean }) => SqliteDb) | null {
  const mod = (process.getBuiltinModule?.('node:sqlite') ?? null) as {
    DatabaseSync?: new (p: string, opts?: { readOnly?: boolean }) => SqliteDb
  } | null
  return mod?.DatabaseSync ?? null
}

export function defaultAgentDbPath(): string {
  const override = process.env.ORCA_PT_SESSION_DB_PATH?.trim()
  if (override) return override
  if (process.platform === 'win32') {
    return path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'orca', 'agent-session-domain.db')
  }
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'orca', 'agent-session-domain.db')
  }
  return path.join(os.homedir(), '.config', 'orca', 'agent-session-domain.db')
}

export function sanitizeSessionText(raw: string): string {
  return String(raw || '').replace(/\u00b7/g, ' ').replace(/\s+/g, ' ').trim()
}

export function stripWorkspacePrefix(targetPath: string, workspacePath?: string): string {
  let cleanTarget = targetPath.replace(/^\/+([a-zA-Z]:\/)/, '$1').replace(/\\\\/g, '/').replace(/\\/g, '/').trim()
  if (workspacePath) {
    const normWs = workspacePath.replace(/^\/+([a-zA-Z]:\/)/, '$1').replace(/\\\\/g, '/').replace(/\\/g, '/').replace(/\/+$/, '')
    if (normWs && cleanTarget.toLowerCase().startsWith(`${normWs.toLowerCase()}/`)) return cleanTarget.slice(normWs.length + 1)
  }
  cleanTarget = cleanTarget.replace(/^[a-zA-Z]:\/Users\/[^/]+\/\.gemini\/antigravity-cli\/brain\/[0-9a-f-]+\/(.+)$/i, 'brain/$1')
  return cleanTarget.replace(/^[a-zA-Z]:\/Users\/[^/]+\/(.+)$/i, '~/$1').replace(/^\/Users\/[^/]+\/(.+)$/, '~/$1')
}

export interface ParsedJournalTurn {
  itemId?: string
  sequence: number
  lifecycleState: string
  outcome?: string
  completedAt?: number
  requestedAt?: number
  startedAt?: number
  liveWork?: boolean
  observedAt: number
}

const TERMINAL_TURN_STATES = new Set(['completed', 'interrupted', 'failed', 'cancelled', 'canceled', 'error'])

// 轮次是否仍在途：生命周期为 running，或 Orca 标记 live_work 且尚未进入终态。
export function isTurnRunning(turn: ParsedJournalTurn | null | undefined): boolean {
  if (!turn || turn.completedAt !== undefined) return false
  if (turn.lifecycleState === 'running') return true
  return Boolean(turn.liveWork) && !TERMINAL_TURN_STATES.has(turn.lifecycleState)
}

export interface ParsedJournalItem {
  itemId?: string
  turnItemId?: string
  sequence: number
  revision: number
  kind: string
  messageRole?: string
  observedAt: number
  body: Record<string, unknown>
}

export interface SessionJournalSnapshot {
  sessionId: string
  workspaceId?: string
  provider: string
  title: string
  model?: string
  parentConvId?: string
  epoch?: string
  lastSequence: number
  lastActivityAt: number
  currentTurn: ParsedJournalTurn | null
  hasPriorCompletedTurn: boolean
  items: ParsedJournalItem[]
  planItems: ParsedJournalItem[]
  nextTurnAfterPlanAt?: number
  inlineFrontendActive?: boolean
  agentStarts: ParsedJournalItem[]
  // Orca 原生子代理行（subagent_row = 1），跨 provider 的权威子代理状态，最新在前。
  nativeSubagents?: ParsedJournalItem[]
}

const WS_TRIM_CHARS = ' \t\n\v\f\r\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff'

function parseJsonRec(raw: unknown): Record<string, unknown> {
  if (typeof raw !== 'string' || !raw.trim()) return {}
  try {
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

function toParsedItem(row: Record<string, unknown>): ParsedJournalItem {
  const payload = parseJsonRec(row.payload_json)
  const body = payload.body && typeof payload.body === 'object' && !Array.isArray(payload.body)
    ? (payload.body as Record<string, unknown>)
    : {}
  const turnScope = payload.turnScope && typeof payload.turnScope === 'object' && !Array.isArray(payload.turnScope)
    ? (payload.turnScope as Record<string, unknown>)
    : {}
  const itemId = typeof row.item_id === 'string' && row.item_id
    ? row.item_id
    : typeof payload.itemId === 'string' ? payload.itemId : undefined
  const turnItemId = typeof row.turn_item_id === 'string' && row.turn_item_id
    ? row.turn_item_id
    : typeof turnScope.turnItemId === 'string' ? turnScope.turnItemId : undefined
  const roleCol = typeof row.message_role === 'string' && row.message_role ? row.message_role : undefined
  const revCol = typeof row.revision === 'number' ? row.revision : typeof payload.revision === 'number' ? payload.revision : 1
  return {
    ...(itemId ? { itemId } : {}),
    ...(turnItemId ? { turnItemId } : {}),
    sequence: Number(row.sequence ?? 0),
    revision: Number.isFinite(revCol) ? revCol : 1,
    kind: String(row.kind || ''),
    ...(roleCol || typeof body.role === 'string' ? { messageRole: roleCol || String(body.role) } : {}),
    observedAt: Number(payload.observedAt ?? 0),
    body
  }
}

function toParsedTurn(row: Record<string, unknown>): ParsedJournalTurn {
  const payload = parseJsonRec(row.payload_json)
  const body = payload.body && typeof payload.body === 'object' && !Array.isArray(payload.body)
    ? (payload.body as Record<string, unknown>)
    : {}
  const itemId = typeof row.item_id === 'string' && row.item_id
    ? row.item_id
    : typeof payload.itemId === 'string' ? payload.itemId : undefined
  const completedAt = typeof row.turn_completed_at === 'number'
    ? row.turn_completed_at
    : typeof body.completedAt === 'number' ? body.completedAt : undefined
  const lifecycleState = String(row.lifecycle_state || body.state || '').toLowerCase()
  return {
    ...(itemId ? { itemId } : {}),
    sequence: Number(row.sequence ?? 0),
    lifecycleState,
    ...(typeof body.outcome === 'string' ? { outcome: body.outcome.toLowerCase() } : {}),
    ...(completedAt !== undefined ? { completedAt } : {}),
    ...(typeof body.requestedAt === 'number' ? { requestedAt: body.requestedAt } : {}),
    ...(typeof body.startedAt === 'number' ? { startedAt: body.startedAt } : {}),
    ...(Number(row.live_work ?? 0) > 0 ? { liveWork: true } : {}),
    observedAt: Number(payload.observedAt ?? 0)
  }
}

function getColumnSet(db: SqliteDb, table: string): Set<string> {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all()
  return new Set(cols.map((c) => String(c.name || '')))
}

export function readSessionLastSequence(dbPath: string, sessionId: string): { lastSequence: number; epoch: string; lastActivityAt: number } | null {
  if (!dbPath || !sessionId || !existsSync(dbPath)) return null
  const SqliteCtor = getSqliteCtor()
  if (!SqliteCtor) return null
  let db: SqliteDb | null = null
  try {
    db = new SqliteCtor(dbPath, { readOnly: true })
    const row = db.prepare(
      'SELECT epoch, last_sequence, last_activity_at FROM journal_chat_state WHERE session_id = ? ORDER BY last_activity_at DESC, last_sequence DESC LIMIT 1'
    ).get(sessionId)
    if (!row) return null
    return {
      epoch: String(row.epoch || ''),
      lastSequence: Number(row.last_sequence ?? 0),
      lastActivityAt: Number(row.last_activity_at ?? 0)
    }
  } catch {
    return null
  } finally {
    try { db?.close() } catch {}
  }
}

export function readSessionPlanItems(db: SqliteDb, cols: Set<string>, selectCols: string, epochClause: string, scopeArgs: unknown[]): ParsedJournalItem[] {
  const visibleSql = cols.has('hidden') ? ' AND hidden = 0' : ''
  const clearSeq = cols.has('context_clear') ? Number(db.prepare(
    'SELECT sequence FROM journal_items WHERE session_id = ?' + epochClause + visibleSql + ' AND context_clear = 1 ORDER BY sequence DESC LIMIT 1'
  ).get(...scopeArgs)?.sequence ?? 0) : 0
  const planSort = cols.has('ordinal') ? 'ordinal DESC, sequence DESC' : 'sequence DESC'
  return db.prepare(
    "SELECT " + selectCols + " FROM journal_items WHERE session_id = ?" + epochClause + visibleSql +
    " AND kind = 'tool-call' AND sequence > ? AND json_valid(payload_json) AND json_extract(payload_json, '$.body.name') IN ('update_steps', 'TodoWrite', 'update_plan', 'TaskCreate', 'TaskUpdate') ORDER BY " + planSort + " LIMIT 400"
  ).all(...scopeArgs, clearSeq).reverse().map(toParsedItem)
}

export function loadSessionJournal(
  dbPath: string,
  preferredSessionId?: string,
  workspaceId?: string,
  workspacePath?: string
): SessionJournalSnapshot | null {
  if (!dbPath || !existsSync(dbPath)) return null
  const SqliteCtor = getSqliteCtor()
  if (!SqliteCtor) return null
  let db: SqliteDb | null = null
  try {
    db = new SqliteCtor(dbPath, { readOnly: true })
    const filterWsId = String(workspaceId || '').trim()
    const filterWsPath = String(workspacePath || '').trim()
    const hasWsFilter = Boolean(filterWsId || filterWsPath)
    const nonEmptySidSql = "TRIM(COALESCE(session_id, ''), ?) != ''"
    let targetSid = String(preferredSessionId || '').trim()

    if (!targetSid && hasWsFilter) {
      if (filterWsId) {
        const wsRow = db.prepare(
          `SELECT session_id FROM journal_chat_state WHERE workspace_id = ? AND ${nonEmptySidSql} ORDER BY last_activity_at DESC LIMIT 1`
        ).get(filterWsId, WS_TRIM_CHARS)
        if (typeof wsRow?.session_id === 'string' && wsRow.session_id.trim()) targetSid = wsRow.session_id.trim()
      }
      if (!targetSid) {
        const rows = db.prepare(
          `SELECT session_id, workspace_id FROM journal_chat_state WHERE ${nonEmptySidSql} ORDER BY last_activity_at DESC LIMIT 64`
        ).all(WS_TRIM_CHARS)
        const matched = rows.find((row) => typeof row.session_id === 'string' && row.session_id.trim() !== '' && matchesWorkspaceFilter(String(row.workspace_id || ''), filterWsId, filterWsPath))
        if (typeof matched?.session_id === 'string' && matched.session_id.trim()) targetSid = matched.session_id.trim()
      }
      if (!targetSid) return null
    }
    if (!targetSid) {
      const latestRow = db.prepare(`SELECT session_id FROM journal_chat_state WHERE ${nonEmptySidSql} ORDER BY last_activity_at DESC LIMIT 1`).get(WS_TRIM_CHARS)
      if (typeof latestRow?.session_id === 'string' && latestRow.session_id.trim()) targetSid = latestRow.session_id.trim()
    }
    if (!targetSid) return null

    const stateRow = db.prepare('SELECT * FROM journal_chat_state WHERE session_id = ? ORDER BY last_activity_at DESC, last_sequence DESC LIMIT 1').get(targetSid)
    const recRow = db.prepare('SELECT record_json FROM agent_session_records WHERE session_id = ? LIMIT 1').get(targetSid)
    let provider = 'agent', title = '当前对话', recWsId = '', model = '', parentConvId = ''
    if (typeof recRow?.record_json === 'string') {
      const rec = parseJsonRec(recRow.record_json)
      provider = String(rec.provider || 'agent')
      const lastTurn = rec.lastTurn && typeof rec.lastTurn === 'object' ? (rec.lastTurn as Record<string, unknown>) : {}
      const options = rec.options && typeof rec.options === 'object' ? (rec.options as Record<string, unknown>) : {}
      const launched = rec.launchedAccount && typeof rec.launchedAccount === 'object' ? (rec.launchedAccount as Record<string, unknown>) : {}
      const location = rec.location && typeof rec.location === 'object' ? (rec.location as Record<string, unknown>) : {}
      title = sanitizeSessionText(String(rec.conversationName || lastTurn.prompt || '当前对话')).slice(0, 64)
      recWsId = typeof location.workspaceId === 'string' ? location.workspaceId.trim() : ''
      model = sanitizeSessionText(String(options.model || lastTurn.model || launched.model || '')).slice(0, 48)
      const chain = Array.isArray(rec.providerHandleChain) ? rec.providerHandleChain : []
      for (const h of chain) {
        const lm = String((h as { linkId?: string })?.linkId || '').match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i)
        if (lm) { parentConvId = lm[1]; break }
      }
    }
    const stateWsId = typeof stateRow?.workspace_id === 'string' ? stateRow.workspace_id.trim() : ''
    const resolvedWsId = recWsId || stateWsId
    if (hasWsFilter) {
      if (!resolvedWsId) return null
      if (recWsId && !matchesWorkspaceFilter(recWsId, filterWsId, filterWsPath)) return null
      if (stateWsId && !matchesWorkspaceFilter(stateWsId, filterWsId, filterWsPath)) return null
    }
    if (!parentConvId && typeof stateRow?.derived_turn_item_id === 'string') {
      const dm = stateRow.derived_turn_item_id.match(/(?:%3Ap%3A|:p:)([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i)
      if (dm) parentConvId = dm[1]
    }

    const cols = getColumnSet(db, 'journal_items')
    const hasEpoch = cols.has('epoch') && typeof stateRow?.epoch === 'string' && stateRow.epoch.length > 0
    const epoch = typeof stateRow?.epoch === 'string' ? stateRow.epoch : undefined
    const selectCols = [
      cols.has('item_id') ? 'item_id' : 'NULL AS item_id',
      cols.has('turn_item_id') ? 'turn_item_id' : 'NULL AS turn_item_id',
      cols.has('revision') ? 'revision' : '1 AS revision',
      cols.has('message_role') ? 'message_role' : 'NULL AS message_role',
      cols.has('live_work') ? 'live_work' : '0 AS live_work',
      'sequence', 'kind', 'lifecycle_state', 'turn_completed_at', 'payload_json'
    ].join(', ')
    // 子代理自身产出的行与原生子代理卡片不属于主对话的工具/消息流，单独读取，避免串进主会话进度。
    const ownSql = [
      cols.has('producer_agent_id') ? " AND COALESCE(producer_agent_id, '') = ''" : '',
      cols.has('subagent_row') ? ' AND COALESCE(subagent_row, 0) = 0' : ''
    ].join('')
    const epochClause = (hasEpoch ? ' AND epoch = ?' : '') + ownSql
    const scopeArgs: unknown[] = hasEpoch ? [targetSid, epoch] : [targetSid]

    const turnRows = db.prepare(
      `SELECT ${selectCols} FROM journal_items WHERE session_id = ?${epochClause} AND kind = 'turn' ORDER BY sequence DESC LIMIT 2`
    ).all(...scopeArgs).map(toParsedTurn)
    const currentTurn = turnRows[0] ?? null

    let rawItems: Record<string, unknown>[] = []
    if (currentTurn?.itemId) {
      const turnFilterSql = cols.has('turn_item_id')
        ? `(turn_item_id = ? OR json_extract(payload_json, '$.turnScope.turnItemId') = ?)`
        : `json_extract(payload_json, '$.turnScope.turnItemId') = ?`
      const turnFilterArgs = cols.has('turn_item_id') ? [currentTurn.itemId, currentTurn.itemId] : [currentTurn.itemId]
      const tailDesc = db.prepare(
        `SELECT ${selectCols} FROM journal_items WHERE session_id = ?${epochClause} AND kind != 'turn' AND ${turnFilterSql} ORDER BY sequence DESC LIMIT 400`
      ).all(...scopeArgs, ...turnFilterArgs)
      const tailAsc = tailDesc.reverse()
      if (tailAsc.length === 400) {
        const minSeq = Number(tailAsc[0].sequence ?? 0)
        const earlierSignificant = db.prepare(
          `SELECT ${selectCols} FROM journal_items
           WHERE session_id = ?${epochClause} AND ${turnFilterSql} AND sequence < ?
             AND (
               kind = 'question'
               OR (kind = 'tool-call' AND (
                 json_extract(payload_json, '$.body.state') = 'running'
                 OR json_extract(payload_json, '$.body.name') IN (
                   'update_steps', 'TodoWrite', 'update_plan', 'TaskCreate', 'TaskUpdate',
                   'invoke_subagent', 'run_workflow', 'Task', 'Agent', 'spawn_agent',
                   'manage_subagents', 'manage_task'
                 )
               ))
             )
           ORDER BY sequence ASC`
        ).all(...scopeArgs, ...turnFilterArgs, minSeq)
        const earlierRecentTools = db.prepare(
          `SELECT ${selectCols} FROM journal_items
           WHERE session_id = ?${epochClause} AND kind = 'tool-call' AND ${turnFilterSql} AND sequence < ?
           ORDER BY sequence DESC LIMIT 16`
        ).all(...scopeArgs, ...turnFilterArgs, minSeq).reverse()
        const bySeq = new Map<number, Record<string, unknown>>()
        for (const r of earlierSignificant) bySeq.set(Number(r.sequence ?? 0), r)
        for (const r of earlierRecentTools) bySeq.set(Number(r.sequence ?? 0), r)
        const mergedEarlier = Array.from(bySeq.entries()).sort((a, b) => a[0] - b[0]).map((e) => e[1])
        rawItems = [...mergedEarlier, ...tailAsc]
      } else {
        rawItems = tailAsc
      }
    }

    if (!currentTurn?.itemId || rawItems.length === 0) {
      const hasScopedSql = cols.has('turn_item_id')
        ? `(turn_item_id IS NOT NULL OR json_extract(payload_json, '$.turnScope.turnItemId') IS NOT NULL)`
        : `json_extract(payload_json, '$.turnScope.turnItemId') IS NOT NULL`
      const anyScoped = db.prepare(
        `SELECT 1 AS hit FROM journal_items WHERE session_id = ?${epochClause} AND kind != 'turn' AND ${hasScopedSql} LIMIT 1`
      ).get(...scopeArgs)
      if (!anyScoped) {
        rawItems = db.prepare(
          `SELECT ${selectCols} FROM journal_items WHERE session_id = ?${epochClause} AND kind != 'turn' ORDER BY sequence DESC LIMIT 240`
        ).all(...scopeArgs).reverse()
      }
    }

    const planItems = readSessionPlanItems(db, cols, selectCols, epochClause, scopeArgs)
    const latestPlan = planItems.at(-1)
    const afterPlan = latestPlan?.turnItemId && latestPlan.turnItemId !== currentTurn?.itemId ? db.prepare(
      'SELECT ' + selectCols + " FROM journal_items WHERE session_id = ?" + epochClause + " AND kind = 'turn' AND sequence > ? ORDER BY sequence ASC LIMIT 1"
    ).get(...scopeArgs, latestPlan.sequence) : undefined
    const nextTurn = afterPlan ? toParsedTurn(afterPlan) : undefined
    const nextTurnAfterPlanAt = nextTurn?.requestedAt ?? nextTurn?.startedAt ?? nextTurn?.observedAt

    const agentStarts = db.prepare(
      `SELECT ${selectCols} FROM journal_items WHERE session_id = ?${epochClause} AND kind = 'agent-start' ORDER BY sequence DESC LIMIT 30`
    ).all(...scopeArgs).map(toParsedItem)

    const epochOnly = hasEpoch ? ' AND epoch = ?' : ''
    const nativeSql = cols.has('subagent_row')
      ? 'COALESCE(subagent_row, 0) = 1'
      : cols.has('item_id') ? "item_id LIKE 'orca:subagent%'" : ''
    const nativeSubagents = nativeSql
      ? db.prepare(
          `SELECT ${selectCols} FROM journal_items WHERE session_id = ?${epochOnly} AND ${nativeSql} ORDER BY sequence DESC LIMIT 40`
        ).all(...scopeArgs).map(toParsedItem)
      : []

    const items = rawItems.map(toParsedItem)
    const inlineFrontendActive = isTurnRunning(currentTurn) && items.some(item => readInlineMarker(JSON.stringify(item.body))?.roleId === 'frontend')
    return {
      sessionId: targetSid,
      ...(resolvedWsId ? { workspaceId: resolvedWsId } : {}),
      provider,
      title,
      ...(model ? { model } : {}),
      ...(parentConvId ? { parentConvId } : {}),
      ...(epoch ? { epoch } : {}),
      lastSequence: Number(stateRow?.last_sequence ?? 0),
      lastActivityAt: Number(stateRow?.last_activity_at ?? 0),
      currentTurn,
      hasPriorCompletedTurn: turnRows.slice(1).some((t) => t.lifecycleState === 'completed' || t.completedAt !== undefined),
      items,
      ...(inlineFrontendActive ? { inlineFrontendActive: true } : {}),
      planItems,
      ...(nextTurnAfterPlanAt ? { nextTurnAfterPlanAt } : {}),
      agentStarts,
      nativeSubagents
    }
  } catch {
    return null
  } finally {
    try { db?.close() } catch {}
  }
}
