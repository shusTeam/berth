import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'
import { DEFAULT_SETTINGS } from '../src/protocol.ts'; import { UI_COPY } from '../src/ui-copy.ts'
import { buildWorkspacePrelude, WORKSPACE_PAGE_MODULES } from '../src/cdp-utils.ts'

const injected = new URL('../injected/', import.meta.url)
const modules = [...WORKSPACE_PAGE_MODULES]
const source = (name: string) => readFileSync(new URL(name + '.js', injected), 'utf8')
type UIEvent = { type: string, key?: string, button?: number, target?: MockNode, composedPath?: () => MockNode[],
  preventDefault?: () => void, stopPropagation?: () => void, defaultPrevented?: boolean }

class MockNode {
  readonly nodeName: string
  className = ''
  children: MockNode[] = []
  parentElement: MockNode | null = null
  attributes = new Map<string, string>()
  listeners = new Map<string, ((event: UIEvent) => unknown)[]>()
  style = new Map<string, string>() as Map<string, string> & { setProperty: (key: string, value: string) => void; left?: string; right?: string }
  value = ''
  hidden = false
  checked = false
  disabled = false
  scrollTop = 0
  offsetLeft = 3
  offsetTop = 3
  offsetWidth = 37
  offsetHeight = 25
  files?: File[]
  download?: string
  onFocus?: (node: MockNode) => void
  rect = { left: 0, right: 0, width: 0, height: 0 }
  private text = ''

