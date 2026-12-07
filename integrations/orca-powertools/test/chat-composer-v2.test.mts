import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import vm from 'node:vm'

const ROOT = path.resolve(import.meta.dirname, '..')

type Compound = { tag?: string; classes: string[]; attrs: Array<[string, string | undefined, string | undefined]>; nots: Compound[]; scope: boolean }
type Rect = { left: number; right: number; top: number; bottom: number; width: number; height: number }

function parseCompound(src: string): Compound {
  const cmp: Compound = { classes: [], attrs: [], nots: [], scope: false }
  let s = src
  for (const m of s.matchAll(/:not\(([^)]*)\)/g)) cmp.nots.push(parseCompound(m[1]))
  s = s.replace(/:not\([^)]*\)/g, '')
  if (s.includes(':scope')) { cmp.scope = true; s = s.replace(':scope', '') }
  for (const m of s.matchAll(/\[([\w-]+)(?:([*^]?=)"([^"]*)")?\]/g)) cmp.attrs.push([m[1], m[2], m[3]])
  s = s.replace(/\[[^\]]*\]/g, '')
  for (const m of s.matchAll(/\.([\w/-]+)/g)) cmp.classes.push(m[1])
  const tag = s.replace(/\.[\w/-]+/g, '').trim()
  if (tag) cmp.tag = tag.toUpperCase()
  return cmp
}

function parseComplex(sel: string): Array<{ cmp: Compound; comb: string }> {
  const out: Array<{ cmp: Compound; comb: string }> = []
  let comb = ' '
  for (const tok of sel.trim().match(/(?:[^\s[]+|\[[^\]]*\])+/g) || []) {
    if (tok === '>') { comb = '>'; continue }
    out.push({ cmp: parseCompound(tok), comb })
    comb = ' '
  }
  return out
}

