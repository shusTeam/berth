import test from 'node:test'
import { reviewTargets } from '../src/review-targets.ts'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { buildAgentsFoldContent } from '../src/panel-agents-section.ts'
import { DEFAULT_SETTINGS } from '../src/protocol.ts'
import { UI_COPY } from '../src/ui-copy.ts'

const ROOT = path.resolve(new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))

class DomNode {
  tagName: string
  nodeType = 1
  className: string
  textContent: string
  value = ''
  hidden = false
  disabled = false
  placeholder = ''
  isConnected = true
  parentNode: DomNode | null = null
  parentElement: DomNode | null = null
  children: DomNode[] = []
  style: Record<string, string> = {}
  dataset: Record<string, string> = {}
  tabIndex = -1
  attrs = new Map<string, string>()
  listeners = new Map<string, Array<(ev: Record<string, unknown>) => void>>()
  classSet = new Set<string>()
  classList = {
    add: (...xs: string[]) => xs.forEach((x) => this.classSet.add(x)),
    remove: (...xs: string[]) => xs.forEach((x) => this.classSet.delete(x)),
    contains: (x: string) => this.classSet.has(x)
  }

  constructor(tag = 'div', className = '', text?: string) {
    this.tagName = tag.toUpperCase()
    this.className = className
    this.textContent = text ?? ''
    for (const c of className.split(/\s+/).filter(Boolean)) this.classSet.add(c)
  }

