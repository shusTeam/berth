import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { promisify } from 'node:util'
import { createRolesStore } from '../src/agent-roles-store.ts'
import { BUILTIN_ROLES, buildRoleMarker, parseRolesFile } from '../src/agent-roles.ts'
import { PAGE_RPC_OPS } from '../src/cdp-client.ts'
import { COLLABORATION_RPC_OPS } from '../src/collaboration-rpc-ops.ts'
import { filterAgentsForWorkspace } from '../src/active-turn-probe.ts'
import type { AgentLiveRow } from '../src/protocol.ts'
import { EMPTY_ORCHESTRATION_FACTS, loadOrchestrationFacts } from '../src/orchestration-facts.ts'
import { createExternalReviewDiscoverer } from '../src/review-discover.ts'
import { collectDescendantScope, buildWorktreeTree, findAdoptCandidates, buildOrchestrationSnapshot, type WorktreePsRow } from '../src/worktree-lineage.ts'
import { compactPanelSnapshot, type WorkerSnapshot } from '../src/worker-snapshot.ts'
import { DEFAULT_SETTINGS } from '../src/protocol.ts'
import { canonicalFsPath } from '../src/review-cli.ts'
import { createSubagentLauncher, resolveAgentLaunch } from '../src/subagent-launch.ts'
import { createSubagentCleanup } from '../src/subagent-cleanup.ts'

const execute = promisify(execFile)
const base = { schemaVersion: 2, revision: 1, updatedAt: 0, roles: {}, aliases: {} }
test('角色文件拒绝不兼容版本、脏配置和不可编辑字段', () => {
  const clean = parseRolesFile(base)
  assert.ok(clean.ok)
  assert.equal(clean.value.aliases.orch.effort, '')
  assert.match(clean.value.roles['diff-review'].model, /codex/)
  assert.equal(parseRolesFile({ ...base, roles: { frontend: { ...BUILTIN_ROLES.frontend, model: 'sub2api\\gemini-2.5-flash-lite' } } }).ok, false)
  assert.throws(() => resolveAgentLaunch(BUILTIN_ROLES.frontend, {}, { model: 'sub2api\\gemini-2.5-flash-lite' }), /原生模型/)
  assert.equal(parseRolesFile({ ...base, schemaVersion: 1 }).code, 'unsupported_version')
  assert.equal(parseRolesFile(JSON.stringify(base).replace('\"aliases\":{}', '\"aliases\":{},\"aliases\":{}')).ok, false)
  for (const patch of [
    { roles: null }, { aliases: [] }, { revision: 0 }, { updatedAt: null },
    { roles: { frontend: { ...BUILTIN_ROLES.frontend, mode: 'diff-review' } } },
    { roles: { 'plan-review': { ...BUILTIN_ROLES['plan-review'], worktree: 'current' } } },
    { roles: { frontend: { ...BUILTIN_ROLES.frontend, model: '' } } },
    { roles: { frontend: { ...BUILTIN_ROLES.frontend, label: 'x\u0000' } } },
    { roles: { frontend: { ...BUILTIN_ROLES.frontend, nested: { allow: false, maxDepth: 2 } } } },
    { roles: { frontend: { ...BUILTIN_ROLES.frontend, label: 0 } } },
    { roles: { frontend: { ...BUILTIN_ROLES.frontend, unknown: true } } },
    { aliases: { HYD: { agent: 'codex', model: 'x' } } }, { aliases: { leon: { agent: 'codex', model: '' } } }
  ]) assert.equal(parseRolesFile({ ...base, ...patch }).ok, false, JSON.stringify(patch))
})

