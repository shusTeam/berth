import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import vm from 'node:vm'
import { createActiveTurnProbe } from '../src/active-turn-probe.ts'
import { assertStrictJson, toStrictJson } from '../src/json-safe.ts'
import { loadOrchestrationFacts } from '../src/orchestration-facts.ts'
import { DEFAULT_SETTINGS } from '../src/protocol.ts'
import type { ActiveSessionOverview } from '../src/protocol-session.ts'
import { buildMergedAgentRows } from '../src/review-agents.ts'
import { createSessionInspector } from '../src/session-inspector.ts'
import { filterAndStratifyAgents } from '../src/subagent-registry.ts'
import { WORKSPACE_PAGE_MODULES } from '../src/cdp-utils.ts'

const FIXTURES = path.resolve(import.meta.dirname, 'fixtures')
const INJECTED = path.resolve(import.meta.dirname, '..', 'injected')
const SESS_SCHEMA = readFileSync(path.join(FIXTURES, 'agent-session-schema.sql'), 'utf8')
const ORCH_SCHEMA = readFileSync(path.join(FIXTURES, 'orchestration-schema.sql'), 'utf8')

function openSqlite(dbPath: string, schemaSql: string) {
  const mod = (process.getBuiltinModule?.('node:sqlite') ?? null) as {
    DatabaseSync?: new (p: string) => {
      exec(sql: string): void
      prepare(sql: string): { run(...args: unknown[]): void }
      close(): void
    }
  } | null
  assert.ok(mod?.DatabaseSync, 'node:sqlite DatabaseSync required')
  const db = new mod.DatabaseSync(dbPath)
  db.exec(schemaSql)
  return db
}

function insTurn(
  db: ReturnType<typeof openSqlite>,
  sid: string,
  seq: number,
  turnItemId: string,
  state: 'running' | 'completed',
  opts?: { requestedAt?: number; startedAt?: number; completedAt?: number; outcome?: string; epoch?: string }
) {
  const body = {
    kind: 'turn', turnId: turnItemId, state,
    ...(opts?.outcome ? { outcome: opts.outcome } : {}),
    ...(opts?.requestedAt !== undefined ? { requestedAt: opts.requestedAt } : {}),
    ...(opts?.startedAt !== undefined ? { startedAt: opts.startedAt } : {}),
    ...(opts?.completedAt !== undefined ? { completedAt: opts.completedAt } : {})
  }
  db.prepare(
    'INSERT INTO journal_items (session_id, epoch, item_id, revision, sequence, turn_item_id, kind, lifecycle_state, turn_completed_at, payload_json) VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, ?)'
  ).run(sid, opts?.epoch ?? 'e1', turnItemId, seq, null, 'turn', state, opts?.completedAt ?? null, JSON.stringify({ itemId: turnItemId, revision: 1, sequence: seq, observedAt: opts?.startedAt || 1000, body }))
}

function insItem(
  db: ReturnType<typeof openSqlite>,
  sid: string,
  seq: number,
  turnItemId: string,
  kind: string,
  body: Record<string, unknown>,
  opts?: { itemId?: string; messageRole?: string; observedAt?: number; epoch?: string }
) {
  const itemId = opts?.itemId || `item-${seq}`
  const obs = opts?.observedAt ?? 1000 + seq
  db.prepare(
    'INSERT INTO journal_items (session_id, epoch, item_id, revision, sequence, turn_item_id, kind, message_role, payload_json) VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?)'
  ).run(sid, opts?.epoch ?? 'e1', itemId, seq, turnItemId, kind, opts?.messageRole ?? null, JSON.stringify({ itemId, revision: 1, sequence: seq, observedAt: obs, turnScope: { turnItemId }, body }))
}