class El {
  tagName: string
  className = ''
  ownText = ''
  hidden = false
  disabled = false
  value = ''
  placeholder = ''
  type = ''
  tabIndex = 0
  root = false
  activeElement: El | null = null
  children: El[] = []
  parentNode: El | null = null
  attrs = new Map<string, string>()
  listeners = new Map<string, Array<(ev: Record<string, unknown>) => void>>()
  dataset: Record<string, string> = {}
  rect: Rect = { left: 100, right: 300, top: 400, bottom: 425, width: 200, height: 25 }
  focusCount = 0
  style: Record<string, unknown> & { props: Map<string, string>; setProperty(k: string, v: string): void; getPropertyValue(k: string): string; removeProperty(k: string): void }
  constructor(tag: string, cls = '', text = '') {
    this.tagName = tag.toUpperCase()
    this.className = cls
    this.ownText = text
    const props = new Map<string, string>()
    this.style = { props, setProperty: (k, v) => { props.set(k, String(v)) }, getPropertyValue: (k) => props.get(k) ?? '', removeProperty: (k) => { props.delete(k) } }
  }
  get textContent(): string { return this.children.length ? this.children.map((c) => c.textContent).join(' ') : this.ownText }
  set textContent(v: string) { this.children.slice().forEach((c) => c.remove()); this.ownText = String(v ?? '') }
  get isConnected(): boolean { return this.root || Boolean(this.parentNode?.isConnected) }
  get parentElement() { return this.parentNode }
  get childNodes() { return this.children }
  get firstChild() { return this.children[0] || null }
  get firstElementChild() { return this.children[0] || null }
  get lastElementChild() { return this.children.at(-1) || null }
  get nextElementSibling() { const p = this.parentNode; return p ? p.children[p.children.indexOf(this) + 1] || null : null }
  get classList() { return { contains: (c: string) => this.className.split(/\s+/).includes(c) } }
  setAttribute(k: string, v: string) { if (k === 'class') this.className = String(v); else this.attrs.set(k, String(v)) }
  getAttribute(k: string) { return k === 'class' ? this.className : this.attrs.get(k) ?? null }
  hasAttribute(k: string) { return this.getAttribute(k) !== null }
  removeAttribute(k: string) { this.attrs.delete(k) }
  insertBefore(n: El, ref: El | null) {
    n.remove()
    const idx = ref ? this.children.indexOf(ref) : -1
    this.children.splice(idx >= 0 ? idx : this.children.length, 0, n)
    n.parentNode = this
    return n
  }
  appendChild(n: El) { return this.insertBefore(n, null) }
  append(...ns: El[]) { ns.forEach((n) => this.appendChild(n)) }
  prepend(n: El) { this.insertBefore(n, this.children[0] || null) }
  after(n: El) { this.parentNode?.insertBefore(n, this.nextElementSibling) }
  remove() { if (this.parentNode) { this.parentNode.children.splice(this.parentNode.children.indexOf(this), 1); this.parentNode = null } }
  replaceChildren(...ns: El[]) { this.children.slice().forEach((c) => c.remove()); this.ownText = ''; this.append(...ns) }
  contains(n: unknown): boolean { return n === this || this.children.some((c) => c.contains(n)) }
  matchCompound(cmp: Compound, scope: El): boolean {
    if (cmp.scope && this !== scope) return false
    if (cmp.tag && this.tagName !== cmp.tag) return false
    if (cmp.classes.some((c) => !this.className.split(/\s+/).includes(c))) return false
    for (const [k, op, v] of cmp.attrs) {
      const got = this.getAttribute(k)
      if (got === null) return false
      if (op === '=' && got !== v) return false
      if (op === '*=' && !got.includes(v!)) return false
      if (op === '^=' && !got.startsWith(v!)) return false
    }
    return !cmp.nots.some((n) => this.matchCompound(n, scope))
  }
  matchParts(parts: Array<{ cmp: Compound; comb: string }>, i: number, scope: El): boolean {
    if (!this.matchCompound(parts[i].cmp, scope)) return false
    if (i === 0) return true
    if (parts[i].comb === '>') return Boolean(this.parentNode?.matchParts(parts, i - 1, scope))
    for (let a = this.parentNode; a; a = a.parentNode) if (a.matchParts(parts, i - 1, scope)) return true
    return false
  }
  matches(sel: string, scope: El = this) { return sel.split(/,(?![^[]*\])/).some((s) => { const parts = parseComplex(s); return this.matchParts(parts, parts.length - 1, scope) }) }
  closest(sel: string): El | null { for (let c: El | null = this; c; c = c.parentNode) if (c.matches(sel)) return c; return null }
  querySelectorAll(sel: string): El[] {
    const out: El[] = []
    const walk = (n: El) => { for (const c of n.children) { if (c.matches(sel, this)) out.push(c); walk(c) } }
    walk(this)
    return out
  }
  querySelector(sel: string) { return this.querySelectorAll(sel)[0] || null }
  addEventListener(t: string, fn: (ev: Record<string, unknown>) => void) { this.listeners.set(t, [...(this.listeners.get(t) || []), fn]) }
  removeEventListener(t: string, fn: (ev: Record<string, unknown>) => void) { this.listeners.set(t, (this.listeners.get(t) || []).filter((f) => f !== fn)) }
  emit(type: string, extra: Record<string, unknown> = {}) {
    const ev = { type, target: this, detail: 0, preventDefault() {}, stopPropagation() {}, ...extra }
    for (const fn of this.listeners.get(type) || []) fn(ev)
    return ev
  }
  click() { if (!this.disabled) this.emit('click', { detail: 1 }) }
  focus() { this.focusCount += 1; let r: El | null = this; while (r?.parentNode) r = r.parentNode; if (r) r.activeElement = this }
  getBoundingClientRect() { return this.rect }
}

function timers() {
  let clock = 1_000_000, seq = 1
  const list = new Map<number, { at: number; fn: () => void }>()
  return {
    now: () => clock,
    setTimeout: (fn: () => void, ms = 0) => { const id = seq++; list.set(id, { at: clock + ms, fn }); return id },
    clearTimeout: (id: number) => { list.delete(id) },
    pending: () => list.size,
    advance(ms: number) {
      const end = clock + ms
      for (;;) {
        const due = [...list.entries()].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0]
        if (!due) break
        list.delete(due[0]); clock = Math.max(clock, due[1].at); due[1].fn()
      }
      clock = end
    }
  }
}

const flush = async () => { for (let i = 0; i < 6; i += 1) await new Promise<void>((r) => setImmediate(r)) }