test('合成旧版本只读回落，跨进程记录序列化，重置及乐观并发', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'pt-role-lock-'))
  const file = path.join(dir, 'roles.json')
  try {
    writeFileSync(file, '{"schemaVersion":1}')
    const store = createRolesStore(file)
    assert.equal(store.read().code, 'unsupported_version')
    assert.equal(readFileSync(file, 'utf8'), '{"schemaVersion":1}')
    assert.equal(store.resetRoles().roles?.revision, 1)
    writeFileSync(file + '.lock', '{}')
    const old = new Date(Date.now() - 60_000)
    utimesSync(file + '.lock', old, old)
    const run = (i: number) => execute(process.execPath, ['scripts/agent-helper.mjs', 'record-dispatch', '--file', file, '--role', i % 2 ? 'backend' : 'frontend', '--dispatch', 'ctx_' + i, '--workspace', dir],
      { cwd: new URL('../', import.meta.url), timeout: 10_000 })
    await Promise.all(Array.from({ length: 10 }, (_, i) => run(i)))
    assert.equal(store.read().revision, 11)
    assert.equal(store.updateRoles({ revision: 1, aliases: {} }).code, 'revision_conflict')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

const row = (id: string, extra: Partial<WorktreePsRow> = {}): WorktreePsRow => ({
  worktreeId: id, displayName: id, branch: 'refs/heads/' + id, path: path.resolve(id), repoId: 'repo', workspaceKind: 'git',
  isMainWorktree: false, isActive: false, isPinned: false, parentWorktreeId: null, childWorktreeIds: [], sessionIds: [],
  liveTerminalCount: 0, unverifiableTerminalCount: 0, workspaceStatus: 'in-progress', ...extra
})

test('编排 WAL 增量、旧派发窗口、问题报告以及跨工作树血缘', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'pt-facts-'))
  const file = path.join(dir, 'orch.db')
  const db = new DatabaseSync(file)
  const now = Date.now()
  try {
    db.exec(readFileSync(new URL('./fixtures/orchestration-schema.sql', import.meta.url), 'utf8'))
    db.exec("PRAGMA journal_mode=WAL; ALTER TABLE worker_dispatches ADD COLUMN start_options TEXT; ALTER TABLE tasks ADD COLUMN deps TEXT; ALTER TABLE dispatch_contexts ADD COLUMN depth INTEGER; CREATE TABLE messages(id TEXT, sequence INTEGER, type TEXT, subject TEXT, body TEXT, payload TEXT)")
    const insert = db.prepare('INSERT INTO dispatch_contexts (id,task_id,run_id,assignee_orca_session_id,creator_orca_session_id,creator_dispatch_id,status,created_at,depth) VALUES(?,?,?,?,?,?,?,?,?)')
    insert.run('ctx_child', 't', 'r', 'child-session', 'main-session', null, 'dispatched', now, 1)
    insert.run('ctx_grand', 't2', 'r', 'grand-session', 'child-session', 'ctx_child', 'dispatched', now - 20 * 86400000, 2)
    insert.run('ctx_old', 't3', 'r', 'old', 'main-session', null, 'completed', now - 20 * 86400000, 1)
    db.prepare('INSERT INTO tasks (id, display_name, spec, deps) VALUES (?,?,?,?)').run('t', '实施', buildRoleMarker('backend','implement'), '["t0"]')
    db.prepare('INSERT INTO worker_dispatches (dispatch_id, worktree_id, state, start_options) VALUES (?,?,?,?)').run('ctx_child', 'child', 'ready', JSON.stringify({ worktree: 'new-top-level', launch: { effective: { agent: 'codex', model: 'gpt-5.4-codex', effort: 'high' } } }))
    db.prepare('INSERT INTO worker_dispatches (dispatch_id, worktree_id, state) VALUES (?,?,?)').run('ctx_grand','grand','ready')
    const query = () => loadOrchestrationFacts(file, BUILTIN_ROLES, now, path.join(dir, 'no-journal'))
    const start = query()
    assert.equal(query(), start)
    assert.equal(start.byDispatchId.size, 2)
    assert.equal(start.byDispatchId.get('ctx_child')?.roleId, 'backend')
    assert.deepEqual(start.byDispatchId.get('ctx_child')?.deps, ['t0'])
    assert.equal(start.byDispatchId.get('ctx_grand')?.unauthorizedNested, true)
    const add = db.prepare('INSERT INTO messages VALUES (?,?,?,?,?,?)')
    add.run('msg_question', 1, 'question', '问题', '细节', '{}')
    db.prepare('INSERT INTO question_threads(message_id,dispatch_id,status,created_at) VALUES (?,?,?,?)').run('msg_question','ctx_child','open',now)
    add.run('msg_done', 2, 'worker_done', '交付', '实现完成', JSON.stringify({ dispatchId: 'ctx_child', filesModified: ['a.ts'], outcome: 'succeeded' }))
    const after = query()
    assert.notEqual(after, start)
    assert.deepEqual(after.byDispatchId.get('ctx_child')?.filesModified, ['a.ts'])
    assert.equal(after.byDispatchId.get('ctx_child')?.openQuestion?.body, '细节')
    const ps = [row('root', { isMainWorktree: true, sessionIds: ['main-session'] }), row('child'), row('grand', { parentWorktreeId: 'child' })]
    assert.equal(findAdoptCandidates(ps, after)[0].parentWorktreeId, 'root')
    assert.equal(buildWorktreeTree(ps, after, BUILTIN_ROLES)[0].childStats?.total, 2)
    const scope = collectDescendantScope('main-session', ps, after, 'root')
    const agents = [{ id: 'a', workspaceId: 'grand' }, { id: 'b', workspaceId: 'elsewhere', parentSessionId: 'grand-session' }, { id: 'c', workspaceId: 'other' }] as AgentLiveRow[]
    assert.deepEqual(filterAgentsForWorkspace(agents, 'root', '', 'main-session', scope).map(agent => agent.id), ['a','b'])
    db.exec('DELETE FROM messages')
    assert.equal(query().byDispatchId.get('ctx_child')?.finalReport, undefined)
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }) }
})

