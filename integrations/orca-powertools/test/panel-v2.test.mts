import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test, { type TestContext } from 'node:test'
import { filterAndStratifyAgents } from '../src/agent-stratify.ts'
import { cleanReportText, loadOrchestrationFacts } from '../src/orchestration-facts.ts'
import { AGENT_STALE_MS, buildAgentsFoldContent, displayAgentTitle } from '../src/panel-agents-section.ts'
import { paceStatus, percentText } from '../src/panel-charts.ts'
import { applyThemeScheme, resolveInitialThemeScheme } from '../src/panel.ts'
import { createReviewView, reviewBadge, reviewScopeName, sendBlockReason } from '../src/panel-extra-tabs.ts'
import { DEFAULT_SETTINGS, type AgentLiveRow, type OverviewSnapshot, type SessionSubagentItem } from '../src/protocol.ts'
import { createSessionInspector } from '../src/session-inspector.ts'
import { isTurnRunning, type ParsedJournalItem, type ParsedJournalTurn } from '../src/session-journal.ts'
import { deriveSessionPhase, requestStateOf } from '../src/session-phase.ts'
import { isSearchToolName } from '../src/session-signals.ts'
import { mapNativeState, readNativeSubagentBlock } from '../src/subagent-registry.ts'

const FIXTURES = path.resolve(import.meta.dirname, 'fixtures')
const SESS_SCHEMA = readFileSync(path.join(FIXTURES, 'agent-session-schema.sql'), 'utf8')
const ORCH_SCHEMA = readFileSync(path.join(FIXTURES, 'orchestration-schema.sql'), 'utf8')
const UUID_A = 'aaaaaaaa-1111-4111-8111-111111111111'
const UUID_B = 'bbbbbbbb-2222-4222-8222-222222222222'

type Db = { exec(sql: string): void; prepare(sql: string): { run(...args: unknown[]): void }; close(): void }
function openSqlite(dbPath: string, schemaSql: string): Db {
  const mod = (process.getBuiltinModule?.('node:sqlite') ?? null) as { DatabaseSync?: new (p: string) => Db } | null
  assert.ok(mod?.DatabaseSync, 'node:sqlite DatabaseSync required')
  const db = new mod.DatabaseSync(dbPath)
  db.exec(schemaSql)
  return db
}

function journalItem(body: Record<string, unknown>, seq = 1): ParsedJournalItem {
  return { sequence: seq, revision: 1, kind: 'message', messageRole: 'system', observedAt: 1000 + seq, body }
}

function turn(patch: Partial<ParsedJournalTurn>): ParsedJournalTurn {
  return { sequence: 1, lifecycleState: '', observedAt: 1000, ...patch }
}

test('原生子代理块解析：仅接受带 UUID 的 subagent 块，settledAt 与终态一律视为结束', () => {
  const block = readNativeSubagentBlock(journalItem({ blocks: [{ type: 'text', text: 'x' }, {
    type: 'subagent', id: UUID_A, label: '"代码审查"', state: 'Completed', startedAt: 100, settledAt: 900, lastMessage: '最终结论：无问题'
  }] }))
  assert.deepEqual(block, { id: UUID_A, label: '代码审查', state: 'completed', startedAt: 100, settledAt: 900, lastMessage: '最终结论：无问题' })
  assert.equal(readNativeSubagentBlock(journalItem({ blocks: [{ type: 'subagent', id: 'not-a-uuid', state: 'running' }] })), null)
  assert.equal(readNativeSubagentBlock(journalItem({})), null)

  assert.equal(mapNativeState('running'), 'working')
  assert.equal(mapNativeState('running', 1234), 'done')
  assert.equal(mapNativeState('completed'), 'done')
  assert.equal(mapNativeState('stopped'), 'done')
  assert.equal(mapNativeState('queued'), 'waiting')
  assert.equal(mapNativeState('failed'), 'failed')
  assert.equal(mapNativeState(''), 'working')
})

test('轮次在途判定兼顾 live_work：终态或已完成时间优先于 live_work', () => {
  assert.equal(isTurnRunning(null), false)
  assert.equal(isTurnRunning(turn({ lifecycleState: 'running' })), true)
  assert.equal(isTurnRunning(turn({ lifecycleState: 'streaming', liveWork: true })), true)
  assert.equal(isTurnRunning(turn({ lifecycleState: 'streaming' })), false)
  assert.equal(isTurnRunning(turn({ lifecycleState: 'completed', liveWork: true })), false)
  assert.equal(isTurnRunning(turn({ lifecycleState: 'running', completedAt: 10 })), false)
})