function makeSandbox(rootEl: El, t: ReturnType<typeof timers>, extra: Record<string, unknown> = {}) {
  const storage = new Map<string, string>()
  const winListeners = new Map<string, Array<() => void>>()
  const document = {
    documentElement: new El('html'), activeElement: null,
    querySelectorAll: (s: string) => rootEl.querySelectorAll(s), querySelector: (s: string) => rootEl.querySelector(s),
    createElement: (tag: string) => new El(tag), createElementNS: (_ns: string, tag: string) => new El(tag),
    createTextNode: (text: string) => new El('#text', '', text), getElementById: () => null,
    addEventListener() {}, removeEventListener() {}
  }
  const sandbox = vm.createContext({
    document, HTMLElement: El, HTMLButtonElement: El, Element: El, Event: class { type: string; constructor(type: string) { this.type = type } },
    Date: class { static now() { return t.now() } },
    window: {
      setTimeout: t.setTimeout, clearTimeout: t.clearTimeout, innerWidth: 1280, innerHeight: 800,
      addEventListener: (type: string, fn: () => void) => { winListeners.set(type, [...(winListeners.get(type) || []), fn]) },
      removeEventListener: (type: string, fn: () => void) => { winListeners.set(type, (winListeners.get(type) || []).filter((f) => f !== fn)) }
    },
    localStorage: { getItem: (k: string) => storage.get(k) ?? null, setItem: (k: string, v: string) => { storage.set(k, v) } },
    ...extra
  })
  const fireWindow = (type: string) => { for (const fn of winListeners.get(type) || []) fn() }
  return { sandbox, storage, fireWindow }
}

function load(sandbox: vm.Context, ...names: string[]) {
  for (const name of names) vm.runInContext(readFileSync(path.join(ROOT, 'injected', `${name}.js`), 'utf8'), sandbox)
}

function reasoningBlock(rootEl: El, rowKey: string, paras: string[]) {
  const row = new El('div'); row.setAttribute('data-native-chat-row-key', rowKey)
  const btn = new El('button', 'group/reasoning'); btn.setAttribute('aria-expanded', 'true')
  const scroller = new El('div', 'scrollbar-sleek')
  const md = new El('div', 'native-chat-markdown')
  md.append(...paras.map((p) => new El('p', '', p)))
  scroller.appendChild(md)
  row.append(btn, scroller)
  rootEl.appendChild(row)
  return { btn, scroller }
}

const EN = (n: number) => `Investigating worker lifecycle step ${n} reveals a reconnect race condition.`

function reasoningHarness(paras: string[], blocks = 1) {
  const rootEl = new El('div'); rootEl.root = true
  const t = timers()
  const { sandbox, storage } = makeSandbox(rootEl, t)
  load(sandbox, 'reasoning-translate')
  const scrollers = Array.from({ length: blocks }, (_, i) => reasoningBlock(rootEl, `row-${i}`, paras).scroller)
  const calls: Array<{ op: string; payload: Record<string, unknown>; resolve: (v: unknown) => void }> = []
  const ctx = {
    makeEl: (tag: string, cls = '', text?: string) => new El(tag, cls, text ?? ''),
    isDisposed: () => false,
    callHost: (op: string, payload: Record<string, unknown>) => new Promise((resolve) => { calls.push({ op, payload, resolve }) })
  }
  const api = sandbox.__orcaPtReasoningTranslate
  const translateCalls = () => calls.filter((c) => c.op === 'translate')
  return { rootEl, t, api, ctx, calls, translateCalls, scrollers, storage, scroller: scrollers[0] }
}

const barText = (scroller: El) => scroller.querySelector('.orca-pt-reasoning-bar')?.textContent || ''
const barButton = (scroller: El, label: string) => scroller.querySelectorAll('.orca-pt-reasoning-bar button').find((b) => b.textContent === label)

test('reasoning translation retries automatically after cooldown, then shows a manual retry state', async () => {
  const h = reasoningHarness([EN(1)])
  const cfg = { enabled: true, translateConsent: true, targetLang: 'zh-CN', translateMode: 'replace' }
  h.api.scanReasoningBlocks(cfg, h.ctx)
  assert.equal(h.translateCalls().length, 1)
  h.translateCalls()[0].resolve({ ok: false, error: 'HTTP_503' })
  await flush()
  assert.match(barText(h.scroller), /思考翻译失败，稍后自动重试/)
  assert.ok(barButton(h.scroller, '重试'))
  h.t.advance(4999)
  assert.equal(h.translateCalls().length, 1, 'still cooling down')
  h.t.advance(100)
  assert.equal(h.translateCalls().length, 2, 'cooldown expiry triggers a rescan without any DOM mutation')
  h.translateCalls()[1].resolve({ ok: false, error: 'HTTP_503' })
  await flush()
  h.t.advance(10_100)
  assert.equal(h.translateCalls().length, 3)
  h.translateCalls()[2].resolve({ ok: false, error: 'HTTP_503' })
  await flush()
  assert.match(barText(h.scroller), /^思考翻译失败/)
  assert.doesNotMatch(barText(h.scroller), /自动重试|正在翻译/)
  h.t.advance(120_000)
  assert.equal(h.translateCalls().length, 3, 'no endless auto retry after the limit')
  barButton(h.scroller, '重试')!.click()
  assert.equal(h.translateCalls().length, 4)
  assert.match(barText(h.scroller), /正在翻译思考/)
  h.translateCalls()[3].resolve({ ok: true, translatedText: '排查工作线程的重连竞态。' })
  await flush()
  assert.equal(h.scroller.getAttribute('data-orca-pt-zh-active'), '1')
  assert.equal(h.scroller.querySelector('.orca-pt-reasoning-zh')?.textContent, '排查工作线程的重连竞态。')
  assert.match(barText(h.scroller), /思考译文/)
})

