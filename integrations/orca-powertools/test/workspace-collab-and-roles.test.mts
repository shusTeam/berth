import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import vm from 'node:vm'
import { buildWorkspacePrelude, WORKSPACE_PAGE_MODULES } from '../src/cdp-utils.ts'
import { createOverviewView, type OverviewUiState } from '../src/panel-overview-tab.ts'
import { DEFAULT_SETTINGS, type OverviewSnapshot } from '../src/protocol.ts'
import { UI_COPY } from '../src/ui-copy.ts'

const ROOT = path.resolve(import.meta.dirname, '..')

class TestNode {
  readonly nodeName: string
  className = ''
  dataset: Record<string, string> = {}
  children: TestNode[] = []
  parentElement: TestNode | null = null
  parentNode: TestNode | null = null
  attributes = new Map<string, string>()
  listeners = new Map<string, Array<(ev: Record<string, unknown>) => unknown>>()
  style = Object.assign(new Map<string, string>(), {
    setProperty(k: string, v: string) { this.set(k, String(v)) },
    getPropertyValue(k: string) { return this.get(k) || '' }
  })
  value = ''
  placeholder = ''
  type = ''
  rows = 2
  hidden = false
  checked = false
  disabled = false
  scrollTop = 0
  offsetLeft = 3
  offsetTop = 3
  offsetWidth = 37
  offsetHeight = 25
  onFocus?: (n: TestNode) => void
  private text = ''
  constructor(tag: string) { this.nodeName = tag.toLowerCase() }
  get tagName() { return this.nodeName.toUpperCase() }
  get firstElementChild() { return this.children[0] || null }
  get firstChild() { return this.children[0] || null }
  get lastElementChild() { return this.children[this.children.length - 1] || null }
  get childElementCount() { return this.children.length }
  get classList() {
    const tokens = () => this.className.split(/\s+/).filter(Boolean)
    return {
      contains: (c: string) => tokens().includes(c),
      add: (...cs: string[]) => { const s = new Set(tokens()); cs.forEach((c) => s.add(c)); this.className = [...s].join(' ') },
      remove: (...cs: string[]) => { const r = new Set(cs); this.className = tokens().filter((c) => !r.has(c)).join(' ') },
      toggle: (c: string, force?: boolean) => {
        const next = force ?? !tokens().includes(c)
        if (next) this.classList.add(c); else this.classList.remove(c)
        return next
      }
    }
  }
  appendChild<T extends TestNode>(n: T): T { this.insertBefore(n, null); return n }
  removeChild<T extends TestNode>(n: T): T { if (n.parentElement === this) n.remove(); return n }
  get nextElementSibling() {
    const s = this.parentElement?.children
    return s ? s[s.indexOf(this) + 1] || null : null
  }
  get isConnected(): boolean { return this.nodeName === 'document' || this.nodeName === 'shadow' || Boolean(this.parentElement?.isConnected) }
  get textContent(): string { return this.text + this.children.map((n) => n.textContent).join(' ') }
  set textContent(v: string) { this.replaceChildren(); this.text = String(v ?? '') }
  append(...nodes: Array<TestNode | { nodeType: number; textContent: string }>) {
    for (const n of nodes) {
      if (n instanceof TestNode) this.insertBefore(n, null)
      else if (n && typeof n.textContent === 'string') this.text += n.textContent
    }
  }
  insertBefore(n: TestNode, ref: TestNode | null) {
    n.remove(); n.parentElement = this; n.parentNode = this
    const idx = ref ? this.children.indexOf(ref) : -1
    this.children.splice(idx >= 0 ? idx : this.children.length, 0, n)
  }
  replaceChildren(...nodes: TestNode[]) { for (const c of [...this.children]) c.remove(); this.text = ''; this.append(...nodes) }
  remove() {
    const s = this.parentElement?.children
    if (s) s.splice(s.indexOf(this), 1)
    this.parentElement = this.parentNode = null
  }
  contains(o: unknown): boolean { return o instanceof TestNode && (this === o || this.children.some((n) => n.contains(o))) }
  setAttribute(k: string, v: string) { this.attributes.set(k, String(v)) }
  getAttribute(k: string) { return this.attributes.get(k) ?? null }
  hasAttribute(k: string) { return this.attributes.has(k) }
  removeAttribute(k: string) { this.attributes.delete(k) }
  getBoundingClientRect() { return { left: 0, top: 0, right: 800, bottom: 600, width: 800, height: 600 } }
  focus() { this.onFocus?.(this); return this.emit('focus') }
  blur() {}
  addEventListener(t: string, fn: (ev: Record<string, unknown>) => unknown) {
    this.listeners.set(t, [...(this.listeners.get(t) || []), fn])
  }
  removeEventListener(t: string, fn: (ev: Record<string, unknown>) => unknown) {
    this.listeners.set(t, (this.listeners.get(t) || []).filter((f) => f !== fn))
  }
  closest(sel: string): TestNode | null { return this.matches(sel) ? this : this.parentElement?.closest(sel) || null }
  matches(sel: string): boolean {
    return sel.split(',').some((raw) => {
      const p = raw.trim().replace(/^:scope\s*>\s*/, '')
      const tag = /^[a-z][a-z-]*/i.exec(p)?.[0]
      if (tag && this.nodeName !== tag.toLowerCase()) return false
      for (const [, c] of p.matchAll(/\.([\w-]+)/g)) if (!this.className.split(/\s+/).includes(c)) return false
      for (const [, k, v] of p.matchAll(/\[([\w-]+)(?:="([^"]*)")?\]/g)) {
        if (!this.attributes.has(k) || (v !== undefined && this.getAttribute(k) !== v)) return false
      }
      return Boolean(tag || p.includes('.') || p.includes('['))
    })
  }
  querySelectorAll(sel: string): TestNode[] {
    return this.children.flatMap((n) => [...(n.matches(sel) ? [n] : []), ...n.querySelectorAll(sel)])
  }
  querySelector(sel: string) { return this.querySelectorAll(sel)[0] || null }
  dispatchEvent(ev: Record<string, unknown>) { return this.emit(String(ev.type || ''), ev) }
  emit(t: string, extra: Record<string, unknown> = {}) {
    const ev = { type: t, target: this, preventDefault() {}, stopPropagation() {}, ...extra }
    return Promise.all((this.listeners.get(t) || []).map((fn) => fn(ev)))
  }
  click() { return this.disabled ? Promise.resolve([]) : this.emit('click') }
}

const settle = () => new Promise(setImmediate)

function makeWorkspaceHarness(snapOverrides: Record<string, unknown> = {}) {
  const document = Object.assign(new TestNode('document'), {
    body: new TestNode('body'), documentElement: new TestNode('html'), activeElement: null as TestNode | null, hidden: false
  })
  const shadow = Object.assign(new TestNode('shadow'), { activeElement: null as TestNode | null })
  const make = (tag: string) => {
    const n = new TestNode(tag)
    n.onFocus = () => { document.activeElement = shadow.activeElement = n }
    return n
  }
  document.append(document.documentElement); document.documentElement.append(document.body); document.body.append(shadow)
  const copied: string[] = []
  const ctx = vm.createContext({
    document: Object.assign(document, { createElement: make, createElementNS: (_ns: string, tag: string) => make(tag) }),
    window: Object.assign(new TestNode('window'), { innerWidth: 1399, innerHeight: 899, setTimeout, clearTimeout }),
    navigator: { clipboard: { writeText: async (txt: string) => { copied.push(txt) } } },
    Event, Intl, setTimeout, clearTimeout, __orcaPtCopy: UI_COPY,
    requestAnimationFrame: (cb: () => void) => { queueMicrotask(cb); return 1 }, cancelAnimationFrame() {}
  })
  vm.runInContext(buildWorkspacePrelude(), ctx)
  for (const name of ['chat-styles', ...WORKSPACE_PAGE_MODULES]) {
    vm.runInContext(readFileSync(path.join(ROOT, 'injected', `${name}.js`), 'utf8'), ctx, { filename: `${name}.js` })
  }

  let rolesState: Record<string, unknown> = {
    schemaVersion: 2, revision: 2, updatedAt: 1000, filePath: 'C:/cfg/agent-roles.json',
    costGuard: { premiumAgents: ['claude'], premiumFreeModes: ['plan-review'] },
    aliases: { astra: { agent: 'codex', model: 'gpt-5.3-codex', effort: 'high' } },
    roles: {
      frontend: { id: 'frontend', mode: 'implement', label: '前端 / 界面', short: '前', agent: 'antigravity', model: 'gemini-2.5-flash-lite', effort: 'high', worktree: 'new-child', setup: 'inherit', keepOpen: true, whenOrch: 'inline-preferred', nested: { allow: false }, inlineBrief: ['先阅读界面规范'], builtin: true, costTier: 'standard' },
      backend: { id: 'backend', mode: 'implement', label: '后端 / 对接', short: '后', agent: 'codex', model: 'gpt-5.4-codex', effort: 'high', worktree: 'new-child', setup: 'inherit', keepOpen: true, whenOrch: 'dispatch', nested: { allow: false }, builtin: true, costTier: 'standard' },
      'plan-review': { id: 'plan-review', mode: 'plan-review', label: '方案审查', short: '方', agent: 'claude', model: 'claude-opus-4-6', effort: 'medium', builtin: true, costTier: 'premium' },
      'diff-review': { id: 'diff-review', mode: 'diff-review', label: '改动审查', short: '改', agent: 'codex', model: 'gpt-5.3-codex', effort: 'high', builtin: true, costTier: 'standard' }
    }
  }
  let settings: Record<string, unknown> = { ...DEFAULT_SETTINGS }
  let cfg = { ...settings }
  const calls: Array<{ op: string; payload: Record<string, unknown> }> = []
  const replies: Record<string, (p: Record<string, unknown>) => unknown> = {}
  const baseSnap = {
    workspace: { workspaceId: 'r1::C:/repo', displayName: 'searobin', branch: 'main', path: 'C:/repo' },
    cdp: { connected: true, mountedCount: 1, pageCount: 1 },
    agents: [{ id: 'a1', kind: 'chat', sessionId: 'sess-main', title: '主对话', canSendMain: true, workspaceId: 'r1::C:/repo' }],
    activeSession: { sessionId: 'sess-main' },
    modelCatalog: {
      agents: [
        { agent: 'antigravity', label: 'Antigravity', models: [{ slug: 'gemini-2.5-flash-lite', displayName: 'Hydrogen', efforts: ['medium', 'high'] }] },
        { agent: 'codex', label: 'Codex', models: [{ slug: 'gpt-5.4-codex', displayName: 'Sol', efforts: ['high'] }] },
        { agent: 'claude', label: 'Claude Code', models: [{ slug: 'claude-opus-4-6', displayName: 'Opus 4.6', efforts: ['medium'] }] }
      ],
      models: []
    },
    reviews: [],
    telemetry: { quotas: [], recentRequests: [] },
    orchestration: {
      available: true, stamp: '1:1', todayClaudeImplementCount: 1,
      orchContext: { callerSessionId: 'sess-main', callerSource: 'workspace', provider: 'antigravity', model: 'gemini-pro-orchestrator', isOrch: true, phase: 'executing', worker: { isWorker: false, depth: 0 }, confidence: 'high', reasons: ['活动会话为 orch'] },
      adoptCandidates: [{ childWorktreeId: 'wt-orphan', childName: 'orphan-wt', childBranch: 'feat/orphan', parentWorktreeId: 'r1::C:/repo', parentName: 'searobin' }],
      tree: [{ worktreeId: 'r1::C:/repo', displayName: 'searobin', branch: 'main', path: 'C:/repo', isMainWorktree: true, isPinned: false, isActive: true, liveTerminalCount: 0, workspaceStatus: 'clean', parentWorktreeId: null, childWorktreeIds: ['wt-child'], children: [{ worktreeId: 'wt-child', displayName: 'pt-be', branch: 'pt-be', path: 'C:/pt-be', isMainWorktree: false, isPinned: false, isActive: false, liveTerminalCount: 0, workspaceStatus: 'clean', parentWorktreeId: 'r1::C:/repo', childWorktreeIds: [], children: [] }] }],
      tasks: [
        {
          dispatchId: 'ctx_wait_1', taskId: 'task_1', runId: 'run_1', title: '后端持久化与校验',
          roleId: 'backend', roleLabel: '后端 / 对接', roleShort: '后', roleMode: 'implement',
          agent: 'codex', model: 'gpt-5.4-codex', state: 'waiting', rawStatus: 'waiting',
          worktreeId: 'wt-child', worktreeLabel: 'pt-be', branch: 'pt-be',
          startedAt: 1000, updatedAt: 2000, hasOpenQuestion: true,
          openQuestion: { messageId: 'msg_q1', subject: '确认字段名', body: '请确认是否保留兼容字段？', createdAt: 1500 },
          suspectedSubcontract: true, unauthorizedNested: false, filesModified: ['src/a.ts']
        }
      ]
    },
    ...snapOverrides
  }
  let seq = 1
  const getSnap = () => ({ ...baseSnap, settings: { ...settings }, roles: structuredClone(rolesState), seq: ++seq })
  const setRolesRevision = (rev: number) => { rolesState = { ...rolesState, revision: rev } }
  const host = {
    ensureShadow: () => shadow,
    getConfig: () => cfg,
    applyConfigLocal: (p: Record<string, unknown>) => { cfg = { ...cfg, ...p } },
    async callHost(op: string, payload: Record<string, unknown>) {
      calls.push({ op, payload: JSON.parse(JSON.stringify(payload)) })
      if (replies[op]) return replies[op](payload)
      if (op === 'getFullState') return getSnap()
      if (op === 'updateSettings') { settings = { ...settings, ...payload }; return { ok: true, settings: { ...settings } } }
      if (op === 'roles.update') {
        rolesState = { ...rolesState, revision: Number(rolesState.revision) + 1, roles: payload.roles ?? rolesState.roles, aliases: payload.aliases ?? rolesState.aliases }
        return { ok: true, roles: structuredClone(rolesState) }
      }
      if (op === 'roles.reset') {
        rolesState = { ...rolesState, revision: Number(rolesState.revision) + 1 }
        return { ok: true, roles: structuredClone(rolesState) }
      }
      return { ok: true }
    }
  }
  return {
    api: ctx.__orcaPtWorkspace, ctx, shadow, host, calls, replies, copied, getSnap, setRolesRevision, clearFocus: () => { document.activeElement = shadow.activeElement = null },
    btns: (lbl: string) => shadow.querySelectorAll('button').filter((b) => b.textContent === lbl || b.getAttribute('aria-label') === lbl),
    text: () => shadow.textContent
  }
}

test('collab dispatch guards orch inline-preferred, inlineBrief copy, Claude allowPremium, and warnings on subagent.start', async () => {
  const h = makeWorkspaceHarness()
  await h.api.openPage('collab', h.host)
  assert.match(h.text(), /今日 Claude 执行 1/)
  assert.match(h.text(), /orch 执行态/)

  // Switch role to frontend (inline-preferred under orch)
  await h.btns('前端 / 界面')[0].click()
  assert.match(h.text(), /当前 orch 会话建议内联直接处理此角色/)
  const launchBtn = h.btns('发起子代理')[0]
  assert.equal(launchBtn.disabled, true, 'must block without forceParallel+reason')

  h.replies['subagent.start'] = (p) => p.dryRun
    ? { ok: false, code: 'orch_inline_preferred', inlineBrief: '[[ORCA_PT_INLINE frontend abc]]\n内联指令正文' }
    : { ok: true, task: { title: '修复样式' }, warnings: ['parent_worktree_unconfirmed'] }
  await h.btns('生成并复制内联指令')[0].click()
  await settle()
  assert.match(h.text(), /\[\[ORCA_PT_INLINE frontend abc\]\]/)
  assert.ok(h.copied.at(-1)?.includes('内联指令正文'))

  // Check forceParallel + reason >= 4 + task text + Claude allowPremium gate
  const taskInput = h.shadow.querySelector('textarea[aria-label="任务说明"]')!
  taskInput.value = '新增右侧按钮样式'
  await taskInput.emit('input')
  const forceChk = h.shadow.querySelector('input[aria-label="确需并行派发"]')!
  forceChk.checked = true
  await forceChk.emit('change')
  const reasonIn = h.shadow.querySelector('input[aria-label="并行拆分理由"]')!
  reasonIn.value = '必须独立测试样式'
  await reasonIn.emit('input')

  // Switch agent override to claude -> triggers allowPremium gate
  await h.btns('参数覆盖（别名 / 代理 / 模型）')[0].click()
  const agTrig = h.shadow.querySelector('.pt-ws-select-trigger[aria-label="代理覆盖"]')!
  await agTrig.click()
  await agTrig.parentElement!.querySelector('[data-value="claude"]')!.click()
  await settle()
  assert.equal(h.btns('发起子代理')[0].disabled, true, 'must require allowPremium for claude implement')
  const premChk = h.shadow.querySelector('input[aria-label="本次确认使用高额度代理执行"]')!
  premChk.checked = true
  await premChk.emit('change')
  assert.equal(h.btns('发起子代理')[0].disabled, false)

  await h.btns('发起子代理')[0].click()
  await settle()
  const startCall = h.calls.findLast((c) => c.op === 'subagent.start')!
  assert.equal(startCall.payload.roleId, 'frontend')
  assert.equal(startCall.payload.forceParallel, true)
  assert.equal(startCall.payload.allowPremium, true)
  assert.equal(startCall.payload.agent, 'claude')
  assert.match(h.text(), /新建子工作树尚未确认父级归属/)

  // R1-03: transient unavailable worktree list must preserve selected existing target & block submit until recovered
  const wtSel = h.shadow.querySelector('.pt-ws-select-trigger[aria-label="工作树落点"]')!
  await wtSel.click(); await wtSel.parentElement!.querySelector('[data-value="existing:wt-child"]')!.click(); await settle()
  const revWtSel = h.shadow.querySelector('.pt-ws-select-trigger[aria-label="目标工作树"]')!
  await revWtSel.click(); await revWtSel.parentElement!.querySelector('[data-value="wt-child"]')!.click(); await settle()
  h.clearFocus()
  const outSnap = h.getSnap()
  h.api.updateSnapshot({ ...outSnap, orchestration: { ...outSnap.orchestration, available: false, error: 'ps timeout', tree: [] } })
  assert.equal(h.btns('发起子代理')[0].disabled, true)
  assert.equal(h.btns('发起审查')[0].disabled, true)
  assert.match(h.text(), /工作树列表暂不可用/)
  h.api.updateSnapshot(h.getSnap())
  assert.equal(h.btns('发起审查')[0].disabled, false)

  // R1-02: in-flight dispatch lock persists across snapshot rerenders
  let finishLaunch!: (v: unknown) => void
  h.replies['subagent.start'] = () => new Promise((resolve) => { finishLaunch = resolve })
  const tIn2 = h.shadow.querySelector('textarea[aria-label="任务说明"]')!
  tIn2.value = '在途防重任务'; await tIn2.emit('input')
  const fChk2 = h.shadow.querySelector('input[aria-label="确需并行派发"]')!; fChk2.checked = true; await fChk2.emit('change')
  const rIn2 = h.shadow.querySelector('input[aria-label="并行拆分理由"]')!; rIn2.value = '测试在途锁'; await rIn2.emit('input')
  const pChk2 = h.shadow.querySelector('input[aria-label="本次确认使用高额度代理执行"]')!; pChk2.checked = true; await pChk2.emit('change')
  h.clearFocus()
  const pDispatch = h.btns('发起子代理')[0].click()
  await settle()
  const callsBeforeRerender = h.calls.filter((c) => c.op === 'subagent.start').length
  h.api.updateSnapshot(h.getSnap())
  assert.equal(h.btns('发起子代理')[0].disabled, true)
  await h.btns('发起子代理')[0].click()
  assert.equal(h.calls.filter((c) => c.op === 'subagent.start').length, callsBeforeRerender)
  finishLaunch({ ok: true, task: { title: '完成' } })
  await pDispatch
  await settle()

  // R1-02 (close+reopen): in-flight settles while closed must clear sentTask so reopen cannot resend
  await h.btns('后端 / 对接')[0].click()
  let finishClosed!: (v: unknown) => void
  h.replies['subagent.start'] = () => new Promise((resolve) => { finishClosed = resolve })
  const tClose = h.shadow.querySelector('textarea[aria-label="任务说明"]')!
  tClose.value = '关闭前提交任务'; await tClose.emit('input')
  const pClose = h.btns('发起子代理')[0].click(); await settle()
  h.api.closePage()
  finishClosed({ ok: true, task: { title: '关闭后成功' } })
  await pClose; await settle()
  await h.api.openPage('collab', h.host)
  assert.equal(h.shadow.querySelector('textarea[aria-label="任务说明"]')?.value, '')
  assert.equal(h.btns('发起子代理')[0].disabled, true)
})

test('collab adopt, openQuestion reply with questionMessageId, and safe cleanupPlan -> cleanupExecute roundtrip', async () => {
  const h = makeWorkspaceHarness()
  await h.api.openPage('collab', h.host, { section: 'adopt' })
  assert.equal(h.shadow.querySelector('[data-highlight="1"]')?.textContent.includes('可归拢的孤立工作树'), true)

  h.replies['worktree.adopt'] = () => ({ ok: true, applied: 1, failed: [] })
  await h.btns('一键归拢全部')[0].click()
  await settle()
  assert.deepEqual(h.calls.find((c) => c.op === 'worktree.adopt')?.payload, {
    pairs: [{ childWorktreeId: 'wt-orphan', parentWorktreeId: 'r1::C:/repo' }]
  })

  // Open question inline answer passes openQuestion.messageId
  const qIn = h.shadow.querySelector('input[aria-label="回复内容"]')!
  qIn.value = '无需兼容字段，直接替换为 v2'
  await qIn.emit('input')
  await h.btns('回复')[0].click()
  await settle()
  assert.deepEqual(h.calls.find((c) => c.op === 'subagent.action')?.payload, {
    dispatchId: 'ctx_wait_1',
    action: 'answer',
    text: '无需兼容字段，直接替换为 v2',
    questionMessageId: 'msg_q1'
  })

  // Safe cleanup blocked -> then cleanable -> confirm execute
  const digest = 'a'.repeat(64)
  let cleanMode = 'blocked'
  h.replies['subagent.cleanupPlan'] = () => cleanMode === 'blocked'
    ? { ok: true, plan: { worktreeId: 'wt-child', branch: 'pt-be', path: 'C:/pt-be', digest, expiresAt: Date.now() + 90_000, canClean: false, blockers: ['dirty_worktree'], warnings: [], aheadCount: 0, unmergedCommits: [], canDeleteMergedBranch: false, modifiedCount: 2 } }
    : { ok: true, plan: { worktreeId: 'wt-child', branch: 'pt-be', path: 'C:/pt-be', digest, expiresAt: Date.now() + 90_000, canClean: true, blockers: [], warnings: ['unmerged_commits'], aheadCount: 1, unmergedCommits: ['dfb7a8d backend'], canDeleteMergedBranch: true, modifiedCount: 0 } }

  await h.btns('安全清理')[0].click()
  await settle()
  assert.match(h.text(), /存在未提交或未跟踪改动/)
  assert.equal(h.btns('确认移除工作树').length, 0)

  cleanMode = 'cleanable'
  await h.btns('重新检查')[0].click()
  await settle()
  assert.match(h.text(), /dfb7a8d backend/)
  h.replies['subagent.cleanupExecute'] = () => ({ ok: false, error: '清理计划无效或已过期' })
  await h.btns('确认移除工作树')[0].click()
  await h.btns('执行永久清理')[0].click()
  await settle()
  assert.equal(h.btns('确认移除工作树').length, 0, 'expired cleanup plan must reset after failure')
  h.replies['subagent.cleanupExecute'] = () => ({ ok: true })
  await h.btns('安全清理')[0].click()
  await settle()
  const delChk = h.shadow.querySelector('input[aria-label="同时删除已合并分支"]')!
  delChk.checked = true
  await delChk.emit('change')
  await h.btns('确认移除工作树')[0].click()
  await h.btns('执行永久清理')[0].click()
  await settle()
  assert.deepEqual(h.calls.findLast((c) => c.op === 'subagent.cleanupExecute')?.payload, {
    worktreeId: 'wt-child',
    planDigest: digest,
    deleteMergedBranch: true
  })
})

test('settings roles manager sanitizes readonly fields, enforces Claude premiumAck, supports custom roles & reset', async () => {
  const h = makeWorkspaceHarness()
  const { sanitizeRoleForSave } = h.ctx.__orcaPtWsSettingsRoles
  const strippedReview = sanitizeRoleForSave('diff-review', {
    id: 'diff-review', mode: 'diff-review', label: '改动审查', short: '改',
    agent: 'codex', model: 'gpt-5.3-codex', effort: 'high',
    builtin: true, blockers: ['x'], costTier: 'standard', worktree: 'new-child', nested: { allow: true, maxDepth: 2 }
  })
  assert.equal('builtin' in strippedReview, false)
  assert.equal('blockers' in strippedReview, false)
  assert.equal('costTier' in strippedReview, false)
  assert.equal('worktree' in strippedReview, false)
  assert.equal('nested' in strippedReview, false)

  await h.api.openPage('settings', h.host, { category: 'roles' })
  assert.equal(h.btns('放弃未保存修改')[0].disabled, true)
  const feLbl = h.shadow.querySelector('input[aria-label="frontend 名称"]')!
  feLbl.value = '前端改名'; await feLbl.emit('input')
  assert.equal(h.btns('放弃未保存修改')[0].disabled, false, 'typing label must enable revert without rerender')
  const alAg = h.shadow.querySelector('.pt-ws-select-trigger[aria-label="别名代理"]')!
  await alAg.click(); await alAg.parentElement!.querySelector('[data-value="antigravity"]')!.click()
  const alId = h.shadow.querySelector('input[aria-label="新别名"]')!
  const alMod = h.shadow.querySelector('input[aria-label="别名模型"]')!
  alId.value = 'bad-agy'; await alId.emit('input')
  alMod.value = 'sub2api/nope'; await alMod.emit('input')
  await h.btns('添加别名')[0].click()
  assert.match(h.text(), /Antigravity 别名模型不能包含 \//)

  // Add custom role
  const newId = h.shadow.querySelector('input[aria-label="新角色标识"]')!
  const newLbl = h.shadow.querySelector('input[aria-label="新角色名称"]')!
  newId.value = 'docs-writer'; await newId.emit('input')
  newLbl.value = '文档整理'; await newLbl.emit('input')
  await h.btns('添加执行角色')[0].click()
  assert.ok(h.shadow.querySelector('input[aria-label="docs-writer 名称"]'))

  // Switch backend role to claude -> triggers premiumAck confirmation on save
  const beAg = h.shadow.querySelector('.pt-ws-select-trigger[aria-label="backend 代理"]')!
  await beAg.click()
  await beAg.parentElement!.querySelector('[data-value="claude"]')!.click()
  await settle()
  await h.btns('保存角色配置')[0].click()
  assert.match(h.text(), /Claude 仅建议用于方案审查，确认用于执行或改动审查将持续消耗高额度/)
  assert.equal(h.calls.some((c) => c.op === 'roles.update'), false, 'must pause save until confirmed')

  await h.btns('确认高额度用途并保存')[0].click()
  await settle()
  const updateCall = h.calls.findLast((c) => c.op === 'roles.update')!
  assert.equal(updateCall.payload.revision, 2)
  const sentRoles = updateCall.payload.roles as Record<string, Record<string, unknown>>
  assert.equal(sentRoles.backend.premiumAck, true)
  assert.equal('builtin' in sentRoles.backend, false)
  assert.ok(sentRoles['docs-writer'])

  // R1-05: background revision bump or revision_conflict preserves dirty draft
  const feAfter = h.shadow.querySelector('input[aria-label="frontend 名称"]')!
  feAfter.value = '保留草稿名字'; await feAfter.emit('input')
  h.clearFocus()
  h.setRolesRevision(9)
  h.api.updateSnapshot(h.getSnap())
  assert.equal(h.shadow.querySelector('input[aria-label="frontend 名称"]')?.value, '保留草稿名字')
  assert.match(h.text(), /后台配置已更新至版本 9/)
  const conflictRoles = { ...h.getSnap().roles, revision: 10, roles: { ...h.getSnap().roles.roles, frontend: { ...h.getSnap().roles.roles.frontend, label: '远端新前端名' } } }
  h.replies['roles.update'] = () => ({ ok: false, code: 'revision_conflict', error: '冲突', roles: conflictRoles })
  await h.btns('以当前编辑覆盖保存')[0].click()
  await settle()
  assert.equal(h.shadow.querySelector('input[aria-label="frontend 名称"]')?.value, '保留草稿名字')
  assert.match(h.text(), /版本 10/)
  await h.btns('加载最新配置（放弃修改）')[0].click()
  assert.equal(h.shadow.querySelector('input[aria-label="frontend 名称"]')?.value, '远端新前端名')
  assert.match(h.text(), /版本 10/)
  delete h.replies['roles.update']

  // System tab reset roles flow
  await h.btns('系统与诊断')[0].click()
  await h.btns('重置为内置角色')[0].click()
  await h.btns('确认重置角色配置')[0].click()
  await settle()
  assert.ok(h.calls.some((c) => c.op === 'roles.reset'))
})

test('panel overview & agents section show orchestration-run Todo source, stale collapse, anomaly chips, and inline question reply', async () => {
  const g = globalThis as { document?: unknown }
  const prevDoc = g.document
  const doc = Object.assign(new TestNode('document'), {
    documentElement: new TestNode('html'),
    body: new TestNode('body'),
    head: new TestNode('head'),
    createElement: (tag: string) => new TestNode(tag),
    createElementNS: (_ns: string, tag: string) => new TestNode(tag),
    createTextNode: (t: string) => ({ nodeType: 3, textContent: t })
  })
  g.document = doc
  try {
    const sentActions: Record<string, unknown>[] = []
    const uiState: OverviewUiState = { agentScope: 'workspace', expandedAgentId: '', expandedDetail: null, detailLoading: false, offlineToolsOpen: false, manualTranslateOpen: false, agentOpen: {} }
    const view = createOverviewView({
      getUiState: () => uiState,
      onToggleScope() {},
      onFocusAgent() {},
      onInspectAgent() {},
      onSwitchTab() {},
      onManualTranslate: async () => ({ ok: true }),
      onPatchShortcut() {},
      onReconnectCdp() {},
      onDismissEmergency() {},
      onSubagentAction: async (input) => { sentActions.push(input); return { ok: true } }
    })

    const snap = {
      updatedAt: Date.now(),
      workspace: { workspaceId: 'ws1', displayName: 'searobin', branch: 'main', dirtyCount: 0 },
      cdp: { connected: true, mountedCount: 1, pageCount: 1, shortcutPatched: false, activePortFileExists: true },
      settings: { ...DEFAULT_SETTINGS },
      activeSession: {
        sessionId: 'sess-main', title: '主对话', provider: 'antigravity', sessionActive: false,
        plan: { doneCount: 1, totalCount: 2, updatedAt: Date.now(), planSource: 'orchestration-run', stale: true,
          steps: [{ title: '后端提交', status: 'done' }, { title: '前端联调', status: 'in_progress' }] },
        recentTools: [], subagents: [{ id: 'ctx_1', canonicalId: 'ctx_1', role: '后端任务', source: 'orca-worker', state: 'waiting', updatedAt: Date.now(), childSessionId: 'sess-child' }]
      },
      agents: [],
      allAgents: [],
      reviews: [],
      orchestration: {
        available: true, stamp: '1:1', tree: [], adoptCandidates: [],
        tasks: [{
          dispatchId: 'ctx_1', taskId: 't_1', runId: 'r_1', title: '后端任务',
          roleId: 'backend', roleLabel: '后端', roleShort: '后', roleMode: 'implement',
          agent: 'codex', model: 'gpt-5.4-codex', state: 'waiting', rawStatus: 'waiting',
          worktreeId: 'wt_1', branch: 'pt-be', sessionId: 'sess-child',
          startedAt: Date.now() - 1000, updatedAt: Date.now(), hasOpenQuestion: true,
          openQuestion: { messageId: 'msg_panel_1', subject: '请核对', body: '是否启用新路由？', createdAt: Date.now() },
          suspectedSubcontract: true, unauthorizedNested: true, filesModified: ['src/x.ts']
        }]
      }
    } as never

    view.update(snap)
    const htmlEl = view.el as never as TestNode
    assert.match(htmlEl.textContent, /编排任务/)
    assert.match(htmlEl.textContent, /过期计划/)
    assert.match(htmlEl.textContent, /疑似转包/)
    assert.match(htmlEl.textContent, /越权孙代理/)

    const staleFoldBtn = htmlEl.querySelectorAll('button').find((b) => b.textContent.includes('过期计划 (1/2)'))
    assert.equal(staleFoldBtn?.getAttribute('aria-expanded'), 'false', 'stale plan must start collapsed')

    const qInput = htmlEl.querySelector('input[aria-label="回复子代理提问"]')!
    qInput.value = '启用新路由'
    await htmlEl.querySelectorAll('button').find((b) => b.textContent === '回复')!.click()
    await settle()
    assert.deepEqual(sentActions.at(-1), { dispatchId: 'ctx_1', action: 'answer', text: '启用新路由', questionMessageId: 'msg_panel_1' })

    view.dispose()
  } finally {
    g.document = prevDoc
  }
})

test('cross-language smoke: review_ctl.py delegates profile and record-dispatch to scripts/agent-helper.mjs', (t) => {
  const ctlPath = process.env.REVIEW_CTL_PATH || path.join(os.homedir(), '.agents', 'skills', 'codex-review', 'scripts', 'review_ctl.py')
  if (!existsSync(ctlPath)) {
    t.skip('codex-review review_ctl.py not synced on this machine')
    return
  }
  const pyCheck = spawnSync('python', ['--version'], { encoding: 'utf8' })
  if (pyCheck.status !== 0) {
    t.skip('python unavailable')
    return
  }
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'orca-pt-xlang-'))
  try {
    const rolesFile = path.join(tmpDir, 'agent-roles.json')
    const helperPath = path.join(ROOT, 'scripts', 'agent-helper.mjs')
    const env = { ...process.env, PYTHONIOENCODING: 'utf-8', ORCA_POWERTOOLS_HELPER: helperPath, ORCA_POWERTOOLS_ROLES_PATH: rolesFile }

    const prof1 = spawnSync('python', [ctlPath, 'profile', '--scope', 'diff', '--workspace', tmpDir], { encoding: 'utf8', env })
    assert.equal(prof1.status, 0, prof1.stderr)
    const p1 = JSON.parse(prof1.stdout) as { agent: string; model: string; roleId: string }
    assert.equal(p1.agent, 'codex')
    assert.equal(p1.model, 'gpt-5.3-codex')
    assert.equal(p1.roleId, 'diff-review')

    const rec = spawnSync('python', [ctlPath, 'record-dispatch', '--workspace', tmpDir, '--scope', 'diff', '--dispatch-id', 'ctx_xlang_1', '--agent', 'codex', '--model', 'gpt-5.3-codex'], { encoding: 'utf8', env })
    assert.equal(rec.status, 0, rec.stderr)

    const prof2 = spawnSync('python', [ctlPath, 'profile', '--scope', 'diff', '--workspace', tmpDir], { encoding: 'utf8', env })
    assert.equal(prof2.status, 0, prof2.stderr)
    const p2 = JSON.parse(prof2.stdout) as { recentDispatchId?: string }
    assert.equal(p2.recentDispatchId, 'ctx_xlang_1')
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
  }
})
