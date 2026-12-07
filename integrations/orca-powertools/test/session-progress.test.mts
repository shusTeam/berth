import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { createAgentLiveService } from '../src/agent-live.ts'
import { loadOrchestrationFacts, normalizeOrchestrationState, parseDbTimestampMs } from '../src/orchestration-facts.ts'
import { buildMergedAgentRows } from '../src/review-agents.ts'
import { createSessionInspector } from '../src/session-inspector.ts'
import { deriveSessionPhase, type RevisionRecord } from '../src/session-phase.ts'
import { filterAndStratifyAgents } from '../src/subagent-registry.ts'

const FIXTURES = path.resolve(import.meta.dirname, 'fixtures')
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

function insTurnRow(
  db: ReturnType<typeof openSqlite>,
  sid: string,
  seq: number,
  turnItemId: string,
  state: 'running' | 'completed' | 'interrupted',
  opts?: { requestedAt?: number; startedAt?: number; completedAt?: number; outcome?: string; epoch?: string }
) {
  const body = {
    kind: 'turn',
    turnId: turnItemId,
    state,
    ...(opts?.outcome ? { outcome: opts.outcome } : {}),
    ...(opts?.requestedAt !== undefined ? { requestedAt: opts.requestedAt } : {}),
    ...(opts?.startedAt !== undefined ? { startedAt: opts.startedAt } : {}),
    ...(opts?.completedAt !== undefined ? { completedAt: opts.completedAt } : {})
  }
  db.prepare(
    'INSERT INTO journal_items (session_id, epoch, item_id, revision, sequence, turn_item_id, kind, lifecycle_state, turn_completed_at, payload_json) VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, ?)'
  ).run(sid, opts?.epoch ?? 'e1', turnItemId, seq, null, 'turn', state, opts?.completedAt ?? null, JSON.stringify({ itemId: turnItemId, revision: 1, sequence: seq, observedAt: opts?.startedAt || opts?.requestedAt || 1000, body }))
}

function insItemRow(
  db: ReturnType<typeof openSqlite>,
  sid: string,
  seq: number,
  turnItemId: string,
  kind: string,
  body: Record<string, unknown>,
  opts?: { itemId?: string; messageRole?: string; observedAt?: number; revision?: number; epoch?: string }
) {
  const itemId = opts?.itemId || `item-${seq}`
  const obs = opts?.observedAt ?? 1000 + seq
  db.prepare(
    'INSERT INTO journal_items (session_id, epoch, item_id, revision, sequence, turn_item_id, kind, message_role, payload_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
  ).run(
    sid,
    opts?.epoch ?? 'e1',
    itemId,
    opts?.revision ?? 1,
    seq,
    turnItemId,
    kind,
    opts?.messageRole ?? null,
    JSON.stringify({ itemId, revision: opts?.revision ?? 1, sequence: seq, observedAt: obs, turnScope: { turnItemId }, body })
  )
}

