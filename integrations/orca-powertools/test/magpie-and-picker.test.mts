import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import vm from 'node:vm'
import { createAiProvidersService } from '../src/ai-providers.ts'
import { createModelCatalogService } from '../src/model-catalog.ts'
import { DEFAULT_SETTINGS } from '../src/protocol.ts'
import { createReviewActions } from '../src/review-actions.ts'
import { createExternalReviewDiscoverer } from '../src/review-discover.ts'
import { hasAuthoritativeReviewVerdict, parseReviewOutput } from '../src/review-verdict.ts'

const PLUGIN_ROOT = path.resolve(import.meta.dirname, '..')

test('modelCatalog parses Magpie config.toml + magpie-models.json, caches by mtime, and omits instructions', async () => {
  const homeDir = mkdtempSync(path.join(os.tmpdir(), 'orca-pt-magpie-'))
  try {
    mkdirSync(path.join(homeDir, '.codex'), { recursive: true })
    writeFileSync(
      path.join(homeDir, '.codex', 'config.toml'),
      'model = "gpt-5.3-codex"\nmodel_reasoning_effort = "high"\nmodel_catalog_json = "magpie-models.json"\n',
      'utf8'
    )
    const dot = '\u00b7'
    writeFileSync(
      path.join(homeDir, '.codex', 'magpie-models.json'),
      JSON.stringify({
        models: [
          {
            slug: 'gpt-5.3-codex',
            display_name: `GPT-5.3 Codex ${dot} Sub2API`,
            description: `Complex work ${dot} Sub2API via magpie`,
            base_instructions: 'SECRET_INSTRUCTIONS_SHOULD_NOT_LEAK',
            default_reasoning_level: 'low',
            supported_reasoning_levels: [{ effort: 'low' }, { effort: 'high' }, { effort: 'ultra' }],
            visibility: 'list',
            context_window: 1000000
          },
          { slug: 'hidden/internal', visibility: 'hide' }
        ]
      }),
      'utf8'
    )
    const svc = createModelCatalogService({ homeDir, mockMode: false })
    const snap1 = await svc.getCatalog()
    assert.equal(snap1.source, 'magpie-catalog')
    assert.equal(snap1.codexDefaultModel, 'gpt-5.3-codex')
    assert.equal(snap1.models.length, 1)
    assert.equal(snap1.models[0].group, 'Sub2API')
    assert.deepEqual(snap1.models[0].efforts, ['low', 'high', 'ultra'])
    assert.equal(JSON.stringify(snap1).includes('\u00b7'), false)
    assert.equal(JSON.stringify(snap1).includes('SECRET_INSTRUCTIONS'), false)
    const snap2 = await svc.getCatalog()
    assert.equal(snap2.updatedAt, snap1.updatedAt)
  } finally {
    rmSync(homeDir, { recursive: true, force: true })
  }
})

