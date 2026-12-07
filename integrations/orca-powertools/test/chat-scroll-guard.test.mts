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
  scrollTop = 0
  scrollHeight = 1000
  clientHeight = 500
  root = false
  children: El[] = []
  parentElement: El | null = null
  attrs = new Map<string, string>()
  events = new Map<string, Set<(ev: Record<string, unknown>) => void>>()
  rowOffsetTop = 0
  constructor(tag: string, cls = '', text = '') { this.tagName = tag; this.className = cls; this.textContent = text }
  get isConnected() { return this.root || Boolean(this.parentElement?.isConnected) }
  setAttribute(k: string, v: string) { this.attrs.set(k, String(v)) }
  getAttribute(k: string) { return this.attrs.get(k) ?? null }
  hasAttribute(k: string) { return this.attrs.has(k) }
  append(...nodes: El[]) { nodes.forEach((n) => this.appendChild(n)) }
  appendChild(node: El) {
    node.parentElement = this
    this.children.push(node)
    return node
  }
  addEventListener(t: string, fn: (ev: Record<string, unknown>) => void) {
    if (!this.events.has(t)) this.events.set(t, new Set())
    this.events.get(t)!.add(fn)
  }
  removeEventListener(t: string, fn: (ev: Record<string, unknown>) => void) { this.events.get(t)?.delete(fn) }
  emit(t: string, extra: Record<string, unknown> = {}) {
    const ev = { type: t, target: this, preventDefault() {}, stopPropagation() {}, ...extra }
    for (const fn of [...(this.events.get(t) || [])]) fn(ev)
  }
  getBoundingClientRect() {
    if (this.hasAttribute('data-native-chat-scroll')) return { top: 0, left: 0, right: 800, bottom: this.clientHeight, width: 800, height: this.clientHeight }
    return { top: this.rowOffsetTop - this.parentScroll(), left: 0, right: 800, bottom: this.rowOffsetTop - this.parentScroll() + 80, width: 800, height: 80 }
  }
  parentScroll(): number {
    let cur = this.parentElement
    while (cur) {
      if (cur.hasAttribute('data-native-chat-scroll')) return cur.scrollTop
      cur = cur.parentElement
    }
    return 0
  }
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
    const cls = seg.match(/^\.([\w-]+)/)?.[1]
    if (cls && !node.className.split(/\s+/).includes(cls)) return false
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

function makeHarness() {
  const root = new El('div'); root.root = true
  const docEvents = new Map<string, Set<(ev: Record<string, unknown>) => void>>()
  let rafQueue: Array<() => void> = []
  let observerCb: (() => void) | null = null
  let clock = 1000
  const sandbox = vm.createContext({
    CSS: { escape: (s: string) => s },
    Element: El,
    Date: { now: () => clock },
    window: { setTimeout, clearTimeout },
    requestAnimationFrame: (fn: () => void) => { rafQueue.push(fn); return rafQueue.length },
    cancelAnimationFrame: () => {},
    MutationObserver: class {
      constructor(cb: () => void) { observerCb = cb }
      observe() {}
      disconnect() { observerCb = null }
    },
    document: Object.assign(root, {
      addEventListener: (t: string, fn: (ev: Record<string, unknown>) => void) => {
        if (!docEvents.has(t)) docEvents.set(t, new Set())
        docEvents.get(t)!.add(fn)
      },
      removeEventListener: (t: string, fn: (ev: Record<string, unknown>) => void) => docEvents.get(t)?.delete(fn),
      emitDoc: (t: string, ev: Record<string, unknown>) => {
        for (const fn of [...(docEvents.get(t) || [])]) fn({ type: t, preventDefault() {}, stopPropagation() {}, ...ev })
      }
    })
  })
  vm.runInContext(readFileSync(path.join(ROOT, 'injected/chat-scroll-guard.js'), 'utf8'), sandbox)
  const flushRaf = () => {
    const q = rafQueue; rafQueue = []
    for (const fn of q) fn()
  }
  const triggerMutation = () => observerCb?.()
  return {
    root, docEvents, sandbox, guard: sandbox.__orcaPtScrollGuard,
    flushRaf, triggerMutation, setClock: (n: number) => { clock = n }, getDocListenerCount: () => [...docEvents.values()].reduce((a, s) => a + s.size, 0)
  }
}