test('reasoning translation drains overflowed paragraphs after successful replies', async () => {
  const paras = Array.from({ length: 6 }, (_, i) => EN(i))
  const h = reasoningHarness(paras)
  h.api.scanReasoningBlocks({ enabled: true, translateConsent: true, targetLang: 'zh-CN' }, h.ctx)
  assert.equal(h.translateCalls().length, 4, 'at most four concurrent requests')
  for (const call of h.translateCalls()) call.resolve({ ok: true, translatedText: `译文：${String(call.payload.text).slice(-12)}` })
  await flush()
  assert.equal(h.translateCalls().length, 6, 'queued paragraphs are requested once slots free up')
  for (const call of h.translateCalls().slice(4)) call.resolve({ ok: true, translatedText: `译文：${String(call.payload.text).slice(-12)}` })
  await flush()
  assert.equal(h.scroller.querySelectorAll('.orca-pt-reasoning-zh p').length, 6)
  assert.ok(h.scroller.querySelectorAll('.orca-pt-reasoning-zh p').every((p) => p.textContent.startsWith('译文：')))
  assert.doesNotMatch(barText(h.scroller), /正在翻译/)
})

test('autoTranslateReasoning=false never auto-translates but offers a manual button', async () => {
  const h = reasoningHarness([EN(1)])
  const cfg = { enabled: true, translateConsent: true, autoTranslateReasoning: false, targetLang: 'zh-CN' }
  h.api.scanReasoningBlocks(cfg, h.ctx)
  h.t.advance(2000)
  assert.equal(h.translateCalls().length, 0)
  assert.equal(h.scroller.hasAttribute('data-orca-pt-zh-active'), false)
  barButton(h.scroller, '翻译为中文')!.click()
  assert.equal(h.translateCalls().length, 1)
  h.translateCalls()[0].resolve({ ok: true, translatedText: '手动译文' })
  await flush()
  assert.equal(h.scroller.querySelector('.orca-pt-reasoning-zh')?.textContent, '手动译文')
})

test('consent hint appears once globally, names the outbound engines and can be dismissed', async () => {
  const h = reasoningHarness([EN(1)], 2)
  const cfg = { enabled: true, translateConsent: false, targetLang: 'zh-CN' }
  h.api.scanReasoningBlocks(cfg, h.ctx)
  const [first, last] = h.scrollers
  assert.equal(first.querySelector('.orca-pt-reasoning-bar'), null)
  assert.match(barText(last), /Google 翻译 \/ 微软翻译/)
  barButton(last, '不再提示')!.click()
  assert.equal(h.storage.get('orca-pt-reasoning-consent-hint'), 'dismissed')
  h.api.scanReasoningBlocks(cfg, h.ctx)
  assert.equal(h.rootEl.querySelectorAll('.orca-pt-reasoning-bar').length, 0)
  assert.equal(h.api.translateOpenReasoningNow(cfg, h.ctx), true)
  barButton(last, '授权并翻译')!.click()
  assert.deepEqual(h.calls.map((c) => c.op), ['updateSettings'])
  h.calls[0].resolve({ ok: true })
  await flush()
  assert.equal(h.translateCalls().length, 1, 'granting consent translates right away')
})