  constructor(nodeName: string) {
    this.nodeName = nodeName
    this.style.setProperty = (key, value) => { this.style.set(key, value) }
  }
  get tagName() { return this.nodeName.toUpperCase() }
  get firstElementChild() { return this.children[0] || null }
  get nextSibling() { return this.parentElement?.children[(this.parentElement.children.indexOf(this) || 0) + 1] || null }
  get isConnected(): boolean { return this.nodeName === 'document' || !!this.parentElement?.isConnected }
  get textContent() { return this.text + this.children.map((node) => node.textContent).join('') }
  set textContent(value: string) { this.replaceChildren(); this.text = value }
  append(...nodes: MockNode[]) { for (const node of nodes) this.insertBefore(node, null) }
  insertBefore(node: MockNode, before: MockNode | null) {
    node.remove()
    node.parentElement = this
    this.children.splice(before ? this.children.indexOf(before) : this.children.length, 0, node)
  }
  remove() {
    const siblings = this.parentElement?.children
    if (siblings) siblings.splice(siblings.indexOf(this), 1)
    this.parentElement = null
  }
  replaceChildren(...nodes: MockNode[]) {
    for (const node of [...this.children]) node.remove()
    this.text = ''
    this.append(...nodes)
  }
  contains(other?: MockNode): boolean { return this === other || this.children.some((node) => node.contains(other)) }
  setAttribute(key: string, value: string) { this.attributes.set(key, String(value)) }
  getAttribute(key: string) { return this.attributes.get(key) ?? null }
  removeAttribute(key: string) { this.attributes.delete(key) }
  getBoundingClientRect() { return this.rect }
  focus() { this.onFocus?.(this); this.dispatchEvent({ type: 'focus' }) }
  addEventListener(type: string, cb: (event: UIEvent) => unknown) {
    this.listeners.set(type, [...(this.listeners.get(type) || []), cb])
  }
  removeEventListener(type: string, cb: (event: UIEvent) => unknown) {
    this.listeners.set(type, (this.listeners.get(type) || []).filter((item) => item !== cb))
  }
  closest(selector: string): MockNode | null { return this.matches(selector) ? this : this.parentElement?.closest(selector) || null }
  matches(selector: string) {
    return selector.split(',').some((pattern) => {
      const part = pattern.trim()
      const tag = /^[a-z][a-z-]*/i.exec(part)?.[0]
      if (tag && this.nodeName !== tag) return false
      for (const [, cls] of part.matchAll(/\.([\w-]+)/g)) if (!this.className.split(' ').includes(cls)) return false
      for (const [, key, value] of part.matchAll(/\[([\w-]+)(?:="([^"]*)")?\]/g)) {
        if (!this.attributes.has(key) || value !== undefined && this.getAttribute(key) !== value) return false
      }
      return true
    })
  }
  querySelectorAll(selector: string): MockNode[] {
    return this.children.flatMap((node) => [...(node.matches(selector) ? [node] : []), ...node.querySelectorAll(selector)])
  }
  querySelector(selector: string) { return this.querySelectorAll(selector)[0] || null }
  dispatchEvent(event: UIEvent) { return this.emit(event.type, event) }
  emit(type: string, extra: Partial<UIEvent> = {}) {
    const event: UIEvent = { type, target: this, ...extra }
    return Promise.all((this.listeners.get(type) || []).map((listener) => listener(event)))
  }
  click() { return this.disabled ? Promise.resolve([]) : this.emit('click') }
}

function harness() {
  const document = Object.assign(new MockNode('document'), { body: new MockNode('body'), activeElement: null as MockNode | null })
  const shadow = Object.assign(new MockNode('shadow'), { activeElement: null as MockNode | null })
  const window = Object.assign(new MockNode('window'), { innerWidth: 1399, setTimeout: () => 1 })
  const downloads: string[] = []
  const blobUrls: Blob[] = []
  const create = (tag: string) => {
    const node = new MockNode(tag)
    node.onFocus = () => { document.activeElement = shadow.activeElement = node }
    if (tag === 'a') node.addEventListener('click', () => downloads.push(node.download ?? ''))
    return node
  }
  document.append(document.body)
  document.body.append(shadow)
  const context = vm.createContext({ document: Object.assign(document, { createElement: create, createElementNS: (_ns: string, tag: string) => create(tag) }),
    window, Event, Blob, __orcaPtCopy: UI_COPY, URL: { createObjectURL(blob: Blob) { blobUrls.push(blob); return 'blob:fixture' }, revokeObjectURL() {} },
    requestAnimationFrame: (cb: () => void) => { queueMicrotask(cb); return 1 }, cancelAnimationFrame() {} })
  vm.runInContext(buildWorkspacePrelude(), context)
  for (const name of ['chat-styles', ...modules]) vm.runInContext(source(name), context, { filename: name + '.js' })
  const api = context.__orcaPtWorkspace
  const t = Date.now()
  const recent = [{ t, provider: 'Test', model: 'model-a', source: 'app', inputTokens: 200, outputTokens: 100, cacheReadTokens: 100, tps: 25, ttftMs: 200 },
    { t: t - 5000, provider: 'Test', model: 'model-b', source: 'cli', inputTokens: 50, outputTokens: 50, cacheReadTokens: 0, tps: 10, ttftMs: 100 }]
  const now = new Date(t)
  const ymd = [now.getFullYear(), String(now.getMonth() + 1).padStart(2, '0'), String(now.getDate()).padStart(2, '0')].join('-')
  let settings = { ...DEFAULT_SETTINGS }
  let cfg = { ...settings }
  let seq = 0
  const fixture = {
    workspace: { displayName: '测试工作区' },
    cdp: { connected: true, pageCount: 2, mountedCount: 2, port: 9223, shortcutPatched: true },
    proxy: { hasCredentials: true },
    agents: [{ kind: 'chat', sessionId: 'main', title: '当前主对话', canSendMain: true, workspaceId: 'ws' }],
    activeSession: { sessionId: 'main' }, roles: { schemaVersion: 2, revision: 1, filePath: 'C:/cfg/agent-roles.json', aliases: {}, costGuard: { premiumAgents: ['claude'], premiumFreeModes: ['plan-review'] }, roles: { 'plan-review': { id: 'plan-review', mode: 'plan-review', label: '方案审查', short: '方', agent: 'claude', model: 'claude-opus-4-6', effort: 'medium' }, 'diff-review': { id: 'diff-review', mode: 'diff-review', label: '改动审查', short: '改', agent: 'codex', model: 'gpt-5.3-codex', effort: 'high' } } },
    providers: [{ id: 'api', name: '测试供应商', enabled: true, models: ['model-a'], protocol: 'openai', baseUrl: 'https://example.test' }],
    modelCatalog: { models: [{ slug: 'model-a', displayName: 'Test Alpha', group: 'Test' }] },
    reviews: [{ id: 'run', scope: 'diff', scopeLabel: '变更审查', createdAt: t, verdict: 'NEEDS_CHANGES', status: 'completed',
      summary: '审查摘要', round: 1, maxRounds: 3, reviewSessionId: 'review', originSessionId: 'main', workspaceId: 'ws',
      findings: [{ id: 'finding', severity: 'P1', title: '验证错误路径', file: 'app.ts', line: 9 }] }],
    telemetry: { recentRequests: recent, latestTps: 25, latestTtftMs: 200, latestCacheHitPercent: 28.6,
      totals: { requests: 2, totalTokens: 500, inputTokens: 250, outputTokens: 150, cacheReadTokens: 100, peakTps: 25, avgTtftMs: 150 },
      usage: { startYmd: ymd, endYmd: ymd, days: 371, health: [], rows: [
        { ymd, provider: 'Test', model: 'model-a', requests: 1, success: 1, errors: 0, errorTracked: 1, inputTokens: 200, cacheReadTokens: 100, cacheWriteTokens: 0,
          outputTokens: 100, cacheUnknown: 0, costUsd: 0.01, pricedRequests: 1, speedOutputTokens: 100, speedMs: 4000, peakTps: 25 },
        { ymd, provider: 'Other', model: 'model-b', requests: 1, success: 1, errors: 0, errorTracked: 0, inputTokens: 50, cacheReadTokens: 0, cacheWriteTokens: 0,
          outputTokens: 50, cacheUnknown: 0, costUsd: null, pricedRequests: 0, speedOutputTokens: 50, speedMs: 5000, peakTps: 10 }] },
      byModel: recent.map((request) => ({ ...request, totalTokens: request.inputTokens + request.cacheReadTokens + request.outputTokens, requests: 1 })),
      activeContext: { model: 'model-a', usedTokens: 200, maxTokens: 32000, usedPercent: 1 },
      quotas: [{ id: 'active', name: 'Antigravity (Gemini)', active: true, kind: 'windows', routeRole: '主对话',
        windows: [{ label: 'Weekly', windowKind: 'weekly', remainingPercent: 81, tone: 'ok', resetsAt: t + 6e6,
          pace: { expectedRemainingPercent: 73, dayIndex: 2, totalCycleDays: 7, dailyBudgetPercent: 15.4, status: 'surplus', willLastUntilReset: true } }] },
      { id: 'idle', name: '闲置测试官号', active: false, kind: 'balance', source: 'orca-official', balanceText: '10' }] }
  }
  const snapshot = () => ({ ...fixture, settings: { ...settings }, seq: ++seq })
  let update = (patch: Partial<typeof settings>) => Promise.resolve({ ok: true, settings: { ...settings, ...patch } } as
    { ok: true, settings: typeof settings, warning?: string } | { ok: false, error: string })
  const calls: [string, Record<string, unknown>][] = []
  let migrationWarning: string | undefined
  const fileJson = JSON.stringify({ settings: { sleekScrollbar: false } })
  const host = { ensureShadow: () => shadow, getConfig: () => cfg, applyConfigLocal: (patch: Partial<typeof cfg>) => { cfg = { ...cfg, ...patch } },
    async callHost(op: string, payload: Record<string, unknown>) {
      calls.push([op, payload])
      if (op === 'getFullState' || op === 'telemetry.refresh') return snapshot()
      if (op === 'updateSettings') {
        const reply = await update(payload)
        if (reply.ok) settings = reply.settings
        return reply
      }
      if (op === 'settings.export') return { ok: true, json: fileJson }
      if (op === 'settings.import') { settings = { ...settings, ...JSON.parse(String(payload.json)).settings }; return { ok: true, appliedCount: 1, warning: migrationWarning } }
      if (op === 'settings.reset') { settings = { ...DEFAULT_SETTINGS }; return { ok: true, settings, warning: migrationWarning } }
      if (op === 'providers.fetchModels') return { ok: true, models: ['new-model'] }
      return { ok: true }
    }
  }
  const get = (selector: string) => {
    const node = shadow.querySelector(selector)
    assert.ok(node, selector)
    return node
  }
  const button = (label: string) => {
    const node = shadow.querySelectorAll('button').find((item) => item.textContent === label || item.getAttribute('aria-label') === label)
    assert.ok(node, label)
    return node
  }
  return { api, context, document, host, get, button, shadow, window, calls, downloads, blobUrls, fileJson, snapshot, cfg: () => cfg,
    setUpdate: (fn: typeof update) => { update = fn }, setMigrationWarning: (warning?: string) => { migrationWarning = warning } }
}

function expectFeedback(h: ReturnType<typeof harness>, message: string, warning?: string) {
  const toasts = h.shadow.querySelectorAll('.pt-ws-toast')
  const banner = toasts[toasts.length - 1]
  assert.ok(banner, '应出现浮动提示')
  assert.equal(banner.getAttribute('data-tone'), warning ? 'warn' : 'ok')
  assert.equal(banner.getAttribute('data-text'), warning ? `${message}；${warning}` : message)
}

test('workspace bundle renders every tab and drills into telemetry', async () => {
  const h = harness()
  assert.ok(h.context.__orcaPtStyles.SHADOW_CSS.includes(h.context.__orcaPtWorkspaceCss))
  assert.ok(h.context.__orcaPtStyles.SHADOW_CSS.includes('.pt-ws-toast'))
  await h.api.openPage('overview', h.host)
  assert.equal(h.calls.some(([op, p]) => op === 'overview.visibility' && p.source === 'workspace' && p.visible === true), true)
  h.api.updateSnapshot({ ...h.snapshot(), activeSession: { ...h.snapshot().activeSession, phase: { phase: 'streaming', label: '正在生成回复', orbMode: 'streaming' } } })
  assert.equal(h.shadow.querySelector('.pt-ws-orb-canvas'), null)
  assert.equal(h.get('[role="tabpanel"]').getAttribute('aria-label'), '概览')
  assert.equal(h.get('.pt-ov-heat-grid').children.length, 371)
  assert.equal(h.get('.pt-ov-kpi-grid').children.length, 3)
  assert.doesNotMatch(h.shadow.textContent, /当前上下文|请求来源/)
  const account = h.get('[aria-label="账号"]')
  account.value = 'Other'
  await account.emit('change')
  assert.equal(h.get('.pt-ov-table').querySelector('tbody')?.children.length, 1)
  assert.match(h.shadow.textContent, /费用未知/)
  account.value = 'all'
  await account.emit('change')
  await h.button('额度').click()
  assert.equal(h.calls.some(([op, p]) => op === 'overview.visibility' && p.source === 'workspace' && p.visible === false), true)
  assert.equal(h.get('.pt-ws-pace-tick').style.get('--pt-pace'), '73%')
  await h.get('.pt-ws-summary').click()
  assert.match(h.shadow.textContent, /闲置测试官号/)
  await h.button('刷新额度').click()
  assert.equal(h.calls.at(-1)?.[0], 'telemetry.refresh')
  await h.button('协作与审查').click()
  assert.match(h.shadow.textContent, /审查摘要/)
  const check = h.get('[aria-label="选择审查项：验证错误路径"]')
  check.checked = true
  await check.emit('change')
  await h.button('发回主对话').click()
  const sent = h.calls.find(([op]) => op === 'review.sendToMain')
  assert.deepEqual(JSON.parse(JSON.stringify(sent?.[1])), { reviewId: 'run', findingIds: ['finding'], sessionId: 'main' })
  await h.button('供应商').click()
  await h.button('编辑').click()
  await h.button('获取模型').click()
  assert.match(h.shadow.textContent, /new-model/)
  assert.deepEqual(JSON.parse(JSON.stringify(h.calls.findLast(([op]) => op === 'providers.fetchModels')?.[1])),
    { protocol: 'openai', baseUrl: 'https://example.test', id: 'api' })
  await h.button('设置').click()
  assert.match(h.shadow.textContent, /推荐方案/)
  assert.equal(h.get('.pt-ws-head-tools').querySelector('.pt-ws-tabs')?.style.get('--pt-tab-w'), '37px')
  const scroll = h.get('.pt-ws-scroll')
  scroll.scrollTop = 11
  await scroll.emit('scroll')
  assert.equal(h.get('.pt-ws-head').getAttribute('data-scrolled'), '1')
})

test('settings search groups matches, handles misses and clears with Escape', async () => {
  const h = harness()
  await h.api.openPage('settings', h.host, { category: 'translate', action: 'manualTranslate' })
  assert.equal(h.get('[data-pt-manual-translate]').parentElement?.hidden, false)
  const search = h.get('[aria-label="搜索设置"]')
  search.value = 'model'
  await search.emit('input')
  assert.match(h.shadow.textContent, /模型与思考等级选择器/)
  assert.match(h.shadow.textContent, /编排角色与启动别名/)
  assert.equal(h.shadow.querySelectorAll('.pt-ws-settings-group').length, 2)
  search.value = 'missing-test-term'
  await search.emit('input')
  assert.match(h.shadow.textContent, /未找到匹配的设置项/)
  let prevented = false
  await search.emit('keydown', { key: 'Escape', preventDefault() { prevented = true }, stopPropagation() {} })
  assert.ok(prevented)
  assert.equal(search.value, '')
  assert.match(h.shadow.textContent, /翻译引擎/)
  assert.doesNotMatch(h.shadow.textContent, /未找到匹配的设置项/)
})

test('sidebar entry respects the right dock and closes on active chat changes', async () => {
  const h = harness()
  const sidebar = new MockNode('div'), nav = new MockNode('div'), tab = new MockNode('div'), dock = new MockNode('webview')
  sidebar.className = 'bg-worktree-sidebar'
  sidebar.rect = { left: 0, right: 241, width: 241, height: 701 }
  dock.rect = { left: 1098, right: 1399, width: 301, height: 701 }
  nav.setAttribute('data-contextual-tour-target', 'sidebar-navigation')
  tab.setAttribute('data-testid', 'sortable-tab')
  tab.setAttribute('data-active', 'true')
  tab.setAttribute('data-tab-id', 'first')
  sidebar.append(nav)
  h.document.body.append(sidebar, tab, dock)
  h.api.syncNavEntries(h.cfg(), {}, h.host)
  const entry = nav.querySelector('button')
  assert.ok(entry)
  await entry.click()
  assert.equal(h.get('.pt-ws-page').style.left, '250px')
  assert.equal(h.get('.pt-ws-page').style.right, '301px')
  assert.equal(entry.getAttribute('data-active'), '1')
  tab.setAttribute('data-tab-id', 'second')
  h.api.onHostScan()
  assert.equal(h.api.isOpen(), false)
  assert.equal(entry.getAttribute('data-active'), '0')
})

for (const warning of [undefined, '清理缓存失败']) {
  const tone = warning ? 'warning' : 'success'
  test(`settings migration exports, imports and confirms reset (${tone})`, async () => {
    const h = harness()
    h.setMigrationWarning(warning)
    await h.api.openPage('settings', h.host, { category: 'system' })
    await h.button('导出配置 JSON').click()
    assert.deepEqual(h.downloads, ['orca-powertools-settings.json'])
    assert.equal(await h.blobUrls[0].text(), h.fileJson)
    const input = h.get('input[aria-label="导入配置 JSON"]')
    input.files = [new File([h.fileJson], 'settings.json', { type: 'application/json' })]
    await input.emit('change'); await new Promise(setImmediate)
    assert.match(h.shadow.textContent, /导入将改变 1 项/); await h.button('应用导入').click(); await new Promise(setImmediate)
    assert.equal(h.cfg().sleekScrollbar, false)
    assert.equal(h.calls.find(([op]) => op === 'settings.import')?.[1].json, h.fileJson)
    expectFeedback(h, '已导入 1 项设置', warning)
    await h.button('恢复默认设置').click()
    assert.equal(h.calls.filter(([op]) => op === 'settings.reset').length, 0)
    await h.button('确认恢复默认设置').click()
    await new Promise(setImmediate)
    assert.equal(h.calls.filter(([op]) => op === 'settings.reset').length, 1)
    assert.equal(h.cfg().sleekScrollbar, DEFAULT_SETTINGS.sleekScrollbar)
    expectFeedback(h, '已恢复默认设置', warning)
  })

  test(`proxy save and clear key preserve their final feedback (${tone})`, async () => {
    const h = harness()
    h.setUpdate(async (patch) => ({ ok: true, settings: { ...h.cfg(), ...patch }, warning }))
    await h.api.openPage('settings', h.host, { category: 'translate' }); await h.button('自定义').click()
    const address = h.get('input[aria-label="代理地址"]')
    address.value = 'http://127.0.0.1:7890'
    await address.emit('input')
    await h.button('保存代理').click()
    await new Promise(setImmediate)
    assert.deepEqual(JSON.parse(JSON.stringify(h.calls.findLast(([op]) => op === 'updateSettings')?.[1])), { customProxyUrl: address.value })
    expectFeedback(h, '已保存代理', warning)
    await h.button('清除密钥').click(); await h.button('确认清除密钥').click()
    await new Promise(setImmediate)
    assert.ok(h.calls.some(([op, input]) => op === 'updateSettings' && input.clearProxyAuth === true))
    expectFeedback(h, '已清除代理密钥', warning)
  })
}

test('settings update rolls back only failed optimistic values and success clears feedback', async () => {
  const h = harness()
  await h.api.openPage('settings', h.host, { category: 'appearance' })
  const first = Promise.withResolvers<{ ok: false, error: string }>()
  const second = Promise.withResolvers<{ ok: true, settings: typeof DEFAULT_SETTINGS }>()
  h.setUpdate((patch) => 'autoExpandReasoning' in patch ? first.promise : second.promise)
  const failed = h.get('[data-setting-key="autoExpandReasoning"]').click()
  const saved = h.get('[data-setting-key="sleekScrollbar"]').click()
  assert.equal(h.cfg().autoExpandReasoning, true)
  assert.equal(h.cfg().sleekScrollbar, false)
  second.resolve({ ok: true, settings: { ...DEFAULT_SETTINGS, sleekScrollbar: false } })
  await saved
  await new Promise(setImmediate)
  first.resolve({ ok: false, error: '写入失败' })
  await failed
  await new Promise(setImmediate)
  assert.equal(h.cfg().autoExpandReasoning, false)
  assert.equal(h.cfg().sleekScrollbar, false)
  h.setUpdate(async () => ({ ok: false, error: '重现失败' }))
  await h.get('[data-setting-key="autoExpandReasoning"]').click()
  await new Promise(setImmediate)
  assert.match(h.shadow.textContent, /重现失败/)
  assert.equal(h.get('[data-setting-key="autoExpandReasoning"]').getAttribute('aria-checked'), 'false')
  h.setUpdate(async (patch) => ({ ok: true, settings: { ...h.cfg(), ...patch } }))
  await h.get('[data-setting-key="autoExpandReasoning"]').click()
  await new Promise(setImmediate)
  assert.equal(h.cfg().autoExpandReasoning, true)
  // 错误提示常驻，直到用户手动关闭
  assert.equal(h.get('.pt-ws-toast[data-tone="danger"]').getAttribute('data-text'), '重现失败')
  await h.button('关闭提示').click()
  assert.doesNotMatch(h.shadow.textContent, /重现失败/)
})

test('committed consent revocation keeps the switch off and displays a warning', async () => {
  const h = harness()
  await h.api.openPage('settings', h.host, { category: 'translate' })
  const consent = () => h.get('[data-setting-key="translateConsent"]')
  await consent().click()
  await new Promise(setImmediate)
  assert.equal(consent().getAttribute('aria-checked'), 'true')
  h.setUpdate(async (patch) => ({ ok: true, settings: { ...h.cfg(), ...patch }, warning: '磁盘缓存清理失败' }))
  await consent().click()
  await new Promise(setImmediate)
  assert.equal(h.cfg().translateConsent, false)
  assert.equal(consent().getAttribute('aria-checked'), 'false')
  assert.equal(h.get('.pt-ws-toast[data-tone="warn"]').getAttribute('data-text'), '磁盘缓存清理失败')
})

test('workspace source obeys line limits and injection style gates', () => {
  const LINE_LIMIT = 600
  const forbidden = [
    new RegExp('\\.(?:inner|outer)HTML\\b'), /setAttribute\(\s*['"]title['"]|\.title\s*=|<[^>]+\stitle\s*=/,
    /['"`][^'"`\r\n]*\[\s*id\s*(?:[~|^$*]?=|\])/, new RegExp(String.fromCodePoint(183))
  ]
  for (const name of modules) {
    const content = source(name)
    assert.ok(content.trimEnd().split('\n').length <= LINE_LIMIT, name + ' exceeds its line limit')
    for (const pattern of forbidden) assert.doesNotMatch(content, pattern, name)
    for (const [dimension, number] of content.matchAll(/(?<![\w.%])(-?\d+(?:\.\d+)?)px\b/g)) {
      assert.ok(Number(number) === 0 || Math.abs(Number(number) % 2) === 1, name + ' uses ' + dimension)
    }
  }
  assert.ok(readFileSync(new URL(import.meta.url), 'utf8').trimEnd().split('\n').length <= 400)
  assert.equal(existsSync(new URL('workspace-tabs.js', injected)), false)
})