test('load earlier anchor compensation restores reading position within 1px instead of jumping to item 1', () => {
  const h = makeHarness()
  const sc = new El('div'); sc.setAttribute('data-native-chat-scroll', 'true')
  sc.scrollTop = 100; sc.scrollHeight = 1400; sc.clientHeight = 500
  const olderWrap = new El('div'); olderWrap.setAttribute('data-native-chat-older-history', '')
  const olderBtn = new El('button', '', '加载更早的消息')
  olderWrap.appendChild(olderBtn)
  const chatWin = new El('div'); chatWin.setAttribute('data-native-chat-window', 'true')
  const anchorRow = new El('div'); anchorRow.setAttribute('data-native-chat-row-key', 'row-12')
  anchorRow.rowOffsetTop = 140 // relative to sc.top: 140 - 100 = +40
  chatWin.appendChild(anchorRow)
  sc.append(olderWrap, chatWin)
  h.root.appendChild(sc)

  h.guard.sync({ enabled: true, chatScrollGuard: true })
  h.sandbox.document.emitDoc('pointerdown', { target: olderBtn })

  // Host prepends 600px of older messages and resets scrollTop to 0 (jumping to message 1)
  anchorRow.rowOffsetTop = 740
  sc.scrollHeight = 2000
  sc.scrollTop = 0
  h.triggerMutation()
  h.flushRaf()

  // Anchor row had relative top = 40 before click, 740 - 0 = 740 after jump -> compensated back to 700
  assert.ok(Math.abs((anchorRow.rowOffsetTop - sc.scrollTop) - 40) <= 1, 'anchor offset kept within 1px')
  assert.equal(sc.scrollTop, 700)
  h.guard.dispose()
  assert.equal(h.getDocListenerCount(), 0)
})

test('reading lock blocks non-user jump-to-bottom during streaming, trips fuse at >3/s, and unlocks on 4 exits', () => {
  const h = makeHarness()
  const sc = new El('div'); sc.setAttribute('data-native-chat-scroll', 'true')
  sc.scrollTop = 1500; sc.scrollHeight = 2000; sc.clientHeight = 500
  const jumpBtn = new El('button'); jumpBtn.setAttribute('data-native-chat-jump-latest', '')
  jumpBtn.setAttribute('aria-label', '跳到最新消息')
  const card = new El('div', 'native-chat-composer-card')
  const editor = new El('div'); editor.setAttribute('contenteditable', 'true')
  card.appendChild(editor)
  const tab = new El('div'); tab.setAttribute('data-testid', 'sortable-tab'); tab.setAttribute('data-tab-id', 'tab-1'); tab.setAttribute('data-active', 'true')
  h.root.append(tab, sc, jumpBtn, card)

  h.guard.sync({ enabled: true, chatScrollGuard: true })

  // User scrolls up by wheel > 48px from bottom -> locked
  sc.emit('wheel', { deltaY: -120 })
  sc.scrollTop = 1200
  sc.emit('scroll')
  assert.equal(h.guard.isLocked(sc), true)

  // Streaming output expands scrollHeight & host forces scrollTop to bottom -> guard restores back to 1200
  h.setClock(1500)
  sc.scrollHeight = 2500
  sc.scrollTop = 2000
  sc.emit('scroll')
  h.flushRaf()
  assert.equal(sc.scrollTop, 1200)
  assert.equal(h.guard.isLocked(sc), true)

  // Exit 1: click jump-to-latest
  h.sandbox.document.emitDoc('pointerdown', { target: jumpBtn })
  assert.equal(h.guard.isLocked(sc), false)

  // Re-lock and test Exit 2: scroll back within 48px of bottom
  sc.emit('wheel', { deltaY: -120 })
  sc.scrollTop = 1200
  sc.emit('scroll')
  assert.equal(h.guard.isLocked(sc), true)
  sc.emit('wheel', { deltaY: 200 })
  sc.scrollTop = 1970
  sc.emit('scroll')
  assert.equal(h.guard.isLocked(sc), false)

  // Re-lock and test Exit 3: Enter in composer
  sc.emit('wheel', { deltaY: -120 })
  sc.scrollTop = 1100
  sc.emit('scroll')
  assert.equal(h.guard.isLocked(sc), true)
  h.sandbox.document.emitDoc('keydown', { key: 'Enter', shiftKey: false, target: editor })
  assert.equal(h.guard.isLocked(sc), false)

  // Re-lock and test Exit 4: tab switch
  sc.emit('wheel', { deltaY: -120 })
  sc.scrollTop = 1100
  sc.emit('scroll')
  assert.equal(h.guard.isLocked(sc), true)
  tab.setAttribute('data-tab-id', 'tab-2')
  h.guard.sync({ enabled: true, chatScrollGuard: true })
  assert.equal(h.guard.isLocked(sc), false)

  // Circuit breaker: >3 programmatic jumps within 1s unlocks & enters cooldown
  h.setClock(3000)
  sc.emit('wheel', { deltaY: -120 })
  sc.scrollTop = 1000
  sc.emit('scroll')
  assert.equal(h.guard.isLocked(sc), true)
  for (let i = 0; i < 4; i += 1) {
    h.setClock(3400 + i * 20)
    sc.scrollTop = 2000
    sc.emit('scroll')
    h.flushRaf()
  }
  assert.equal(h.guard.isLocked(sc), false, 'fuse trips after >3 non-user jumps within 1s')

  h.guard.dispose()
  assert.equal([...sc.events.values()].reduce((a, s) => a + s.size, 0), 0)
  assert.equal(h.getDocListenerCount(), 0)
})