test('translation card grants consent in place and re-translates the original selection', async () => {
  const rootEl = new El('div'); rootEl.root = true
  const shadow = new El('shadow'); shadow.root = true
  const t = timers()
  const { sandbox } = makeSandbox(rootEl, t, { navigator: { clipboard: { writeText: async () => {} } } })
  load(sandbox, 'translation-card')
  const calls: Array<[string, Record<string, unknown>]> = []
  let consent = false, card: El | null = null
  const applied: unknown[] = []
  const ctx = {
    ensureShadow: () => shadow, closePopover: () => { card?.remove(); card = null }, clampCoords: (l: number, tp: number) => ({ left: l, top: tp }),
    makeEl: (tag: string, cls = '', text?: string) => new El(tag, cls, text ?? ''), makeSvg: () => ({ svg: new El('svg'), path: new El('path') }),
    createLocalMorphController: () => ({ setState() {} }), pinPair: ['a', 'b'], copyPair: ['a', 'b'],
    isPinnedCard: () => false, setPinnedCard() {}, setCurrentCard: (el: El) => { card = el }, scheduleOwnedTimeout() {},
    isDisposed: () => false, getConfig: () => ({ targetLang: 'zh-CN', translateMode: 'replace' }),
    applyConfigLocal: (patch: unknown) => { applied.push(patch) },
    callHost: async (op: string, payload: Record<string, unknown>) => {
      calls.push([op, payload])
      if (op === 'updateSettings') { consent = true; return { ok: true } }
      return consent ? { ok: true, translatedText: '你好世界', engineUsed: 'google' } : { ok: false, consentRequired: true }
    }
  }
  sandbox.__orcaPtTranslationCard.open('hello world selection', { left: 10, bottom: 20 }, ctx)
  await flush()
  const pop = shadow.querySelector('.pt-translate-card')!
  assert.match(pop.textContent, /Google 翻译 \/ 微软翻译/)
  assert.doesNotMatch(pop.textContent, /Powertools|免 Key|google|edge/)
  pop.querySelectorAll('button').find((b) => b.textContent === '授权并翻译')!.click()
  await flush()
  assert.deepEqual(calls.map(([op]) => op), ['translate', 'updateSettings', 'translate'])
  assert.equal(calls[2][1].text, 'hello world selection')
  assert.equal(JSON.stringify(applied), '[{"translateConsent":true}]')
  assert.equal(pop.querySelector('.pt-translated-body')?.textContent, '你好世界')
  assert.equal(pop.querySelector('.pt-pop-title')?.textContent, '译文（Google 翻译）')
})

test('rheostat arrow keys only preview, commit after a 365ms pause, and queue keys typed while writing', async () => {
  const rootEl = new El('div'); rootEl.root = true
  const t = timers()
  const { sandbox } = makeSandbox(rootEl, t)
  load(sandbox, 'composer-rheostat')
  const writes: string[] = []
  const pending: Array<(v: boolean) => void> = []
  const choices = ['low', 'medium', 'high', 'xhigh'].map((value) => ({ value, label: value.toUpperCase() }))
  const root: El = sandbox.__orcaPtRheostat.createRheostatControl({
    choices, value: 'low', config: {},
    onCommit: (v: string) => { writes.push(v); return new Promise<boolean>((r) => pending.push(r)) }
  })
  const track = root.querySelector('[role="slider"]')!
  const badge = root.querySelector('.pt-rheo-badge')!
  track.emit('keydown', { key: 'ArrowRight' })
  track.emit('keydown', { key: 'ArrowRight' })
  assert.equal(badge.textContent, '预览：HIGH')
  t.advance(364)
  assert.deepEqual(writes, [])
  t.advance(1)
  assert.deepEqual(writes, ['high'])
  assert.equal(badge.textContent, '切换中：HIGH')
  track.emit('keydown', { key: 'ArrowRight' })
  t.advance(365)
  assert.deepEqual(writes, ['high'], 'keys during a write are queued, not dropped or written concurrently')
  pending.shift()!(true)
  await flush()
  assert.deepEqual(writes, ['high', 'xhigh'])
  pending.shift()!(true)
  await flush()
  assert.equal(badge.textContent, 'XHIGH')
  assert.equal(root.getAttribute('data-previewing'), null)
  const gear = root.querySelectorAll('.pt-rheo-gear')[0]
  gear.emit('pointerenter')
  assert.equal(badge.textContent, '预览：LOW')
  gear.emit('pointerleave')
  assert.equal(badge.textContent, 'XHIGH')
})

