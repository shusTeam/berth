import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'
import { installPanelScrollbars } from '../src/panel-dom.ts'
import { DEFAULT_SETTINGS } from '../src/protocol.ts'
import { UI_COPY } from '../src/ui-copy.ts'
import { WORKSPACE_PAGE_MODULES } from '../src/cdp-utils.ts'

const rootUrl = new URL('../', import.meta.url)
const modules = [...WORKSPACE_PAGE_MODULES]
const readInj = (name: string) => readFileSync(new URL(`injected/${name}.js`, rootUrl), 'utf8')
type Ev = { type: string, key?: string, target?: MockEl, relatedTarget?: MockEl | null,
  preventDefault?: () => void, stopPropagation?: () => void }

class MockEl {
  readonly nodeName: string
  className = ''
  children: MockEl[] = []
  parentElement: MockEl | null = null
  attributes = new Map<string, string>()
  listeners = new Map<string, ((ev: Ev) => unknown)[]>()
  style = Object.assign(new Map<string, string>(), { setProperty(k: string, v: string) { this.set(k, v) } })
  value = ''
  hidden = false
  disabled = false
  autocomplete = ''
  placeholder = ''
  onFocus?: (node: MockEl) => void
  offsetLeft = 3
  offsetTop = 3
  offsetWidth = 37
  offsetHeight = 25
  private text = ''
  constructor(nodeName: string) { this.nodeName = nodeName }
  get tagName() { return this.nodeName.toUpperCase() }
  get firstElementChild() { return this.children[0] || null }
  get nextSibling() { return this.parentElement?.children[(this.parentElement.children.indexOf(this) || 0) + 1] || null }
  get isConnected(): boolean { return this.nodeName === 'document' || !!this.parentElement?.isConnected }
  get textContent() { return this.text + this.children.map((n) => n.textContent).join('') }
  set textContent(v: string) { this.replaceChildren(); this.text = v }
  append(...nodes: MockEl[]) { for (const n of nodes) this.insertBefore(n, null) }
  insertBefore(n: MockEl, before: MockEl | null) {
    n.remove(); n.parentElement = this
    this.children.splice(before ? this.children.indexOf(before) : this.children.length, 0, n)
  }
  remove() {
    const s = this.parentElement?.children
    if (s) s.splice(s.indexOf(this), 1)
    this.parentElement = null
  }
  replaceChildren(...nodes: MockEl[]) {
    for (const n of [...this.children]) n.remove()
    this.text = ''
    this.append(...nodes)
  }
  contains(other?: MockEl | null): boolean { return this === other || this.children.some((n) => n.contains(other)) }
  setAttribute(k: string, v: string) { this.attributes.set(k, String(v)) }
  getAttribute(k: string) { return this.attributes.get(k) ?? null }
  removeAttribute(k: string) { this.attributes.delete(k) }
  getBoundingClientRect() { return { left: 0, top: 0, right: 99, bottom: 29, width: 99, height: 29 } }
  focus() { this.onFocus?.(this); return this.emit('focus') }
  addEventListener(type: string, cb: (ev: Ev) => unknown) { this.listeners.set(type, [...(this.listeners.get(type) || []), cb]) }
  removeEventListener(type: string, cb: (ev: Ev) => unknown) {
    this.listeners.set(type, (this.listeners.get(type) || []).filter((f) => f !== cb))
  }
  matches(sel: string): boolean {
    return sel.split(',').some((raw) => {
      const p = raw.trim()
      const tag = /^[a-z][a-z-]*/i.exec(p)?.[0]
      if (tag && this.nodeName !== tag.toLowerCase()) return false
      for (const [, cls] of p.matchAll(/\.([\w-]+)/g)) if (!this.className.split(/\s+/).includes(cls)) return false
      for (const [, k, v] of p.matchAll(/\[([\w-]+)(?:="([^"]*)")?\]/g)) {
        if (!this.attributes.has(k) || (v !== undefined && this.getAttribute(k) !== v)) return false
      }
      return true
    })
  }
  querySelectorAll(sel: string): MockEl[] {
    return this.children.flatMap((n) => [...(n.matches(sel) ? [n] : []), ...n.querySelectorAll(sel)])
  }
  querySelector(sel: string) { return this.querySelectorAll(sel)[0] || null }
  dispatchEvent(ev: Ev) { return this.emit(ev.type, ev) }
  emit(type: string, extra: Partial<Ev> = {}) {
    const ev: Ev = { type, target: this, preventDefault() {}, stopPropagation() {}, ...extra }
    return Promise.all((this.listeners.get(type) || []).map((fn) => fn(ev)))
  }
  click() { return this.disabled ? Promise.resolve([]) : this.emit('click') }
}

function createHarness() {
  const document = Object.assign(new MockEl('document'), { body: new MockEl('body'), documentElement: new MockEl('html'), activeElement: null as MockEl | null })
  const shadow = Object.assign(new MockEl('shadow'), { activeElement: null as MockEl | null })
  const make = (tag: string) => {
    const n = new MockEl(tag)
    n.onFocus = () => { document.activeElement = shadow.activeElement = n }
    return n
  }
  document.append(document.documentElement); document.documentElement.append(document.body); document.body.append(shadow)
  const ctx = vm.createContext({
    document: Object.assign(document, { createElement: make, createElementNS: (_ns: string, tag: string) => make(tag) }),
    window: Object.assign(new MockEl('window'), { innerWidth: 1399, innerHeight: 899, setTimeout, clearTimeout }),
    Event, setTimeout, clearTimeout, __orcaPtCopy: UI_COPY,
    requestAnimationFrame: (cb: () => void) => { queueMicrotask(cb); return 1 },
    cancelAnimationFrame() {}
  })
  for (const name of ['chat-styles', ...modules]) vm.runInContext(readInj(name), ctx, { filename: `${name}.js` })
  let settings: Record<string, unknown> = { ...DEFAULT_SETTINGS }
  let cfg = { ...settings }
  let rolesState: Record<string, unknown> = {
    schemaVersion: 2, revision: 1, filePath: 'C:/cfg/agent-roles.json',
    aliases: {}, costGuard: { premiumAgents: ['claude'], premiumFreeModes: ['plan-review'] },
    roles: {
      'plan-review': { id: 'plan-review', mode: 'plan-review', label: '方案审查', short: '方', agent: 'claude', model: 'claude-opus-4-6', effort: 'medium', builtin: true },
      'diff-review': { id: 'diff-review', mode: 'diff-review', label: '改动审查', short: '改', agent: 'codex', model: 'gpt-5.4-codex', effort: 'high', builtin: true }
    }
  }
  const updates: Array<{ op: string; payload: Record<string, unknown> }> = []
  const agents = [
    { agent: 'claude', label: 'Claude Code', defaultModel: 'claude-opus-4-6', defaultEffort: 'medium',
      models: [{ slug: 'claude-opus-4-6', displayName: 'Claude Opus 4.6', group: 'Claude', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' }] },
    { agent: 'codex', label: 'Codex', defaultModel: 'gpt-5.4-codex', defaultEffort: 'high',
      models: [
        { slug: 'gpt-5.4-codex', displayName: 'GPT-5.4 Codex', group: 'Codex', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high' },
        { slug: 'gpt-5.4-mini', displayName: 'GPT 5.4 Mini', group: 'Codex', efforts: ['low', 'medium'], defaultEffort: 'medium' },
        { slug: 'gpt-5.3-codex', displayName: 'GPT 5.3 Codex', group: 'Codex', efforts: ['low', 'medium', 'high'] }
      ] },
    { agent: 'copilot', label: 'Copilot', defaultModel: '', defaultEffort: '', models: [] }
  ]
  const snap = () => ({
    workspace: { displayName: '测试工作区' }, cdp: { connected: true }, settings: { ...settings },
    roles: structuredClone(rolesState),
    modelCatalog: { agents, models: agents[1].models }, telemetry: { quotas: [], recentRequests: [] }, reviews: [], seq: 1
  })
  const host = {
    ensureShadow: () => shadow,
    getConfig: () => cfg,
    applyConfigLocal: (patch: Record<string, unknown>) => { cfg = { ...cfg, ...patch } },
    async callHost(op: string, payload: Record<string, unknown>) {
      if (op === 'getFullState') return snap()
      if (op === 'updateSettings') {
        updates.push({ op, payload })
        settings = { ...settings, ...payload }
        return { ok: true, settings: { ...settings } }
      }
      if (op === 'roles.update') {
        updates.push({ op, payload })
        rolesState = { ...rolesState, revision: Number(rolesState.revision) + 1, roles: payload.roles ?? rolesState.roles, aliases: payload.aliases ?? rolesState.aliases }
        return { ok: true, roles: structuredClone(rolesState) }
      }
      return { ok: true }
    }
  }
  return { api: ctx.__orcaPtWorkspace, styles: ctx.__orcaPtStyles, ctx, document, shadow, host, updates, snap }
}

test('custom select chevron, roles grid layout, modelPicker combo arrow, and roles.update save payload', async () => {
  const h = createHarness()
  await h.api.openPage('settings', h.host)
  const rolesTab = h.shadow.querySelector('.pt-ws-settings-nav')!.querySelectorAll('button').find((b) => b.textContent === '角色与模型')!
  await rolesTab.click()

  assert.equal(h.shadow.querySelectorAll('select').length, 0, 'native select elements must not be used')
  const grids = h.shadow.querySelectorAll('.pt-ws-role-grid')
  assert.ok(grids.length >= 2)

  const diffEffTrigger = h.shadow.querySelector('.pt-ws-select-trigger[aria-label="diff-review 思考等级"]')!
  const diffEffWrap = diffEffTrigger.parentElement!
  const diffEffList = diffEffWrap.querySelector('.pt-ws-select-list')!
  const diffEffChevPath = diffEffTrigger.querySelector('.pt-ws-select-chevron')!.querySelector('path')!
  assert.equal(diffEffChevPath.getAttribute('d'), 'M 6 9 L 12 15 L 18 9')
  const opts = diffEffList.querySelectorAll('[role="option"]')
  assert.ok(opts.some((o) => o.getAttribute('data-value') === 'xhigh'))

  await diffEffTrigger.click()
  assert.equal(diffEffList.hidden, false)
  assert.equal(diffEffWrap.getAttribute('data-open'), '1')
  assert.equal(diffEffChevPath.getAttribute('d'), 'M 6 15 L 12 9 L 18 15')
  const xhighOpt = opts.find((o) => o.getAttribute('data-value') === 'xhigh')!
  await xhighOpt.click()
  assert.equal(diffEffTrigger.value, 'xhigh')
  assert.equal(diffEffWrap.value, 'xhigh')
  assert.equal(diffEffList.hidden, true)
  assert.equal(diffEffChevPath.getAttribute('d'), 'M 6 9 L 12 15 L 18 9')

  await diffEffTrigger.click()
  assert.equal(diffEffList.hidden, false)
  const planAgentTrigger = h.shadow.querySelector('.pt-ws-select-trigger[aria-label="plan-review 代理"]')!
  const planAgentWrap = planAgentTrigger.parentElement!
  await planAgentTrigger.click()
  assert.equal(diffEffWrap.getAttribute('data-open'), null)
  assert.equal(diffEffList.hidden, true)
  assert.equal(diffEffChevPath.getAttribute('d'), 'M 6 9 L 12 15 L 18 9', 'mutual close restores chevron morph')
  assert.equal(planAgentWrap.getAttribute('data-open'), '1')
  await diffEffTrigger.click()
  assert.equal(diffEffList.hidden, false, 'reclicking previously closed trigger opens immediately')

  await planAgentTrigger.click()
  const copilotOpt = planAgentWrap.querySelector('[role="option"][data-value="copilot"]')!
  await copilotOpt.click()
  await new Promise(setImmediate)
  const planEffTrigger = h.shadow.querySelector('.pt-ws-select-trigger[aria-label="plan-review 思考等级"]')!
  assert.equal(planEffTrigger.disabled, true)
  assert.equal(planEffTrigger.parentElement?.getAttribute('data-disabled'), '1')

  const modelInput = h.shadow.querySelector('input[aria-label="diff-review 模型"]')!
  const comboWrap = modelInput.parentElement!.parentElement!
  const comboToggle = comboWrap.querySelector('.pt-ws-combo-toggle')!
  const catList = comboWrap.querySelector('.pt-ws-cat-list')!
  const comboChevPath = comboToggle.querySelector('path')!
  assert.equal(comboChevPath.getAttribute('d'), 'M 6 9 L 12 15 L 18 9')
  assert.equal(modelInput.value, 'gpt-5.4-codex')
  await modelInput.focus()
  assert.equal(catList.hidden, false)
  assert.equal(comboChevPath.getAttribute('d'), 'M 6 15 L 12 9 L 18 15')
  assert.equal(catList.querySelectorAll('[role="option"]').length, 4, 'opening shows inherit + all 3 codex models')
  await comboToggle.click()
  assert.equal(catList.hidden, true)
  assert.equal(comboChevPath.getAttribute('d'), 'M 6 9 L 12 15 L 18 9')
  await comboToggle.click()
  assert.equal(catList.hidden, false)
  assert.equal(comboChevPath.getAttribute('d'), 'M 6 15 L 12 9 L 18 15')

  const saveBtn = h.shadow.querySelectorAll('button').find((b) => b.textContent === '保存角色配置')!
  await saveBtn.click()
  await new Promise(setImmediate)
  const saved = h.updates.findLast((u) => u.op === 'roles.update')
  assert.equal(saved?.payload?.revision, 1)
  const savedRoles = saved?.payload?.roles as Record<string, Record<string, unknown>>
  assert.equal(savedRoles['diff-review'].effort, 'xhigh')
  assert.equal('builtin' in savedRoles['diff-review'], false)
  assert.equal('builtin' in savedRoles['plan-review'], false)
  modelInput.value = 'mini'
  await modelInput.emit('input')
  const filteredSlugs = catList.querySelectorAll('[role="option"]').map((o) => o.querySelector('small')?.textContent || '')
  assert.ok(filteredSlugs.includes('gpt-5.4-mini') && !filteredSlugs.includes('gpt-5.3-codex'))
  await modelInput.emit('keydown', { key: 'ArrowDown' })
  assert.equal(h.shadow.activeElement, catList.firstElementChild)
  await (h.shadow.activeElement as MockEl).emit('keydown', { key: 'ArrowUp' })
  assert.equal(h.shadow.activeElement, modelInput)
  assert.equal(catList.hidden, false)
  assert.equal(catList.querySelectorAll('[role="option"]').some((o) => o.querySelector('small')?.textContent === 'gpt-5.3-codex'), false)
  await modelInput.emit('keydown', { key: 'ArrowDown' })
  await (h.shadow.activeElement as MockEl).emit('keydown', { key: 'Escape' })
  assert.equal(h.shadow.activeElement, modelInput)
  assert.equal(catList.hidden, true)
  assert.equal(modelInput.getAttribute('aria-expanded'), 'false')
  assert.equal(comboToggle.getAttribute('aria-expanded'), 'false')
  assert.equal(comboWrap.getAttribute('data-open'), null)
  assert.equal(comboChevPath.getAttribute('d'), 'M 6 9 L 12 15 L 18 9')
  assert.equal(modelInput.value, 'gpt-5.4-codex')
})

test('on-demand scrollbars hide at rest, reveal on hover/scroll with 720ms timer, and clean up', () => {
  const stylesCtx = vm.createContext({})
  vm.runInContext(readInj('chat-styles'), stylesCtx)
  const pageCss = String(stylesCtx.__orcaPtStyles.PAGE_CSS)
  const shadowCss = String(stylesCtx.__orcaPtStyles.SHADOW_CSS)
  const panelCss = readFileSync(new URL('src/panel.css', rootUrl), 'utf8')

  for (const [label, css] of [['PAGE_CSS', pageCss], ['SHADOW_CSS', shadowCss], ['src/panel.css', panelCss]] as const) {
    assert.doesNotMatch(css, /@property\b/, `${label} must not use @property`)
    assert.doesNotMatch(css, /--pt-sb-alpha\b/, `${label} must not depend on --pt-sb-alpha`)
    assert.match(css, /::-webkit-scrollbar-thumb\s*\{[^}]*transparent/, label)
    assert.match(css, /:hover::-webkit-scrollbar-thumb\s*\{[^}]*28%/, label)
    assert.match(css, /\[data-pt-scrolling="1"\][^}]*::-webkit-scrollbar-thumb\s*\{[^}]*46%/, label)
    assert.match(css, /::-webkit-scrollbar-thumb:hover\s*\{[^}]*62%/, label)
    assert.match(css, /width:\s*5px;\s*height:\s*5px/, label)
    assert.match(css, /::-webkit-scrollbar-button[^}]*display:\s*none/, label)
  }
  for (const cls of ['.pt-body', '.pt-detail-box', '.pt-model-picker-list']) {
    assert.ok(panelCss.includes(cls), `panel.css must style ${cls}`)
  }

  const root = new MockEl('shadow')
  const scroller = new MockEl('div')
  root.append(scroller)
  const tipCtx = vm.createContext({
    document: Object.assign(new MockEl('document'), { body: new MockEl('body'), documentElement: new MockEl('html') }),
    window: { innerWidth: 999, innerHeight: 799, setTimeout, clearTimeout }, setTimeout, clearTimeout
  })
  vm.runInContext(readInj('tooltip'), tipCtx)
  const stopTip = tipCtx.__orcaPtTooltip.install(root, () => root, () => false)
  root.emit('scroll', { target: scroller })
  assert.equal(scroller.getAttribute('data-pt-scrolling'), '1')
  stopTip()
  assert.equal(scroller.getAttribute('data-pt-scrolling'), null)

  const g = globalThis as { Element?: unknown, window?: unknown }
  const prevEl = g.Element, prevWin = g.window
  try {
    g.Element = MockEl
    g.window = { setTimeout, clearTimeout }
    const panelHost = new MockEl('div')
    const panelBody = new MockEl('div')
    panelHost.append(panelBody)
    const stopScroll = (installPanelScrollbars as (el: unknown) => () => void)(panelHost)
    panelHost.emit('scroll', { target: panelBody })
    assert.equal(panelBody.getAttribute('data-pt-scrolling'), '1')
    stopScroll()
    assert.equal(panelBody.getAttribute('data-pt-scrolling'), null)
  } finally {
    if (prevEl === undefined) delete g.Element; else g.Element = prevEl
    if (prevWin === undefined) delete g.window; else g.window = prevWin
  }
})
