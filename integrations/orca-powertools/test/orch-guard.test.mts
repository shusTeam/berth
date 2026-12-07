import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { BUILTIN_ROLES } from '../src/agent-roles.ts'
import { readOrchContext, evaluateDispatchPolicy } from '../src/orch-context.ts'
import type { OrchContext } from '../src/protocol.ts'

test('会话身份、当前 epoch、句柄、工作区推断及策略矩阵', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'pt-orch-guard-'))
  const sessionDbPath = path.join(dir, 'sessions.db')
  const orchestrationDbPath = path.join(dir, 'orchestration.db')
  const db = new DatabaseSync(sessionDbPath)
  const orch = new DatabaseSync(orchestrationDbPath)
  const sid = 'current-orch'
  const now = Date.now()
  try {
    db.exec(readFileSync(new URL('./fixtures/agent-session-schema.sql', import.meta.url), 'utf8'))
    orch.exec(readFileSync(new URL('./fixtures/orchestration-schema.sql', import.meta.url), 'utf8'))
    orch.exec('ALTER TABLE dispatch_contexts ADD COLUMN depth INTEGER')
    const put = db.prepare('INSERT INTO agent_session_records VALUES(?, ?)')
    put.run(sid, JSON.stringify({ provider: 'antigravity', options: { model: 'gemini-pro-orchestrator' }, location: { workspaceId: 'ws' }, lastTurn: { state: 'running', at: now } }))
    put.run('codex', JSON.stringify({ provider: 'codex', options: { model: 'gemini-pro-orchestrator' }, location: { workspaceId: 'ws' }, lastTurn: { state: 'pending', at: now } }))
    put.run('single', JSON.stringify({ provider: 'antigravity', options: { model: 'gemini-2.5-flash-lite' }, location: { workspaceId: 'other' }, lastTurn: { at: now } }))
    db.prepare('INSERT INTO journal_chat_state(session_id,epoch,last_activity_at) VALUES(?,?,?)').run(sid, 'e2', now)
    const phase = db.prepare("INSERT INTO journal_items(session_id,epoch,kind,hidden,ordinal,sequence,payload_json) VALUES(?,?,'tool-call',0,?,?,?)")
    const mark = (epoch, n, name, state = 'completed') => phase.run(sid, epoch, n, n, JSON.stringify({ body: { name, state } }))
    mark('e1', 9, 'exit_plan_mode')
    const deps = { env: {}, sessionDbPath, orchestrationDbPath, now: () => now }
    const explicit = () => readOrchContext({ callerSessionId: sid }, deps)
    assert.equal(explicit().phase, 'planning')
    mark('e2', 10, 'exit_plan_mode', 'running')
    assert.equal(explicit().phase, 'planning')
    mark('e2', 11, 'exit_plan_mode')
    assert.equal(explicit().phase, 'executing')
    mark('e2', 12, 'enter_plan_mode')
    assert.equal(explicit().phase, 'planning')
    assert.equal(readOrchContext({ callerSessionId: 'codex' }, deps).isOrch, false)
    assert.equal(readOrchContext({ workspaceId: 'ws' }, deps).isOrch, null)
    assert.equal(readOrchContext({ workspaceId: 'other' }, deps).callerSource, 'workspace')

    // identity:wt2:... 工作区通过 workspacePath 匹配 legacy <repoId>::<path> 记录
    put.run('orch-wt2', JSON.stringify({ provider: 'antigravity', options: { model: 'gemini-pro-orchestrator' }, location: { workspaceId: 'repo1::C:\\repo\\wt2-orch' }, lastTurn: { state: 'running', at: now } }))
    put.run('plain-wt2', JSON.stringify({ provider: 'codex', options: { model: 'gpt-5.4-codex' }, location: { workspaceId: 'repo1::C:\\repo\\wt2-plain' }, lastTurn: { at: now } }))
    const wt2Explicit = readOrchContext({ callerSessionId: 'orch-wt2', workspaceId: 'identity:wt2:local:1', workspacePath: 'C:/repo/wt2-orch' }, deps)
    assert.equal(wt2Explicit.isOrch, true)
    const wt2GuessOrch = readOrchContext({ workspaceId: 'identity:wt2:local:1', workspacePath: 'C:/repo/wt2-orch' }, deps)
    assert.ok(wt2GuessOrch.reasons.includes('workspace_has_orch'))
    const wt2GuessPlain = readOrchContext({ workspaceId: 'identity:wt2:local:2', workspacePath: 'C:/repo/wt2-plain' }, deps)
    assert.equal(wt2GuessPlain.isOrch, false)
    assert.equal(wt2GuessPlain.callerSource, 'workspace')
    orch.prepare("INSERT INTO dispatch_contexts (id,assignee_orca_session_id,status,depth) VALUES(?,?,'completed',2)").run('ctx_echo', sid)
    assert.deepEqual(explicit().worker, { isWorker: true, depth: 2, creatorDispatchId: 'ctx_echo' })
    assert.deepEqual(readOrchContext({}, { ...deps, env: { ORCA_TERMINAL_HANDLE: 'structworker_x' } }).worker, { isWorker: true, depth: 1 })

    for (const role of Object.values(BUILTIN_ROLES)) for (const phase of ['planning', 'executing', 'unknown'] as const) {
      for (const isOrch of [true, false, null]) for (const depth of [0, 1, 2]) for (const flags of [{}, { forceParallel: true }, { forceParallel: true, reason: '独立界面验收' }, { allowPremium: true }]) {
        const ctx: OrchContext = { callerSource: 'unknown', isOrch, phase, confidence: 'unknown', reasons: [], worker: { isWorker: depth > 0, depth } }
        const result = evaluateDispatchPolicy(role, role.agent, role.model, ctx, flags)
        const expected = flags.forceParallel && !flags.reason ? 'force_reason_required' : depth ? 'nested_dispatch_blocked' :
          role.id === 'frontend' && !flags.forceParallel ? isOrch === true ? 'orch_inline_preferred' : isOrch === null ? 'orch_caller_unknown' : '' : ''
        assert.equal(result.ok ? '' : result.code, expected)
      }
    }
    const ctx: OrchContext = { ...explicit(), isOrch: true, phase: 'executing', worker: { isWorker: false, depth: 0 } }
    const front = { ...BUILTIN_ROLES.frontend, whenOrch: 'inline-only' as const }
    assert.deepEqual(evaluateDispatchPolicy(front, front.agent, front.model, ctx, { forceParallel: true, reason: '确认具体原因' }), { ok: false, code: 'orch_inline_only', exitCode: 2 })
    const backend = BUILTIN_ROLES.backend
    assert.deepEqual(evaluateDispatchPolicy(backend, 'claude', 'premium', ctx), { ok: false, code: 'premium_agent_blocked', exitCode: 2 })
    assert.equal(evaluateDispatchPolicy(backend, 'claude', 'premium', ctx, { allowPremium: true }).ok, true)
    assert.deepEqual(evaluateDispatchPolicy({ ...backend, agent: 'claude' }, backend.agent, backend.model, ctx), { ok: false, code: 'premium_ack_required', exitCode: 2 })
    const nested = { ...backend, nested: { allow: true, maxDepth: 2 } }
    assert.equal(evaluateDispatchPolicy(nested, backend.agent, backend.model, { ...ctx, worker: { isWorker: true, depth: 1 } }).ok, true)
    assert.deepEqual(evaluateDispatchPolicy(nested, backend.agent, backend.model, { ...ctx, worker: { isWorker: true, depth: 2 } }), { ok: false, code: 'depth_exceeded', exitCode: 2 })
  } finally { orch.close(); db.close(); rmSync(dir, { recursive: true, force: true }) }
})