function pickerHarness(bridged = false) {
  const rootEl = new El('div'); rootEl.root = true
  const shadow = new El('shadow'); shadow.root = true
  const t = timers()
  const { sandbox } = makeSandbox(rootEl, t)
  const docEvents = new Map<string, (event: { target?: El }) => void>()
  const fibers: { node: El; props: object }[] = []
  if (bridged) {
    sandbox.document.addEventListener = (type: string, fn: (event: { target?: El }) => void) => docEvents.set(type, fn)
    sandbox.document.dispatchEvent = (event: { type: string }) => docEvents.get(event.type)?.({})
    load(sandbox, 'composer-surface-bridge')
  }
  load(sandbox, 'composer-model-helpers', 'composer-rheostat', 'composer-model-picker-list', 'composer-model-picker')
  const choices = Array.from({ length: 12 }, (_, i) => ({ value: `provider/model-${i}`, label: `Model ${i}` }))
  const writes: Array<{ sessionId: string; value: string }> = []
  const mountWrap = (sessionId = 's1') => {
    const wrap = new El('div'); wrap.setAttribute('data-composer-control', 'model')
    const native = new El('button')
    const surface = {
      getSnapshot: () => [{ id: 'model', category: 'model', settable: true, kind: { type: 'select', currentValue: 'provider/model-0', choices } }],
      setOption: async (_key: string, value: string) => { writes.push({ sessionId, value }); return { ok: true } },
      subscribe: () => () => {}
    }
    const props = { surface, agent: 'codex', sessionId }
    if (bridged) {
      fibers.push({ node: native, props })
      Object.assign(wrap, { dispatchEvent(event: { type: string }) {
        if (event.type !== 'orca-pt-surface-call') return wrap.emit(event.type)
        for (const { node, props } of fibers) Object.assign(node, { __reactFiber$x: { memoizedProps: props } })
        try { docEvents.get(event.type)?.({ target: wrap }) }
        finally { for (const { node } of fibers) Reflect.deleteProperty(node, '__reactFiber$x') }
      } })
    } else Object.assign(native, { __reactFiber$x: { memoizedProps: props } })
    wrap.appendChild(native)
    rootEl.appendChild(wrap)
    return wrap
  }
  const hostCalls: Array<[string, Record<string, unknown>]> = []
  let hostReply: Record<string, unknown> = { ok: true }
  const domCtx = { ensureShadow: () => shadow, callHost: async (op: string, p: Record<string, unknown>) => { hostCalls.push([op, p]); return hostReply } }
  const cfg = { enabled: true, claudeModelPicker: true, pinnedComposerModels: '' }
  const picker = sandbox.__orcaPtModelPicker
  return { rootEl, shadow, t, picker, mountWrap, domCtx, cfg, hostCalls, writes, setReply: (r: Record<string, unknown>) => { hostReply = r } }
}

test('model picker keeps the searched "more models" panel open through hover-out and Orca re-rendering the control', () => {
  const h = pickerHarness(true)
  const wrapA = h.mountWrap()
  h.picker.scan(h.cfg, h.domCtx)
  wrapA.querySelector('.orca-pt-model-trigger')!.click()
  const pop = h.shadow.querySelector('.pt-model-pop')!
  const more = pop.querySelector('.pt-model-subtrigger')!
  more.emit('mouseenter')
  const flyout = h.shadow.querySelector('.pt-model-flyout')!
  more.emit('mouseleave')
  h.t.advance(364)
  assert.equal(flyout.isConnected, true, 'hover-out grace period is at least 365ms')
  flyout.emit('mouseenter')
  const input = flyout.querySelector('.pt-model-input')!
  input.focus()
  input.emit('focus')
  input.value = 'model-9'
  input.emit('input')
  flyout.emit('mouseleave')
  h.t.advance(5000)
  assert.equal(flyout.isConnected, true)
  let stopped = false
  flyout.emit('keydown', { key: 'a', stopPropagation: () => { stopped = true } })
  assert.equal(stopped, true, 'keystrokes do not leak to Orca global shortcuts')

  // Orca 重渲染：旧模型控件被整体替换成新节点
  wrapA.remove()
  const wrapB = h.mountWrap()
  h.picker.scan(h.cfg, h.domCtx)
  assert.equal(pop.isConnected, true)
  assert.equal(flyout.isConnected, true)
  assert.equal(flyout.querySelector('.pt-model-input'), input)
  assert.equal(input.value, 'model-9')
  assert.equal(flyout.querySelectorAll('.pt-model-grp-item').length, 1)
  assert.equal(wrapB.querySelector('.orca-pt-model-trigger')?.getAttribute('aria-expanded'), 'true')
  assert.equal(h.picker.isOpen(), true)
})

