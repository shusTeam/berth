import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import vm from 'node:vm'
import { DEFAULT_SETTINGS } from '../src/protocol.ts'
import { createQuotaTelemetryService, parseMagpieQuotaCache } from '../src/quota-telemetry.ts'
import { UI_COPY } from '../src/ui-copy.ts'
import { mergeSettings, parseSettingsPatch, pickExtendedPrefs, statusBarView } from '../src/worker-prefs.ts'
import { buildWorkspacePrelude, WORKSPACE_PAGE_MODULES } from '../src/cdp-utils.ts'

const injected = new URL('../injected/', import.meta.url)
const modules = ['chat-styles', ...WORKSPACE_PAGE_MODULES]
type Ev = { type: string, key?: string, target?: Node, preventDefault?: () => void, stopPropagation?: () => void }

class Node {
  readonly nodeName: string
  className = ''
  children: Node[] = []
  parentElement: Node | null = null
  attributes = new Map<string, string>()
  listeners = new Map<string, ((ev: Ev) => unknown)[]>()
  style = Object.assign(new Map<string, string>(), { setProperty(k: string, v: string) { this.set(k, v) } })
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
  onFocus?: (node: Node) => void
  private text = ''
  constructor(nodeName: string) { this.nodeName = nodeName }
  get tagName() { return this.nodeName.toUpperCase() }
  get firstElementChild() { return this.children[0] || null }
  get nextSibling() { return this.parentElement?.children[(this.parentElement.children.indexOf(this) || 0) + 1] || null }
  get isConnected(): boolean { return this.nodeName === 'document' || !!this.parentElement?.isConnected }
  get textContent(): string { return this.text + this.children.map((n) => n.textContent).join('') }
  set textContent(v: string) { this.replaceChildren(); this.text = v }
  append(...nodes: Node[]) { for (const n of nodes) this.insertBefore(n, null) }
  insertBefore(n: Node, before: Node | null) {
    n.remove(); n.parentElement = this
    this.children.splice(before ? this.children.indexOf(before) : this.children.length, 0, n)
  }
  remove() {
    const s = this.parentElement?.children
    if (s) s.splice(s.indexOf(this), 1)
    this.parentElement = null
  }
  replaceChildren(...nodes: Node[]) { for (const n of [...this.children]) n.remove(); this.text = ''; this.append(...nodes) }
  contains(other?: Node | null): boolean { return this === other || this.children.some((n) => n.contains(other)) }
  setAttribute(k: string, v: string) { this.attributes.set(k, String(v)) }
  getAttribute(k: string) { return this.attributes.get(k) ?? null }
  hasAttribute(k: string) { return this.attributes.has(k) }
  removeAttribute(k: string) { this.attributes.delete(k) }
  getBoundingClientRect() { return { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 } }
  focus() { this.onFocus?.(this); return this.emit('focus') }
  blur() {}
  addEventListener(type: string, cb: (ev: Ev) => unknown) { this.listeners.set(type, [...(this.listeners.get(type) || []), cb]) }
  removeEventListener(type: string, cb: (ev: Ev) => unknown) { this.listeners.set(type, (this.listeners.get(type) || []).filter((f) => f !== cb)) }
  closest(sel: string): Node | null { return this.matches(sel) ? this : this.parentElement?.closest(sel) || null }
  matches(sel: string): boolean {
    return sel.split(',').some((raw) => {
      const p = raw.trim().replace(/^:scope\s*>\s*/, '')
      const tag = /^[a-z][a-z-]*/i.exec(p)?.[0]
      if (tag && this.nodeName !== tag.toLowerCase()) return false
      for (const [, cls] of p.matchAll(/\.([\w-]+)/g)) if (!this.className.split(/\s+/).includes(cls)) return false
      for (const [, k, v] of p.matchAll(/\[([\w-]+)(?:="([^"]*)")?\]/g)) if (!this.attributes.has(k) || (v !== undefined && this.getAttribute(k) !== v)) return false
      return true
    })
  }
  querySelectorAll(sel: string): Node[] { return this.children.flatMap((n) => [...(n.matches(sel) ? [n] : []), ...n.querySelectorAll(sel)]) }
  querySelector(sel: string) { return this.querySelectorAll(sel)[0] || null }
  dispatchEvent(ev: Ev) { return this.emit(ev.type, ev) }
  emit(type: string, extra: Partial<Ev> = {}) {
    const ev: Ev = { type, target: this, preventDefault() {}, stopPropagation() {}, ...extra }
    return Promise.all((this.listeners.get(type) || []).map((fn) => fn(ev)))
  }
  click() { return this.disabled ? Promise.resolve([]) : this.emit('click') }
}

const settle = () => new Promise(setImmediate)

function harness(overrides: Record<string, unknown> = {}) {
  const document = Object.assign(new Node('document'), { body: new Node('body'), documentElement: new Node('html'), activeElement: null as Node | null, hidden: false })
  const shadow = Object.assign(new Node('shadow'), { activeElement: null as Node | null })
  const make = (tag: string) => { const n = new Node(tag); n.onFocus = () => { document.activeElement = shadow.activeElement = n }; return n }
  document.append(document.documentElement); document.documentElement.append(document.body); document.body.append(shadow)
  const ctx = vm.createContext({
    document: Object.assign(document, { createElement: make, createElementNS: (_ns: string, tag: string) => make(tag) }),
    window: Object.assign(new Node('window'), { innerWidth: 1399, innerHeight: 899, setTimeout: () => 1 }),
    Event, Blob, URL: { createObjectURL: () => 'blob:x', revokeObjectURL() {} }, Intl, setTimeout: () => 1, clearTimeout() {},
    __orcaPtCopy: UI_COPY, requestAnimationFrame: (cb: () => void) => { queueMicrotask(cb); return 1 }, cancelAnimationFrame() {}
  })
  vm.runInContext(buildWorkspacePrelude(), ctx)
  for (const name of modules) vm.runInContext(readFileSync(new URL(name + '.js', injected), 'utf8'), ctx, { filename: name + '.js' })
  let settings: Record<string, unknown> = { ...DEFAULT_SETTINGS }
  let cfg = { ...settings }
  const calls: [string, Record<string, unknown>][] = []
  const replies: Record<string, (p: Record<string, unknown>) => unknown> = {}
  const t = Date.now()
  const base = {
    workspace: { displayName: '测试工作区' }, cdp: { connected: true, pageCount: 5, mountedCount: 3, port: 9223, shortcutPatched: false },
    proxy: { hasCredentials: true, lastError: '代理连接被拒绝' }, agents: [{ kind: 'chat', sessionId: 'main', title: '主对话', canSendMain: true, workspaceId: 'ws' }],
    activeSession: { sessionId: 'main' },
    roles: { schemaVersion: 2, revision: 3, filePath: 'C:/cfg/agent-roles.json', aliases: {}, costGuard: { premiumAgents: ['claude'], premiumFreeModes: ['plan-review'] },
      roles: { 'plan-review': { id: 'plan-review', mode: 'plan-review', label: '方案审查', short: '方', agent: 'claude', model: 'claude-opus-4-6', effort: 'medium' },
        'diff-review': { id: 'diff-review', mode: 'diff-review', label: '改动审查', short: '改', agent: 'codex', model: 'gpt-5.4-codex', effort: 'high' } } },
    modelCatalog: { agents: [{ agent: 'codex', label: 'Codex', defaultModel: 'gpt-5.4-codex', defaultEffort: 'high',
      models: [{ slug: 'gpt-5.4-codex', displayName: 'GPT-5.4 Codex', efforts: ['low', 'medium', 'high'] }] }], models: [] },
    reviews: [{ id: 'run', scope: 'diff', scopeLabel: 'Diff', createdAt: t, verdict: 'NEEDS_CHANGES', status: 'completed', summary: '摘要',
      round: 1, maxRounds: 3, reviewSessionId: 'rs', originSessionId: 'main', workspaceId: 'ws', agent: 'codex', model: 'gpt-5.4-codex', effort: 'high',
      reviewScope: { startFiles: ['a.ts'], callers: ['b.ts', 'c.ts'] },
      findings: [{ id: 'f-1', severity: 'P1', title: '错误路径未覆盖' }] }],
    telemetry: { quotas: [] as unknown[], recentRequests: [] },
    ...overrides
  }
  let seq = 0
  const snapshot = () => ({ ...base, settings: { ...settings }, seq: ++seq })
  const host = {
    ensureShadow: () => shadow, getConfig: () => cfg, applyConfigLocal: (patch: Record<string, unknown>) => { cfg = { ...cfg, ...patch } },
    async callHost(op: string, payload: Record<string, unknown>) {
      calls.push([op, JSON.parse(JSON.stringify(payload))])
      if (replies[op]) return replies[op](payload)
      if (op === 'getFullState' || op === 'telemetry.refresh') return snapshot()
      if (op === 'updateSettings') { settings = { ...settings, ...payload }; return { ok: true, settings: { ...settings } } }
      if (op === 'settings.import') { settings = { ...settings, ...JSON.parse(String(payload.json)).settings }; return { ok: true, appliedCount: 2 } }
      return { ok: true }
    }
  }
  const all = (sel = 'button') => shadow.querySelectorAll(sel)
  const button = (label: string) => {
    const node = all().filter((b) => b.textContent === label || b.getAttribute('aria-label') === label).at(-1)
    assert.ok(node, label)
    return node
  }
  const get = (sel: string) => { const node = shadow.querySelector(sel); assert.ok(node, sel); return node }
  const text = () => shadow.textContent
  const toast = () => all('.pt-ws-toast').at(-1)?.getAttribute('data-text')
  return { api: ctx.__orcaPtWorkspace, ctx, host, shadow, calls, replies, button, get, text, toast, cfg: () => cfg, all, snapshot,
    setSettings: (next: Record<string, unknown>) => { settings = { ...settings, ...next }; cfg = { ...cfg, ...next } } }
}

const win = (kind: string, remainingPercent: number, extra = {}) => ({ label: kind, windowKind: kind, remainingPercent, tone: 'ok', ...extra })

test('额度页：闲置区收自定义未启用账号，空态引导去供应商页，配速与术语提示只出现一次', async () => {
  const quotas = [
    { id: 'magpie:sub2api', name: 'Sub2API', source: 'magpie', routeRole: 'Codex 路由', active: true, kind: 'balance', balanceText: '$60', windows: [] },
    { id: 'magpie:devin', name: 'Devin', source: 'magpie', routeRole: 'Claude 路由', active: true, kind: 'windows',
      windows: [win('weekly', 81.25, { resetsAt: Date.now() + 6e6, pace: { expectedRemainingPercent: 73, dayIndex: 2, totalCycleDays: 7, dailyBudgetPercent: 15.4, status: 'surplus' } })] },
    { id: 'orca:claude', name: 'Claude 官号', source: 'orca-official', routeRole: '闲置官号', active: false, kind: 'windows',
      windows: [win('weekly', 50, { pace: { expectedRemainingPercent: 60, dayIndex: 3, totalCycleDays: 7, dailyBudgetPercent: 9, status: 'fast' } })] },
    { id: 'custom:x', name: '未启用中转', source: 'custom-api', routeRole: '未启用', active: false, kind: 'metered', windows: [], usageSummaryText: '未启用，不查询额度' }
  ]
  const h = harness({ telemetry: { quotas, recentRequests: [] } })
  await h.api.openPage('quotas', h.host)
  assert.match(h.text(), /2 个使用中/)
  const summary = h.get('.pt-ws-summary')
  assert.match(summary.textContent, /闲置账号（2）/)
  assert.match(h.text(), /未启用中转/)
  const idleList = summary.nextSibling!
  assert.equal(idleList.hidden, true)
  const before = h.get('[role="tabpanel"]')
  await summary.click()
  assert.equal(idleList.hidden, false)
  assert.equal(h.get('[role="tabpanel"]'), before, '展开闲置区不整页重绘')
  assert.match(h.text(), /剩余 81\.3%/)
  assert.match(h.text(), /有结余/)
  assert.match(h.text(), /用得偏快/)
  assert.match(h.text(), /之后每天可用 15\.4%/)
  const tips = h.all('[data-pt-tip]').map((n) => n.getAttribute('data-pt-tip') || '')
  assert.equal(tips.filter((tip) => tip.startsWith('周限额：')).length, 1)
  assert.equal(tips.filter((tip) => tip.startsWith('配速竖线')).length, 1)
  assert.equal(h.get('.pt-ws-pace-tick').style.get('--pt-pace'), '73%')
  await h.button('刷新额度').click()
  assert.equal(h.calls.at(-1)?.[0], 'telemetry.refresh')

  const empty = harness()
  await empty.api.openPage('quotas', empty.host)
  assert.match(empty.text(), /还没有额度数据/)
  await empty.button('去供应商页配置').click()
  assert.equal(empty.get('[role="tabpanel"]').getAttribute('aria-label'), '供应商')
})

test('审查页：默认值统一写法、中文档位与原始 ID 提示、禁用原因与独立忙碌', async () => {
  const h = harness()
  await h.api.openPage('collab', h.host)
  const options = (label: string) => h.get(`.pt-ws-select-trigger[aria-label="${label}"]`).parentElement!.querySelectorAll('[role="option"]').map((o) => o.textContent)
  assert.equal(options('审查代理')[0], '默认（Codex）')
  assert.deepEqual(options('思考等级'), ['默认（高）', '低', '中', '高'])
  assert.doesNotMatch(h.text(), /跟随|同线程|显式追加/)
  assert.ok(h.all('[role="option"]').every((o) => o.textContent !== '代理默认'))
  const hint = h.all('div').find((n) => n.textContent.startsWith('当前有效参数：'))!
  assert.equal(hint.textContent, '当前有效参数：Codex / GPT-5.4 Codex / 高')
  assert.equal(hint.getAttribute('data-pt-tip'), '原始参数：codex / gpt-5.4-codex / high')
  assert.deepEqual(h.get('[aria-label="审查范围"]').children.map((b) => b.textContent), ['方案审查', '改动审查', '性能专项', '安全专项', '架构专项'])
  assert.match(h.text(), /改动审查 \/ 第 1 轮/)
  assert.match(h.text(), /起点 1调用方 2/)
  assert.ok(h.all('[data-pt-tip]').some((n) => n.getAttribute('data-pt-tip')?.startsWith('调用方：')))
  const send = h.button('发回主对话')
  assert.equal(send.disabled, true)
  assert.match(h.text(), /先勾选要发回的问题/)
  const check = h.get('[aria-label="选择审查项：错误路径未覆盖"]')
  check.checked = true
  await check.emit('change')
  assert.equal(send.disabled, false)
  assert.doesNotMatch(h.text(), /先勾选要发回的问题/)
  const retry = h.button('复审（第 2 轮）')
  // 发回期间复审按钮不被共享锁拖住
  const gate = Promise.withResolvers<unknown>()
  h.replies['review.sendToMain'] = () => gate.promise
  const sending = send.click()
  assert.equal(send.getAttribute('aria-busy'), 'true')
  assert.equal(retry.disabled, false)
  gate.resolve({ ok: true })
  await sending
  await h.all('.pt-ws-seg-btn').find((b) => b.textContent === '安全专项')!.click()
  assert.match(h.text(), /沿用改动审查的模型配置/)
  const note = h.get('input[aria-label="关注重点"]')
  note.value = '看并发'
  await note.emit('input')
  h.replies['review.start'] = () => ({ ok: true, run: { id: 'run2', scope: 'audit-security', createdAt: Date.now() + 1, status: 'running', round: 1, maxRounds: 2, findings: [] } })
  await h.button('发起审查').click()
  await settle()
  assert.equal(h.calls.find(([op]) => op === 'review.start')?.[1].focusNote, '看并发')
  assert.equal(h.get('input[aria-label="关注重点"]').value, '', '发起成功后清空关注重点')
})

test('审查页：轮次上限与进行中给出人话原因', async () => {
  const running = { id: 'r', scope: 'plan', createdAt: 1, status: 'running', round: 2, maxRounds: 2, findings: [] }
  const h = harness({ reviews: [running] })
  await h.api.openPage('collab', h.host)
  assert.equal(h.button('超出轮次上限，仍要复审').disabled, true)
  assert.match(h.text(), /审查进行中/)
  assert.match(h.text(), /方案审查 \/ 第 2 轮/)
})

test('工作台投递：发起会话关闭后重新选择唯一目标，零目标和多个未选目标均禁用', async () => {
  const h = harness()
  await h.api.openPage('collab', h.host)
  const check = h.get('[aria-label="选择审查项：错误路径未覆盖"]')
  check.checked = true
  await check.emit('change')
  const row = (sessionId: string, workspaceId = 'ws', extra = {}) => ({ kind: 'chat', sessionId, title: sessionId, canSendMain: true, workspaceId, ...extra })
  const update = (agents: unknown[], runPatch = {}) => {
    const snapshot = h.snapshot()
    h.api.updateSnapshot({ ...snapshot, agents, reviews: snapshot.reviews.map((run) => ({ ...run, ...runPatch })) })
  }
  const rejected = [row('x', 'another'), row('rs'), row('w', 'ws', { isWorker: true }), row('t', 'ws', { kind: 'terminal' }), row(' ')]
  update([row('only'), ...rejected])
  assert.equal(h.button('发回主对话').disabled, false)
  await h.button('发回主对话').click()
  assert.equal(h.calls.findLast(([op]) => op === 'review.sendToMain')?.[1].sessionId, 'only')
  update(rejected)
  assert.equal(h.button('发回主对话').disabled, true)
  assert.match(h.text(), /当前工作区没有可接收的主对话/)
  update([row('candidate-one'), row('candidate-two'), ...rejected])
  assert.equal(h.button('发回主对话').disabled, true)
  assert.match(h.text(), /请先选择目标主对话/)
  await h.button('目标主对话').click()
  await h.button('candidate-two').click()
  assert.equal(h.button('发回主对话').disabled, false)
  update([row('candidate-two')], { readonlyCheckStatus: 'violated' })
  assert.equal(h.button('发回主对话').disabled, true)
  assert.match(h.text(), /只读违规，本轮结果已作废/)
})

test('设置页：五个分类、父子开关禁用与缩进、就地保存不重绘', async () => {
  const h = harness()
  await h.api.openPage('settings', h.host)
  const nav = h.get('.pt-ws-settings-nav')
  assert.deepEqual(nav.querySelectorAll('[role="tab"]').map((b) => b.textContent), ['外观与输入', '仪表与状态', '翻译与网络', '角色与模型', '系统与诊断'])
  assert.match(h.text(), /模型与思考等级选择器替换输入框原生的模型选择器，样式参照 Claude/)
  const subrows = h.all('.pt-ws-settings-subgroup').flatMap((g) => g.querySelectorAll('.pt-ws-settings-subrow'))
  assert.equal(subrows.length, 2)
  assert.ok(subrows.every((row) => row.getAttribute('data-pt-parent') === 'claudeModelPicker' && row.getAttribute('data-disabled') === '1'))
  assert.ok(subrows.every((row) => row.querySelectorAll('button').every((b) => b.disabled)))
  assert.match(subrows[0].textContent, /需先开启「模型与思考等级选择器」/)
  const search = h.get('[aria-label="搜索设置"]')
  const panel = h.get('[role="tabpanel"]')
  await h.get('[data-setting-key="claudeModelPicker"]').click()
  assert.ok(subrows.every((row) => row.getAttribute('data-disabled') === null && row.querySelectorAll('button').every((b) => !b.disabled)))
  await h.all('.pt-ws-seg-btn').find((b) => b.textContent === '刻度')!.click()
  await settle()
  assert.equal(h.cfg().effortRheostatStyle, 'minimal')
  assert.equal(h.get('[aria-label="搜索设置"]'), search, '分段切换不重建搜索框')
  assert.equal(h.get('[role="tabpanel"]'), panel)

  await h.all('[role="tab"]').find((b) => b.textContent === '仪表与状态')!.click()
  assert.ok(h.get('[data-setting-key="statusBarQuotas"]'))
  assert.equal(h.get('[data-setting-key="hideIdleOfficialQuotas"]').getAttribute('aria-checked'), 'true')
  assert.equal(h.get('[data-setting-key="progressOrb"]').parentElement?.className, 'pt-ws-settings-row')
  await h.all('[role="tab"]').find((b) => b.textContent === '翻译与网络')!.click()
  assert.match(h.text(), /允许发送待翻译文本到 Google \/ 微软翻译/)
  const auto = h.get('[data-setting-key="autoTranslateReasoning"]')
  assert.equal(auto.disabled, true, '未授权翻译时自动翻译推理不可用')
  await h.get('[data-setting-key="translateConsent"]').click()
  assert.equal(auto.disabled, false)
})

test('设置页：推荐 / 精简方案先列变更再应用，可撤销', async () => {
  const h = harness()
  await h.api.openPage('settings', h.host, { category: 'appearance' })
  await h.button('推荐方案').click()
  assert.match(h.text(), /推荐方案将改变 \d+ 项/)
  assert.match(h.text(), /模型与思考等级选择器关 → 开/)
  assert.equal(h.calls.filter(([op]) => op === 'updateSettings').length, 0, '仅展开清单不写入')
  await h.button('应用').click()
  await settle()
  assert.equal(h.cfg().claudeModelPicker, true)
  assert.match(h.toast() || '', /已应用推荐方案/)
  await h.button('撤销').click()
  await settle()
  assert.equal(h.cfg().claudeModelPicker, false)
  assert.equal(h.cfg().autoExpandReasoning, false)
  assert.match(h.toast() || '', /已撤销/)
  await h.button('精简方案').click()
  await h.button('取消').click()
  assert.doesNotMatch(h.text(), /精简方案将改变/)
})

test('设置页：代理仅自定义模式显示地址，认证折叠，错误就地显示，保存不改模式，关闭保留草稿', async () => {
  const h = harness()
  const openTranslate = async () => {
    await h.api.openPage('settings', h.host)
    await h.get('.pt-ws-settings-nav').querySelectorAll('[role="tab"]').find((b) => b.textContent === '翻译与网络')!.click()
  }
  await openTranslate()
  const addr = h.get('input[aria-label="代理地址"]')
  const customBox = addr.closest('.pt-ws-form-field')!.parentElement!
  assert.equal(customBox.hidden, true)
  assert.equal(h.get('.pt-ws-field-error').textContent, '代理连接被拒绝')
  await h.button('自定义').click()
  assert.equal(customBox.hidden, false)
  const secret = h.get('input[aria-label="含账号密码的完整代理地址"]')
  assert.equal(secret.parentElement?.hidden, true)
  addr.value = 'http://127.0.0.1:7890'
  await addr.emit('input')
  h.api.closePage()
  await openTranslate()
  assert.equal(h.get('input[aria-label="代理地址"]').value, 'http://127.0.0.1:7890', '关闭工作台不清空代理草稿')
  await h.button('保存代理').click()
  await settle()
  assert.deepEqual(h.calls.findLast(([op]) => op === 'updateSettings')?.[1], { customProxyUrl: 'http://127.0.0.1:7890' })
  await h.button('清除密钥').click()
  assert.equal(h.calls.some(([, p]) => p.clearProxyAuth), false)
  await h.button('确认清除密钥').click()
  await settle()
  assert.ok(h.calls.some(([, p]) => p.clearProxyAuth === true))
})

test('设置页：角色与模型和系统诊断拆分，诊断去术语，快捷方式确认与恢复，刷新模型目录', async () => {
  const h = harness()
  await h.api.openPage('settings', h.host)
  await h.get('.pt-ws-settings-nav').querySelectorAll('[role="tab"]').find((b) => b.textContent === '角色与模型')!.click()
  assert.match(h.text(), /编排角色与启动别名/)
  h.replies['models.catalog'] = () => ({ source: 'magpie', models: [{ slug: 'a' }, { slug: 'b' }], agents: [], updatedAt: 1 })
  await h.button('刷新模型目录').click()
  await settle()
  assert.deepEqual(h.calls.find(([op]) => op === 'models.catalog')?.[1], { force: true })
  assert.equal(h.toast(), '已刷新模型目录，共 2 个模型')
  await h.all('[role="tab"]').find((b) => b.textContent === '系统与诊断')!.click()
  assert.match(h.text(), /已连接 Orca 页面 3 个/)
  assert.doesNotMatch(h.text(), /CDP|rev |挂载/)
  const ready = h.all('.pt-ws-badge').find((b) => b.textContent === '已就绪')!
  assert.equal(ready.getAttribute('data-pt-tip'), '单真源版本 3')
  await h.button('修补快捷方式').click()
  assert.equal(h.calls.some(([op]) => op === 'cdp.patchShortcut'), false)
  await h.button('确认修改快捷方式（需重启 Orca）').click()
  await settle()
  assert.deepEqual(h.calls.find(([op]) => op === 'cdp.patchShortcut')?.[1], { apply: true })
  await h.button('恢复快捷方式').click()
  await h.button('确认恢复原始快捷方式').click()
  await settle()
  assert.ok(h.calls.some(([op]) => op === 'cdp.restoreShortcut'))
})

test('设置页：导入先列差异再确认，一致时不写入', async () => {
  const h = harness()
  await h.api.openPage('settings', h.host, { category: 'system' })
  const input = h.get('input[aria-label="导入配置 JSON"]')
  const json = JSON.stringify({ settings: { claudeModelPicker: true, hideIdleOfficialQuotas: false, unknownKey: 1 } })
  input.files = [new File([json], 'a.json')]
  await input.emit('change')
  assert.match(h.text(), /导入将改变 2 项/)
  assert.match(h.text(), /隐藏闲置官号开 → 关/)
  assert.equal(h.calls.some(([op]) => op === 'settings.import'), false)
  await h.button('应用导入').click()
  await settle()
  assert.equal(h.calls.find(([op]) => op === 'settings.import')?.[1].json, json)
  assert.equal(h.toast(), '已导入 2 项设置')
  h.get('input[aria-label="导入配置 JSON"]').files = [new File([JSON.stringify({ settings: { enabled: true } })], 'b.json')]
  await h.get('input[aria-label="导入配置 JSON"]').emit('change')
  assert.equal(h.toast(), '导入文件与当前设置一致，无需导入')
  h.get('input[aria-label="导入配置 JSON"]').files = [new File(['{bad'], 'c.json')]
  await h.get('input[aria-label="导入配置 JSON"]').emit('change')
  assert.equal(h.toast(), '配置文件不是有效的 JSON')
})

test('设置键：新键默认值、校验、导出白名单与状态栏文案', () => {
  assert.equal(DEFAULT_SETTINGS.hideIdleOfficialQuotas, true)
  assert.equal(DEFAULT_SETTINGS.autoTranslateReasoning, true)
  assert.deepEqual(parseSettingsPatch({ hideIdleOfficialQuotas: false, autoTranslateReasoning: 'yes' }), { hideIdleOfficialQuotas: false })
  const merged = mergeSettings({ autoTranslateReasoning: false })
  assert.equal(merged.autoTranslateReasoning, false)
  assert.equal(merged.hideIdleOfficialQuotas, true)
  const exported = pickExtendedPrefs(merged)
  assert.equal(exported.hideIdleOfficialQuotas, true)
  assert.equal(exported.autoTranslateReasoning, false)
  const cdp = { connected: true, mountedCount: 3 }
  const resolvedOnly = [{ status: 'completed', findings: [{ severity: 'P0', resolved: true }] }]
  assert.equal(statusBarView(DEFAULT_SETTINGS, resolvedOnly, cdp).text, 'Powertools 已接入')
  const open = [{ status: 'completed', findings: [{ severity: 'P0', resolved: true }, { severity: 'P0' }] }]
  assert.deepEqual(statusBarView(DEFAULT_SETTINGS, open, cdp), { text: 'Powertools P0×1', tone: 'danger', tooltip: 'Berth Powertools：界面增强已启用，已连接 Orca 页面 3 个' })
  assert.equal(statusBarView({ ...DEFAULT_SETTINGS, enabled: false }, [], cdp).text, 'Powertools 已暂停')
})

test('额度遥测：Magpie 路由显示 Codex / Claude 渠道，官号闲置，未装 Cursor 不显示，未启用自定义账号进闲置', async () => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'orca-pt-v2-'))
  try {
    mkdirSync(path.join(home, '.config', 'magpie'), { recursive: true })
    mkdirSync(path.join(home, '.codex'), { recursive: true })
    mkdirSync(path.join(home, '.claude'), { recursive: true })
    writeFileSync(path.join(home, '.codex', 'config.toml'), ['model_provider = "magpie"', 'model = "gpt-5.3-codex"', '[model_providers.magpie]', 'base_url = "http://127.0.0.1:3425/v1"'].join('\n'))
    writeFileSync(path.join(home, '.claude', 'settings.json'), JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:3425' } }))
    writeFileSync(path.join(home, '.config', 'magpie', 'applied.json'), JSON.stringify({ claude: { fields: { model: 'claude-opus-4-6[1m]' } }, codex: { fields: { model: 'gpt-5.4-codex' } } }))
    const service = createQuotaTelemetryService({
      mockMode: true, homeDir: home,
      listCustomProviders: async () => [
        { id: 'on', name: '在用中转', protocol: 'openai', baseUrl: 'https://on.example/v1', enabled: true, models: [] },
        { id: 'off', name: '停用中转', protocol: 'openai', baseUrl: 'https://off.example/v1', enabled: false, models: [] }
      ] as never,
      getProviderSecret: async () => '',
      probeEndpointQuota: async ({ name }) => { assert.notEqual(name, '停用中转', '未启用账号不外发探测'); return { kind: 'balance', balanceText: '$1', windows: [] } },
      runOrcaAccountList: async () => ({ rateLimits: {
        codex: { status: 'ok', weekly: { usedPercent: 4, resetsAt: Date.now() + 86_400_000 } },
        claude: { status: 'ok', weekly: { usedPercent: 10, resetsAt: Date.now() + 86_400_000 } },
        cursor: { status: 'ok', weekly: { usedPercent: 30, resetsAt: Date.now() + 86_400_000 } }
      } }),
      runMagpieQuota: async () => [
        { provider: 'codex', name: 'free 账号', plan: 'free', windows: [{ name: '30 days', used: 4, remaining: 96 }] },
        { provider: 'devin', name: 'Devin', windows: [{ name: '7 days', used: 0, remaining: 100, resetsAt: '2026-12-13T08:00:00Z' }] },
        { provider: 'sub2api', name: 'Sub2API', balance: '$60048.82', last: true },
        { provider: 'kiro', name: 'Kiro A', windows: [{ name: 'Credits', used: 0, remaining: 100 }] },
        { provider: 'kiro', name: 'Kiro B', windows: [{ name: 'Credits', used: 0, remaining: 100 }] }
      ]
    })
    const { quotas } = await service.buildSummary(true)
    const byId = new Map(quotas.map((q) => [q.id, q]))
    assert.equal(byId.get('magpie:sub2api')?.routeRole, 'Codex 路由')
    assert.equal(byId.get('magpie:sub2api')?.active, true)
    assert.equal(byId.get('magpie:devin')?.routeRole, 'Claude 路由')
    assert.equal(byId.get('magpie:devin')?.active, true)
    assert.equal(byId.get('orca:codex')?.active, false, 'Codex 走 Magpie 时官号 free 不算当前路由')
    assert.equal(byId.get('orca:claude')?.active, false)
    assert.equal(byId.has('magpie:codex'), false, 'Magpie 里的 Codex 账号与官号重复时只留官号')
    assert.equal(byId.has('orca:cursor'), false, '没装 Cursor 不显示')
    assert.ok(byId.has('magpie:kiro') && byId.has('magpie:kiro:2'))
    assert.equal(byId.get('magpie:kiro')?.active, false)
    assert.deepEqual([byId.get('custom:on')?.active, byId.get('custom:on')?.routeRole], [true, '自定义 API'])
    assert.deepEqual([byId.get('custom:off')?.active, byId.get('custom:off')?.usageSummaryText], [false, '未启用，不查询额度'])
  } finally { rmSync(home, { recursive: true, force: true }) }
})