test('模型请求态只在轮次在途且由模型推进时出现', () => {
  assert.equal(requestStateOf('awaiting-first-token', true), 'pending')
  assert.equal(requestStateOf('retrying', true), 'pending')
  assert.equal(requestStateOf('streaming', true), 'streaming')
  assert.equal(requestStateOf('thinking', true), 'streaming')
  assert.equal(requestStateOf('tool', true), undefined)
  assert.equal(requestStateOf('streaming', false), undefined)

  const now = 10_000
  const running = deriveSessionPhase({ turn: turn({ lifecycleState: 'running', requestedAt: now - 500, observedAt: now - 500 }),
    items: [], liveSubagents: [], prevRevisions: new Map(), now })
  assert.equal(running.phase.request, 'pending')
  const done = deriveSessionPhase({ turn: turn({ lifecycleState: 'completed', outcome: 'success', completedAt: now - 100 }),
    items: [], liveSubagents: [], prevRevisions: new Map(), now })
  assert.equal(done.phase.request, undefined)
})

test('Claude 展示名工具（Read file / Searched / Grep）归入检索类，非检索名不误判', () => {
  for (const name of ['Read', 'Read file', 'Searched 3 files', 'Grep', 'Glob', 'List files', 'Fetched', 'view']) assert.equal(isSearchToolName(name), true, name)
  for (const name of ['Readme writer', 'Edit', 'Bash', 'TodoWrite', 'viewer']) assert.equal(isSearchToolName(name), false, name)
})

test('分层：父会话为当前会话的行归入第二层，同会话去重，并发只计 working，等待单列', () => {
  const now = Date.now()
  const row = (patch: Partial<AgentLiveRow> & Pick<AgentLiveRow, 'id' | 'state'>): AgentLiveRow => ({
    kind: 'chat', title: patch.id, agent: 'claude', roleLabel: '会话', latestStepText: '', startedAt: now, updatedAt: now,
    isWorker: false, canSendMain: false, ...patch
  })
  const subs: SessionSubagentItem[] = [{ id: 'n1', source: 'claude-task', role: '审查', state: 'working', childSessionId: 'child-1', updatedAt: now }]
  const all = [
    row({ id: 'main', sessionId: 'main', state: 'working' }),
    row({ id: 'child-1', sessionId: 'child-1', state: 'working', parentSessionId: 'main' }),
    row({ id: 'child-2', sessionId: 'child-2', state: 'waiting', parentSessionId: 'main' }),
    row({ id: 'child-2-dup', sessionId: 'child-2', state: 'waiting', parentSessionId: 'main' }),
    row({ id: 'par-1', sessionId: 'par-1', state: 'working' }),
    row({ id: 'par-2', sessionId: 'par-2', state: 'blocked' }),
    row({ id: 'par-3', sessionId: 'par-3', state: 'done' })
  ]
  const out = filterAndStratifyAgents({ sessionId: 'main', subagents: subs, recentTools: [] }, all, all)
  assert.deepEqual(out.l2Items.map((i) => i.subagent?.childSessionId ?? i.worker?.sessionId), ['child-1', 'child-2'])
  assert.deepEqual(out.l3Items.map((i) => i.worker.sessionId).sort(), ['par-1', 'par-2', 'par-3'])
  assert.equal(out.layers.activeSubagentCount, 1)
  assert.equal(out.layers.activeParallelCount, 1)
  assert.equal(out.layers.waitingCount, 2)
})