test('review verdict parses CHANGES_REQUESTED, Chinese verdicts, tables, markdown links, and stable IDs', () => {
  const sample = [
    '第二轮只读复审结论是 **`CHANGES_REQUESTED`**。',
    '| P1 位置 | 问题与修改建议 |',
    '|---|---|',
    '| [aftersale/query.go:42](httpapi/aftersale/query.go:42) | P1 售后下载入口未校验工单权限 |'
  ].join('\n')
  assert.equal(hasAuthoritativeReviewVerdict(sample), true)
  const parsed = parseReviewOutput(sample)
  assert.equal(parsed.verdict, 'NEEDS_CHANGES')
  assert.equal(parsed.findings.length >= 1, true)
  assert.equal(parsed.findings[0].file, 'httpapi/aftersale/query.go')
  assert.equal(parsed.findings[0].line, 42)
  assert.match(parsed.findings[0].id, /^r-p1-/)

  const a = parseReviewOutput('- [P1] Bug Alpha (`src/a.ts:10`)\n- [P0] Bug Beta (`src/b.ts:20`)')
  const b = parseReviewOutput('- [P0] Bug Beta (`src/b.ts:20`)\n- [P1] Bug Alpha (`src/a.ts:10`)')
  const betaA = a.findings.find((f) => f.file === 'src/b.ts')
  const betaB = b.findings.find((f) => f.file === 'src/b.ts')
  assert.equal(betaA?.id, betaB?.id)

  const zhFail = '**第 1 轮 Diff 审查未通过。** 发现 1 项 P1。\n- P1 锁顺序反向 (`src/a.ts:9`)'
  assert.equal(hasAuthoritativeReviewVerdict(zhFail), true)
  assert.equal(parseReviewOutput(zhFail).verdict, 'NEEDS_CHANGES')
  const zhPass = '第 1 轮 Diff 审查通过。\n仅 1 条可顺手优化的 P2 建议。'
  assert.equal(hasAuthoritativeReviewVerdict(zhPass), true)
  assert.equal(parseReviewOutput(zhPass).verdict, 'PASS')
  assert.equal(hasAuthoritativeReviewVerdict('当审查通过后才会释放锁'), false)
  assert.equal(hasAuthoritativeReviewVerdict('如果本轮审查通过，下一步就合并'), false)
  assert.equal(hasAuthoritativeReviewVerdict('只有本轮审查通过，下一步才能合并'), false)

  // Regression: ROUND_LEAD_VERDICT must not suffer /g lastIndex alternation
  const lead = '[ORCA_PT_R1_ABC123] PASS\n一切正常。'
  assert.equal(hasAuthoritativeReviewVerdict(lead), true)
  assert.equal(hasAuthoritativeReviewVerdict(lead), true)

  // Regression: count-based ORCA_REVIEW_JSON schema supported and validated for consistency
  const countPass = '复审收口完成。\n<!-- ORCA_REVIEW_JSON {"round":2,"verdict":"PASS","p0":0,"p1":0,"p2":1,"blocking":false,"summary":"全部 P1 已修"} -->'
  assert.equal(hasAuthoritativeReviewVerdict(countPass), true)
  assert.equal(parseReviewOutput(countPass).verdict, 'PASS')
  const countFail = '首轮审查。\n<!-- ORCA_REVIEW_JSON {"round":1,"verdict":"FAIL","p0":0,"p1":2,"p2":0,"blocking":true,"summary":"2 项 P1"} -->'
  assert.equal(hasAuthoritativeReviewVerdict(countFail), true)
  assert.equal(parseReviewOutput(countFail).verdict, 'NEEDS_CHANGES')
  const countBad = '<!-- ORCA_REVIEW_JSON {"round":1,"verdict":"PASS","p0":0,"p1":1,"p2":0,"blocking":false,"summary":"冲突"} -->'
  assert.equal(hasAuthoritativeReviewVerdict(countBad), false)
  const countZeroFail = '<!-- ORCA_REVIEW_JSON {"round":1,"verdict":"FAIL","p0":0,"p1":0,"p2":1,"blocking":false,"summary":"零阻断失败"} -->'
  assert.equal(hasAuthoritativeReviewVerdict(countZeroFail), false)
})

test('reviewDiscover passes positional sid, preserves newest inbox verdict, and picks up late reports', async () => {
  const seenCalls: string[][] = []
  const disc = createExternalReviewDiscoverer()
  const found = await disc.discover({
    workspaceId: 'repo::C:/ws',
    agents: [{
      id: 's1', sessionId: 'sess-codex-1', dispatchId: 'ctx_disp_1', roleMode: 'diff-review', workspaceId: 'repo::C:/ws', kind: 'chat', title: 'Codex 增量审查',
      agent: 'codex', model: 'gpt-5.4-codex', state: 'done', latestStepText: '', startedAt: 1, updatedAt: 5, isWorker: true, canSendMain: false
    }],
    existingRuns: [],
    runOrcaCliJson: async (args) => {
      seenCalls.push(args)
      if (args[0] === 'orchestration' && args[1] === 'inbox') {
        // Newest-first order: sequence 20 (PASS) before sequence 10 (FAIL)
        return {
          ok: true,
          result: {
            messages: [
              {
                type: 'worker_done',
                sequence: 20,
                payload: { dispatchId: 'ctx_disp_1' },
                body: '第 2 轮复审通过。\n<!-- ORCA_REVIEW_JSON {"round":2,"verdict":"PASS","p0":0,"p1":0,"p2":0,"blocking":false,"summary":"已通过"} -->'
              },
              {
                type: 'worker_done',
                sequence: 10,
                payload: { dispatchId: 'ctx_disp_1' },
                body: '第 1 轮审查未通过。\n<!-- ORCA_REVIEW_JSON {"round":1,"verdict":"FAIL","p0":0,"p1":1,"p2":0,"blocking":true,"summary":"未通过"} -->'
              }
            ]
          }
        }
      }
      if (args[0] === 'agent' && args[1] === 'read') {
        assert.equal(args[2], 'sess-codex-1')
        assert.equal(args.includes('--id'), false)
        return { ok: true, result: { entries: [{ kind: 'message', role: 'assistant', text: '**第 1 轮 Diff 审查未通过。**\n- [P1] Bug (`a.ts:3`)' }] } }
      }
      return { ok: true, result: { messages: [] } }
    }
  })
  assert.equal(found.length, 1)
  assert.equal(found[0].verdict, 'PASS')
  assert.equal(seenCalls.some((c) => c[0] === 'agent' && c[2] === 'sess-codex-1'), true)
})