for (const [label, sessionA, replacements] of [
  ['跨到会话 B', 'session-a', ['session-b']],
  ['没有有效会话身份', '', ['']],
  ['有多个控件声明同一会话', 'session-a', ['session-a', 'session-a']]
] as const) {
  test(`模型浮层：${label}时立刻关闭，旧选项不会写入任何会话`, async () => {
    const h = pickerHarness(true)
    const from = h.mountWrap(sessionA)
    h.picker.scan(h.cfg, h.domCtx)
    from.querySelector('.orca-pt-model-trigger')!.click()
    const option = h.shadow.querySelector('.pt-model-row')!
    assert.ok(option)
    from.remove()
    for (const sid of replacements) h.mountWrap(sid)
    option.click()
    h.picker.scan(h.cfg, h.domCtx)
    assert.equal(h.picker.isOpen(), false)
    option.click()
    await flush()
    assert.deepEqual(h.writes, [])
  })
}

test('model picker limits pinned models, reports save failures and uses plain copy', async () => {
  const h = pickerHarness()
  const wrap = h.mountWrap()
  h.cfg.pinnedComposerModels = 'provider/model-1,provider/model-2,provider/model-3,provider/model-4,provider/model-5'
  h.picker.scan(h.cfg, h.domCtx)
  wrap.querySelector('.orca-pt-model-trigger')!.click()
  const pop = h.shadow.querySelector('.pt-model-pop')!
  assert.equal(pop.querySelectorAll('.pt-model-list .pt-model-row').length, 6, 'current model plus all five pinned')
  pop.querySelector('.pt-model-subtrigger')!.click()
  const flyout = h.shadow.querySelector('.pt-model-flyout')!
  assert.equal(flyout.querySelector('.pt-model-back-btn')!.textContent.trim(), '返回')
  const stars = flyout.querySelectorAll('.pt-model-star')
  assert.equal(stars[1].getAttribute('aria-label'), '从常用移除')
  stars[9].click()
  await flush()
  const notice = flyout.querySelector('.pt-model-err')!
  assert.equal(notice.hidden, false)
  assert.match(notice.textContent, /常用最多 5 个/)
  assert.equal(h.hostCalls.length, 0)
  h.setReply({ ok: false, error: 'disk' })
  stars[1].click()
  assert.equal(stars[1].getAttribute('data-pinned'), '0')
  await flush()
  assert.equal(stars[1].getAttribute('data-pinned'), '1', 'failed save rolls the pin back')
  assert.match(notice.textContent, /保存失败/)
  assert.equal(h.cfg.pinnedComposerModels.split(',').length, 5)
  assert.doesNotMatch(pop.textContent + flyout.textContent, /主力精选|返回精选|\/effort/)
})

function instrumentsHarness() {
  const rootEl = new El('div'); rootEl.root = true
  const shadow = new El('shadow'); shadow.root = true
  const t = timers()
  const frames: Array<() => void> = []
  const { sandbox, fireWindow } = makeSandbox(rootEl, t, { requestAnimationFrame: (fn: () => void) => { frames.push(fn); return frames.length } })
  load(sandbox, 'composer-instruments')
  const card = new El('div', 'native-chat-composer-card')
  const row = new El('div'); row.setAttribute('data-composer-action-row', '1')
  const model = new El('div'); model.setAttribute('data-composer-control', 'model')
  const nativeCtx = new El('button'); nativeCtx.setAttribute('aria-label', 'Context usage')
  row.append(model, nativeCtx)
  card.appendChild(row)
  rootEl.appendChild(card)
  const ctx = {
    ensureShadow: () => shadow, setCurrentCard() {}, closePopover() {}, isDisposed: () => false, callHost: async () => ({ ok: true }),
    clampCoords: (left: number, top: number) => ({ left, top }), makeEl: (tag: string, cls = '', text?: string) => new El(tag, cls, text ?? '')
  }
  return { rootEl, shadow, row, nativeCtx, frames, fireWindow, inst: sandbox.__orcaPtInstruments, ctx }
}