test('会话库：原生子代理行权威覆盖状态并带最终报告，子代理自身的工具行不混入父会话', () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'orca-pt-v2-'))
  try {
    const dbPath = path.join(tmpDir, 'session.db')
    const db = openSqlite(dbPath, SESS_SCHEMA)
    db.exec('ALTER TABLE journal_items ADD COLUMN producer_agent_id TEXT')
    const now = 90_000
    db.prepare('INSERT INTO agent_session_records (session_id, record_json) VALUES (?, ?)').run('sess-n', JSON.stringify({ provider: 'claude', conversationName: '原生子代理会话', location: { workspaceId: 'w::C:/ws' } }))
    db.prepare('INSERT INTO journal_chat_state (session_id, workspace_id, epoch, last_sequence, last_activity_at) VALUES (?, ?, ?, ?, ?)').run('sess-n', 'w::C:/ws', 'e1', 6, now)
    const ins = db.prepare('INSERT INTO journal_items (session_id, epoch, item_id, revision, sequence, turn_item_id, kind, message_role, lifecycle_state, live_work, subagent_row, producer_agent_id, payload_json) VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    const payload = (itemId: string, seq: number, body: Record<string, unknown>, turnItemId?: string) =>
      JSON.stringify({ itemId, revision: 1, sequence: seq, observedAt: now - 1000 + seq, ...(turnItemId ? { turnScope: { turnItemId } } : {}), body })
    ins.run('sess-n', 'e1', 'turn-1', 1, null, 'turn', null, 'streaming', 1, 0, null, payload('turn-1', 1, { kind: 'turn', turnId: 'turn-1', state: 'streaming', requestedAt: now - 2000, startedAt: now - 1900 }))
    ins.run('sess-n', 'e1', 'tool-own', 2, 'turn-1', 'tool-call', null, null, 0, 0, null, payload('tool-own', 2, { callId: 'c1', name: 'Bash', state: 'completed', input: { command: 'ls' } }, 'turn-1'))
    ins.run('sess-n', 'e1', 'tool-child', 3, 'turn-1', 'tool-call', null, null, 0, 0, 'agent-x', payload('tool-child', 3, { callId: 'c2', name: 'Edit', state: 'running', input: {} }, 'turn-1'))
    ins.run('sess-n', 'e1', `orca:subagent%3A${UUID_A}`, 4, 'turn-1', 'message', 'system', null, 0, 1, null, payload(`orca:subagent%3A${UUID_A}`, 4, {
      blocks: [{ type: 'subagent', id: UUID_A, label: '性能审查', state: 'completed', startedAt: now - 1800, settledAt: now - 600, lastMessage: '最终报告：发现 2 处热点' }]
    }, 'turn-1'))
    ins.run('sess-n', 'e1', `orca:subagent%3A${UUID_B}`, 5, 'turn-1', 'message', 'system', null, 0, 1, null, payload(`orca:subagent%3A${UUID_B}`, 5, {
      blocks: [{ type: 'subagent', id: UUID_B, label: '文档整理', state: 'running', startedAt: now - 1500, lastMessage: '正在汇总章节' }]
    }, 'turn-1'))
    db.close()

    const inspector = createSessionInspector({ dbPath, mockMode: false, now: () => now })
    const ov = inspector.inspectSession('sess-n', 'w::C:/ws', 'C:\\ws')
    assert.ok(ov)
    assert.equal(ov.sessionActive, true)
    const done = ov.subagents.find((s) => s.childSessionId === UUID_A)
    const live = ov.subagents.find((s) => s.childSessionId === UUID_B)
    assert.equal(done?.state, 'done')
    assert.equal(done?.role, '性能审查')
    assert.equal(done?.finalReport, '最终报告：发现 2 处热点')
    assert.equal(done?.latestAction, undefined)
    assert.equal(live?.state, 'working')
    assert.equal(live?.latestAction, '正在汇总章节')
    assert.equal(ov.layers.activeSubagentCount, 1)
    assert.equal(ov.recentTools.some((t) => t.name === 'Edit'), false, '子代理工具不得计入父会话')
    assert.equal(ov.recentTools.some((t) => t.name === 'Bash'), true)
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('编排库：worker_done 正文作为最终报告（剥离审查 JSON 注释），progress_note 作为进行中动态', () => {
  assert.equal(cleanReportText('结论通过\n<!-- ORCA_REVIEW_JSON {"a":1} -->'), '结论通过')
  assert.equal(cleanReportText('x'.repeat(900)).length, 600)
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'orca-pt-v2-orch-'))
  try {
    const dbPath = path.join(tmpDir, 'orchestration.db')
    const db = openSqlite(dbPath, ORCH_SCHEMA)
    db.exec('CREATE TABLE IF NOT EXISTS messages (id TEXT PRIMARY KEY, sequence INTEGER, type TEXT, subject TEXT, body TEXT, payload TEXT)')
    const now = Date.now()
    db.prepare('INSERT INTO tasks (id, run_id, task_title, created_at) VALUES (?, ?, ?, ?)').run('task_a', 'run_1', '修复面板', now - 9000)
    db.prepare('INSERT INTO dispatch_contexts (id, run_id, task_id, assignee_orca_session_id, creator_orca_session_id, status, progress_note, dispatched_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
      'disp_a', 'run_1', 'task_a', 'child-a', 'main', 'dispatched', '正在跑测试', now - 8000, now - 8000)
    db.prepare('INSERT INTO worker_dispatches (dispatch_id, state, stage, created_at, updated_at) VALUES (?, ?, ?, ?, ?)').run('disp_a', 'succeeded', 'settled', now - 8000, now - 1000)
    const msg = db.prepare('INSERT INTO messages (id, sequence, type, subject, body, payload) VALUES (?, ?, ?, ?, ?, ?)')
    msg.run('m1', 1, 'worker_done', '旧', '旧报告', JSON.stringify({ dispatchId: 'disp_a' }))
    msg.run('m2', 2, 'worker_done', '新', '新报告<!-- ORCA_REVIEW_JSON {} -->', JSON.stringify({ dispatchId: 'disp_a' }))
    db.close()
    const fact = loadOrchestrationFacts(dbPath).byDispatchId.get('disp_a')
    assert.equal(fact?.progressNote, '正在跑测试')
    assert.equal(fact?.finalReport, '新报告')
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('审查辅助：发回原因、徽标与范围名取自 UI_COPY', () => {
  assert.equal(sendBlockReason({ findings: [], readonlyViolatedFiles: ['a.ts'] }, 1), '只读违规，本轮结果已作废')
  assert.equal(sendBlockReason({ findings: [] }, 0), '本轮没有可发回的问题')
  assert.equal(sendBlockReason({ findings: [{ id: 'f1' }] as never }, 0), '请先勾选要发回的问题')
  assert.equal(sendBlockReason({ findings: [{ id: 'f1' }] as never }, 1), '')
  assert.deepEqual(reviewBadge({ status: 'running', verdict: 'PENDING' }), { label: '审查中', tone: 'accent' })
  assert.deepEqual(reviewBadge({ status: 'completed', verdict: 'NEEDS_CHANGES' }), { label: '待修复', tone: 'warn' })
  assert.deepEqual(reviewBadge({ status: 'failed', verdict: 'PENDING' }), { label: '失败', tone: 'danger' })
  assert.equal(reviewScopeName({ scope: 'audit-security', scopeLabel: 'x' }), '安全专项')
  assert.equal(reviewScopeName({ scope: 'diff', scopeLabel: 'x', externalDiscovered: true }), '改动审查（外部会话）')
})

test('百分比统一保留 1 位小数，步调文案取自 UI_COPY.pace', () => {
  assert.equal(percentText(37), '37.0%')
  assert.equal(percentText(12.345), '12.3%')
  assert.equal(percentText(-3), '0.0%')
  assert.equal(percentText(140), '100.0%')
  const pace = { dayIndex: 4, totalCycleDays: 7, expectedRemainingPercent: 50, isFinalDay: false }
  assert.match(paceStatus({ ...pace, deltaPercent: -25, status: 'fast' }).label, /^用得偏快 25\.0%$/)
  assert.equal(paceStatus({ ...pace, deltaPercent: -25, status: 'fast' }).tone, 'warn')
  assert.match(paceStatus({ ...pace, deltaPercent: 12.5, status: 'surplus' }).label, /^有结余 \+12\.5%$/)
  assert.deepEqual(paceStatus({ ...pace, deltaPercent: 0, status: 'steady' }), { label: '节奏正常', tone: 'neutral' })
})

class El {
  tagName: string
  className = ''
  type = ''
  hidden = false
  disabled = false
  value = ''
  dataset: Record<string, string> = {}
  style = { setProperty() {}, getPropertyValue: () => '' }
  attrs = new Map<string, string>()
  children: El[] = []
  listeners = new Map<string, Array<() => void>>()
  private text = ''
  constructor(tag: string) { this.tagName = tag.toUpperCase() }
  get textContent(): string { return this.children.length ? this.children.map((c) => c.textContent).join('\n') : this.text }
  set textContent(v: string) { this.text = String(v); this.children = [] }
  get classList() {
    return {
      contains: (c: string) => this.className.split(/\s+/).includes(c),
      add: (...names: string[]) => { this.className = [...new Set([...this.className.split(/\s+/).filter(Boolean), ...names])].join(' ') },
      remove: (c: string) => { this.className = this.className.split(/\s+/).filter((x) => x && x !== c).join(' ') }
    }
  }
  setAttribute(k: string, v: string) { this.attrs.set(k, String(v)) }
  getAttribute(k: string) { return this.attrs.get(k) ?? null }
  removeAttribute(k: string) { this.attrs.delete(k) }
  append(...nodes: El[]) { this.children.push(...nodes) }
  replaceChildren(...nodes: El[]) { this.children = nodes }
  appendChild(n: El) { this.children.push(n); return n }
  addEventListener(type: string, fn: () => void) { this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]) }
  click() { for (const fn of this.listeners.get('click') ?? []) fn() }
  all(): El[] { return [this, ...this.children.flatMap((c) => c.all())] }
}

function asEl(n: unknown): El {
  assert.ok(n instanceof El)
  return n
}

function withMiniDom(t: TestContext) {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'document')
  Object.defineProperty(globalThis, 'document', { configurable: true, value: { createElement: (tag: string) => new El(tag), createElementNS: (_ns: string, tag: string) => new El(tag),
    createTextNode: (text: string) => Object.assign(new El('#text'), { textContent: text }) } })
  t.after(() => original ? Object.defineProperty(globalThis, 'document', original) : Reflect.deleteProperty(globalThis, 'document'))
}