test('额度遥测：已装 Cursor 本周期未用时归入闲置，用过才算官号订阅', async () => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'orca-pt-v2-'))
  try {
    mkdirSync(path.join(home, '.cursor'), { recursive: true })
    const build = async (usedPercent: number) => {
      const service = createQuotaTelemetryService({
        mockMode: true, homeDir: home, listCustomProviders: async () => [], getProviderSecret: async () => '',
        probeEndpointQuota: async () => ({ kind: 'balance', balanceText: '', windows: [] }),
        runOrcaAccountList: async () => ({ rateLimits: { cursor: { status: 'ok', monthly: { usedPercent, resetsAt: Date.now() + 86_400_000 } } } }),
        runMagpieQuota: async () => []
      })
      return (await service.buildSummary(true)).quotas.find((q) => q.id === 'orca:cursor')
    }
    const unused = await build(0)
    assert.deepEqual([unused?.active, unused?.routeRole], [false, '闲置官号'])
    const used = await build(12)
    assert.deepEqual([used?.active, used?.routeRole], [true, '官号订阅'])
  } finally { rmSync(home, { recursive: true, force: true }) }
})

test('额度遥测：Magpie 缓存文件的表结构可解析', () => {
  const cache = { 'devin/a': { at: 'x', quota: { provider: 'devin', windows: [] } }, 'sub2api/b': { quota: { provider: 'sub2api', balance: '$1' } }, bad: 3 }
  assert.deepEqual(parseMagpieQuotaCache(cache)?.map((q) => q.provider), ['devin', 'sub2api'])
  assert.deepEqual(parseMagpieQuotaCache([{ provider: 'x' }, null])?.map((q) => q.provider), ['x'])
  assert.equal(parseMagpieQuotaCache('oops'), null)
})

test('下拉与组合框始终带箭头，列表滚动条沿用按需显隐规则', () => {
  const ctx = vm.createContext({})
  for (const name of ['chat-styles', 'workspace-styles']) vm.runInContext(readFileSync(new URL(name + '.js', injected), 'utf8'), ctx)
  const css = String(ctx.__orcaPtStyles.SHADOW_CSS)
  assert.match(css, /\.pt-ws-select-chevron svg, \.pt-ws-page \.pt-ws-combo-toggle svg \{ display: block;/)
  assert.match(css, /\*\[data-pt-scrolling="1"\]::-webkit-scrollbar-thumb/)
  assert.match(css, /\.pt-ws-select-list, \.pt-ws-cat-list, \.pt-ws-review-history \{ overscroll-behavior: contain; \}/)
})