test('turn scoping retains recent completed plans, pauses incomplete prior plans, and supports TaskCreate/TaskUpdate/delete', () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'orca-pt-plan-'))
  try {
    const dbPath = path.join(tmpDir, 'session.db')
    const db = openSqlite(dbPath, SESS_SCHEMA)
    const now = 50_000

    // Session A: Turn 1 completed TodoWrite, Turn 2 running without plan retains the recent completed plan.
    db.prepare('INSERT INTO agent_session_records (session_id, record_json) VALUES (?, ?)').run('sess-a', JSON.stringify({ provider: 'claude', conversationName: '会话A', location: { workspaceId: 'w::C:/ws' } }))
    db.prepare('INSERT INTO journal_chat_state (session_id, workspace_id, epoch, last_sequence, last_activity_at) VALUES (?, ?, ?, ?, ?)').run('sess-a', 'w::C:/ws', 'e1', 5, now)
    insTurnRow(db, 'sess-a', 1, 'turn-1', 'completed', { requestedAt: 1000, startedAt: 1100, completedAt: 2000, outcome: 'success' })
    insItemRow(db, 'sess-a', 2, 'turn-1', 'tool-call', { callId: 'c1', name: 'TodoWrite', state: 'completed', input: { todos: [{ content: '旧已完成步骤', status: 'completed' }] } }, { observedAt: 1500 })
    insTurnRow(db, 'sess-a', 3, 'turn-2', 'running', { requestedAt: 3000, startedAt: 3100 })
    insItemRow(db, 'sess-a', 4, 'turn-2', 'message', { role: 'assistant', text: '新回合对话' }, { itemId: 'msg-new', messageRole: 'assistant', observedAt: 3200 })

    // Session B: Turn 1 has incomplete plan and was interrupted -> Turn 2 carries incomplete paused plan forward, or inspected at Turn 1 shows paused + in_progress->pending
    db.prepare('INSERT INTO agent_session_records (session_id, record_json) VALUES (?, ?)').run('sess-b', JSON.stringify({ provider: 'claude', conversationName: '会话B', location: { workspaceId: 'w::C:/ws' } }))
    db.prepare('INSERT INTO journal_chat_state (session_id, workspace_id, epoch, last_sequence, last_activity_at) VALUES (?, ?, ?, ?, ?)').run('sess-b', 'w::C:/ws', 'e1', 4, now)
    insTurnRow(db, 'sess-b', 1, 'turn-b1', 'interrupted', { requestedAt: 1000, startedAt: 1100, completedAt: 2000, outcome: 'cancellation' })
    insItemRow(db, 'sess-b', 2, 'turn-b1', 'tool-call', { callId: 'b1', name: 'TaskCreate', state: 'completed', input: { taskId: 't1', subject: '步骤一', status: 'completed' } })
    insItemRow(db, 'sess-b', 3, 'turn-b1', 'tool-call', { callId: 'b2', name: 'TaskCreate', state: 'completed', input: { taskId: 't2', subject: '步骤二', status: 'in_progress' } })
    insItemRow(db, 'sess-b', 4, 'turn-b1', 'tool-call', { callId: 'b3', name: 'TaskCreate', state: 'completed', input: { taskId: 't3', subject: '待删步骤', status: 'pending' } })
    insItemRow(db, 'sess-b', 5, 'turn-b1', 'tool-call', { callId: 'b4', name: 'TaskUpdate', state: 'completed', input: { taskId: 't3', status: 'deleted' } })
    insItemRow(db, 'sess-b', 6, 'turn-b1', 'tool-call', { callId: 'b5', name: 'manage_task', state: 'completed', input: { Action: 'status' } })

    db.close()

    const inspector = createSessionInspector({ dbPath, mockMode: false, now: () => now })
    const ovA = inspector.inspectSession('sess-a', 'w::C:/ws', 'C:\\ws')
    assert.equal(ovA?.plan?.steps[0].status, 'done')
    assert.equal(ovA?.phase.phase, 'streaming')

    const ovB = inspector.inspectSession('sess-b', 'w::C:/ws', 'C:\\ws')
    assert.equal(ovB?.sessionActive, false)
    assert.equal(ovB?.phase.phase, 'interrupted')
    assert.equal(ovB?.plan?.source, 'TaskCreate')
    assert.equal(ovB?.plan?.paused, true)
    assert.equal(ovB?.plan?.steps.length, 2)
    assert.equal(ovB?.plan?.steps[1]?.status, 'pending')
    assert.equal(ovB?.recentTools.some((t) => t.name === 'manage_task'), false)
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('async invoke_subagent stays working after parent turn ends, pairs 3 same-role subagents cleanly, and respects kill_all', () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'orca-pt-sub-'))
  try {
    const dbPath = path.join(tmpDir, 'session.db')
    const homeDir = path.join(tmpDir, 'home')
    const parentUuid = 'aaaaaaaa-1111-4111-8111-111111111111'
    const c1 = '11111111-1111-4111-8111-111111111111'
    const c2 = '22222222-2222-4222-8222-222222222222'
    const c3 = '33333333-3333-4333-8333-333333333333'

    const mkBrain = (id: string, lines: unknown[]) => {
      const dir = path.join(homeDir, '.gemini', 'antigravity-cli', 'brain', id, '.system_generated', 'logs')
      mkdirSync(dir, { recursive: true })
      const p = path.join(dir, 'transcript.jsonl')
      writeFileSync(p, lines.map((l) => JSON.stringify(l)).join('\n') + '\n', 'utf8')
      return p
    }

    const parentLog = mkBrain(parentUuid, [
      { type: 'PLANNER_RESPONSE', tool_calls: [
        { id: 'tc-1', name: 'invoke_subagent', args: { Role: 'Code Reviewer', TypeName: 'research' } },
        { id: 'tc-2', name: 'invoke_subagent', args: { Role: 'Code Reviewer', TypeName: 'research' } },
        { id: 'tc-3', name: 'invoke_subagent', args: { Role: 'Code Reviewer', TypeName: 'research' } }
      ] },
      { type: 'GENERIC', content: `Created:\n{"conversationId":"${c1}"}` },
      { type: 'GENERIC', content: `Created:\n{"conversationId":"${c2}"}` },
      { type: 'GENERIC', content: `Created:\n{"conversationId":"${c3}"}` }
    ])
    // Child 1: mid-run (ends in GENERIC status DONE after tool call -> STILL working!)
    mkBrain(c1, [
      { type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'grep_search' }] },
      { type: 'GENERIC', status: 'DONE', content: 'Match list...' }
    ])
    // Child 2: final PLANNER_RESPONSE without tool_calls -> done
    mkBrain(c2, [{ type: 'PLANNER_RESPONSE', status: 'DONE', content: '第二路审阅完成' }])
    // Child 3: error
    mkBrain(c3, [{ type: 'PLANNER_RESPONSE', status: 'ERROR', content: 'Tool quota exhausted' }])

    const db = openSqlite(dbPath, SESS_SCHEMA)
    const now = Date.now()
    db.prepare('INSERT INTO agent_session_records (session_id, record_json) VALUES (?, ?)').run(
      'sess-agy-3',
      JSON.stringify({ provider: 'antigravity', conversationName: '并行子代理', location: { workspaceId: 'w::C:/ws' }, providerHandleChain: [{ linkId: `antigravity-2-${parentUuid}` }] })
    )
    db.prepare('INSERT INTO journal_chat_state (session_id, workspace_id, epoch, last_sequence, last_activity_at) VALUES (?, ?, ?, ?, ?)').run('sess-agy-3', 'w::C:/ws', 'e1', 5, now)
    // Parent turn ALREADY completed, but Child 1 is STILL running async!
    insTurnRow(db, 'sess-agy-3', 1, 'turn-1', 'completed', { requestedAt: now - 5000, startedAt: now - 4500, completedAt: now - 500, outcome: 'success' })
    insItemRow(db, 'sess-agy-3', 2, 'turn-1', 'tool-call', { callId: 'tc-1', name: 'invoke_subagent', state: 'completed', input: { Role: 'Code Reviewer', TypeName: 'research' } }, { observedAt: now - 4000 })
    insItemRow(db, 'sess-agy-3', 3, 'turn-1', 'tool-call', { callId: 'tc-2', name: 'invoke_subagent', state: 'completed', input: { Role: 'Code Reviewer', TypeName: 'research' } }, { observedAt: now - 3900 })
    insItemRow(db, 'sess-agy-3', 4, 'turn-1', 'tool-call', { callId: 'tc-3', name: 'invoke_subagent', state: 'completed', input: { Role: 'Code Reviewer', TypeName: 'research' } }, { observedAt: now - 3800 })
    db.close()

    const inspector = createSessionInspector({ dbPath, homeDir, mockMode: false, now: () => now })
    const ov = inspector.inspectSession('sess-agy-3', 'w::C:/ws', 'C:\\ws')
    assert.equal(ov?.subagents.length, 3)
    assert.deepEqual(new Set(ov?.subagents.map((s) => s.childSessionId)), new Set([c1, c2, c3]))
    const s1 = ov?.subagents.find((s) => s.childSessionId === c1)
    const s2 = ov?.subagents.find((s) => s.childSessionId === c2)
    const s3 = ov?.subagents.find((s) => s.childSessionId === c3)
    assert.equal(s1?.state, 'working')
    assert.equal(s2?.state, 'done')
    assert.equal(s3?.state, 'failed')
    // Parent session stays active in subagent-wait while live L2 child runs!
    assert.equal(ov?.sessionActive, true)
    assert.equal(ov?.phase.phase, 'subagent-wait')
    assert.equal(ov?.layers.activeSubagentCount, 1)

    // kill_all stops Child 1 immediately
    writeFileSync(parentLog, readFileSync(parentLog, 'utf8') + JSON.stringify({ type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'manage_subagents', args: { Action: '"kill_all"' } }] }) + '\n', 'utf8')
    const afterKill = inspector.inspectSession('sess-agy-3', 'w::C:/ws', 'C:\\ws')
    assert.equal(afterKill?.subagents.find((s) => s.childSessionId === c1)?.state, 'done')
    assert.equal(afterKill?.sessionActive, false)
    assert.equal(afterKill?.phase.phase, 'complete')
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('orchestrationFacts normalizes all 9 states, dedups 3 namespaces, preserves review/worker distinctions, and focusAgent sets hints cleanly', async () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'orca-pt-orch-'))
  try {
    const orchPath = path.join(tmpDir, 'orchestration.db')
    const db = openSqlite(orchPath, ORCH_SCHEMA)
    const now = 1_000_000_000
    const oldTs = now - 60 * 60_000

    db.prepare('INSERT INTO tasks (id, run_id, task_title, display_name, spec, status, result, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
      'task_live', 'run_1', 'Live audit', '性能审查 Subagent', 'SECRET_SPEC', 'working', 'SECRET_RESULT', now - 10_000
    )
    db.prepare('INSERT INTO dispatch_contexts (id, run_id, task_id, assignee_handle, assignee_orca_session_id, creator_orca_session_id, status, dispatched_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
      'ctx_live', 'run_1', 'task_live', 'structworker_1', 'sid-child-1', 'sid-parent-1', 'dispatched', now - 9_000, now - 10_000
    )
    db.prepare('INSERT INTO worker_dispatches (dispatch_id, state, stage, worktree_id, agent_terminal_handle, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
      'ctx_live', 'ready', 'running', 'w::C:/ws', 'term_1', now - 10_000, now - 1_000
    )

    // Worker awaiting question reply
    db.prepare('INSERT INTO tasks (id, run_id, task_title, display_name, created_at) VALUES (?, ?, ?, ?, ?)').run('task_q', 'run_1', 'Question worker', '等待回复 Worker', now - 8_000)
    db.prepare('INSERT INTO dispatch_contexts (id, run_id, task_id, assignee_handle, assignee_orca_session_id, creator_orca_session_id, status, dispatched_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
      'ctx_q', 'run_1', 'task_q', 'structworker_q', 'sid-child-q', 'sid-parent-1', 'dispatched', now - 7_500, now - 8_000
    )
    db.prepare('INSERT INTO worker_dispatches (dispatch_id, state, stage, worktree_id, agent_terminal_handle, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
      'ctx_q', 'working', 'running', 'w::C:/ws', 'term_q', now - 8_000, now - 500
    )
    db.prepare('INSERT INTO question_threads (message_id, run_id, dispatch_id, asker_handle, status, answer_body, created_at, awaiting) VALUES (?, ?, ?, ?, ?, ?, ?, 1)').run(
      'msg_q1', 'run_1', 'ctx_q', 'structworker_q', 'awaiting_reply', 'SECRET_BODY', now - 500
    )

    // Old settled exited retained worker (> 30 min old)
    db.prepare('INSERT INTO tasks (id, run_id, task_title, created_at) VALUES (?, ?, ?, ?)').run('task_old', 'run_1', 'Ancient ghost', oldTs)
    db.prepare('INSERT INTO dispatch_contexts (id, run_id, task_id, assignee_orca_session_id, status, dispatched_at, completed_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
      'ctx_old', 'run_1', 'task_old', 'sid-old', 'completed', oldTs, oldTs + 5000, oldTs
    )
    db.prepare('INSERT INTO worker_dispatches (dispatch_id, state, stage, worktree_id, agent_terminal_handle, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
      'ctx_old', 'succeeded', 'settled', 'w::C:/ws', 'term_old', oldTs, oldTs + 5000
    )
    db.close()

    const facts = loadOrchestrationFacts(orchPath)
    assert.equal(facts.available, true)
    assert.equal(facts.byDispatchId.get('ctx_live')?.uiState, 'working')
    assert.equal(facts.byDispatchId.get('ctx_live')?.startedAt, now - 9_000)
    assert.equal(facts.byDispatchId.get('ctx_q')?.uiState, 'waiting')
    assert.equal(normalizeOrchestrationState({ state: 'cancelled' }), 'done')
    assert.equal(normalizeOrchestrationState({ state: 'awaiting_reply' }), 'waiting')
    assert.equal(parseDbTimestampMs('2026-12-06 01:12:09'), Date.UTC(2026, 11, 6, 1, 12, 9))
    assert.equal(parseDbTimestampMs('2026-12-06T01:17:28.750Z'), Date.UTC(2026, 11, 6, 1, 17, 28, 750))
    assert.equal(parseDbTimestampMs(123456), 123456)
    assert.equal(parseDbTimestampMs('invalid'), 0)

    const rows = buildMergedAgentRows({
      cliAgents: [
        { orcaSessionId: 'sid-parent-1', kind: 'chat', agent: 'antigravity', state: 'working', worktreeId: 'w::C:/ws', title: '审查任务优化讨论', updatedAt: now },
        { orcaSessionId: 'sid-child-1', kind: 'chat', agent: 'claude', state: 'working', worktreeId: 'w::C:/ws', title: '子代理', updatedAt: now - 1_000 },
        { orcaSessionId: 'sid-parallel-1', kind: 'chat', agent: 'codex', state: 'working', worktreeId: 'w::C:/ws', title: '并行分支工作', updatedAt: now - 2_000 }
      ],
      cliWorkers: [
        { dispatchId: 'ctx_live', taskId: 'task_live', state: 'ready', liveness: 'live', terminalState: 'retained', terminal: 'term_1', workspace: 'w::C:/ws' },
        { dispatchId: 'ctx_q', taskId: 'task_q', state: 'working', liveness: 'live', terminalState: 'retained', terminal: 'term_q', workspace: 'w::C:/ws' },
        { dispatchId: 'ctx_old', taskId: 'task_old', state: 'succeeded', liveness: 'exited', terminalState: 'retained', terminal: 'term_old', workspace: 'w::C:/ws', updatedAt: oldTs }
      ],
      hostAgents: [],
      activeReviewSids: new Set(),
      orchestrationFacts: facts,
      now
    })

    // Parent row title contains '审查' but WITHOUT activeReviewSids it must stay main chat agent (isWorker=false)!
    const parentRow = rows.find((r) => r.sessionId === 'sid-parent-1')
    assert.equal(parentRow?.isWorker, false)
    // ctx_live deduped into sid-child-1; ctx_old filtered out; ctx_q retained as waiting worker -> total 4 rows (parent, child-1, parallel-1, ctx_q)
    assert.equal(rows.filter((r) => r.dispatchId === 'ctx_live').length, 1)
    assert.equal(rows.some((r) => r.dispatchId === 'ctx_old'), false)
    assert.equal(rows.find((r) => r.dispatchId === 'ctx_q')?.state, 'waiting')

    const stratified = filterAndStratifyAgents(
      { sessionId: 'sid-parent-1', recentTools: [], subagents: [{ id: 'd1', source: 'orca-worker', role: 'L2', state: 'working', childSessionId: 'sid-child-1', dispatchId: 'ctx_live', updatedAt: now }] },
      rows,
      rows
    )
    assert.equal(stratified.layers.activeSubagentCount, 1)
    // ctx_q 的父会话是 sid-parent-1，归入第二层（等待中，不计并发）；并行只剩 sid-parallel-1
    assert.equal(stratified.l2Items.length, 2)
    assert.equal(stratified.layers.activeParallelCount, 1)
    assert.equal(stratified.layers.waitingCount, 1)

    // Verify focusAgent invokes rememberHint cleanly without ReferenceError
    const liveSvc = createAgentLiveService({
      orchestrationDbPath: orchPath,
      mockMode: true,
      focusTerminalHost: async () => true,
      openWorkspaceHost: async () => true,
      focusSessionTabHost: async (opts) => opts.sessionId === 'sid-child-1',
      log: () => {}
    })
    const focused = await liveSvc.focusAgent({ dispatchId: 'ctx_live' })
    assert.equal(focused.ok, true)
    assert.equal(liveSvc.getSessionWorkerHints().get('sid-child-1')?.dispatchId, 'ctx_live')
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('deriveSessionPhase transitions accurately across all 15 lifecycle phases', () => {
  const now = 500_000
  const emptyPrev = new Map<string, RevisionRecord>()
  const baseTurn = { itemId: 't1', sequence: 1, lifecycleState: 'running', requestedAt: now - 5000, startedAt: now - 4000, observedAt: now - 5000 }

  assert.equal(deriveSessionPhase({ turn: null, items: [], liveSubagents: [], prevRevisions: emptyPrev, now }).phase.phase, 'idle')
  assert.equal(deriveSessionPhase({ turn: { ...baseTurn, startedAt: undefined }, items: [], liveSubagents: [], prevRevisions: emptyPrev, now }).phase.phase, 'queued')
  assert.equal(deriveSessionPhase({ turn: baseTurn, items: [], liveSubagents: [], prevRevisions: emptyPrev, now }).phase.phase, 'awaiting-first-token')
  assert.equal(deriveSessionPhase({ turn: { ...baseTurn, startedAt: now - 130_000 }, items: [], liveSubagents: [], prevRevisions: emptyPrev, now }).phase.phase, 'stalled')

  // Antigravity reasoning without body.state: stays thinking even past 90s only while revision increments; stalls at 90s when revision stops!
  const reasonItem = { itemId: 'r1', sequence: 2, revision: 2, kind: 'message', messageRole: 'reasoning', observedAt: now - 95_000, body: {} }
  const grew = deriveSessionPhase({ turn: baseTurn, items: [reasonItem], liveSubagents: [], prevRevisions: new Map([['r1', { revision: 1, observedAt: now - 96_000 }]]), now })
  assert.equal(grew.phase.phase, 'thinking')
  const stalledReason = deriveSessionPhase({ turn: baseTurn, items: [reasonItem], liveSubagents: [], prevRevisions: grew.nextRevisions, now })
  assert.equal(stalledReason.phase.phase, 'stalled')

  assert.equal(deriveSessionPhase({ turn: baseTurn, items: [{ itemId: 's1', sequence: 2, revision: 1, kind: 'tool-call', observedAt: now - 1000, body: { name: 'grep_search', state: 'running' } }], liveSubagents: [], prevRevisions: emptyPrev, now }).phase.phase, 'searching')
  assert.equal(deriveSessionPhase({ turn: baseTurn, items: [{ itemId: 't2', sequence: 2, revision: 1, kind: 'tool-call', observedAt: now - 1000, body: { name: 'run_command', state: 'running' } }], liveSubagents: [], prevRevisions: emptyPrev, now }).phase.phase, 'tool')
  assert.equal(deriveSessionPhase({ turn: baseTurn, items: [{ itemId: 'a1', sequence: 2, revision: 1, kind: 'message', messageRole: 'assistant', observedAt: now - 1000, body: {} }], liveSubagents: [], prevRevisions: emptyPrev, now }).phase.phase, 'streaming')
  assert.equal(deriveSessionPhase({ turn: baseTurn, items: [{ itemId: 'q1', sequence: 3, revision: 1, kind: 'question', observedAt: now - 1000, body: { question: 'Allow?' } }], liveSubagents: [], prevRevisions: emptyPrev, now }).phase.phase, 'awaiting-user')
  assert.equal(deriveSessionPhase({ turn: baseTurn, items: [{ itemId: 'st1', sequence: 3, revision: 1, kind: 'status', observedAt: now - 1000, body: { text: 'Reconnecting retrying 2/5', providerFrame: { kind: 'notification:error' } } }], liveSubagents: [], prevRevisions: emptyPrev, now }).phase.phase, 'retrying')
  assert.equal(deriveSessionPhase({ turn: baseTurn, items: [{ itemId: 'st2', sequence: 3, revision: 1, kind: 'status', observedAt: now - 1000, body: { presentation: 'compaction', text: 'Compacting' } }], liveSubagents: [], prevRevisions: emptyPrev, now }).phase.phase, 'compacting')
  assert.equal(deriveSessionPhase({ turn: { ...baseTurn, lifecycleState: 'completed', completedAt: now - 500 }, items: [], liveSubagents: [{ id: 'sub1', source: 'agy-subagent', role: 'R', state: 'working', updatedAt: now - 100 }], prevRevisions: emptyPrev, now }).phase.phase, 'subagent-wait')
  assert.equal(deriveSessionPhase({ turn: { ...baseTurn, lifecycleState: 'completed', outcome: 'success', completedAt: now - 500 }, items: [], liveSubagents: [], prevRevisions: emptyPrev, now }).phase.phase, 'complete')
  assert.equal(deriveSessionPhase({ turn: { ...baseTurn, lifecycleState: 'interrupted', outcome: 'cancellation', completedAt: now - 500 }, items: [], liveSubagents: [], prevRevisions: emptyPrev, now }).phase.phase, 'interrupted')
  assert.equal(deriveSessionPhase({ turn: { ...baseTurn, lifecycleState: 'completed', outcome: 'failure', completedAt: now - 500 }, items: [], liveSubagents: [], prevRevisions: emptyPrev, now }).phase.phase, 'error')
})

test('historical agent-handoff and old unmatched agent-start never resurrect as working subagents', () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'orca-pt-handoff-'))
  try {
    const dbPath = path.join(tmpDir, 'session.db')
    const db = openSqlite(dbPath, SESS_SCHEMA)
    const now = 2_000_000_000
    const oldObs = now - 2 * 86_400_000
    db.prepare('INSERT INTO agent_session_records (session_id, record_json) VALUES (?, ?)').run('sess-h', JSON.stringify({ provider: 'antigravity', conversationName: '主会话', location: { workspaceId: 'w::C:/ws' } }))
    db.prepare('INSERT INTO journal_chat_state (session_id, workspace_id, epoch, last_sequence, last_activity_at) VALUES (?, ?, ?, ?, ?)').run('sess-h', 'w::C:/ws', 'e1', 5, now)
    insTurnRow(db, 'sess-h', 1, 'turn-old', 'completed', { startedAt: oldObs, completedAt: oldObs + 5000, outcome: 'success' })
    insItemRow(db, 'sess-h', 2, 'turn-old', 'agent-handoff', { kind: 'agent-handoff', launchId: 'h1', agent: 'claude' }, { observedAt: oldObs })
    insItemRow(db, 'sess-h', 3, 'turn-old', 'agent-start', { kind: 'agent-start', dispatchId: 'ctx_gone', worker: { name: '两日前 Worker', agent: 'codex' } }, { observedAt: oldObs })
    insTurnRow(db, 'sess-h', 4, 'turn-now', 'running', { requestedAt: now - 2000, startedAt: now - 1500 })
    insItemRow(db, 'sess-h', 5, 'turn-now', 'tool-call', { callId: 't-cur', name: 'run_command', state: 'running', input: { command: 'go test ./...' } }, { observedAt: now - 1000 })
    db.close()

    const inspector = createSessionInspector({ dbPath, mockMode: false, now: () => now })
    const ov = inspector.inspectSession('sess-h', 'w::C:/ws', 'C:\\ws')
    assert.equal(ov?.phase.phase, 'tool')
    assert.equal(ov?.layers.activeSubagentCount, 0)
    assert.equal(ov?.subagents.some((s) => s.state === 'working'), false)
    assert.equal(ov?.subagents.some((s) => s.role.includes('claude') && s.id.includes('agent-handoff')), false)
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
  }
})