test('R1-01: long turns >400 items preserve tail streaming phase, earlier running tools (>8), and updated plan replay', () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'orca-pt-r101-'))
  try {
    const dbPath = path.join(tmpDir, 'session.db')
    const db = openSqlite(dbPath, SESS_SCHEMA)
    const now = 500_000
    db.prepare('INSERT INTO agent_session_records (session_id, record_json) VALUES (?, ?)').run(
      'sess-long', JSON.stringify({ provider: 'codex', conversationName: '超长轮次', location: { workspaceId: 'w::C:/ws' } })
    )
    db.prepare('INSERT INTO journal_chat_state (session_id, workspace_id, epoch, last_sequence, last_activity_at) VALUES (?, ?, ?, ?, ?)').run('sess-long', 'w::C:/ws', 'e1', 422, now)
    insTurn(db, 'sess-long', 1, 'turn-long', 'running', { requestedAt: now - 200_000, startedAt: now - 199_000 })
    insItem(db, 'sess-long', 2, 'turn-long', 'tool-call', { callId: 'p1', name: 'update_steps', state: 'completed', input: { steps: [{ title: '第1步', status: 'in_progress' }] } }, { observedAt: now - 195_000 })
    for (let i = 0; i < 11; i += 1) {
      insItem(db, 'sess-long', 3 + i, 'turn-long', 'tool-call', { callId: `rt-${i}`, name: i === 0 ? 'run_command' : 'read_file', state: 'running', input: { Path: `f${i}.ts` } }, { observedAt: now - 190_000 + i })
    }
    for (let i = 14; i <= 420; i += 1) {
      insItem(db, 'sess-long', i, 'turn-long', 'message', { role: 'reasoning', text: `r-${i}` }, { messageRole: 'reasoning', observedAt: now - 150_000 })
    }
    insItem(db, 'sess-long', 421, 'turn-long', 'tool-call', { callId: 'p2', name: 'update_steps', state: 'completed', input: { steps: [{ title: '第1步', status: 'done' }, { title: '第421步', status: 'in_progress' }] } }, { observedAt: now - 5_000 })
    insItem(db, 'sess-long', 422, 'turn-long', 'message', { role: 'assistant', text: '继续流式输出' }, { messageRole: 'assistant', observedAt: now - 1_000 })
    db.close()

    const inspector = createSessionInspector({ dbPath, homeDir: tmpDir, mockMode: false, now: () => now })
    const ov1 = inspector.inspectSession('sess-long', 'w::C:/ws', 'C:\\ws')
    assert.equal(ov1?.phase.phase, 'tool')
    assert.equal(ov1?.layers.runningToolCount, 11)
    assert.equal(ov1?.plan?.doneCount, 1)
    assert.equal(ov1?.plan?.steps[1]?.title, '第421步')

    // Confirm filterAndStratifyAgents preserves all 11 running tools even though recentTools is capped at 8
    const stratified = filterAndStratifyAgents(ov1!, [], [])
    assert.equal(stratified.layers.runningToolCount, 11)

    // Complete all 11 running tools -> row 422 assistant surfaces as 'streaming', NOT 'stalled'
    const db2 = openSqlite(dbPath, '')
    for (let i = 0; i < 11; i += 1) {
      db2.prepare('UPDATE journal_items SET payload_json = ? WHERE session_id = ? AND sequence = ?').run(
        JSON.stringify({ itemId: `item-${3 + i}`, revision: 2, sequence: 3 + i, observedAt: now - 500, turnScope: { turnItemId: 'turn-long' }, body: { callId: `rt-${i}`, name: i === 0 ? 'run_command' : 'read_file', state: 'completed', input: { Path: `f${i}.ts` } } }),
        'sess-long', 3 + i
      )
    }
    db2.prepare('UPDATE journal_chat_state SET last_sequence = 423 WHERE session_id = ?').run('sess-long')
    db2.close()

    const ov2 = inspector.inspectSession('sess-long', 'w::C:/ws', 'C:\\ws')
    assert.equal(ov2?.phase.phase, 'streaming')
    assert.equal(ov2?.layers.runningToolCount, 0)
    assert.equal((ov2?.recentTools.length ?? 0) > 0, true, 'R2-01: recentTools retains settled earlier tools past 400 rows')
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('R1-02: kill_all bounds earlier Agy instances without tainting subsequent or next-turn subagents', () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'orca-pt-r102-'))
  try {
    const dbPath = path.join(tmpDir, 'session.db')
    const pUuid = '11111111-1111-4111-8111-111111111111'
    const cOld = '22222222-2222-4222-8222-222222222222'
    const cNew = '33333333-3333-4333-8333-333333333333'
    const mkBrain = (id: string, rows: unknown[]) => {
      const dir = path.join(tmpDir, '.gemini', 'antigravity-cli', 'brain', id, '.system_generated', 'logs')
      mkdirSync(dir, { recursive: true })
      const p = path.join(dir, 'transcript.jsonl')
      writeFileSync(p, rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8')
      return p
    }
    const now = Date.now()
    const parentPath = mkBrain(pUuid, [
      { type: 'PLANNER_RESPONSE', tool_calls: [{ id: 'tc-old', name: 'invoke_subagent', args: { Role: 'Old' } }] },
      { type: 'GENERIC', content: `{"conversationId":"${cOld}"}` },
      { type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'manage_subagents', args: { Action: '"kill_all"' } }] },
      { type: 'PLANNER_RESPONSE', tool_calls: [{ id: 'tc-new', name: 'invoke_subagent', args: { Role: 'New' } }] },
      { type: 'GENERIC', content: `{"conversationId":"${cNew}"}` }
    ])
    mkBrain(cOld, [{ type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'grep_search' }] }])
    mkBrain(cNew, [{ type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'grep_search' }] }])

    const db = openSqlite(dbPath, SESS_SCHEMA)
    db.prepare('INSERT INTO agent_session_records (session_id, record_json) VALUES (?, ?)').run(
      'sess-r102', JSON.stringify({ provider: 'antigravity', conversationName: '复派边界', location: { workspaceId: 'w::C:/ws' }, providerHandleChain: [{ linkId: `antigravity-2-${pUuid}` }] })
    )
    db.prepare('INSERT INTO journal_chat_state (session_id, workspace_id, epoch, last_sequence, last_activity_at) VALUES (?, ?, ?, ?, ?)').run('sess-r102', 'w::C:/ws', 'e1', 5, now)
    insTurn(db, 'sess-r102', 1, 'turn-1', 'completed', { startedAt: now - 8000, completedAt: now - 1000, outcome: 'success' })
    insItem(db, 'sess-r102', 2, 'turn-1', 'tool-call', { callId: 'tc-old', name: 'invoke_subagent', state: 'completed', input: { Role: 'Old' } }, { observedAt: now - 7000 })
    insItem(db, 'sess-r102', 3, 'turn-1', 'tool-call', { callId: 'tc-kill', name: 'manage_subagents', state: 'completed', input: { Action: 'kill_all' } }, { observedAt: now - 5000 })
    insItem(db, 'sess-r102', 4, 'turn-1', 'tool-call', { callId: 'tc-new', name: 'invoke_subagent', state: 'completed', input: { Role: 'New' } }, { observedAt: now - 3000 })
    db.close()

    const inspector = createSessionInspector({ dbPath, homeDir: tmpDir, mockMode: false, now: () => now })
    const sameTurn = inspector.inspectSession('sess-r102', 'w::C:/ws', 'C:\\ws')
    assert.equal(sameTurn?.subagents.find((s) => s.childSessionId === cOld)?.state, 'done')
    assert.equal(sameTurn?.subagents.find((s) => s.childSessionId === cNew)?.state, 'working')
    assert.equal(sameTurn?.layers.activeSubagentCount, 1)
    assert.equal(sameTurn?.phase.phase, 'subagent-wait')

    // Wait and let a second Turn-1 completed child exist while Turn-2 invokes an unpaired subagent
    const cPrev = '44444444-4444-4444-8444-444444444444'
    writeFileSync(
      parentPath,
      [
        { type: 'PLANNER_RESPONSE', tool_calls: [{ id: 'tc-old', name: 'invoke_subagent', args: { Role: 'Old' } }] },
        { type: 'GENERIC', content: `{"conversationId":"${cOld}"}` },
        { type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'manage_subagents', args: { Action: '"kill_all"' } }] },
        { type: 'PLANNER_RESPONSE', tool_calls: [{ id: 'tc-new', name: 'invoke_subagent', args: { Role: 'New' } }] },
        { type: 'GENERIC', content: `{"conversationId":"${cNew}"}` },
        { type: 'PLANNER_RESPONSE', tool_calls: [{ id: 'tc-prev', name: 'invoke_subagent', args: { Role: 'PrevDone' } }] },
        { type: 'GENERIC', content: `{"conversationId":"${cPrev}"}` },
        { type: 'PLANNER_RESPONSE', tool_calls: [{ id: 'tc-next-running', name: 'invoke_subagent', args: { Role: 'NextRun' } }] }
      ].map((r) => JSON.stringify(r)).join('\n') + '\n',
      'utf8'
    )
    mkBrain(cPrev, [{ type: 'PLANNER_RESPONSE', status: 'DONE', content: '上一轮完成' }])
    const dbNext = openSqlite(dbPath, '')
    dbNext.prepare('UPDATE journal_chat_state SET last_sequence = 8 WHERE session_id = ?').run('sess-r102')
    insTurn(dbNext, 'sess-r102', 6, 'turn-2', 'running', { startedAt: now + 5_000 })
    insItem(dbNext, 'sess-r102', 7, 'turn-2', 'tool-call', { callId: 'tc-next-running', name: 'invoke_subagent', state: 'running', input: { Role: 'NextRun' } }, { observedAt: now + 5_500 })
    insItem(dbNext, 'sess-r102', 8, 'turn-2', 'tool-call', { callId: 'tc-next-mismatch', name: 'invoke_subagent', state: 'completed', input: { Role: 'Next' } }, { observedAt: now + 5_800 })
    dbNext.close()

    const nextInspector = createSessionInspector({ dbPath, homeDir: tmpDir, mockMode: false, now: () => now + 6_000 })
    const nextTurn = nextInspector.inspectSession('sess-r102', 'w::C:/ws', 'C:\\ws')
    const runItem = nextTurn?.subagents.find((s) => s.toolCallId === 'tc-next-running')
    const nextItem = nextTurn?.subagents.find((s) => s.toolCallId === 'tc-next-mismatch')
    assert.equal(runItem?.state, 'working')
    assert.equal(runItem?.childSessionId, undefined)
    assert.equal(nextItem?.state, 'working')
    assert.notEqual(nextItem?.childSessionId, cOld)
    assert.notEqual(nextItem?.childSessionId, cPrev)
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('R1-03: same child session re-dispatch preserves distinct dispatch records in normal & reverse settlement order', () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'orca-pt-r103-'))
  try {
    const sessPath = path.join(tmpDir, 'session.db')
    const orchPath = path.join(tmpDir, 'orchestration.db')
    const now = 2_000_000_000

    const sdb = openSqlite(sessPath, SESS_SCHEMA)
    sdb.prepare('INSERT INTO agent_session_records (session_id, record_json) VALUES (?, ?)').run('sid-parent', JSON.stringify({ provider: 'codex', conversationName: '复派母会话', location: { workspaceId: 'w::C:/ws' } }))
    sdb.prepare('INSERT INTO journal_chat_state (session_id, workspace_id, epoch, last_sequence, last_activity_at) VALUES (?, ?, ?, ?, ?)').run('sid-parent', 'w::C:/ws', 'e1', 3, now)
    insTurn(sdb, 'sid-parent', 1, 't-1', 'completed', { startedAt: now - 25_000, completedAt: now - 1_000, outcome: 'success' })
    insItem(sdb, 'sid-parent', 2, 't-1', 'agent-start', { dispatchId: 'ctx_old', task: { id: 't_old' }, worker: { name: 'WorkerA', agent: 'codex', party: { orcaSessionId: 'sid-child-shared' } } }, { observedAt: now - 20_000 })
    insItem(sdb, 'sid-parent', 3, 't-1', 'agent-start', { dispatchId: 'ctx_new', task: { id: 't_new' }, worker: { name: 'WorkerB', agent: 'codex', party: { orcaSessionId: 'sid-child-shared' } } }, { observedAt: now - 5_000 })
    sdb.close()

    // Order A: old succeeded, new running
    const odb = openSqlite(orchPath, ORCH_SCHEMA)
    odb.prepare('INSERT INTO tasks (id, run_id, task_title, display_name, created_at) VALUES (?, ?, ?, ?, ?)').run('t_old', 'r1', 'Old Task', '旧派发', now - 20_000)
    odb.prepare('INSERT INTO tasks (id, run_id, task_title, display_name, created_at) VALUES (?, ?, ?, ?, ?)').run('t_new', 'r1', 'New Task', '新派发', now - 5_000)
    odb.prepare('INSERT INTO dispatch_contexts (id, run_id, task_id, assignee_handle, assignee_orca_session_id, creator_orca_session_id, status, dispatched_at, completed_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run('ctx_old', 'r1', 't_old', 'sw_1', 'sid-child-shared', 'sid-parent', 'completed', now - 20_000, now - 10_000, now - 20_000)
    odb.prepare('INSERT INTO dispatch_contexts (id, run_id, task_id, assignee_handle, assignee_orca_session_id, creator_orca_session_id, status, dispatched_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run('ctx_new', 'r1', 't_new', 'sw_1', 'sid-child-shared', 'sid-parent', 'dispatched', now - 5_000, now - 5_000)
    odb.prepare('INSERT INTO worker_dispatches (dispatch_id, state, stage, worktree_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)').run('ctx_old', 'succeeded', 'settled', 'w::C:/ws', now - 20_000, now - 10_000)
    odb.prepare('INSERT INTO worker_dispatches (dispatch_id, state, stage, worktree_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)').run('ctx_new', 'running', 'running', 'w::C:/ws', now - 5_000, now - 1_000)
    odb.close()

    const inspector = createSessionInspector({ dbPath: sessPath, orchestrationDbPath: orchPath, homeDir: tmpDir, mockMode: false, now: () => now })
    const ovA = inspector.inspectSession('sid-parent', 'w::C:/ws', 'C:\\ws')
    assert.equal(ovA?.layers.activeSubagentCount, 1)
    assert.equal(ovA?.phase.phase, 'subagent-wait')
    assert.equal(ovA?.subagents.find((s) => s.dispatchId === 'ctx_new')?.state, 'working')
    assert.equal(ovA?.subagents.find((s) => s.dispatchId === 'ctx_old')?.state, 'done')

    // Order B (reverse settlement): older dispatch STILL running while newer dispatch already succeeded
    const odb2 = openSqlite(orchPath, '')
    odb2.prepare('UPDATE dispatch_contexts SET status = ?, completed_at = NULL WHERE id = ?').run('dispatched', 'ctx_old')
    odb2.prepare('UPDATE worker_dispatches SET state = ?, stage = ?, updated_at = ? WHERE dispatch_id = ?').run('running', 'running', now - 500, 'ctx_old')
    odb2.prepare('UPDATE dispatch_contexts SET status = ?, completed_at = ? WHERE id = ?').run('completed', now - 200, 'ctx_new')
    odb2.prepare('UPDATE worker_dispatches SET state = ?, stage = ?, updated_at = ? WHERE dispatch_id = ?').run('succeeded', 'settled', now - 200, 'ctx_new')
    odb2.close()

    const ovB = inspector.inspectSession('sid-parent', 'w::C:/ws', 'C:\\ws')
    assert.equal(ovB?.layers.activeSubagentCount, 1)
    assert.equal(ovB?.phase.phase, 'subagent-wait')
    assert.equal(ovB?.subagents.find((s) => s.dispatchId === 'ctx_old')?.state, 'working')
    assert.equal(ovB?.subagents.find((s) => s.dispatchId === 'ctx_new')?.state, 'done')

    // Standalone worker rows sharing the same childSessionId get distinct ids
    const rows = buildMergedAgentRows({
      cliAgents: [],
      cliWorkers: [
        { dispatchId: 'ctx_old', taskId: 't_old', state: 'running', liveness: 'live', workspace: 'w::C:/ws' },
        { dispatchId: 'ctx_new', taskId: 't_new', state: 'succeeded', liveness: 'live', terminalState: 'retained', workspace: 'w::C:/ws', updatedAt: now - 200 }
      ],
      hostAgents: [],
      activeReviewSids: new Set(),
      now
    })
    assert.deepEqual(new Set(rows.map((r) => r.id)), new Set(['ctx_old', 'ctx_new']))

    // Coexisting reused child session row in cliAgents must NOT be borrowed by historical ctx_old in filterAndStratifyAgents
    const odb3 = openSqlite(orchPath, '')
    odb3.prepare('UPDATE dispatch_contexts SET status = ?, completed_at = ? WHERE id = ?').run('completed', now - 10_000, 'ctx_old')
    odb3.prepare('UPDATE worker_dispatches SET state = ?, stage = ?, updated_at = ? WHERE dispatch_id = ?').run('succeeded', 'settled', now - 10_000, 'ctx_old')
    odb3.prepare('UPDATE dispatch_contexts SET status = ?, completed_at = NULL WHERE id = ?').run('dispatched', 'ctx_new')
    odb3.prepare('UPDATE worker_dispatches SET state = ?, stage = ?, updated_at = ? WHERE dispatch_id = ?').run('running', 'running', now - 200, 'ctx_new')
    odb3.close()
    const factsCo = loadOrchestrationFacts(orchPath, undefined, now, sessPath)
    const ovCo = inspector.inspectSession('sid-parent', 'w::C:/ws', 'C:\\ws')
    const coRows = buildMergedAgentRows({
      cliAgents: [{ orcaSessionId: 'sid-child-shared', kind: 'chat', agent: 'codex', state: 'working', worktreeId: 'w::C:/ws', title: '共享对话', updatedAt: now }],
      cliWorkers: [
        { dispatchId: 'ctx_old', taskId: 't_old', state: 'succeeded', liveness: 'live', workspace: 'w::C:/ws', updatedAt: now - 10_000 },
        { dispatchId: 'ctx_new', taskId: 't_new', state: 'running', liveness: 'live', workspace: 'w::C:/ws', updatedAt: now - 200 }
      ],
      hostAgents: [],
      activeReviewSids: new Set(),
      orchestrationFacts: factsCo,
      now
    })
    const stratifiedCo = filterAndStratifyAgents(ovCo, coRows, coRows)
    const oldL2 = stratifiedCo.l2Items.find((i) => i.subagent?.dispatchId === 'ctx_old')
    const newL2 = stratifiedCo.l2Items.find((i) => i.subagent?.dispatchId === 'ctx_new')
    assert.equal(oldL2?.worker?.dispatchId, 'ctx_old')
    assert.equal(newL2?.worker?.dispatchId, 'ctx_new')
    assert.notEqual(oldL2?.worker?.id, newL2?.worker?.id)
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('R1-04 & R1-06: probe suppresses 1Hz loop on long non-stalling phases, fires boundary transitions once, and toStrictJson rejects non-JSON', async (t) => {
  let nowVal = 100_000_000
  let refreshes = 0
  let currentSession: ActiveSessionOverview = {
    sessionId: 's1', title: 'Tool', provider: 'codex', sessionActive: true,
    phase: { phase: 'tool', label: '正在执行工具', orbMode: 'tool', sinceAt: 100_000, lastEventAt: 100_000 },
    layers: { runningToolCount: 1, activeSubagentCount: 0, activeParallelCount: 0 },
    plan: null, subagents: [], recentTools: []
  }
  const probe = createActiveTurnProbe({
    mockMode: false, intervalMs: 250,
    readProbeStamp: () => 'const-stamp',
    onChanged: () => { refreshes += 1; probe.syncSession(currentSession) },
    now: () => nowVal
  })
  t.after(() => probe.dispose())
  probe.setVisibility('panel', true)
  probe.syncSession(currentSession)
  for (const ph of ['tool', 'awaiting-user', 'subagent-wait'] as const) {
    currentSession = { ...currentSession, phase: { ...currentSession.phase, phase: ph } }
    probe.syncSession(currentSession)
    for (let i = 0; i < 4; i += 1) { nowVal += 1000; await probe.tick() }
  }
  assert.equal(refreshes, 0, 'Long tool/awaiting-user/subagent-wait must never trigger 1Hz refresh loop')

  // awaiting-first-token crossing 120s triggers once, latches even if anchor stays identical
  currentSession = { ...currentSession, phase: { phase: 'awaiting-first-token', label: '等待模型响应', orbMode: 'connecting', sinceAt: nowVal - 130_000, lastEventAt: nowVal - 130_000 } }
  probe.syncSession(currentSession)
  await probe.tick(); await probe.tick(); await probe.tick()
  assert.equal(refreshes, 1, 'Boundary transition fires once and stays latched on unchanged anchor')

  // Agy subagent crossing 30m triggers once
  currentSession = {
    ...currentSession,
    layers: { runningToolCount: 0, activeSubagentCount: 1, activeParallelCount: 0 },
    phase: { phase: 'subagent-wait', label: '协作子代理运行中', orbMode: 'connecting', sinceAt: nowVal, lastEventAt: nowVal },
    subagents: [{ id: 'a1', source: 'agy-subagent', role: 'Research', state: 'working', startedAt: nowVal - 31 * 60_000, updatedAt: nowVal - 31 * 60_000 }]
  }
  probe.syncSession(currentSession)
  await probe.tick(); await probe.tick()
  assert.equal(refreshes, 2)
  probe.dispose()

  // Strict JSON contract: NaN/Infinity/undefined are sanitized with logged paths; structural errors still throw
  for (const bad of [undefined, { b: 1n }, { d: new Date() }, { fn: () => {} }]) {
    assert.throws(() => toStrictJson(bad), TypeError)
  }
  const coercedLogs: string[] = []
  const coerced = toStrictJson({ v: Number.NaN, w: Infinity, arr: [1, undefined] }, (m) => coercedLogs.push(m))
  assert.deepEqual(coerced, { v: null, w: null, arr: [1, null] })
  assert.equal(coercedLogs.length, 1)
  assert.match(coercedLogs[0], /\$\.v\(NaN\)/)
  assert.match(coercedLogs[0], /\$\.w\(Infinity\)/)
  assert.match(coercedLogs[0], /\$\.arr\[1\]\(undefined\)/)
  assertStrictJson(coerced)
  const cyc: Record<string, unknown> = {}
  cyc.self = cyc
  assert.throws(() => toStrictJson(cyc), TypeError)
  const clean = toStrictJson({ ok: true, empty: undefined, nested: { a: 1, b: undefined } })
  assert.equal('empty' in clean, false)
  assert.equal('b' in clean.nested, false)
  assertStrictJson(clean)
})

test('R1-05: workspace opening settings keeps overview invisible until tab switch and rejects malformed snapshots', async () => {
  const mkNode = (tag: string) => {
    const attrs = new Map<string, string>()
    const listeners = new Map<string, ((ev: { type: string }) => void)[]>()
    let txt = ''
    const node: Record<string, unknown> = {
      nodeName: tag, tagName: tag.toUpperCase(), className: '', children: [] as unknown[], parentElement: null as unknown,
      style: { setProperty: () => {} }, hidden: false, scrollTop: 0, offsetLeft: 3, offsetTop: 3, offsetWidth: 37, offsetHeight: 25,
      attributes: attrs,
      get firstElementChild(): unknown { return (this.children as unknown[])[0] ?? null },
      get nextSibling(): unknown {
        const siblings = (this.parentElement as { children?: unknown[] } | null)?.children
        return siblings ? (siblings[siblings.indexOf(this) + 1] ?? null) : null
      },
      get isConnected(): boolean { return tag === 'document' || Boolean((this.parentElement as { isConnected?: boolean } | null)?.isConnected) },
      get textContent(): string { return txt + (this.children as Array<{ textContent: string }>).map((c) => c.textContent).join('') },
      set textContent(v: string) { (this.replaceChildren as (...a: unknown[]) => void)(); txt = v },
      contains(other?: unknown): boolean { return this === other || (this.children as Array<{ contains: (o?: unknown) => boolean }>).some((c) => c.contains(other)) },
      closest(sel: string): unknown {
        const hit = sel.startsWith('.') ? String(this.className).split(' ').includes(sel.slice(1)) : this.nodeName === sel
        return hit ? this : (this.parentElement as { closest?: (s: string) => unknown } | null)?.closest?.(sel) ?? null
      },
      click() { (this.dispatchEvent as (ev: { type: string }) => void)({ type: 'click' }) },
      append(...nodes: Record<string, unknown>[]) {
        for (const n of nodes) { (n as { remove?: () => void }).remove?.(); n.parentElement = this; (this.children as unknown[]).push(n) }
      },
      remove() {
        const p = this.parentElement as { children?: unknown[] } | null
        if (p?.children) p.children = p.children.filter((c) => c !== this)
        this.parentElement = null
      },
      replaceChildren(...nodes: Record<string, unknown>[]) { txt = ''; for (const c of [...(this.children as Array<{ remove(): void }>)]) c.remove(); (this.append as (...a: unknown[]) => void)(...nodes) },
      setAttribute(k: string, v: string) { attrs.set(k, String(v)) },
      getAttribute(k: string) { return attrs.get(k) ?? null },
      removeAttribute(k: string) { attrs.delete(k) },
      getBoundingClientRect() { return { left: 0, right: 0, width: 0, height: 0 } },
      addEventListener(type: string, cb: (ev: { type: string }) => void) { listeners.set(type, [...(listeners.get(type) || []), cb]) },
      removeEventListener(type: string, cb: (ev: { type: string }) => void) { listeners.set(type, (listeners.get(type) || []).filter((f) => f !== cb)) },
      dispatchEvent(ev: { type: string }) { for (const cb of listeners.get(ev.type) || []) cb(ev) },
      querySelectorAll(sel: string): unknown[] {
        return (this.children as Array<Record<string, unknown>>).flatMap((n) => [
          ...((sel.startsWith('.') ? String(n.className).split(' ').includes(sel.slice(1)) : n.nodeName === sel) ? [n] : []),
          ...(n.querySelectorAll as (s: string) => unknown[])(sel)
        ])
      },
      querySelector(sel: string) { return (this.querySelectorAll as (s: string) => unknown[])(sel)[0] ?? null }
    }
    return node
  }
  const doc = mkNode('document')
  const body = mkNode('body')
  const shadow = mkNode('shadow')
  ;(doc as { append: (n: unknown) => void }).append(body)
  ;(body as { append: (n: unknown) => void }).append(shadow)
  Object.assign(doc, { body, documentElement: mkNode('html'), hidden: false, createElement: mkNode, createElementNS: (_: string, t: string) => mkNode(t) })
  const win = Object.assign(mkNode('window'), { innerWidth: 1399, setTimeout: () => 1 })
  const ctx = vm.createContext({ document: doc, window: win, Event, Blob, requestAnimationFrame: () => 1, cancelAnimationFrame: () => {} })
  for (const f of ['chat-styles', ...WORKSPACE_PAGE_MODULES]) {
    vm.runInContext(readFileSync(path.join(INJECTED, f + '.js'), 'utf8'), ctx)
  }
  const baseSnap = () => ({
    seq: 1, updatedAt: Date.now(), workspace: { displayName: 'W' }, cdp: { connected: true, pageCount: 1, mountedCount: 1 }, settings: { ...DEFAULT_SETTINGS },
    activeSession: { sessionId: 's1', title: 'S', sessionActive: true, phase: { phase: 'thinking', label: '思考中', orbMode: 'thinking' } },
    telemetry: { updatedAt: Date.now(), latestTps: 12, quotas: [], recentRequests: [] }
  })
  const calls: Array<[string, Record<string, unknown>]> = []
  const host = {
    ensureShadow: () => shadow, getConfig: () => DEFAULT_SETTINGS,
    callHost: async (op: string, payload: Record<string, unknown>) => { calls.push([op, payload]); return op === 'getFullState' ? baseSnap() : { ok: true } }
  }
  const api = ctx.__orcaPtWorkspace
  await api.openPage('settings', host)
  assert.equal(calls.some(([op, p]) => op === 'overview.visibility' && p.visible === true), false)

  const ovTab = (shadow.querySelectorAll as (s: string) => Array<{ textContent: string; dispatchEvent: (e: unknown) => void }> )('button').find((b) => b.textContent === '概览')
  assert.ok(ovTab)
  ovTab.dispatchEvent(new Event('click'))
  assert.equal(calls.some(([op, p]) => op === 'overview.visibility' && p.visible === true), true)
  // 概览不再重复侧边栏的状态球与会话卡；无用量时给出空态说明
  assert.equal((shadow.querySelector as (s: string) => unknown)('.pt-ws-orb-canvas'), null)
  assert.match(String((shadow as { textContent: string }).textContent), /暂无用量数据/)

  api.updateSnapshot({ ...baseSnap(), seq: 2, activeSession: { sessionId: 's1', title: 'S', sessionActive: true, phase: { phase: 'streaming', label: '正在生成回复', orbMode: 'streaming' } } })
  assert.equal((shadow.querySelector as (s: string) => unknown)('.pt-ws-orb-canvas'), null)
  assert.match(String((shadow as { textContent: string }).textContent), /暂无用量数据/)

  // Reject malformed snapshots (missing workspace / non-finite telemetry.latestTps)
  api.updateSnapshot({ seq: 3, cdp: { connected: true }, settings: { ...DEFAULT_SETTINGS }, activeSession: { sessionId: 's1', title: 'BROKEN' } })
  api.updateSnapshot({ ...baseSnap(), seq: 4, telemetry: { updatedAt: Date.now(), latestTps: Number.NaN }, activeSession: { sessionId: 's1', title: 'BROKEN_TPS' } })
  assert.doesNotMatch(String((shadow as { textContent: string }).textContent), /BROKEN/)

  api.closePage()
  assert.equal(calls.at(-1)?.[0], 'overview.visibility')
  assert.equal(calls.at(-1)?.[1]?.visible, false)
})

test('R1-04 integration: crossing 90s stall inside the same 15s clock window bypasses inspector cache on the single probe refresh', async (t) => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'orca-pt-r104int-'))
  try {
    const dbPath = path.join(tmpDir, 'session.db')
    const eventAt = 1_000_000
    let nowVal = eventAt + 89_000
    let refreshes = 0

    const db = openSqlite(dbPath, SESS_SCHEMA)
    db.prepare('INSERT INTO agent_session_records (session_id, record_json) VALUES (?, ?)').run('s-int', JSON.stringify({ provider: 'codex', conversationName: '同桶阈值', location: { workspaceId: 'w::C:/ws' } }))
    db.prepare('INSERT INTO journal_chat_state (session_id, workspace_id, epoch, last_sequence, last_activity_at) VALUES (?, ?, ?, ?, ?)').run('s-int', 'w::C:/ws', 'e1', 2, eventAt)
    insTurn(db, 's-int', 1, 't-int', 'running', { startedAt: eventAt })
    insItem(db, 's-int', 2, 't-int', 'message', { role: 'reasoning', text: 'Thinking' }, { messageRole: 'reasoning', observedAt: eventAt })
    db.close()

    const inspector = createSessionInspector({ dbPath, homeDir: tmpDir, mockMode: false, now: () => nowVal })
    let latest = inspector.inspectSession('s-int', 'w::C:/ws', 'C:\\ws')!
    assert.equal(latest.phase.phase, 'thinking')

    const probe = createActiveTurnProbe({
      mockMode: false,
      intervalMs: 250,
      readProbeStamp: (s) => inspector.buildProbeStamp(s),
      onChanged: () => {
        refreshes += 1
        latest = inspector.inspectSession('s-int', 'w::C:/ws', 'C:\\ws')!
        probe.syncSession(latest)
      },
      now: () => nowVal
    })
    t.after(() => probe.dispose())
    probe.setVisibility('panel', true)
    probe.syncSession(latest)

    // 89s -> 91s falls inside the exact same 15s Math.floor(now/15000) bucket (1089000 & 1091000 => bucket 72)
    nowVal = eventAt + 91_000
    await probe.tick()
    assert.equal(refreshes, 1)
    assert.equal(latest.phase.phase, 'stalled')

    nowVal = eventAt + 106_000
    await probe.tick()
    assert.equal(refreshes, 1, 'Stalled state must not trigger further refreshes without new activity')
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
  }
})