  attachShadow() { return new DomNode('shadow') }
  get firstChild() { return this.children[0] || null }
  get firstElementChild() { return this.children[0] || null }
  get lastElementChild() { return this.children[this.children.length - 1] || null }
  get nextSibling() {
    if (!this.parentNode) return null
    const idx = this.parentNode.children.indexOf(this)
    return idx >= 0 ? this.parentNode.children[idx + 1] || null : null
  }
  get nextElementSibling() { return this.nextSibling }
  setAttribute(k: string, v: string) { this.attrs.set(k, String(v)); if (k === 'class') this.className = String(v) }
  getAttribute(k: string) { return this.attrs.get(k) ?? null }
  hasAttribute(k: string) { return this.attrs.has(k) }
  removeAttribute(k: string) { this.attrs.delete(k) }
  appendChild(child: DomNode) {
    if (child.parentNode) {
      const i = child.parentNode.children.indexOf(child)
      if (i >= 0) child.parentNode.children.splice(i, 1)
    }
    child.parentNode = this; child.parentElement = this
    this.children.push(child)
    return child
  }
  append(...items: unknown[]) { for (const item of items) if (item instanceof DomNode) this.appendChild(item) }
  insertBefore(child: DomNode, refNode: DomNode | null) {
    if (child.parentNode) {
      const i = child.parentNode.children.indexOf(child)
      if (i >= 0) child.parentNode.children.splice(i, 1)
    }
    child.parentNode = this; child.parentElement = this
    if (!refNode) { this.children.push(child); return child }
    const rIdx = this.children.indexOf(refNode)
    if (rIdx >= 0) this.children.splice(rIdx, 0, child)
    else this.children.push(child)
    return child
  }
  replaceChildren(...items: unknown[]) {
    for (const old of this.children) { old.parentNode = null; old.parentElement = null }
    this.children.length = 0
    this.append(...items)
  }
  remove() {
    if (this.parentNode) {
      const i = this.parentNode.children.indexOf(this)
      if (i >= 0) this.parentNode.children.splice(i, 1)
    }
    this.parentNode = null; this.parentElement = null; this.isConnected = false
  }
  addEventListener(type: string, fn: (ev: Record<string, unknown>) => void) {
    if (!this.listeners.has(type)) this.listeners.set(type, [])
    this.listeners.get(type)!.push(fn)
  }
  removeEventListener(type: string, fn: (ev: Record<string, unknown>) => void) {
    const arr = this.listeners.get(type); if (!arr) return
    const i = arr.indexOf(fn); if (i >= 0) arr.splice(i, 1)
  }
  dispatchEvent(ev: Record<string, unknown>) {
    for (const fn of [...(this.listeners.get(String(ev.type)) || [])]) fn(ev)
    return true
  }
  emit(type: string, extra: Record<string, unknown> = {}) { this.dispatchEvent({ type, detail: 0, stopPropagation() {}, preventDefault() {}, ...extra }) }
  click() { this.emit('click', { detail: 1 }) }
  querySelector(sel: string) { return this.querySelectorAll(sel)[0] || null }
  querySelectorAll(sel: string): DomNode[] {
    const parts = sel.split(',').map((s) => s.trim()).filter(Boolean)
    const hits: DomNode[] = []
    const matchOne = (el: DomNode, s: string): boolean => {
      const notMatch = s.match(/:not\(\[([^=\]]+)(?:="([^"]*)")?\]\)$/)
      if (notMatch) {
        const prefix = s.slice(0, notMatch.index).trim()
        const attrVal = el.getAttribute(notMatch[1])
        const excluded = notMatch[2] === undefined ? attrVal !== null : attrVal === notMatch[2]
        if (excluded) return false
        return prefix ? matchOne(el, prefix) : true
      }
      if (s.startsWith('.')) return el.className.split(/\s+/).includes(s.slice(1).split('[')[0])
      if (s.startsWith('[') && s.endsWith(']')) {
        const eq = s.slice(1, -1).split('=')
        const v = el.getAttribute(eq[0])
        return eq.length === 1 ? v !== null : v === eq[1].replace(/^"|"$/g, '')
      }
      return el.tagName.toLowerCase() === s.toLowerCase()
    }
    const visit = (cur: DomNode) => { for (const c of cur.children) { if (parts.some((p) => matchOne(c, p))) hits.push(c); visit(c) } }
    visit(this)
    return hits
  }
  contains(other: unknown): boolean { return other === this || this.children.some((c) => c.contains(other)) }
  closest() { return null }
  focus() {}
  getBoundingClientRect() { return { left: 120, right: 320, top: 640, bottom: 670, width: 200, height: 30 } }
}

const makeDomNode = (tag = 'div', className = '', text?: string) => new DomNode(tag, className, text)

test('PT01 & PT07: model picker flyout persists input through surface updates, IME, and mouseleave; detached trigger restores native button', () => {
  const timers = new Map<number, () => void>()
  let nextTid = 1
  const docRoot = makeDomNode('div')
  const shadow = makeDomNode('div')
  const activeState: { el: unknown } = { el: null }
  Object.defineProperty(shadow, 'activeElement', { get: () => activeState.el })

  const wrap = makeDomNode('div')
  wrap.setAttribute('data-composer-control', 'model')
  const nativeBtn = makeDomNode('button')
  wrap.appendChild(nativeBtn)
  docRoot.appendChild(wrap)

  let subscriber: (() => void) | null = null
  const choices = Array.from({ length: 12 }, (_, i) => ({ value: `provider/model-${i}`, label: `Model ${i}` }))
  const surface = {
    getSnapshot: () => [{ id: 'model', category: 'model', kind: { type: 'choice', currentValue: 'provider/model-0', choices }, settable: true }],
    subscribe: (fn: () => void) => { subscriber = fn; return () => { subscriber = null } },
    setOption: async () => ({ ok: true })
  }
  const fiber = { return: { memoizedProps: { surface, sessionId: 's1' } } }
  Object.defineProperty(nativeBtn, '__reactFiber$test', { value: fiber, enumerable: true, configurable: true })

  const sandbox = vm.createContext({
    HTMLElement: DomNode, HTMLButtonElement: DomNode, Element: DomNode, Node: DomNode,
    Event: class { type: string; constructor(type: string) { this.type = type } },
    ResizeObserver: class { observe() {} disconnect() {} },
    window: {
      innerWidth: 1280, innerHeight: 800,
      setTimeout: (fn: () => void) => { const id = nextTid++; timers.set(id, fn); return id },
      clearTimeout: (id: number) => { timers.delete(id) },
      addEventListener() {}, removeEventListener() {}
    },
    document: {
      activeElement: null, body: docRoot,
      createElement: (t: string) => { const n = makeDomNode(t); n.attachShadow = () => shadow; return n },
      createElementNS: (_ns: string, t: string) => makeDomNode(t),
      querySelectorAll: (sel: string) => sel === '[data-composer-control="model"]' ? [wrap] : [],
      addEventListener() {}, removeEventListener() {}
    }
  })

  vm.runInContext(readFileSync(path.join(ROOT, 'injected', 'composer-model-helpers.js'), 'utf8'), sandbox)
  vm.runInContext(readFileSync(path.join(ROOT, 'injected', 'composer-surface-bridge.js'), 'utf8'), sandbox)
  vm.runInContext(readFileSync(path.join(ROOT, 'injected', 'composer-model-picker-list.js'), 'utf8'), sandbox)
  vm.runInContext(readFileSync(path.join(ROOT, 'injected', 'composer-model-picker.js'), 'utf8'), sandbox)

  const domCtx = { ensureShadow: () => shadow, callHost: async () => ({ ok: true }), createLocalMorphController: () => null }
  const cfg = { enabled: true, claudeModelPicker: true, pinnedComposerModels: '' }
  sandbox.__orcaPtModelPicker.scan(cfg, domCtx)

  const trigger = wrap.querySelector('.orca-pt-model-trigger')!
  assert.equal(nativeBtn.getAttribute('data-orca-pt-native-model-hidden'), '1')
  trigger.emit('click')

  const subtrigger = shadow.querySelector('.pt-model-subtrigger')!
  subtrigger.emit('mouseenter')
  const flyout = shadow.querySelector('.pt-model-flyout')!
  const searchInput = flyout.querySelector('.pt-model-input')!
  assert.ok(searchInput)

  subtrigger.emit('click', { detail: 1 })
  assert.equal(flyout.isConnected, true)

  searchInput.emit('compositionstart')
  searchInput.value = 'model-9'
  searchInput.emit('input')
  searchInput.emit('compositionend')
  activeState.el = searchInput
  flyout.emit('mouseleave')
  for (const [, fn] of [...timers]) fn()
  subscriber?.()
  assert.equal(flyout.isConnected, true)
  assert.equal(flyout.querySelector('.pt-model-input'), searchInput)
  assert.equal(flyout.querySelectorAll('.pt-model-grp-item').length, 1)

  Reflect.deleteProperty(nativeBtn, '__reactFiber$test')
  trigger.remove()
  sandbox.__orcaPtModelPicker.scan(cfg, domCtx)
  assert.equal(nativeBtn.hasAttribute('data-orca-pt-native-model-hidden'), false)
})

test('PT02 & Option A: clickable left title compacts undefined keys and expands live stream on closed tab', () => {
  const prevDoc = globalThis.document
  Object.assign(globalThis, {
    document: {
      createElement: (t: string) => { const n = makeDomNode(t); n.attachShadow = () => shadow; return n },
      createElementNS: (_ns: string, t: string) => makeDomNode(t)
    }
  })
  try {
    const requests: Array<Record<string, unknown>> = []
    let inspectedFallback: Record<string, unknown> | null = null
    const fold = buildAgentsFoldContent(
      {
        workspace: { workspaceId: 'ws-1', displayName: 'Repo', path: ROOT, branch: 'main', dirtyCount: 0, workspaceKind: 'worktree' },
        agents: [{
          id: 'w1', workspaceId: 'ws-1', title: 'Codex Diff Review', roleLabel: '审查', agent: 'codex',
          state: 'done', startedAt: 1, updatedAt: 2, latestStepText: 'done',
          sessionId: 'sess-missing', dispatchId: 'disp-1', terminalHandle: 'term-h1', kind: 'worker'
        }],
        reviews: [],
        settings: { ...DEFAULT_SETTINGS },
        cdp: { connected: true, mountedCount: 1, pageCount: 1, shortcutPatched: true, activePortFileExists: true },
        updatedAt: 10
      },
      {
        getUiState: () => ({ agentScope: 'all', expandedAgentId: '', expandedDetail: null, detailLoading: false }),
        onToggleScope() {},
        onFocusAgent(opts, fallback) {
          assert.equal(Object.values(opts).includes(undefined), false)
          requests.push(opts)
          if (fallback) inspectedFallback = fallback
        },
        onInspectAgent() {}
      },
      (foldOpts) => {
        const box = makeDomNode('div', 'pt-fold')
        box.append(...foldOpts.children)
        return box as never
      }
    )
    const findTitleBtn = (node: object): DomNode | null => {
      if (node instanceof DomNode) return node.querySelector('.pt-agent-title-btn')
      return null
    }
    const titleBtn = fold.children.map((c) => findTitleBtn(c)).find(Boolean)
    assert.ok(titleBtn)
    titleBtn!.click()
    assert.equal(requests.length, 1)
    assert.equal(requests[0].workspaceId, 'ws-1')
    assert.equal(requests[0].terminalHandle, 'term-h1')
    assert.equal(inspectedFallback?.dispatchId, 'disp-1')
  } finally {
    Object.assign(globalThis, { document: prevDoc })
  }
})

test('PT08-PT11: status bar quota reuse, overlapping translation gen guard, IME Escape, and clean dispose', async () => {
  const usageRow = makeDomNode('div')
  const trigger = makeDomNode('button')
  trigger.setAttribute('data-usage-trigger', '1')
  usageRow.setAttribute('data-usage-row', '1')
  usageRow.appendChild(trigger)
  const domSandbox = vm.createContext({
    HTMLElement: DomNode,
    document: { querySelector: (s: string) => s === '[data-usage-area] [data-usage-row]' ? usageRow : null, querySelectorAll: () => [] }
  })
  vm.runInContext(readFileSync(path.join(ROOT, 'injected', 'chat-dom.js'), 'utf8'), domSandbox)
  const domCtx = { isDisposed: () => false, makeEl: (t: string, cls = '', txt?: string) => makeDomNode(t, cls, txt), callHost: async () => ({ ok: true }) }
  domSandbox.__orcaPtDom.updateComposerAndStatusBar({ quotas: [{ id: 'custom:1', name: 'RouteA Model', active: true, source: 'custom-api', balanceText: '$12.0' }] }, { enabled: true, statusBarQuotas: true }, domCtx)
  const firstBtn = usageRow.querySelector('.orca-pt-sb-item')!
  assert.ok(firstBtn)
  domSandbox.__orcaPtDom.updateComposerAndStatusBar({ quotas: [{ id: 'custom:1', name: 'RouteA Model', active: true, source: 'custom-api', balanceText: '$9.5' }] }, { enabled: true, statusBarQuotas: true }, domCtx)
  assert.equal(usageRow.querySelector('.orca-pt-sb-item'), firstBtn)
  assert.equal(firstBtn.querySelector('.orca-pt-sb-value')?.textContent, '$9.5')
  // 状态栏额度项显示完整名称（CSS 负责超长省略），提示里不出现英文枚举
  assert.equal(firstBtn.querySelector('.orca-pt-sb-name')?.textContent, 'RouteA Model')
  domSandbox.__orcaPtDom.updateComposerAndStatusBar({ quotas: [{ id: 'custom:1', name: 'RouteA Model', active: true, source: 'custom-api', balanceText: '$9.5', routeRole: 'fallback' }] }, { enabled: true, statusBarQuotas: true }, domCtx)
  assert.equal(firstBtn.getAttribute('data-pt-tip'), 'RouteA Model（备用）：$9.5，点击查看额度')

  let tid = 10
  const hostCalls: Array<{ id: string; op: string }> = []
  const shadow = makeDomNode('div')
  const docListeners = new Map<string, (ev: Record<string, unknown>) => void>()
  let pickerClosed = false
  const bodyEl = makeDomNode('body')
  bodyEl.attachShadow = () => shadow
  const winCtx: Record<string, unknown> = {
    innerWidth: 1280, innerHeight: 800,
    setTimeout: () => tid++, clearTimeout: () => {},
    addEventListener() {}, removeEventListener() {}
  }
  winCtx.top = winCtx
  let selText = ''
  const enhSandbox = vm.createContext({
    Element: DomNode, HTMLElement: DomNode,
    navigator: { clipboard: { writeText: () => Promise.resolve() } },
    location: { protocol: 'file:', href: 'file:///orca/renderer/index.html' },
    requestAnimationFrame: () => 0, cancelAnimationFrame: () => {},
    window: winCtx, setTimeout: () => tid++, clearTimeout: () => {},
    MutationObserver: class { observe() {} disconnect() {} },
    __orcaPtModelPicker: { isOpen: () => true, closePicker: () => { pickerClosed = true } },
    __orcaPowertoolsHost: (raw: string) => { const m = JSON.parse(raw); hostCalls.push({ id: m.id, op: m.op }) },
    document: {
      body: bodyEl, head: null,
      documentElement: { classList: { contains: () => false }, setAttribute() {}, removeAttribute() {} },
      getElementById: () => null,
      hasFocus: () => true,
      getSelection: () => ({
        isCollapsed: !selText, rangeCount: selText ? 1 : 0, anchorNode: { closest: () => null }, toString: () => selText,
        getRangeAt: () => ({ getBoundingClientRect: () => ({ left: 10, right: 90, top: 20, bottom: 40, width: 80, height: 20 }) })
      }),
      createElement: (t: string) => { const n = makeDomNode(t); n.attachShadow = () => shadow; return n },
      createTextNode: (t: string) => ({ nodeType: 3, textContent: t }),
      createElementNS: (_ns: string, t: string) => makeDomNode(t),
      querySelector: () => null, querySelectorAll: () => [],
      addEventListener: (t: string, fn: (ev: Record<string, unknown>) => void) => docListeners.set(t, fn),
      removeEventListener: (t: string) => docListeners.delete(t)
    }
  })
  vm.runInContext(readFileSync(path.join(ROOT, 'injected', 'translation-card.js'), 'utf8'), enhSandbox)
  vm.runInContext(readFileSync(path.join(ROOT, 'injected', 'chat-enhancer.js'), 'utf8'), enhSandbox)
  enhSandbox.__orcaPowertoolsBoot({ allowedUrls: ['file:///orca/renderer/index.html'] }, { quotas: [] })

  const onKey = docListeners.get('keydown')!
  onKey({ key: 'Escape', isComposing: true })
  assert.equal(pickerClosed, false)
  onKey({ key: 'Escape', isComposing: false })
  assert.equal(pickerClosed, true)

  selText = 'first request'
  enhSandbox.__orcaPowertoolsTranslateSelection()
  const firstTranslate = hostCalls.find((c) => c.op === 'translate')!
  hostCalls.length = 0
  selText = 'second request'
  enhSandbox.__orcaPowertoolsTranslateSelection()
  const secondTranslate = hostCalls.find((c) => c.op === 'translate')!
  enhSandbox.__orcaPowertoolsReceive(secondTranslate.id, { ok: true, translatedText: 'NEW_TEXT', engineUsed: 'google' })
  enhSandbox.__orcaPowertoolsReceive(firstTranslate.id, { ok: true, translatedText: 'STALE_TEXT', engineUsed: 'edge' })
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(shadow.querySelector('.pt-translated-body')?.textContent, 'NEW_TEXT')

  enhSandbox.__orcaPowertoolsDispose()
  assert.equal(bodyEl.querySelectorAll('[data-orca-pt-owned="1"]').length, 0)
})

test('R1-04 & R1-03/R1-05 UI: narrow-window docked flyout + layered Escape focus + explicit manual rereview + accurate preset display', async () => {
  const helpersBox = vm.createContext({
    HTMLElement: DomNode, HTMLButtonElement: DomNode, Node: DomNode, Element: DomNode,
    document: { querySelectorAll: () => [] }
  })
  vm.runInContext(readFileSync(path.join(ROOT, 'injected', 'composer-model-helpers.js'), 'utf8'), helpersBox)
  const dockedLayout = helpersBox.__orcaPtModelHelpers.computeFlyoutLayout({
    popLeft: 171, popRight: 482, popWidth: 311, vw: 699, vh: 800, flyW: 301, bottomPx: 55
  })
  assert.equal(dockedLayout.mode, 'docked')
  assert.equal(dockedLayout.left, 171)
  assert.equal(dockedLayout.width, 311)

  const docRoot = makeDomNode('div')
  const shadow = makeDomNode('div')
  const focusedNodes: DomNode[] = []
  let activeDomEl: DomNode | null = null
  const wrap = makeDomNode('div')
  wrap.setAttribute('data-composer-control', 'model')
  const nativeBtn = makeDomNode('button')
  wrap.appendChild(nativeBtn)
  docRoot.appendChild(wrap)

  const choices = Array.from({ length: 10 }, (_, i) => ({ value: `provider/model-${i}`, label: `Model ${i}` }))
  const surface = {
    getSnapshot: () => [{ id: 'model', category: 'model', kind: { type: 'choice', currentValue: 'provider/model-0', choices }, settable: true }],
    subscribe: () => () => {},
    setOption: async () => ({ ok: true })
  }
  const makeTrackedNode = (t: string, cls = '', txt?: string) => {
    const n = makeDomNode(t, cls, txt)
    n.focus = () => { activeDomEl = n; focusedNodes.push(n) }
    n.getBoundingClientRect = () => n.className.includes('pt-model-pop')
      ? { left: 171, right: 482, top: 420, bottom: 745, width: 311, height: 325 }
      : { left: 171, right: 291, top: 750, bottom: 780, width: 120, height: 30 }
    return n
  }
  const docListeners = new Map<string, (ev: Record<string, unknown>) => void>()
  const pBox = vm.createContext({
    __orcaPtModelHelpers: {
      ...helpersBox.__orcaPtModelHelpers,
      extractDirectFiber: () => ({ nativeBtn, agent: 'codex', isBridged: false, token: 't-n', surface, focusComposer() {} }),
      extractComposerSurface: () => ({ nativeBtn, agent: 'codex', isBridged: false, token: 't-n', surface, focusComposer() {} })
    },
    HTMLElement: DomNode, HTMLButtonElement: DomNode,
    window: { innerWidth: 699, innerHeight: 800, setTimeout: () => 1, clearTimeout: () => {}, addEventListener() {}, removeEventListener() {} },
    document: {
      activeElement: null,
      createElement: (t: string) => makeTrackedNode(t),
      createElementNS: (_ns: string, t: string) => makeTrackedNode(t),
      querySelectorAll: (s: string) => docRoot.querySelectorAll(s),
      addEventListener: (t: string, fn: (ev: Record<string, unknown>) => void) => docListeners.set(t, fn),
      removeEventListener: (t: string) => docListeners.delete(t)
    }
  })
  vm.runInContext(readFileSync(path.join(ROOT, 'injected', 'composer-model-picker-list.js'), 'utf8'), pBox)
  vm.runInContext(readFileSync(path.join(ROOT, 'injected', 'composer-model-picker.js'), 'utf8'), pBox)
  pBox.__orcaPtModelPicker.scan({ enabled: true, claudeModelPicker: true }, { ensureShadow: () => shadow, callHost: async () => ({ ok: true }) })
  const trig = wrap.querySelector('.orca-pt-model-trigger')!
  trig.click()
  const pop = shadow.querySelector('.pt-model-pop')!
  const subBtn = shadow.querySelector('.pt-model-subtrigger')!
  subBtn.emit('mouseenter')
  assert.equal(shadow.querySelector('.pt-model-flyout'), null)
  assert.equal(pop.getAttribute('data-subview-hidden'), null)
  subBtn.click()
  const fly = shadow.querySelector('.pt-model-flyout')!
  assert.equal(fly.getAttribute('data-docked'), '1')
  assert.equal(pop.getAttribute('data-subview-hidden'), '1')
  pBox.__orcaPtModelPicker.closePicker({ restoreFocus: true })
  assert.equal(shadow.querySelector('.pt-model-flyout'), null)
  assert.equal(pop.getAttribute('data-subview-hidden'), null)
  assert.equal(activeDomEl, subBtn)
  pBox.__orcaPtModelPicker.closePicker({ restoreFocus: true })
  assert.equal(activeDomEl, trig)

  // R1-03 & R1-05: workspace-reviews-tab preserves empty model & keeps manual rereview enabled after PASS
  const wsBox = vm.createContext({ globalThis: {} as Record<string, unknown>, Intl, __orcaPtCopy: UI_COPY, __orcaPtReviewTargets: reviewTargets })
  wsBox.globalThis = wsBox
  for (const name of ['workspace-ui-kit', 'workspace-reviews-tab']) vm.runInContext(readFileSync(path.join(ROOT, 'injected', name + '.js'), 'utf8'), wsBox)
  const kit = wsBox.__orcaPtWsKit
  const rpcs: Array<{ method: string; args: Record<string, unknown> }> = []
  const wsRoot = makeDomNode('div')
  const makeUiEl = (t: string, cls = '', txt?: string) => makeDomNode(t, cls, txt)
  const ui = {
    el: makeUiEl,
    button: (txt: string, onClick: () => void) => { const b = makeUiEl('button', '', txt); b.addEventListener('click', onClick); return b },
    segmented: (_l: string, opts: Array<[string, string]>, _val: string, onPick: (v: string) => void) => {
      const d = makeUiEl('div')
      for (const [k, label] of opts) {
        const b = makeUiEl('button', 'seg-opt', label)
        b.setAttribute('data-seg-val', k)
        b.addEventListener('click', () => onPick(k))
        d.appendChild(b)
      }
      return d
    },
    modelPicker: (lbl: string, _ms: unknown, _v: string, onPick: (v: string) => void, inheritLbl: string) => {
      const inp = makeUiEl('input', '', lbl)
      inp.setAttribute('data-inherit', inheritLbl)
      inp.addEventListener('change', (ev) => onPick(String(ev.value ?? inp.value)))
      return inp
    },
    field: (t: string, _l: string, v = '') => { const f = makeUiEl(t); f.value = v; return f },
    select: (lbl: string, opts: Array<[string, string]>, val: string, onPick: (v: string) => void) => {
      const s = makeUiEl('select', '', lbl)
      s.value = val
      s.setAttribute('data-first-opt', opts[0]?.[1] || '')
      s.addEventListener('change', (ev) => onPick(String(ev.value ?? s.value)))
      return s
    },
    tip: (node: unknown) => node,
    icon: () => makeUiEl('svg'),
    copy: kit.copy,
    runBusy: kit.runBusy,
    emptyState: (opts: Record<string, unknown>) => kit.emptyState(ui, opts)
  }
  const completedPassRun = {
    id: 'r-pass-1', createdAt: 1000, updatedAt: 1000, workspaceId: 'ws1', workspacePath: 'C:/ws', branch: 'main',
    scope: 'plan', scopeLabel: '方案', focusNote: '', round: 2, maxRounds: 2,
    status: 'completed', verdict: 'PASS', summary: 'all clear', agent: 'copilot', model: '', effort: '',
    findings: [], source: 'manual', dispatchId: 'ctx_done_1'
  }
  const mkRoles = (planRole: Record<string, unknown>) => ({
    schemaVersion: 2, revision: 1, filePath: 'C:/cfg/agent-roles.json', aliases: {},
    costGuard: { premiumAgents: ['claude'], premiumFreeModes: ['plan-review'] },
    roles: {
      'plan-review': { id: 'plan-review', mode: 'plan-review', label: '方案审查', short: '方', ...planRole },
      'diff-review': { id: 'diff-review', mode: 'diff-review', label: '改动审查', short: '改', agent: 'codex', model: 'gpt-5.3-codex', effort: 'high' }
    }
  })
  const renderWs = () => {
    wsRoot.replaceChildren()
    wsBox.__orcaPtWsReviews.renderReviewsTab(wsRoot, {
      ui,
      cfg: { ...DEFAULT_SETTINGS },
      snap: { workspace: { displayName: 'ws' }, reviews: [completedPassRun], roles: mkRoles({ agent: 'copilot', model: '', effort: '' }), modelCatalog: { agents: [{ agent: 'copilot', label: 'Copilot', models: [] }], models: [] } },
      callRpc: async (method: string, args: Record<string, unknown>) => { rpcs.push({ method, args }); return { ok: true, run: completedPassRun } },
      notify: () => {},
      rerender: renderWs,
      getOpenGen: () => 1
    })
  }
  renderWs()
  wsRoot.querySelectorAll('.seg-opt').find((b) => b.getAttribute('data-seg-val') === 'plan')!.click()
  const hintNode = wsRoot.querySelectorAll('div').find((n) => n.textContent.includes('当前有效参数'))
  assert.ok(hintNode && hintNode.textContent.includes('Copilot / 默认 / 默认'), hintNode?.textContent)
  const retryBtn = wsRoot.querySelectorAll('button').find((b) => b.textContent === '超出轮次上限，仍要复审')
  assert.ok(retryBtn && !retryBtn.disabled)
  retryBtn.click()
  await new Promise((r) => setTimeout(r, 10))
  const rrRpc = rpcs.find((c) => c.method === 'review.rereview')
  assert.equal(rrRpc?.args?.explicit, true)
  assert.equal(wsRoot.querySelectorAll('select').find((s) => s.textContent === '思考等级')?.disabled, true)
  const agentSel = wsRoot.querySelectorAll('select').find((s) => s.textContent === '审查代理')!
  agentSel.emit('change', { value: 'codex' })
  const switchedHint = wsRoot.querySelectorAll('div').find((n) => n.textContent.includes('当前有效参数'))
  assert.ok(switchedHint && switchedHint.textContent.includes('Codex / 默认 / 默认'), switchedHint?.textContent)
  assert.equal(wsRoot.querySelectorAll('input').find((i) => i.getAttribute('data-inherit'))?.getAttribute('data-inherit'), '默认（由 Codex 决定）')

  // R1-05: switching from model-a (explicit high) to model-b (low/medium) updates displayed effective effort immediately
  const modAgents = [{ agent: 'codex', label: 'Codex', models: [{ slug: 'model-a', displayName: 'A', group: 'g', efforts: ['low', 'medium', 'high'] }, { slug: 'model-b', displayName: 'B', group: 'g', efforts: ['low', 'medium'] }] }]
  const renderMod = () => {
    wsRoot.replaceChildren()
    wsBox.__orcaPtWsReviews.renderReviewsTab(wsRoot, {
      ui, cfg: { ...DEFAULT_SETTINGS },
      snap: { workspace: { displayName: 'ws' }, reviews: [], roles: mkRoles({ agent: 'codex', model: 'model-a', effort: 'medium' }), modelCatalog: { agents: modAgents, models: [] } },
      callRpc: async () => ({ ok: true }), notify: () => {}, rerender: renderMod, getOpenGen: () => 2
    })
  }
  renderMod()
  wsRoot.querySelectorAll('select').find((s) => s.textContent === '思考等级')!.emit('change', { value: 'high' })
  wsRoot.querySelectorAll('input').find((i) => i.textContent === '审查模型')!.emit('change', { value: 'model-b' })
  const fbHint = wsRoot.querySelectorAll('div').find((n) => n.textContent.includes('当前有效参数'))
  assert.ok(fbHint && fbHint.textContent.includes('Codex / B / 中'), fbHint?.textContent)
})