test('实现派发即使叫审查也不会触发扫描', async () => {
  const seen: string[][] = []
  const agent: AgentLiveRow = { id: 'impl', sessionId: 'impl', title: 'codex review', agent: 'codex', roleLabel: '后端', roleId: 'backend', roleMode: 'implement',
    dispatchId: 'ctx_impl', isWorker: true, canSendMain: false, latestStepText: '', state: 'done', startedAt: 1, updatedAt: 1 }
  const rows = await createExternalReviewDiscoverer().discover({ agents: [agent], existingRuns: [], runOrcaCliJson: async args => { seen.push(args); return { ok: true, result: { messages: [] } } } })
  assert.deepEqual(rows, [])
  assert.equal(seen.some(args => args[0] === 'agent'), false)
})

test('安全清理阻断矩阵、90 秒凭证、重新采样与无 force 删除', async () => {
  const baseRow = row('child', { parentWorktreeId: 'main' })
  const main = row('main', { isMainWorktree: true })
  let current = baseRow
  let dirty = false
  let now = Date.now()
  const requests: string[][] = []
  const oid = 'a'.repeat(40)
  const service = createSubagentCleanup({
    runCliJson: async args => { requests.push(args); return { ok: true, result: { worktrees: [main, current] } } },
    getFacts: () => ({ ...EMPTY_ORCHESTRATION_FACTS, available: true }),
    releaseWorker: async () => ({ ok: true }),
    git: async (_cwd, args) => args[0] === 'status' ? ['# branch.oid ' + oid, '# branch.ab +0 -0', ...(dirty ? ['? new.ts'] : []), ''].join('\0') :
      args[0] === 'rev-parse' ? oid : args[0] === 'rev-list' ? '0' : 'child\n',
    now: () => now
  })
  for (const patch of [{ isMainWorktree: true }, { isActive: true }, { isPinned: true }, { liveTerminalCount: 1 }, { childWorktreeIds: ['other'] }]) {
    current = { ...baseRow, ...patch }
    assert.equal((await service.planCleanup('child')).plan?.canClean, false)
  }
  current = baseRow
  dirty = true
  assert.deepEqual((await service.planCleanup('child')).plan?.blockers, ['dirty_worktree'])
  dirty = false
  const expires = (await service.planCleanup('child')).plan!
  now += 90_000
  assert.equal((await service.executeCleanup('child', expires.digest)).ok, false)
  const refreshed = (await service.planCleanup('child')).plan!
  assert.notEqual(refreshed.digest, expires.digest)
  assert.equal((await service.executeCleanup('child', expires.digest)).ok, false)
  const stale = refreshed
  dirty = true
  assert.equal((await service.executeCleanup('child', stale.digest)).ok, false)
  dirty = false
  const valid = (await service.planCleanup('child')).plan!
  assert.equal((await service.executeCleanup('child', valid.digest)).removed, true)
  assert.deepEqual(requests.filter(args => args[1] === 'rm'), [['worktree', 'rm', '--environment', 'local', '--worktree', 'id:child', '--json']])
})