test('侧栏投递：快照剔除失效目标，按零个、唯一或多个合格目标更新可点状态', (t) => {
  withMiniDom(t)
  const sent: Array<string | undefined> = []
  const view = createReviewView({ onSendToMain(_runId, _ids, sid) { sent.push(sid) }, onStartReview() {},
    onOpenWorkspaceReviews() {}, onOpenLocation() {}, onRereview() {} })
  const root = asEl(view.el)
  const run = { id: 'review', scope: 'diff', verdict: 'NEEDS_CHANGES', status: 'completed', round: 1, maxRounds: 2,
    workspaceId: 'ws', originSessionId: 'origin', reviewSessionId: 'review-chat', findings: [{ id: 'f-1', title: '问题', severity: 'P1', impact: '影响' }] }
  const row = (sessionId: string, workspaceId = 'ws', extra = {}) => ({ title: sessionId, sessionId, workspaceId, canSendMain: true, kind: 'chat', ...extra })
  const update = (agents: unknown[], runPatch = {}) => view.update(JSON.parse(JSON.stringify({ settings: DEFAULT_SETTINGS,
    agents, reviews: [{ ...run, ...runPatch }], activeSession: { sessionId: 'origin' } })))
  const node = (cls: string) => root.all().find((item) => item.className.split(' ').includes(cls))!
  update([row('origin')])
  const send = root.all().find((item) => item.tagName === 'BUTTON' && item.textContent === '发回主对话')!
  assert.equal(send.disabled, true)
  node('pt-check-pill').click()
  assert.equal(send.disabled, false)
  const ineligible = [row('foreign', 'other'), row('review-chat'), row('worker', 'ws', { isWorker: true }), row('terminal', 'ws', { kind: 'terminal' })]
  update(ineligible)
  assert.equal(send.disabled, true)
  assert.equal(node('pt-send-reason').textContent, '当前工作区没有可接收的主对话')
  send.click()
  update([row('single'), ...ineligible])
  send.click()
  assert.deepEqual(sent, ['single'])
  update([row('first'), row('second'), ...ineligible])
  assert.equal(node('pt-review-target').hidden, false)
  assert.equal(node('pt-send-reason').textContent, '请先选择目标主对话')
  node('pt-target-list').all().find((item) => item.tagName === 'BUTTON' && item.textContent.startsWith('second'))!.click()
  send.click()
  assert.deepEqual(sent, ['single', 'second'])
  update([row('second')], { readonlyCheckStatus: 'violated' })
  assert.equal(send.disabled, true)
  assert.equal(node('pt-send-reason').textContent, '只读违规，本轮结果已作废')
})