test('composer indicators keep fixed placeholder slots without data and never toggle the native context button', () => {
  const h = instrumentsHarness()
  h.inst.renderComposerInstruments({}, { enabled: true }, h.ctx)
  const box = h.row.querySelector('.orca-pt-instruments')!
  const slots = [...box.children]
  assert.deepEqual(slots.map((b) => b.getAttribute('data-instrument')), ['context', 'speed', 'quota'])
  assert.ok(slots.every((b) => b.getAttribute('data-empty') === '1'))
  assert.equal(h.nativeCtx.getAttribute('data-orca-pt-native-context-hidden'), '1')
  assert.equal(slots[0].getAttribute('data-pt-tip'), '上下文用量：暂无数据')
  slots[0].click()
  assert.match(h.shadow.querySelector('.pt-inst-pop')!.textContent, /暂无上下文用量数据/)
  assert.match(h.shadow.querySelector('.pt-inst-pop')!.textContent, /已用比例/)

  const tel = {
    activeContext: { usedTokens: 500, maxTokens: 1000 }, latestTps: 42,
    quotas: [{ active: true, name: 'Team Pro', windows: [{ windowKind: '5h', remainingPercent: 70, tone: 'ok' }] }]
  }
  h.inst.renderComposerInstruments(tel, { enabled: true }, h.ctx)
  assert.deepEqual([...box.children], slots, 'same nodes stay in the same slots once data arrives')
  assert.ok(slots.every((b) => b.getAttribute('data-empty') === null))
  assert.equal(h.nativeCtx.getAttribute('data-orca-pt-native-context-hidden'), '1')
  assert.equal(slots[0].getAttribute('data-pt-tip'), '上下文已用 50%，点击查看详情')
  assert.equal(slots[2].getAttribute('data-pt-tip'), 'Team Pro 剩余 5h 70%，点击查看详情')
  assert.match(h.shadow.querySelector('.pt-inst-pop')!.textContent, /500 \/ 1,000 tokens/)

  h.inst.renderComposerInstruments({}, { enabled: true }, h.ctx)
  assert.deepEqual([...box.children], slots)
  assert.equal(slots[1].getAttribute('data-empty'), '1')
})

test('indicator popover hides instead of jumping to the top-left corner while its anchor has no layout', () => {
  const h = instrumentsHarness()
  h.inst.renderComposerInstruments({ latestTps: 12 }, { enabled: true }, h.ctx)
  const speed = h.row.querySelector('[data-instrument="speed"]')!
  speed.click()
  const pop = h.shadow.querySelector('.pt-inst-pop')!
  assert.notEqual(pop.style.visibility, 'hidden')
  speed.rect = { left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0 }
  pop.style.left = '777px'
  h.fireWindow('resize')
  assert.equal(pop.style.visibility, 'hidden')
  assert.equal(pop.style.left, '777px', 'no 0,0 placement')
  speed.rect = { left: 500, right: 560, top: 700, bottom: 725, width: 60, height: 25 }
  h.frames.shift()?.()
  assert.equal(pop.style.visibility, '')
  assert.equal(pop.style.left, String(560 - 200) + 'px')
})

test('status bar hides idle official quotas by its own switch and shows full route names', () => {
  const rootEl = new El('div'); rootEl.root = true
  const t = timers()
  const area = new El('div'); area.setAttribute('data-usage-area', '1')
  const usageRow = new El('div'); usageRow.setAttribute('data-usage-row', '1')
  const trigger = new El('button'); trigger.setAttribute('data-usage-trigger', '1')
  const codex = new El('span'); codex.setAttribute('aria-label', 'Codex 5h 0%')
  trigger.appendChild(codex)
  usageRow.appendChild(trigger); area.appendChild(usageRow); rootEl.appendChild(area)
  const { sandbox } = makeSandbox(rootEl, t, { __orcaPtCopy: { routeRole: { primary: '主用' } } })
  load(sandbox, 'chat-dom')
  const ctx = { isDisposed: () => false, makeEl: (tag: string, cls = '', text?: string) => new El(tag, cls, text ?? ''), callHost: async () => ({ ok: true }) }
  const tel = { quotas: [{ id: 'custom:1', name: 'Very Long Route Name', active: true, source: 'custom-api', routeRole: 'primary', windows: [{ remainingPercent: 64 }] }] }
  sandbox.__orcaPtDom.updateComposerAndStatusBar(tel, { enabled: true, statusBarQuotas: false }, ctx)
  assert.equal(codex.getAttribute('data-orca-pt-hidden-native'), '1', 'hideIdleOfficialQuotas defaults on, independent of statusBarQuotas')
  assert.equal(usageRow.querySelector('.orca-pt-sb-quotas'), null)
  sandbox.__orcaPtDom.updateComposerAndStatusBar(tel, { enabled: true, statusBarQuotas: true, hideIdleOfficialQuotas: false }, ctx)
  assert.equal(codex.getAttribute('data-orca-pt-hidden-native'), null)
  const item = usageRow.querySelector('.orca-pt-sb-item')!
  assert.equal(item.querySelector('.orca-pt-sb-name')?.textContent, 'Very Long Route Name')
  assert.equal(item.getAttribute('data-pt-tip'), 'Very Long Route Name（主用）：剩余 64%，点击查看额度')
})