test('aiProviders keeps discoveredModels distinct from picked models, preserves billingEndpoint, and fails closed on read errors', async () => {
  const store = new Map<string, unknown>()
  const secrets = new Map<string, string>()
  let throwRead = false
  const svc = createAiProvidersService({
    storage: {
      async get(k) { if (throwRead) throw new Error('disk io error'); return store.get(k) },
      async set(k, v) { store.set(k, v) }
    },
    secrets: {
      async get(k) { return secrets.get(k) ?? null },
      async set(k, v) { secrets.set(k, v) },
      async delete(k) { secrets.delete(k) }
    },
    requestJson: async () => ({ status: 200, bodyText: JSON.stringify({ data: [{ id: 'm-1' }, { id: 'm-2' }, { id: 'm-3' }] }) })
  })
  const created = await svc.upsertProvider({
    name: 'Sub2API', protocol: 'openai', baseUrl: 'https://relay.example/v1',
    apiKey: 'sk-test', billingEndpoint: 'https://relay.example/v1/billing', models: ['m-1']
  })
  assert.equal(created.ok, true)
  const id = created.provider!.id
  const fetched = await svc.fetchModels({ id })
  assert.equal(fetched.ok, true)
  assert.deepEqual(fetched.models, ['m-1', 'm-2', 'm-3'])
  // 获取模型是只读动作：发现的模型只随保存写入
  assert.equal((await svc.listProviders())[0]?.discoveredModels, undefined)
  const saved = await svc.upsertProvider({ id, name: 'Sub2API', protocol: 'openai', baseUrl: 'https://relay.example/v1', discoveredModels: fetched.models })
  assert.deepEqual(saved.provider?.discoveredModels, ['m-1', 'm-2', 'm-3'])
  assert.deepEqual(saved.provider?.models, ['m-1'])
  const updated = await svc.upsertProvider({ id, name: 'Sub2API', protocol: 'openai', baseUrl: 'https://relay.example/v1', models: ['m-1', 'm-3'] })
  assert.equal(updated.provider?.billingEndpoint, 'https://relay.example/v1/billing')
  assert.deepEqual(updated.provider?.discoveredModels, ['m-1', 'm-2', 'm-3'])
  throwRead = true
  const blocked = await svc.upsertProvider({ name: 'NewOne', protocol: 'openai', baseUrl: 'https://other.test/v1' })
  assert.equal(blocked.ok, false)
})

test('sendToMain blocks ambiguous multi-chat delivery unless disambiguated and includes evidence', async () => {
  const sentPayloads: string[] = []
  const actions = createReviewActions({
    ensureLoaded: async () => {},
    getRuns: () => [{
      id: 'rev-1', createdAt: 1, updatedAt: 2, workspaceId: 'repo::C:/ws', workspaceKind: 'worktree',
      workspacePath: 'C:/ws', branch: 'main', scope: 'diff', scopeLabel: 'Diff', focusNote: '', round: 1,
      maxRounds: 2, status: 'completed', verdict: 'NEEDS_CHANGES', summary: 'x', model: 'm', effort: 'high',
      findings: [{ id: 'r-p1-0001', severity: 'P1', title: 'Missing guard', impact: 'Leaks', evidence: 'src/a.ts:12', suggestion: 'Add guard' }],
      source: 'manual'
    }],
    upsertRun: async () => true,
    listLiveAgents: async () => [
      { id: 'c1', sessionId: 'chat-1', workspaceId: 'repo::C:/ws', kind: 'chat', title: 'Main 1', agent: 'claude', state: 'done', latestStepText: '', startedAt: 1, updatedAt: 1, isWorker: false, canSendMain: true },
      { id: 'c2', sessionId: 'chat-2', workspaceId: 'repo::C:/ws', kind: 'chat', title: 'Main 2', agent: 'antigravity', state: 'done', latestStepText: '', startedAt: 1, updatedAt: 2, isWorker: false, canSendMain: true }
    ],
    getSettings: () => ({ ...DEFAULT_SETTINGS }),
    getWorkspaceContext: async () => ({ workspaceId: 'repo::C:/ws', workspaceKind: 'worktree', displayName: 'ws', branch: 'main', path: 'C:/ws' }),
    openFileHost: async () => true,
    runOrcaCliJson: async (args) => { sentPayloads.push(args.join(' ')); return { ok: true, result: { status: 'accepted', receipt: { requestId: 'req-1' } } } },
    hasCustomCliRunner: true,
    mockMode: true,
    defaultMaxRounds: 2
  })
  const ambig = await actions.sendToMain({ reviewId: 'rev-1', findingIds: ['r-p1-0001'] })
  assert.equal(ambig.ok, false)
  const okRes = await actions.sendToMain({ reviewId: 'rev-1', findingIds: ['r-p1-0001'], sessionId: 'chat-2' })
  assert.equal(okRes.ok, true)
  assert.equal(sentPayloads[0].includes('证据：src/a.ts:12'), true)
  assert.equal(sentPayloads[0].includes('同语义兄弟入口'), true)
})