test('页面新 RPC 动作全部有宿主 handlers 且使用同一校验入口', () => {
  const bindings = readFileSync(new URL('../src/worker-collaboration.ts', import.meta.url), 'utf8')
  const page = readFileSync(new URL('../src/worker-page-rpc.ts', import.meta.url), 'utf8')
  const registered = [...bindings.matchAll(/panels\.handle\('([^']+)', handlers\['\1'\]\)/g)].map(match => match[1])
  assert.deepEqual(registered, [...COLLABORATION_RPC_OPS])
  assert.ok(registered.every(op => PAGE_RPC_OPS.has(op)))
  assert.match(page, /isCollaborationRpc\(op\).*deps\.collaborationRpc\(op, payload\)/)
  assert.equal(PAGE_RPC_OPS.has('review.syncProfiles'), false)
})

test('派发通过统一校验并核实子树回执，仅合成调用会执行写动作', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'pt-launch-'))
  const roles = createRolesStore(path.join(root, 'roles.json'))
  const coordinator = row('parent', { sessionIds: ['coordinator'] })
  const child = row('child', { parentWorktreeId: 'parent' })
  const calls: string[][] = []
  let spec = ''
  try {
    const launcher = createSubagentLauncher({
      roles, getFacts: () => EMPTY_ORCHESTRATION_FACTS,
      getWorkspace: async () => ({ workspaceId: 'parent', path: coordinator.path, branch: coordinator.branch, displayName: coordinator.displayName }),
      orchDeps: { env: {}, sessionDbPath: path.join(root, 'missing-session'), orchestrationDbPath: path.join(root, 'missing-orch') },
      runCliJson: async args => {
        calls.push(args)
        if (args[0] === 'worktree') return { ok: true, result: { worktrees: [coordinator, child] } }
        const file = args[args.indexOf('--spec-file') + 1]
        spec = readFileSync(file, 'utf8')
        return { ok: true, result: { dispatchId: 'ctx_backend', taskId: 'task_backend', runId: 'run_x', state: 'ready', workspace: 'child', terminal: 'structworker_x' } }
      }
    })
    assert.equal((await launcher({ roleId: 'backend', task: null })).code, 'invalid')
    assert.equal((await launcher({ roleId: 'frontend', task: '前端' })).code, 'orch_probe_unavailable')
    assert.deepEqual(calls, [])
    const result = await launcher({ roleId: 'backend', task: '第一行\n第二行' })
    assert.equal(result.ok, true)
    assert.equal(result.task?.parentWorktreeId, 'parent')
    assert.equal(result.task?.terminalHandle, 'structworker_x')
    assert.match(spec, /^\[\[ORCA_PT_ROLE backend implement\]\]/)
    assert.match(spec, /第一行\n第二行/)
    assert.equal(calls.filter(args => args[1] === 'worker-start').length, 1)
    assert.equal(roles.readRecent(canonicalFsPath(coordinator.path), 'backend')?.dispatchId, 'ctx_backend')

    // R1-02 并发同任务互斥
    let unblock!: () => void
    const held = new Promise<void>(resolve => { unblock = resolve })
    const holdingLauncher = createSubagentLauncher({
      roles, getFacts: () => EMPTY_ORCHESTRATION_FACTS,
      getWorkspace: async () => ({ workspaceId: 'parent', path: coordinator.path, branch: coordinator.branch, displayName: coordinator.displayName }),
      orchDeps: { env: {}, sessionDbPath: path.join(root, 'missing-session'), orchestrationDbPath: path.join(root, 'missing-orch') },
      runCliJson: async args => {
        if (args[0] === 'worktree') return { ok: true, result: { worktrees: [coordinator, child] } }
        await held
        return { ok: true, result: { dispatchId: 'ctx_conc', taskId: 'task_conc', runId: 'run_c', state: 'ready', workspace: 'child', terminal: 'structworker_c' } }
      }
    })
    const first = holdingLauncher({ roleId: 'backend', task: '并发互斥任务' })
    await new Promise(resolve => setImmediate(resolve))
    const dup = await holdingLauncher({ roleId: 'backend', task: '并发互斥任务' })
    assert.equal(dup.ok, false)
    assert.equal(dup.code, 'launch_in_progress')
    unblock()
    assert.equal((await first).ok, true)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('buildOrchestrationSnapshot 保留全量今日计数并裁剪正文，compactPanelSnapshot 压至 220KB 内', () => {
  const now = Date.now()
  const byDispatchId = new Map()
  for (let i = 0; i < 45; i += 1) {
    byDispatchId.set('ctx_e_' + i, {
      dispatchId: 'ctx_e_' + i, taskId: 'task_' + i, runId: 'run_1', title: 'task ' + i,
      roleId: 'backend', roleMode: 'implement', roleLabel: '后端', roleShort: '后',
      agent: 'claude', model: 'm', uiState: 'done', rawStatus: 'succeeded',
      startedAt: now, updatedAt: now + i, hasOpenQuestion: false,
      finalReport: 'x'.repeat(500), filesModified: Array.from({ length: 24 }, (_, k) => 'f' + k + '.ts')
    })
  }
  byDispatchId.set('ctx_live', {
    dispatchId: 'ctx_live', taskId: 'task_live', runId: 'run_1', title: 'live',
    roleId: 'backend', roleMode: 'implement', roleLabel: '后端', roleShort: '后',
    agent: 'codex', model: 'm', uiState: 'working', rawStatus: 'running',
    startedAt: now, updatedAt: now + 999, hasOpenQuestion: false
  })
  const orch = buildOrchestrationSnapshot([], {
    available: true, stamp: '1:1', byDispatchId, bySessionId: new Map(), byParentSessionId: new Map()
  }, BUILTIN_ROLES, [])
  assert.equal(orch.todayClaudeImplementCount, 45)
  assert.equal(orch.tasks.length, 41)
  const ended = orch.tasks.find(t => t.dispatchId.startsWith('ctx_e_'))!
  assert.ok((ended.finalReport || '').length <= 320)
  assert.equal(ended.filesModified?.length, 16)

  const hugeAgent = (i: number) => ({
    id: 'ag_' + i, kind: 'chat' as const, title: '会话_' + i, agent: 'codex',
    roleLabel: '会话', state: 'done' as const, latestStepText: 'z'.repeat(900),
    startedAt: now, updatedAt: now - i, isWorker: false, canSendMain: true
  })
  const bigSnap = {
    seq: 1, settings: { ...DEFAULT_SETTINGS }, workspace: { displayName: 's', branch: 'b', path: 'C:/s' },
    cdp: { connected: false, mountedCount: 0, pageCount: 0, shortcutPatched: false, activePortFileExists: false },
    proxy: { enabled: false, active: false, source: 'off' },
    agents: [], allAgents: Array.from({ length: 280 }, (_, i) => hugeAgent(i)),
    reviews: [], providers: Array.from({ length: 30 }, (_, i) => ({ id: 'p' + i, name: 'P' + i, protocol: 'openai' as const, baseUrl: 'https://x.com', models: Array(200).fill('m'), enabled: true })),
    telemetry: { generatedAt: now, providers: [], quotas: [], byModel: [], recentRequests: Array.from({ length: 80 }, (_, i) => ({ id: 'r' + i, provider: 'x', model: 'm', tokens: 1, at: now - i, detail: 'y'.repeat(1200) })) },
    orchestration: orch, pendingManualTranslate: false, mockMode: true, updatedAt: now
  } as never as WorkerSnapshot
  assert.ok(Buffer.byteLength(JSON.stringify(bigSnap), 'utf8') > 300_000)
  const slim = compactPanelSnapshot(bigSnap, 220_000)
  assert.ok(Buffer.byteLength(JSON.stringify(slim), 'utf8') <= 220_000)
})