test('真实 helper 进程的退出码 0/1/2/3', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'pt-helper-guard-'))
  const dbPath = path.join(dir, 'sessions.db')
  const db = new DatabaseSync(dbPath)
  try {
    db.exec(readFileSync(new URL('./fixtures/agent-session-schema.sql', import.meta.url), 'utf8'))
    db.prepare('INSERT INTO agent_session_records VALUES(?, ?)').run('orch', JSON.stringify({ provider: 'antigravity', options: { model: 'gemini-pro-orchestrator' } }))
    const env = { ...process.env, ORCA_POWERTOOLS_ROLES_PATH: path.join(dir, 'roles.json'), ORCA_PT_SESSION_DB_PATH: dbPath,
      ORCA_PT_ORCHESTRATION_DB_PATH: path.join(dir, 'missing-orch.db'), ORCA_AGENT_SESSION_ID: '', ORCA_TERMINAL_HANDLE: '' }
    for (const [status, code, args] of [
      [0, undefined, ['start', '--role', 'backend', '--task', '后端任务', '--workspace-id', 'ws', '--dry-run']],
      [1, 'invalid', ['start', '--role', 'backend', '--workspace-id', 'ws', '--dry-run']],
      [2, 'orch_inline_preferred', ['start', '--role', 'frontend', '--task', '前端任务', '--caller-session', 'orch', '--workspace-id', 'ws', '--dry-run']],
      [3, 'orch_caller_unknown', ['start', '--role', 'frontend', '--task', '前端任务', '--workspace-id', 'other', '--dry-run']]
    ] as const) {
      const result = spawnSync(process.execPath, ['scripts/agent-helper.mjs', ...args], { cwd: new URL('../', import.meta.url), encoding: 'utf8', env, timeout: 10_000 })
      assert.equal(result.status, status, result.stderr + result.stdout)
      assert.equal(JSON.parse(result.stdout).code, code)
    }
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }) }
})