type DomEvent = { type: string, key?: string, pointerId?: number, button?: number, clientX?: number, detail?: number, target?: MockNode, preventDefault?(): void, stopPropagation?(): void }

class MockNode {
  attrs = new Map<string, string>()
  events = new Map<string, Set<(event: DomEvent) => void>>()
  children: MockNode[] = []
  parentElement: MockNode | null = null
  style = { setProperty: (key: string, value: string) => this.properties.set(key, value), left: '', top: '', bottom: '' }
  properties = new Map<string, string>()
  textContent = ''
  className = ''
  disabled = false
  root = false
  tabIndex = -1
  readonly tagName: string
  constructor(tagName: string) { this.tagName = tagName }
  get isConnected(): boolean { return this.root || Boolean(this.parentElement?.isConnected) }
  get firstChild() { return this.children[0] }
  get firstElementChild() { return this.firstChild }
  get nextElementSibling() { return this.parentElement?.children[this.parentElement.children.indexOf(this) + 1] }
  get text(): string { return this.textContent + this.children.map((node) => node.text).join(' ') }
  setAttribute(key: string, value: string) { this.attrs.set(key, value) }
  getAttribute(key: string) { return this.attrs.get(key) ?? null }
  removeAttribute(key: string) { this.attrs.delete(key) }
  append(...nodes: MockNode[]) { nodes.forEach((node) => this.appendChild(node)) }
  appendChild(node: MockNode) { this.insertBefore(node, null); return node }
  insertBefore(node: MockNode, before: MockNode | null) {
    node.remove()
    this.children.splice(before ? this.children.indexOf(before) : this.children.length, 0, node)
    node.parentElement = this
  }
  after(node: MockNode) { this.parentElement?.insertBefore(node, this.nextElementSibling || null) }
  remove() {
    if (!this.parentElement) return
    this.parentElement.children.splice(this.parentElement.children.indexOf(this), 1)
    this.parentElement = null
  }
  replaceChildren(...nodes: MockNode[]) { this.children.slice().forEach((node) => node.remove()); this.append(...nodes) }
  contains(node?: MockNode): boolean { return node === this || this.children.some((child) => child.contains(node)) }
  addEventListener(type: string, listener: (event: DomEvent) => void) {
    if (!this.events.has(type)) this.events.set(type, new Set())
    this.events.get(type)!.add(listener)
  }
  removeEventListener(type: string, listener: (event: DomEvent) => void) { this.events.get(type)?.delete(listener) }
  emit(type: string, values: Partial<DomEvent> = {}) {
    const event = { type, target: this, preventDefault() {}, stopPropagation() {}, ...values }
    for (const listener of this.events.get(type) || []) listener(event)
  }
  click() { if (!this.disabled) this.emit('click') }
  focus() { this.emit('focus') }
  getBoundingClientRect() { return { left: 100, right: 300, top: 400, bottom: 425, width: 200 } }
  querySelector(selector: string): MockNode | null { return this.querySelectorAll(selector)[0] || null }
  querySelectorAll(selector: string): MockNode[] {
    const selectors = selector.split(', ').map((part) => part.trim())
    const matches = (node: MockNode, part: string) => {
      if (part === 'button:not([data-orca-pt-owned="1"])') return node.tagName === 'button' && !node.getAttribute('data-orca-pt-owned')
      const cls = part.match(/^\.([\w-]+)/)?.[1]
      if (cls && !(node.className || node.getAttribute('class') || '').split(' ').includes(cls)) return false
      const tag = part.match(/^[a-z][\w-]*/i)?.[0]
      if (tag && node.tagName !== tag) return false
      const attr = part.match(/\[([\w-]+)(?:(\*=|=)"([^"]+)")?\]/)
      if (!attr) return Boolean(tag || cls)
      const value = node.getAttribute(attr[1])
      return attr[2] === '*=' ? Boolean(value?.includes(attr[3])) : value !== null && (!attr[2] || value === attr[3])
    }
    const walk = (node: MockNode): MockNode[] => node.children.flatMap((child) => [
      ...(selectors.some((part) => matches(child, part)) ? [child] : []), ...walk(child)
    ])
    return walk(this)
  }
}

function composerFixture() {
  const page = new MockNode('document')
  const shadow = new MockNode('shadow')
  page.root = shadow.root = true
  const card = new MockNode('div')
  card.className = 'native-chat-composer-card'
  const wrap = new MockNode('div')
  wrap.setAttribute('data-composer-control', 'model')
  const native = new MockNode('button')
  wrap.appendChild(native)
  const actions = new MockNode('div')
  actions.setAttribute('data-composer-action-row', '1')
  const nativeContext = new MockNode('button')
  nativeContext.setAttribute('aria-label', 'Context usage')
  actions.append(wrap, nativeContext)
  card.appendChild(actions)
  page.appendChild(card)
  const tab = new MockNode('div')
  const document = Object.assign(page, {
    documentElement: new MockNode('html'),
    activeElement: null,
    createElement: (tag: string) => new MockNode(tag),
    createElementNS: (_namespace: string, tag: string) => new MockNode(tag),
    querySelector: (selector: string) => selector.includes('sortable-tab') ? tab : MockNode.prototype.querySelector.call(page, selector),
    dispatchEvent: (event: Event) => { page.emit(event.type); return true }
  })
  Object.assign(wrap, { dispatchEvent: (event: Event) => { page.emit(event.type, { target: wrap }); wrap.emit(event.type); return true } })
  let currentCard: MockNode | null = null
  const hostCalls: Array<[string, unknown]> = []
  const ctx = {
    ensureShadow: () => shadow,
    clampCoords: (left: number, top: number) => ({ left, top }),
    makeEl: (tag: string, cls: string, text = '') => Object.assign(new MockNode(tag), { className: cls, textContent: text }),
    setCurrentCard: (node: MockNode) => { currentCard = node },
    closePopover: () => { currentCard?.remove(); currentCard = null },
    callHost: async (method: string, params: unknown) => { hostCalls.push([method, params]); return { ok: true } }
  }
  const sandbox = vm.createContext({ document, Event, HTMLElement: MockNode, HTMLButtonElement: MockNode, window: { setTimeout, clearTimeout } })
  return { page, shadow, wrap, native, nativeContext, sandbox, ctx, tab, hostCalls }
}

function loadInjected(sandbox: vm.Context, ...names: string[]) {
  for (const name of names) vm.runInContext(readFileSync(path.join(PLUGIN_ROOT, `injected/${name}.js`), 'utf8'), sandbox)
}

const settle = () => new Promise<void>((resolve) => setImmediate(resolve))

test('composer model picker mounts only for a valid surface and probes Orchestrator honestly', async () => {
  const { wrap, native, sandbox, shadow, ctx, tab } = composerFixture()
  tab.setAttribute('data-tab-id', 'structured-agent-session-a')
  const effort = { id: 'effort', category: 'thought_level', kind: { type: 'select', currentValue: 'high', choices: [{ value: 'low' }, { value: 'high' }] } }
  const model = {
    id: 'model', category: 'model', kind: {
      type: 'select', currentValue: 'gpt-5.4-codex',
      choices: [{ value: 'gpt-5.4-codex', label: 'GPT-5.4 Codex' }, { value: 'gpt-5.3-codex', label: 'GPT-5.3 Codex' }]
    }
  }
  let options: Array<{ id: string, category: string, kind: { type: string, currentValue: string | boolean, choices: Array<{ value: string }> } }> = [model, effort]
  let reject = false
  const calls: Array<[string, string]> = []
  const surface = {
    getSnapshot: () => options,
    setOption: async (key: string, value: string) => {
      calls.push([key, value])
      return reject ? { ok: false, error: 'unsupported' } : { ok: true }
    }
  }
  loadInjected(sandbox, 'composer-model-helpers', 'composer-rheostat', 'composer-model-picker-list', 'composer-model-picker')
  const picker = sandbox.__orcaPtModelPicker
  const cfg = { enabled: true, claudeModelPicker: true }
  picker.scan(cfg, ctx)
  assert.equal(wrap.querySelector('.orca-pt-model-trigger'), null)
  const props = { surface, agent: 'codex' }
  Object.assign(native, { __reactFiber$1: { memoizedProps: props } })
  picker.scan(cfg, ctx)
  assert.equal(native.getAttribute('data-orca-pt-native-model-hidden'), '1')
  const trigger = wrap.querySelector('.orca-pt-model-trigger')!
  trigger.click()
  let pop = shadow.querySelector('.pt-model-pop')!
  assert.equal(pop.style.top, 'auto')
  assert.match(pop.style.bottom, /^\d+px$/)
  assert.equal(pop.firstChild.textContent, '当前会话模型')
  assert.equal(pop.text.includes('默认'), false)
  assert.equal(pop.text.includes('Claude 模型选择器'), false)
  assert.match(trigger.getAttribute('aria-label') || '', /^模型选择器 /)
  assert.equal(pop.querySelectorAll('.pt-model-subtrigger').length, 0)
  pop.querySelector('.pt-rheo-gear')!.click()
  await settle()
  pop.querySelectorAll('.pt-model-row')[1].click()
  await settle()
  assert.deepEqual(calls, [['effort', 'low'], ['model', 'gpt-5.3-codex']])

  model.kind.choices.push(...['a', 'b', 'c', 'd'].map((value) => ({ value, label: value })))
  options = [model, effort, { id: 'fastMode', category: '', kind: { type: 'boolean', currentValue: false, choices: [] } }]
  const timers = new Map<number, () => void>()
  sandbox.window.setTimeout = (fn: () => void, delay: number) => { timers.set(delay, fn); return delay }
  sandbox.window.clearTimeout = (delay: number) => { timers.delete(delay) }
  trigger.click()
  pop = shadow.querySelector('.pt-model-pop')!
  const more = pop.querySelector('.pt-model-subtrigger')!
  assert.match(more.text, /更多模型.*全部 6 个/)
  assert.equal(pop.querySelectorAll('.pt-model-bool-row').length, 1)
  more.emit('mouseenter')
  const flyout = shadow.querySelector('.pt-model-flyout')!
  more.emit('mouseleave')
  assert.ok(timers.has(365))
  flyout.emit('mouseenter')
  assert.equal(timers.has(365), false)
  flyout.emit('mouseleave')
  timers.get(365)!()
  assert.equal(shadow.querySelector('.pt-model-flyout'), null)

  props.agent = 'antigravity'
  model.kind.currentValue = 'gemini-pro-orchestrator'
  options = [model]
  picker.scan(cfg, ctx)
  trigger.click()
  pop = shadow.querySelector('.pt-model-pop')!
  assert.match(pop.text, /编排模式：会尝试设置思考等级，是否生效以 Orca 为准/)
  assert.equal(pop.querySelector('[role="slider"]')?.getAttribute('aria-valuetext'), '未确认')
  await settle()
  reject = true
  pop.querySelectorAll('.pt-rheo-gear')[2].click()
  await settle()
  assert.deepEqual(calls.at(-1), ['effort', 'high'])
  assert.match(pop.text, /Orca 暂不支持在编排模式下调整思考等级/)
  assert.equal(pop.querySelector('[role="slider"]')?.getAttribute('aria-valuetext'), '未确认')
  reject = false
  pop.querySelectorAll('.pt-rheo-gear')[3].click()
  await settle()
  assert.deepEqual(calls.at(-1), ['effort', 'xhigh'])
  assert.match(pop.text, /Orca 暂不支持在编排模式下调整思考等级/)
  assert.equal(pop.querySelector('[role="slider"]')?.getAttribute('aria-valuetext'), '未确认')
  tab.setAttribute('data-tab-id', 'structured-agent-session-b')
  pop.querySelector('.pt-model-row')!.click()
  assert.equal(picker.isOpen(), false)
  assert.deepEqual(calls.at(-1), ['effort', 'xhigh'], '宿主切换后，已挂载的旧控件不能写入模型')
  picker.dispose()
})

test('surface bridge preserves token across surface and native button replacement, then rejects a genuine session switch', async () => {
  const { wrap, native, sandbox, tab } = composerFixture()
  const written: string[] = [], subscriptions: string[] = []
  const surface = (name: string) => ({
    getSnapshot: () => [{ id: 'model', kind: { type: 'select', currentValue: name } }],
    setOption: async (_key: string, value: string) => { written.push(`${name}:${value}`) },
    subscribe: () => { subscriptions.push(`+${name}`); return () => { subscriptions.push(`-${name}`) } }
  })
  const props = { agent: 'codex', surface: surface('first') }
  const session = { memoizedProps: { threadId: 'session-one' } }
  const fiber = { memoizedProps: props, return: session }
  Object.assign(native, { __reactFiber$1: fiber })
  loadInjected(sandbox, 'composer-surface-bridge', 'composer-model-helpers')
  const call = (op: string, args: Record<string, unknown> = {}) => {
    wrap.setAttribute('data-orca-pt-req', JSON.stringify({ op, ...args }))
    ;(wrap as MockNode & { dispatchEvent(event: Event): boolean }).dispatchEvent(new Event('orca-pt-surface-call'))
    const res = JSON.parse(wrap.getAttribute('data-orca-pt-res')!)
    wrap.removeAttribute('data-orca-pt-res')
    return res
  }
  const first = call('probe')
  const replacement = new MockNode('button')
  Object.assign(replacement, { __reactFiber$1: fiber })
  native.remove()
  wrap.appendChild(replacement)
  props.surface = surface('second')
  assert.equal(call('setOption', { token: first.token, key: 'model', value: 'changed' }).ok, true)
  await settle()
  assert.deepEqual(written, ['second:changed'])
  assert.equal(call('snapshot').token, first.token)
  assert.deepEqual(subscriptions, ['+first', '-first', '+second'])
  session.memoizedProps.threadId = 'session-two'
  assert.equal(call('setOption', { token: first.token, key: 'model', value: 'forbidden' }).ok, false)
  assert.notEqual(call('snapshot').token, first.token)
  assert.deepEqual(written, ['second:changed'])
  session.memoizedProps.threadId = ''
  tab.setAttribute('data-tab-id', 'tab-a')
  const fallback = call('probe')
  tab.setAttribute('data-tab-id', 'tab-b')
  assert.equal(call('setOption', { token: fallback.token, key: 'model', value: 'forbidden' }).ok, false)
  sandbox.__orcaPtMainSurfaceBridge.dispose()
})

test('rheostat supports both styles, keyboard detents and a single write after pointer scrubbing', async () => {
  const { sandbox } = composerFixture()
  loadInjected(sandbox, 'composer-rheostat')
  const { createRheostatControl } = sandbox.__orcaPtRheostat
  const choices = ['Low', 'Medium', 'High', 'XHigh'].map((label) => ({ value: label.toLowerCase(), label }))
  for (const style of ['rheostat', 'minimal']) {
    const writes: string[] = []
    const root: MockNode = createRheostatControl({
      choices, value: 'low', config: { effortRheostatStyle: style },
      onCommit: (value: string) => { writes.push(value); return true }
    })
    assert.equal(root.getAttribute('data-style'), style)
    assert.equal(Boolean(root.querySelector('.pt-rheo-coil')), style === 'rheostat')
    const track = root.querySelector('[role="slider"]')!
    assert.equal(track.tabIndex, 0)
    assert.equal(track.getAttribute('aria-valuemax'), '3')
    root.querySelectorAll('.pt-rheo-gear')[1].click()
    await settle()
    // 方向键只移动预览、不写宿主；Enter 立即提交当前预览档位
    track.emit('keydown', { key: 'ArrowRight' })
    track.emit('keydown', { key: 'ArrowRight' })
    track.emit('keydown', { key: 'ArrowLeft' })
    await settle()
    assert.deepEqual(writes, ['medium'])
    assert.equal(root.querySelector('.pt-rheo-badge')?.textContent, '预览：High')
    assert.equal(root.getAttribute('data-previewing'), '1')
    track.emit('keydown', { key: 'Enter' })
    await settle()
    assert.equal(root.querySelector('.pt-rheo-badge')?.textContent, 'High')
    assert.equal(root.getAttribute('data-previewing'), null)
    track.emit('pointerdown', { pointerId: 1, clientX: 115 })
    track.emit('pointermove', { pointerId: 1, clientX: 295 })
    assert.equal(track.getAttribute('aria-valuetext'), 'XHigh')
    assert.deepEqual(writes, ['medium', 'high'])
    track.emit('pointerup', { pointerId: 1, clientX: 295 })
    await settle()
    assert.deepEqual(writes, ['medium', 'high', 'xhigh'])
  }
})

test('composer instruments render model context, 14 request points and weekly quota pace', async () => {
  const { nativeContext, page, sandbox, shadow, ctx, hostCalls } = composerFixture()
  loadInjected(sandbox, 'composer-instruments', 'chat-styles')
  const { renderComposerInstruments, disposeComposerInstruments } = sandbox.__orcaPtInstruments
  const context = { model: 'Execution', usedTokens: 1050, inputTokens: 200, cacheReadTokens: 800, outputTokens: 50, maxTokens: 2048 }
  const tel = {
    activeContext: { ...context, models: [
      { ...context, role: 'planner', shortName: 'Planner' },
      { ...context, role: 'execution', shortName: 'Execution', isCurrent: true }
    ] },
    latestTps: 98,
    recentRequests: Array.from({ length: 14 }, (_, i) => ({
      t: 1_798_000_000_000 + i * 1000, model: `Model ${i + 1}`, tps: 30 + i * 4, ttftMs: 300 + i, tpsMode: i % 2 ? 'whole' : 'stream', cacheHitPercent: 75 + i
    })),
    quotas: [{ active: true, name: 'Antigravity (Gemini)', windows: [
      { windowKind: '5h', remainingPercent: 94, tone: 'ok' },
      { windowKind: 'weekly', remainingPercent: 40, tone: 'warn', pace: {
        dayIndex: 4, totalCycleDays: 7, expectedRemainingPercent: 50, status: 'fast', dailyBudgetPercent: 13, projectedDaysLeft: 2.4
      } }
    ] }]
  }
  renderComposerInstruments(tel, { composerIndicatorTone: 'muted', composerIndicatorCompact: true }, ctx)
  const box = nativeContext.nextElementSibling!
  assert.equal(box.className, 'orca-pt-instruments')
  assert.equal(box.getAttribute('data-tone'), 'muted')
  assert.equal(box.getAttribute('data-compact'), '1')
  assert.match(sandbox.__orcaPtStyles.PAGE_CSS, /data-compact="1".*pt-inst-indicator-value.*display: none/)
  assert.match(sandbox.__orcaPtStyles.PAGE_CSS, /data-tone="muted".*pt-inst-ring-value.*stroke: currentColor/)
  const [contextButton, speedButton, quotaButton] = box.children
  assert.match(contextButton.text, /51%/)
  assert.match(speedButton.text, /98.0 tok\/s/)
  assert.equal(quotaButton.querySelectorAll('.pt-inst-ring-value').length, 2)
  assert.match(quotaButton.text, /94% \/ 40%/)
  contextButton.click()
  let pop = shadow.querySelector('.pt-inst-pop')!
  assert.equal(pop.getAttribute('data-tone'), 'muted')
  assert.equal(pop.querySelector('.pt-inst-cache-bar')?.properties.get('--pt-inst-percent'), '80%')
  assert.match(pop.text, /缓存复用上下文 800 tokens \/ 80%/)
  assert.match(pop.text, /本步新增输入 200 tokens \/ 20%/)
  assert.match(pop.text, /规划/)
  assert.match(pop.text, /执行/)
  assert.equal(pop.querySelectorAll('.pt-inst-context-models')[0].querySelectorAll('.pt-inst-meter').length, 2)

  speedButton.click()
  pop = shadow.querySelector('.pt-inst-pop')!
  const points = pop.querySelectorAll('.pt-inst-point')
  assert.equal(points.length, 14)
  assert.equal(pop.querySelector('.pt-inst-speed-path')?.getAttribute('d')?.match(/ C /g)?.length, 13)
  assert.ok(pop.querySelector('.pt-inst-average'))
  assert.ok(pop.querySelector('.pt-inst-cache-path'))
  points[0].emit('pointerenter')
  assert.match(pop.querySelector('.pt-inst-readout')!.text, /Model 1.*30.0 tok\/s.*TTFT 300 ms.*流式/)

  quotaButton.click()
  pop = shadow.querySelector('.pt-inst-pop')!
  assert.equal(pop.querySelector('.pt-inst-pace-tick')?.properties.get('--pt-inst-percent'), '50%')
  assert.match(pop.text, /第 4 \/ 7 天 用得偏快/)
  assert.match(pop.text, /环形表示额度剩余比例/)
  assert.match(quotaButton.getAttribute('data-pt-tip') || '', /^Antigravity \(Gemini\) 剩余 5h 94% \/ 周 40%/)
  assert.match(pop.text, /后续日均 13%\/天 预计可撑 2.4 天/)
  pop.querySelector('[aria-label="刷新额度"]')!.click()
  await settle()
  assert.deepEqual(hostCalls.map(([method]) => method), ['telemetry.refresh'])
  const pages: string[] = []
  sandbox.__orcaPowertoolsOpenPage = (page: string) => { pages.push(page) }
  assert.equal(nativeContext.getAttribute('data-orca-pt-native-context-hidden'), '1')
  pop.querySelector('.pt-inst-footer')!.click()
  assert.deepEqual(pages, ['quotas'])
  renderComposerInstruments(tel, { composerContextRing: false, composerSpeedPill: false, composerQuotaRing: false }, ctx)
  assert.equal(nativeContext.getAttribute('data-orca-pt-native-context-hidden'), null)
  assert.equal(nativeContext.nextElementSibling, undefined)
  nativeContext.remove()
  renderComposerInstruments(tel, {}, ctx)
  assert.equal(page.querySelector('[data-composer-action-row]')?.querySelector('.orca-pt-instruments')?.children.length, 3)
  disposeComposerInstruments()
  assert.equal(page.querySelector('.orca-pt-instruments'), null)
  assert.equal(shadow.querySelector('.pt-inst-pop'), null)
})