test('子代理折叠：活跃近期展开、停滞收起、已结束收起并只显示最终报告，标题点击经宿主聚焦', (t) => {
  withMiniDom(t)
  const now = Date.now()
  const subagents: SessionSubagentItem[] = [
    { id: 'a', canonicalId: 'agy-conv:a', source: 'claude-task', role: '活跃审查', state: 'working', latestAction: '读取 panel.ts', childSessionId: 'child-a', updatedAt: now - 1000 },
    { id: 'b', canonicalId: 'agy-conv:b', source: 'codex-agent', role: '停滞任务', state: 'working', latestAction: '等待输出', updatedAt: now - AGENT_STALE_MS - 60_000 },
    { id: 'c', canonicalId: 'agy-conv:c', source: 'agy-subagent', role: '已完成任务', state: 'done', latestAction: '中间动态', finalReport: '最终报告：全部通过', updatedAt: now - 5000 }
  ]
  const worker = { id: 'child-a', sessionId: 'child-a', kind: 'chat', title: '活跃审查', agent: 'claude', roleLabel: '子代理', state: 'working',
    latestStepText: '', startedAt: now, updatedAt: now, isWorker: false, canSendMain: false } satisfies AgentLiveRow
  const snap: OverviewSnapshot = JSON.parse(JSON.stringify({ agents: [worker], allAgents: [worker], activeSession: { sessionId: 'main', subagents, recentTools: [] } }))
  const focused: unknown[] = []
  const agentOpen: Record<string, boolean> = {}
  const subFolds: Array<{ id: string; children: HTMLElement[] }> = []
  const out = buildAgentsFoldContent(snap, {
    getUiState: () => ({ agentScope: 'workspace', expandedAgentId: '', expandedDetail: null, detailLoading: false, agentOpen }),
    onToggleScope() {},
    onFocusAgent: (opts) => { focused.push(opts) },
    onInspectAgent() {}
  }, (opts) => { subFolds.push(opts); const box = document.createElement('div'); box.append(...opts.children); return box })

  assert.equal(out.badge, '子代理 2 / 并发 0')
  const entries = out.children.flatMap((c) => asEl(c).all()).filter((n) => n.classList.contains('pt-agent-entry'))
  const byTitle = (title: string) => entries.find((e) => e.all().some((n) => n.classList.contains('pt-item-title') && n.textContent === title))!
  const sub = (e: El) => e.all().find((n) => n.classList.contains('pt-agent-sub'))!
  assert.equal(sub(byTitle('活跃审查')).hidden, false)
  assert.equal(sub(byTitle('活跃审查')).textContent, '读取 panel.ts')
  assert.equal(sub(byTitle('停滞任务')).hidden, true)
  const ended = byTitle('已完成任务')
  assert.equal(sub(ended).hidden, true)
  assert.equal(sub(ended).classList.contains('pt-agent-report'), true)
  assert.equal(sub(ended).textContent, '最终报告：全部通过')
  assert.deepEqual(subFolds.map((f) => f.id), ['ended'])

  const toggle = ended.all().find((n) => n.getAttribute('aria-label') === '查看最终报告')!
  toggle.click()
  assert.equal(sub(ended).hidden, false)
  assert.equal(agentOpen['agy-conv:c:ended'], true)

  const titleBtn = byTitle('活跃审查').all().find((n) => n.classList.contains('pt-agent-title-btn'))!
  assert.equal(titleBtn.tagName, 'BUTTON')
  titleBtn.click()
  assert.deepEqual(focused, [{ sessionId: 'child-a', title: '活跃审查' }])
  for (const n of entries.flatMap((e) => e.all())) assert.equal(n.attrs.has('title'), false, '禁止原生 title')
})

