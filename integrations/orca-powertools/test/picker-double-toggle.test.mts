import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import vm from 'node:vm'

const ROOT = path.resolve(import.meta.dirname, '..')

class El {
  tagName: string
  className = ''
  textContent = ''
  value = ''
  placeholder = ''
  hidden = false
  disabled = false
  tabIndex = 0
  root = false
  children: El[] = []
  parentElement: El | null = null
  attrs = new Map<string, string>()
  style = { props: new Map<string, string>(), left: '', bottom: '', setProperty(k: string, v: string) { this.props.set(k, v) }, getPropertyValue(k: string) { return this.props.get(k) ?? '' } }
  events = new Map<string, Set<(ev: Record<string, unknown>) => void>>()
  classList = {
    contains: (c: string) => this.className.split(/\s+/).includes(c),
    add: (c: string) => { if (!this.classList.contains(c)) this.className = `${this.className} ${c}`.trim() }
  }
  constructor(tag: string, cls = '', text = '') { this.tagName = tag; this.className = cls; this.textContent = text }
  get firstChild() { return this.children[0] }
  get firstElementChild() { return this.children[0] }
  get isConnected() { return this.root || Boolean(this.parentElement?.isConnected) }
  setAttribute(k: string, v: string) { this.attrs.set(k, String(v)); if (k === 'class') this.className = String(v) }
  getAttribute(k: string) { return this.attrs.get(k) ?? null }
  hasAttribute(k: string) { return this.attrs.has(k) }
  removeAttribute(k: string) { this.attrs.delete(k) }
  append(...nodes: El[]) { nodes.forEach((n) => this.appendChild(n)) }
  appendChild(node: El) { this.insertBefore(node, null); return node }
  insertBefore(node: El, before: El | null) {
    node.remove()
    this.children.splice(before ? this.children.indexOf(before) : this.children.length, 0, node)
    node.parentElement = this
  }
  remove() {
    if (!this.parentElement) return
    this.parentElement.children.splice(this.parentElement.children.indexOf(this), 1)
    this.parentElement = null
  }
  replaceChildren(...nodes: El[]) { this.children.slice().forEach((n) => n.remove()); this.append(...nodes) }
  contains(node?: El | null) { return Boolean(node && (node === this || this.children.some((c) => c.contains(node)))) }
  addEventListener(type: string, fn: (ev: Record<string, unknown>) => void) {
    if (!this.events.has(type)) this.events.set(type, new Set())
    this.events.get(type)!.add(fn)
  }
  removeEventListener(type: string, fn: (ev: Record<string, unknown>) => void) { this.events.get(type)?.delete(fn) }
  emit(type: string, extra: Record<string, unknown> = {}) {
    const ev = { type, target: this, composedPath: () => [this], preventDefault() {}, stopPropagation() {}, ...extra }
    for (const fn of [...(this.events.get(type) || [])]) fn(ev)
  }
  click() { if (!this.disabled) this.emit('click') }
  focus() {}
  getBoundingClientRect() { return { left: 200, right: 320, top: 600, bottom: 625, width: 120, height: 25 } }
  closest(sel: string): El | null {
    const parts = sel.split(',').map((s) => s.trim())
    let cur: El | null = this
    while (cur) {
      if (parts.some((p) => El.matches(cur!, p))) return cur
      cur = cur.parentElement
    }
    return null
  }
  static matches(node: El, seg: string): boolean {
    if (seg === 'button:not([data-orca-pt-owned="1"])') return node.tagName.toLowerCase() === 'button' && !node.getAttribute('data-orca-pt-owned')
    const cls = seg.match(/^\.([\w-]+)/)?.[1]
    if (cls && !node.classList.contains(cls)) return false
    const tag = seg.match(/^[a-z][\w-]*/i)?.[0]
    if (tag && node.tagName.toLowerCase() !== tag.toLowerCase()) return false
    for (const attr of seg.matchAll(/\[([\w-]+)(?:="([^"]*)")?\]/g)) {
      const val = node.getAttribute(attr[1])
      if (attr[2] !== undefined ? val !== attr[2] : val === null) return false
    }
    return Boolean(tag || cls || seg.includes('['))
  }
  querySelector(sel: string): El | null { return this.querySelectorAll(sel)[0] ?? null }
  querySelectorAll(sel: string): El[] {
    const parts = sel.split(',').map((p) => p.trim())
    const walk = (n: El): El[] => n.children.flatMap((c) => {
      const hit = parts.some((p) => {
        const segs = p.split(/\s+/).filter(Boolean)
        if (!segs.length || !El.matches(c, segs[segs.length - 1])) return false
        let cur = c.parentElement
        for (let i = segs.length - 2; i >= 0; i -= 1) {
          while (cur && !El.matches(cur, segs[i])) cur = cur.parentElement
          if (!cur) return false
          cur = cur.parentElement
        }
        return true
      })
      return [...(hit ? [c] : []), ...walk(c)]
    })
    return walk(this)
  }
}

function makeBridgeHarness() {
  const root = new El('div'); root.root = true
  const shadow = new El('shadow'); shadow.root = true
  const docEvents = new Map<string, Set<(ev: Record<string, unknown>) => void>>()
  const sandbox = vm.createContext({
    setTimeout, clearTimeout, Date,
    CSS: { escape: (s: string) => s },
    Element: El, HTMLElement: El, HTMLButtonElement: El,
    Event: class { type: string; constructor(t: string) { this.type = t } },
    window: { innerWidth: 1280, innerHeight: 800, setTimeout, clearTimeout, addEventListener() {}, removeEventListener() {} },
    document: Object.assign(root, {
      documentElement: new El('html'),
      activeElement: null,
      createElement: (t: string) => new El(t),
      createElementNS: (_ns: string, t: string) => new El(t),
      addEventListener: (t: string, fn: (ev: Record<string, unknown>) => void) => {
        if (!docEvents.has(t)) docEvents.set(t, new Set())
        docEvents.get(t)!.add(fn)
      },
      removeEventListener: (t: string, fn: (ev: Record<string, unknown>) => void) => docEvents.get(t)?.delete(fn),
      dispatchEvent: (ev: { type: string; target?: unknown }) => {
        for (const fn of [...(docEvents.get(ev.type) || [])]) fn(ev)
      }
    })
  })
  for (const name of ['composer-surface-bridge', 'composer-model-helpers', 'composer-rheostat', 'composer-model-picker-list', 'composer-model-picker']) {
    vm.runInContext(readFileSync(path.join(ROOT, `injected/${name}.js`), 'utf8'), sandbox)
  }
  const domCtx = { ensureShadow: () => shadow, callHost: async () => ({ ok: true }) }
  const cfg = { enabled: true, claudeModelPicker: true, pinnedComposerModels: '' }
  return { root, shadow, docEvents, sandbox, picker: sandbox.__orcaPtModelPicker, domCtx, cfg }
}

test('subagent composer without Fiber sessionId keeps token stable across surface rebuilds and stays open', () => {
  const h = makeBridgeHarness()
  const scope = new El('div')
  scope.setAttribute('data-native-chat-composer-scope', 'agent-session:sub-uuid-1')
  const wrap = new El('div'); wrap.setAttribute('data-composer-control', 'model')
  const native = new El('button')
  wrap.appendChild(native)
  scope.appendChild(wrap)
  h.root.appendChild(scope)

  const choices = Array.from({ length: 6 }, (_, i) => ({ value: `sub2api/model-${i}`, label: `Model ${i}` }))
  let curSurface = {
    getSnapshot: () => [{ id: 'model', category: 'model', settable: true, kind: { type: 'select', currentValue: 'sub2api/model-0', choices } }],
    setOption: async () => ({ ok: true }),
    demandModelCatalog: () => {
      // Simulate Orca re-rendering React composer and swapping surface object reference without Fiber sessionId
      curSurface = {
        getSnapshot: () => [{ id: 'model', category: 'model', settable: true, kind: { type: 'select', currentValue: 'sub2api/model-0', choices } }],
        setOption: async () => ({ ok: true }),
        subscribe: () => () => {}
      }
    },
    subscribe: () => () => {}
  }

  Object.assign(wrap, {
    dispatchEvent(ev: { type: string }) {
      if (ev.type !== 'orca-pt-surface-call') return wrap.emit(ev.type)
      // Notice: memoizedProps intentionally omits sessionId / conversationId / threadId (real Orca Fiber!)
      Object.assign(native, { __reactFiber$1: { memoizedProps: { agent: 'codex', surface: curSurface } } })
      try { h.sandbox.document.dispatchEvent({ type: ev.type, target: wrap }) }
      finally { Reflect.deleteProperty(native, '__reactFiber$1') }
    }
  })

  h.picker.scan(h.cfg, h.domCtx)
  const trigger = wrap.querySelector('.orca-pt-model-trigger')!
  assert.ok(trigger)
  trigger.click()
  assert.equal(h.picker.isOpen(), true)

  // Extract token before vs after rescan with swapped curSurface
  wrap.setAttribute('data-orca-pt-req', JSON.stringify({ op: 'probe' }))
  wrap.dispatchEvent({ type: 'orca-pt-surface-call' })
  const res1 = JSON.parse(wrap.getAttribute('data-orca-pt-res') || '{}')
  wrap.removeAttribute('data-orca-pt-res')

  // Multiple scans with brand-new surface objects each time
  for (let i = 0; i < 4; i += 1) {
    curSurface = { ...curSurface }
    h.picker.scan(h.cfg, h.domCtx)
    assert.equal(h.picker.isOpen(), true, `subagent popover must not auto-close on scan #${i + 1}`)
  }

  wrap.setAttribute('data-orca-pt-req', JSON.stringify({ op: 'probe' }))
  wrap.dispatchEvent({ type: 'orca-pt-surface-call' })
  const res2 = JSON.parse(wrap.getAttribute('data-orca-pt-res') || '{}')
  assert.equal(res2.token, res1.token, 'bridge token stays constant instead of inflating')
  assert.equal(res2.sessionKey, 'codex::dom:agent-session:sub-uuid-1')
  h.picker.dispose()
})

test('main agent trigger toggles open-close-open cleanly even when surface refreshes and handles pointerdown+click race', () => {
  const h = makeBridgeHarness()
  const host = new El('div')
  host.setAttribute('data-structured-agent-session-overlay-tab-id', 'structured-agent-session-main-1')
  const wrap = new El('div'); wrap.setAttribute('data-composer-control', 'model')
  const native = new El('button')
  wrap.appendChild(native)
  host.appendChild(wrap)
  h.root.appendChild(host)

  const choices = [{ value: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro' }]
  let surfaceGen = 0
  const makeSurface = () => {
    const gen = ++surfaceGen
    return {
      gen,
      getSnapshot: () => [{ id: 'model', category: 'model', settable: true, kind: { type: 'select', currentValue: 'gemini-2.5-pro', choices } }],
      setOption: async () => ({ ok: true }),
      subscribe: () => () => {}
    }
  }

  Object.assign(wrap, {
    dispatchEvent(ev: { type: string }) {
      if (ev.type !== 'orca-pt-surface-call') return wrap.emit(ev.type)
      Object.assign(native, { __reactFiber$1: { memoizedProps: { agent: 'antigravity', surface: makeSurface() } } })
      try { h.sandbox.document.dispatchEvent({ type: ev.type, target: wrap }) }
      finally { Reflect.deleteProperty(native, '__reactFiber$1') }
    }
  })

  h.picker.scan(h.cfg, h.domCtx)
  const trigger = wrap.querySelector('.orca-pt-model-trigger')!
  assert.equal(h.picker.isOpen(), false)

  // Click 1 -> open
  trigger.click()
  assert.equal(h.picker.isOpen(), true)

  // Click 2 -> close even though surface object recreated on every probe!
  trigger.emit('pointerdown', { composedPath: () => [trigger, wrap] })
  trigger.click()
  assert.equal(h.picker.isOpen(), false, 'second click on main agent model trigger must collapse popover')
  assert.equal(trigger.getAttribute('aria-expanded'), 'false')

  // Click 3 -> open again
  trigger.click()
  assert.equal(h.picker.isOpen(), true)

  // Simulate pointerdown outside followed immediately by click landing on trigger (race): must stay closed
  h.sandbox.document.dispatchEvent({ type: 'pointerdown', composedPath: () => [h.root] })
  assert.equal(h.picker.isOpen(), false)
  trigger.click()
  assert.equal(h.picker.isOpen(), false, 'click within 300ms of outside pointerdown must not immediately reopen')
  h.picker.dispose()
})

test('split panes keep picker open when another tab group switches tabs', () => {
  const h = makeBridgeHarness()
  const stripA = new El('div'); stripA.setAttribute('data-tab-group-strip-id', 'grp-a')
  const tabA = new El('div'); tabA.setAttribute('data-testid', 'sortable-tab'); tabA.setAttribute('data-tab-id', 'tab-a1'); tabA.setAttribute('data-active', 'true')
  stripA.appendChild(tabA)
  const bodyA = new El('div'); bodyA.setAttribute('data-tab-group-body-id', 'grp-a')
  const wrapA = new El('div'); wrapA.setAttribute('data-composer-control', 'model')
  const nativeA = new El('button')
  const surfA = { getSnapshot: () => [{ id: 'model', category: 'model', settable: true, kind: { type: 'select', currentValue: 'm1', choices: [{ value: 'm1', label: 'M1' }] } }], setOption: async () => ({ ok: true }), subscribe: () => () => {} }
  Object.assign(nativeA, { __reactFiber$1: { memoizedProps: { agent: 'codex', surface: surfA } } })
  wrapA.appendChild(nativeA); bodyA.appendChild(wrapA)

  const stripB = new El('div'); stripB.setAttribute('data-tab-group-strip-id', 'grp-b')
  const tabB1 = new El('div'); tabB1.setAttribute('data-testid', 'sortable-tab'); tabB1.setAttribute('data-tab-id', 'tab-b1'); tabB1.setAttribute('data-active', 'true')
  stripB.appendChild(tabB1)
  h.root.append(stripB, stripA, bodyA)

  h.picker.scan(h.cfg, h.domCtx)
  wrapA.querySelector('.orca-pt-model-trigger')!.click()
  assert.equal(h.picker.isOpen(), true)

  // Group B switches tab -> Group A popover stays open
  tabB1.setAttribute('data-tab-id', 'tab-b2')
  h.picker.scan(h.cfg, h.domCtx)
  assert.equal(h.picker.isOpen(), true)

  // Group A switches tab -> Group A popover closes
  tabA.setAttribute('data-tab-id', 'tab-a2')
  h.picker.scan(h.cfg, h.domCtx)
  assert.equal(h.picker.isOpen(), false)
  h.picker.dispose()
})
