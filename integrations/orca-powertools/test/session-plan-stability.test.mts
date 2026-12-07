import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { createSessionInspector } from '../src/session-inspector.ts'
import { getSqliteCtor, readSessionPlanItems } from '../src/session-journal.ts'

test('七千条 journal 中保留跨六轮 Todo，隔离子代理与清理边界，Run 只在本地计划缺席时回退', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'pt-todo-'))
  const dbPath = path.join(root, 'journal.db')
  const orchestrationDbPath = path.join(root, 'orchestration.db')
  const db = new DatabaseSync(dbPath)
  const run = new DatabaseSync(orchestrationDbPath)
  const now = Date.now()
  try {
    db.exec(readFileSync(new URL('./fixtures/agent-session-schema.sql', import.meta.url), 'utf8'))
    db.exec("ALTER TABLE journal_items ADD COLUMN producer_agent_id TEXT; ALTER TABLE journal_items ADD COLUMN context_clear INTEGER; CREATE INDEX journal_items_kind ON journal_items(session_id,epoch,kind,ordinal) WHERE hidden=0; CREATE INDEX journal_items_sequence ON journal_items(session_id,epoch,sequence);")
    db.prepare('INSERT INTO agent_session_records VALUES(?,?)').run('main', JSON.stringify({ provider: 'codex', location: { workspaceId: 'ws' } }))
    db.prepare('INSERT INTO journal_chat_state(session_id,workspace_id,epoch,last_activity_at) VALUES(?,?,?,?)').run('main', 'ws', 'e1', now)
    const insert = db.prepare("INSERT INTO journal_items(session_id,epoch,item_id,ordinal,sequence,kind,turn_item_id,hidden,subagent_row,producer_agent_id,context_clear,payload_json,lifecycle_state) VALUES('main','e1',?,?,?,?,?,0,?,?,?,?,'completed')")
    const add = (n, kind, turn, body, producer = '', child = 0, clear = 0) => insert.run('item-' + n, n, n, kind, turn, child, producer, clear, JSON.stringify({ observedAt: now - 1000 + n / 10, body }))
    db.exec('BEGIN')
    add(1, 'turn', null, { requestedAt: now - 1000 })
    add(2, 'tool-call', 'item-1', { name: 'update_plan', input: { plan: [{ step: '长期任务', status: 'pending' }] } })
    for (let i = 3; i <= 7000; i++) add(i, i % 1000 === 0 ? 'turn' : 'tool-call', 'item-' + (Math.floor(i / 1000) * 1000), { name: 'inspect' })
    add(7001, 'tool-call', 'item-7000', { name: 'TodoWrite', input: { todos: [{ content: '子代理私有', status: 'completed' }] } }, 'child', 1)
    db.exec('COMMIT')
    run.exec(readFileSync(new URL('./fixtures/orchestration-schema.sql', import.meta.url), 'utf8'))
    run.exec('CREATE TABLE runs (id TEXT PRIMARY KEY, objective TEXT, coordinator_orca_session_id TEXT, updated_at INTEGER)')
    run.prepare('INSERT INTO runs VALUES(?,?,?,?)').run('r', '编排目标', 'main', now)
    run.prepare('INSERT INTO tasks(id,run_id,task_title,status) VALUES(?,?,?,?)').run('t', 'r', '后端执行', 'dispatched')
    const inspector = createSessionInspector({ dbPath, orchestrationDbPath, mockMode: true, now: () => now })
    const initial = inspector.inspectSession('main', 'ws')
    assert.equal(initial?.plan?.planSource, 'local')
    assert.equal(initial?.plan?.steps[0].title, '长期任务')
    assert.equal(initial?.plan?.fromPriorTurn, true)
    const SQLite = getSqliteCtor()!
    const scoped = new SQLite(dbPath, { readOnly: true })
    try {
      const columns = new Set(['ordinal', 'hidden', 'context_clear'])
      const scope = " AND epoch = ? AND COALESCE(producer_agent_id, '') = '' AND COALESCE(subagent_row, 0) = 0"
      const started = performance.now()
      assert.equal(readSessionPlanItems(scoped, columns, 'sequence,kind,turn_item_id,payload_json', scope, ['main','e1']).length, 1)
      const elapsed = performance.now() - started
      assert.ok(elapsed < 30, '7k 条计划查询耗时 ' + elapsed.toFixed(2) + ' ms')
    } finally { scoped.close() }
    add(7002, 'message', 'item-7000', {}, '', 0, 1)
    const fallback = inspector.inspectSession('main', 'ws')
    assert.equal(fallback?.plan?.planSource, 'orchestration-run')
    assert.deepEqual(fallback?.plan?.steps, [{ id: 't', title: '后端执行', status: 'in_progress' }])
    add(7003, 'tool-call', 'item-7000', { name: 'TaskUpdate', input: { taskId: 'missing', status: 'completed' } })
    assert.equal(inspector.inspectSession('main', 'ws')?.plan, null)
  } finally { run.close(); db.close(); rmSync(root, { recursive: true, force: true }) }
})