test('子代理标题：跨模型审查子会话不暴露内部只读标记', () => {
  assert.equal(displayAgentTitle('[[ORCA_REVIEW_READONLY R2]] 审查 diff'), '跨模型审查：审查 diff')
  assert.equal(displayAgentTitle('[[ORCA_REVIEW_READONLY R1]]'), '跨模型审查')
  assert.equal(displayAgentTitle('普通对话'), '普通对话')
})

test('面板主题：启动尊重 light 类、data-theme 与系统浅色，未知事件值不强改回 dark', () => {
  const makeRoot = (classes: string[] = [], dataTheme: string | null = null) => {
    const set = new Set(classes)
    return {
      classList: {
        contains: (t: string) => set.has(t),
        add: (t: string) => { set.add(t) },
        remove: (t: string) => { set.delete(t) }
      },
      getAttribute: (name: string) => (name === 'data-theme' ? dataTheme : null),
      classes: set
    }
  }
  assert.equal(resolveInitialThemeScheme(makeRoot(['light'])), 'light')
  assert.equal(resolveInitialThemeScheme(makeRoot([], 'light')), 'light')
  assert.equal(resolveInitialThemeScheme(makeRoot(['dark'])), 'dark')
  assert.equal(resolveInitialThemeScheme(makeRoot(), (q) => ({ matches: q.includes('light') })), 'light')
  assert.equal(resolveInitialThemeScheme(makeRoot()), 'dark')

  const root = makeRoot(['light'])
  applyThemeScheme(undefined, root)
  applyThemeScheme('unknown', root)
  assert.equal(root.classes.has('light'), true)
  assert.equal(root.classes.has('dark'), false)
  applyThemeScheme('dark', root)
  assert.deepEqual([...root.classes], ['dark'])
  applyThemeScheme('light', root)
  assert.deepEqual([...root.classes], ['light'])
})
