import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import vm from 'node:vm'
import type { HostParams, HostResult } from 'orca/host'
import { createSessionInspector } from '../src/session-inspector.ts'
import { createSpeedSampler } from '../src/speed-telemetry.ts'
import { readWorkspaceSummaryHost, resolveSnapshotSession, type WorkspaceHostApi } from '../src/worker-prefs.ts'

const PLUGIN_ROOT = path.resolve(import.meta.dirname, '..')

class DomNode {
  tagName: string
  id = ''
  className = ''
  textContent = ''
  hidden = false
  disabled = false
  tabIndex = 0
  root = false
  children: DomNode[] = []
  parentElement: DomNode | null = null
  attrs = new Map<string, string>()
  classList = { contains: () => false }
  style = { properties: new Map<string, string>(), setProperty(k: string, v: string) { this.properties.set(k, String(v)) }, getPropertyValue(k: string) { return this.properties.get(k) ?? '' }, removeProperty(k: string) { this.properties.delete(k) } }
  events = new Map<string, Set<(ev: unknown) => void>>()

  constructor(tag: string) {
    this.tagName = tag
  }
  attachShadow() { return new DomNode('shadow') }
  get firstChild() { return this.children[0] }
  get nextElementSibling() { return this.parentElement?.children[this.parentElement.children.indexOf(this) + 1] }
  get text(): string { return `${this.textContent} ${this.children.map((c) => c.text).join(' ')}`.trim() }
  get isConnected(): boolean { return this.root || Boolean(this.parentElement?.isConnected) }
  setAttribute(k: string, v: string) { this.attrs.set(k, v); if (k === 'class') this.className = v }
  hasAttribute(k: string) { return this.attrs.has(k) }
  getAttribute(k: string) { return this.attrs.get(k) ?? null }
  closest() { return null }
  removeAttribute(k: string) { this.attrs.delete(k) }
  append(...nodes: DomNode[]) { nodes.forEach((n) => this.appendChild(n)) }
  appendChild(node: DomNode) { this.insertBefore(node, null); return node }
  insertBefore(node: DomNode, before: DomNode | null) {
    node.remove()
    this.children.splice(before ? this.children.indexOf(before) : this.children.length, 0, node)
    node.parentElement = this
  }
  after(node: DomNode) { this.parentElement?.insertBefore(node, this.nextElementSibling || null) }
  remove() {
    if (!this.parentElement) return
    this.parentElement.children.splice(this.parentElement.children.indexOf(this), 1)
    this.parentElement = null
  }
  replaceChildren(...nodes: DomNode[]) { this.children.slice().forEach((n) => n.remove()); this.append(...nodes) }
  contains(node?: DomNode) { return node === this || this.children.some((c) => c.contains(node)) }
  addEventListener(type: string, fn: (ev: unknown) => void) {
    if (!this.events.has(type)) this.events.set(type, new Set())
    this.events.get(type)!.add(fn)
  }
  removeEventListener(type: string, fn: (ev: unknown) => void) { this.events.get(type)?.delete(fn) }
  emit(type: string, extra: Record<string, unknown> = {}) {
    const ev = { type, target: this, preventDefault() {}, stopPropagation() {}, ...extra }
    for (const fn of this.events.get(type) || []) fn(ev)
  }
  click() { if (!this.disabled) this.emit('click') }
  focus() {}
  getBoundingClientRect() { return { left: 100, right: 300, top: 400, bottom: 425, width: 200 } }
  querySelector(sel: string): DomNode | null { return this.querySelectorAll(sel)[0] || null }
  querySelectorAll(sel: string): DomNode[] {
    const parts = sel.split(', ').map((p) => p.trim())
    const matchSingle = (node: DomNode, seg: string) => {
      if (seg === 'button:not([data-orca-pt-owned="1"])') return node.tagName === 'button' && !node.getAttribute('data-orca-pt-owned')
      const cls = seg.match(/^\.([\w-]+)/)?.[1]
      if (cls && !node.className.split(' ').includes(cls)) return false
      const tag = seg.match(/^[a-z][\w-]*/i)?.[0]
      if (tag && node.tagName !== tag) return false
      for (const attr of seg.matchAll(/\[([\w-]+)(?:(\*=|=)"([^"]+)")?\]/g)) {
        const val = node.getAttribute(attr[1])
        if (attr[2] === '*=' ? !val?.includes(attr[3]) : val === null || (attr[2] && val !== attr[3])) return false
      }
      return Boolean(tag || cls || seg.includes('['))
    }
    const matchPart = (node: DomNode, part: string): boolean => {
      const segs = part.split(/\s+/).filter(Boolean)
      if (!segs.length || !matchSingle(node, segs[segs.length - 1])) return false
      let cur = node.parentElement
      for (let i = segs.length - 2; i >= 0; i -= 1) {
        while (cur && !matchSingle(cur, segs[i])) cur = cur.parentElement
        if (!cur) return false
        cur = cur.parentElement
      }
      return true
    }
    const walk = (node: DomNode): DomNode[] => node.children.flatMap((c) => [
      ...(parts.some((p) => matchPart(c, p)) ? [c] : []), ...walk(c)
    ])
    return walk(this)
  }
}

function loadScripts(sandbox: vm.Context, ...names: string[]) {
  for (const name of names) vm.runInContext(readFileSync(path.join(PLUGIN_ROOT, `injected/${name}.js`), 'utf8'), sandbox)
}

test('single-choice readonly Orchestrator effort renders centered locked rheostat without trigger pill', () => {
  const page = new DomNode('document')
  const shadow = new DomNode('shadow')
  page.root = shadow.root = true
  const wrap = new DomNode('div')
  wrap.setAttribute('data-composer-control', 'model')
  const native = new DomNode('button')
  let setOptionCalls = 0
  const effort = {
    id: 'effort', category: 'thought_level', settable: false, valueSource: 'dispatched',
    kind: { type: 'select', currentValue: 'medium', choices: [{ value: 'medium', label: 'Medium' }] }
  }
  const model = {
    id: 'model', category: 'model', settable: true,
    kind: { type: 'select', currentValue: 'gemini-pro-orchestrator', choices: [
      { value: 'gemini-pro-orchestrator', label: 'Orchestrator (Pro)' },
      { value: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro' }
    ] }
  }
  Object.assign(native, { __reactFiber$1: { memoizedProps: {
    agent: 'antigravity',
    surface: { getSnapshot: () => [model, effort], setOption: async () => { setOptionCalls += 1; return { ok: true } } }
  } } })
  wrap.appendChild(native)
  page.appendChild(wrap)

  const document = Object.assign(page, {
    documentElement: new DomNode('html'),
    activeElement: null,
    createElement: (tag: string) => new DomNode(tag),
    createElementNS: (_ns: string, tag: string) => new DomNode(tag),
    querySelector: (sel: string) => sel.includes('sortable-tab') ? null : DomNode.prototype.querySelector.call(page, sel)
  })
  const ctx = {
    ensureShadow: () => shadow,
    clampCoords: (left: number, top: number) => ({ left, top }),
    makeEl: (tag: string, cls: string, text = '') => Object.assign(new DomNode(tag), { className: cls, textContent: text }),
    callHost: async () => ({ ok: true })
  }
  const sandbox = vm.createContext({ document, Event, HTMLElement: DomNode, HTMLButtonElement: DomNode, window: { setTimeout, clearTimeout } })
  loadScripts(sandbox, 'composer-model-helpers', 'composer-rheostat', 'composer-model-picker-list', 'composer-model-picker')
  const picker = sandbox.__orcaPtModelPicker
  picker.scan({ enabled: true, claudeModelPicker: true }, ctx)

  const trigger = wrap.querySelector('.orca-pt-model-trigger')!
  const pill = trigger.querySelector('.orca-pt-model-effort-pill')!
  assert.equal(pill.hidden, true)
  assert.equal(pill.textContent, '')
  assert.equal(trigger.getAttribute('aria-label'), '模型选择器 Orchestrator (Pro)')

  assert.equal(trigger.getAttribute('aria-expanded'), 'false')
  trigger.click()
  assert.equal(trigger.getAttribute('aria-expanded'), 'true')
  const pop = shadow.querySelector('.pt-model-pop')!
  const rheo = pop.querySelector('.pt-rheo')!
  assert.equal(rheo.getAttribute('data-locked'), '1')
  assert.equal(rheo.getAttribute('data-disabled'), '1')
  assert.ok(pop.querySelector('.pt-rheo-coil'))
  assert.ok(pop.querySelector('.pt-rheo-wiper'))
  const sliders = pop.querySelectorAll('[role="slider"]')
  assert.equal(sliders.length, 1)
  const slider = sliders[0]
  assert.equal(slider.getAttribute('aria-disabled'), 'true')
  assert.equal(slider.getAttribute('aria-readonly'), 'true')
  assert.equal(slider.tabIndex, -1)
  assert.equal(slider.style.getPropertyValue('--pt-rheo-pos'), '50%')
  const gears = pop.querySelectorAll('.pt-rheo-gear')
  assert.equal(gears.length, 1)
  assert.equal(gears[0].disabled, true)
  assert.equal(gears[0].style.getPropertyValue('--pt-gear-position'), '50%')
  assert.match(gears[0].text, /中/)
  assert.match(pop.text, /固定 中/)
  assert.match(pop.text, /编排模式下思考等级由 Orca 自动管理/)
  assert.match(pop.text, /编排模式，规划与执行分阶段进行/)
  gears[0].click()
  slider.emit('keydown', { key: 'ArrowRight' })
  assert.equal(setOptionCalls, 0)
  trigger.click()
  assert.equal(trigger.getAttribute('aria-expanded'), 'false')
  picker.dispose()
})

test('instruments hide Orca native hover wrapper without nesting inside it', () => {
  const page = new DomNode('document')
  const shadow = new DomNode('shadow')
  page.root = shadow.root = true
  const card = new DomNode('div')
  card.className = 'native-chat-composer-card'
  const ctxSlot = new DomNode('div')
  ctxSlot.setAttribute('data-composer-control', 'context')
  const hoverWrap = new DomNode('div')
  hoverWrap.className = 'flex'
  const nativeCtx = new DomNode('button')
  nativeCtx.setAttribute('data-native-chat-context-usage', '44')
  hoverWrap.appendChild(nativeCtx)
  ctxSlot.appendChild(hoverWrap)
  card.appendChild(ctxSlot)
  page.appendChild(card)

  const document = Object.assign(page, {
    documentElement: new DomNode('html'),
    createElement: (tag: string) => new DomNode(tag),
    createElementNS: (_ns: string, tag: string) => new DomNode(tag)
  })
  const ctx = {
    ensureShadow: () => shadow,
    clampCoords: (left: number, top: number) => ({ left, top }),
    makeEl: (tag: string, cls: string, text = '') => Object.assign(new DomNode(tag), { className: cls, textContent: text }),
    setCurrentCard: () => {},
    closePopover: () => {},
    callHost: async () => ({ ok: true })
  }
  const sandbox = vm.createContext({ document })
  loadScripts(sandbox, 'composer-instruments', 'chat-styles')
  assert.match(sandbox.__orcaPtStyles.PAGE_CSS, /\[data-orca-pt-native-context-hidden="1"\].*display: none !important/)

  const tel = { activeContext: { model: 'Orchestrator (Pro)', usedTokens: 345000, maxTokens: 512000, inputTokens: 5000, cacheReadTokens: 340000, outputTokens: 1200 } }
  const inst = sandbox.__orcaPtInstruments
  inst.renderComposerInstruments(tel, { enabled: true }, ctx)
  const box = ctxSlot.querySelector('.orca-pt-instruments')!
  assert.equal(box.parentElement, ctxSlot)
  assert.equal(hoverWrap.contains(box), false)
  assert.equal(hoverWrap.getAttribute('data-orca-pt-native-context-hidden'), '1')
  inst.renderComposerInstruments(tel, { enabled: true, composerContextRing: false }, ctx)
  assert.equal(hoverWrap.getAttribute('data-orca-pt-native-context-hidden'), null)
  inst.renderComposerInstruments(tel, { enabled: true, composerContextRing: true }, ctx)
  assert.equal(hoverWrap.getAttribute('data-orca-pt-native-context-hidden'), '1')
  inst.disposeComposerInstruments()
  assert.equal(hoverWrap.getAttribute('data-orca-pt-native-context-hidden'), null)
})

test('tooltip follows adjacent hosts immediately and ignores child pointerleave events', async () => {
  const page = new DomNode('document')
  const docEl = new DomNode('html')
  const shadow = new DomNode('shadow')
  page.root = shadow.root = true
  const btnA = Object.assign(new DomNode('button'), { getBoundingClientRect: () => ({ left: 100, right: 160, top: 700, bottom: 725, width: 60, height: 25 }) })
  btnA.setAttribute('data-pt-tip', '提示 A')
  const svgA = new DomNode('svg')
  btnA.appendChild(svgA)
  const btnB = Object.assign(new DomNode('button'), { getBoundingClientRect: () => ({ left: 300, right: 380, top: 700, bottom: 725, width: 80, height: 25 }) })
  btnB.setAttribute('data-pt-tip', '提示 B')
  const spanB = new DomNode('span')
  btnB.appendChild(spanB)
  page.append(btnA, btnB)

  const timers: Array<() => void> = []
  const document = Object.assign(page, { documentElement: docEl, createElement: (tag: string) => new DomNode(tag) })
  const sandbox = vm.createContext({
    document, Element: DomNode,
    window: { innerWidth: 1200, innerHeight: 800, setTimeout: (fn: () => void) => { timers.push(fn); return timers.length }, addEventListener() {}, removeEventListener() {} },
    clearTimeout() {}
  })
  loadScripts(sandbox, 'tooltip')
  const stop = sandbox.__orcaPtTooltip.install(document, () => shadow, () => false)
  page.emit('pointerover', { composedPath: () => [svgA, btnA] })
  timers.shift()?.()
  const tip = shadow.querySelector('.pt-tip-pop')!
  assert.equal(tip.textContent, '提示 A')
  svgA.emit('pointerleave')
  page.emit('pointerleave', { target: svgA })
  assert.equal(tip.isConnected, true)
  page.emit('pointerover', { composedPath: () => [spanB, btnB] })
  assert.equal(tip.textContent, '提示 B')
  assert.equal((tip.style as { left?: string }).left, '240px')
  stop?.()
})

function varint(value: number): Buffer {
  const bytes: number[] = []
  while (value >= 128) { bytes.push((value & 127) | 128); value >>>= 7 }
  return Buffer.from([...bytes, value])
}

function wire(field: number, value: number | string | Buffer): Buffer {
  if (typeof value === 'number') return Buffer.concat([varint(field * 8), varint(value)])
  const bytes = typeof value === 'string' ? Buffer.from(value) : value
  return Buffer.concat([varint(field * 8 + 2), varint(bytes.length), bytes])
}

function makeGenRow(opts: {
  slug: string; model: string; modelEnum: number; execEnum?: number;
  inTok: number; cacheTok: number; outTok: number; winUsed: number; winMax: number; step: number; turn: string
}): Buffer {
  const usage = Buffer.concat([wire(2, opts.inTok), wire(5, opts.cacheTok), wire(3, opts.outTok)])
  const win = wire(9, wire(10, Buffer.concat([wire(1, opts.winUsed), wire(4, opts.winMax)])))
  const chat = Buffer.concat([wire(3, opts.modelEnum), usage ? wire(4, usage) : Buffer.alloc(0), win, wire(11, wire(1, 1)), wire(12, wire(1, 2)), wire(19, opts.slug), wire(21, opts.model)])
  return Buffer.concat([
    wire(1, chat),
    wire(2, opts.step),
    ...(opts.execEnum ? [wire(3, wire(60, wire(1, opts.execEnum)))] : []),
    wire(4, opts.turn)
  ])
}

test('SQLite pairs stripped-plannerConfig Antigravity Orchestrator partner without crossing normal turns', () => {
  const tmpHome = mkdtempSync(path.join(os.tmpdir(), 'orca-pt-orch-pair-'))
  try {
    const convDir = path.join(tmpHome, '.gemini', 'antigravity-cli', 'conversations')
    mkdirSync(convDir, { recursive: true })
    const dbPath = path.join(convDir, 'conv-orch.db')
    const now = new Date(2026, 11, 4, 20).getTime()
    const db = new DatabaseSync(dbPath)
    try {
      db.exec('CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY, data BLOB); CREATE TABLE steps(idx INTEGER PRIMARY KEY, metadata BLOB)')
      const insG = db.prepare('INSERT INTO gen_metadata VALUES(?, ?)')
      const insS = db.prepare('INSERT INTO steps VALUES(?, ?)')
      const rows = [
        makeGenRow({ slug: 'gemini-2.5-pro', model: 'Gemini 2.5 Pro (High)', modelEnum: 1417, inTok: 1000, cacheTok: 9000, outTok: 200, winUsed: 12000, winMax: 512000, step: 0, turn: 'old-normal' }),
        makeGenRow({ slug: 'gemini-flash-worker-agy', model: 'Gemini 2.5 Flash-Lite (Orchestrator)', modelEnum: 1669, inTok: 2700, cacheTok: 270300, outTok: 900, winUsed: 295000, winMax: 512000, step: 1, turn: 'turn-exec' }),
        makeGenRow({ slug: 'gemini-pro-orchestrator', model: 'Orchestrator (Pro)', modelEnum: 1537, execEnum: 1669, inTok: 4800, cacheTok: 340200, outTok: 1100, winUsed: 353000, winMax: 512000, step: 2, turn: 'turn-plan' })
      ]
      rows.forEach((blob, i) => {
        insG.run(i, blob)
        insS.run(i, wire(1, wire(1, Math.floor(now / 1000) + i)))
      })
    } finally { db.close() }
    utimesSync(dbPath, new Date(now), new Date(now))

    const sampler = createSpeedSampler()
    const summary = sampler.summarizeSpeed(tmpHome, now + 5000, { sessionId: 's1', provider: 'antigravity', conversationId: 'conv-orch' })
    assert.equal(summary.activeContext?.model, 'Orchestrator (Pro)')
    assert.equal(summary.activeContext?.usedTokens, 353000)
    assert.equal(summary.activeContext?.maxTokens, 512000)
    assert.deepEqual(
      summary.activeContext?.models?.map(({ shortName, role, isCurrent, usedTokens }) => [shortName, role, isCurrent, usedTokens]),
      [['Orchestrator (Pro)', 'planner', true, 353000], ['Gemini 2.5 Flash-Lite', 'execution', false, 295000]]
    )

    // Intervening normal turn blocks pairing earlier Orchestrator rows across the boundary
    const db2Path = path.join(convDir, 'conv-split.db')
    const db2 = new DatabaseSync(db2Path)
    try {
      db2.exec('CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY, data BLOB); CREATE TABLE steps(idx INTEGER PRIMARY KEY, metadata BLOB)')
      const insG = db2.prepare('INSERT INTO gen_metadata VALUES(?, ?)')
      const rows = [
        makeGenRow({ slug: 'gemini-flash-worker-agy', model: 'Gemini 2.5 Flash-Lite (Orchestrator)', modelEnum: 1669, inTok: 1000, cacheTok: 50000, outTok: 400, winUsed: 55000, winMax: 512000, step: 0, turn: 't0' }),
        makeGenRow({ slug: 'gemini-2.5-pro', model: 'Gemini 2.5 Pro (High)', modelEnum: 1532, inTok: 1000, cacheTok: 10000, outTok: 200, winUsed: 12000, winMax: 512000, step: 1, turn: 't1' }),
        makeGenRow({ slug: 'gemini-pro-orchestrator', model: 'Orchestrator (Pro)', modelEnum: 1537, execEnum: 1669, inTok: 2000, cacheTok: 80000, outTok: 500, winUsed: 85000, winMax: 512000, step: 2, turn: 't2' })
      ]
      rows.forEach((blob, i) => insG.run(i, blob))
    } finally { db2.close() }
    utimesSync(db2Path, new Date(now + 1000), new Date(now + 1000))

    const splitSummary = sampler.summarizeSpeed(tmpHome, now + 5000, { sessionId: 's2', provider: 'antigravity', conversationId: 'conv-split' })
    assert.equal(splitSummary.activeContext?.model, 'Orchestrator (Pro)')
    assert.equal(splitSummary.activeContext?.models, undefined)

    // Switching between different Orchestrator planners (Carbon -> Neon sharing Hydrogen 1669) must not inherit Carbon's old execution row
    const db3Path = path.join(convDir, 'conv-mode-switch.db')
    const db3 = new DatabaseSync(db3Path)
    try {
      db3.exec('CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY, data BLOB); CREATE TABLE steps(idx INTEGER PRIMARY KEY, metadata BLOB)')
      const insG = db3.prepare('INSERT INTO gen_metadata VALUES(?, ?)')
      const rows = [
        makeGenRow({ slug: 'gemini-flash-worker-agy', model: 'Gemini 2.5 Flash-Lite (Orchestrator)', modelEnum: 1669, inTok: 2000, cacheTok: 320000, outTok: 900, winUsed: 322882, winMax: 512000, step: 0, turn: 'carbon-exec' }),
        makeGenRow({ slug: 'gemini-pro-orchestrator', model: 'Orchestrator (Carbon)', modelEnum: 1536, inTok: 1500, cacheTok: 330000, outTok: 600, winUsed: 335000, winMax: 512000, step: 1, turn: 'carbon-plan' }),
        makeGenRow({ slug: 'gemini-pro-orchestrator', model: 'Orchestrator (Pro)', modelEnum: 1537, execEnum: 1669, inTok: 2500, cacheTok: 360000, outTok: 800, winUsed: 364897, winMax: 512000, step: 2, turn: 'neon-plan' })
      ]
      rows.forEach((blob, i) => insG.run(i, blob))
    } finally { db3.close() }
    utimesSync(db3Path, new Date(now + 2000), new Date(now + 2000))

    const switchSummary = sampler.summarizeSpeed(tmpHome, now + 5000, { sessionId: 's3', provider: 'antigravity', conversationId: 'conv-mode-switch' })
    assert.equal(switchSummary.activeContext?.model, 'Orchestrator (Pro)')
    assert.equal(switchSummary.activeContext?.models, undefined)
  } finally { rmSync(tmpHome, { recursive: true, force: true }) }
})

test('sessionInspector enforces workspace ownership on identity fallback, explicit sessions, and corrupt records', async () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'orca-pt-ws-match-'))
  try {
    const dbPath = path.join(tmpDir, 'agent-session-domain.db')
    const db = new DatabaseSync(dbPath)
    try {
      db.exec(`
        CREATE TABLE journal_chat_state (session_id TEXT, workspace_id TEXT, last_activity_at INTEGER, last_sequence INTEGER);
        CREATE TABLE journal_items (session_id TEXT, sequence INTEGER, kind TEXT, lifecycle_state TEXT, turn_completed_at INTEGER, payload_json TEXT);
        CREATE TABLE agent_session_records (session_id TEXT PRIMARY KEY, record_json TEXT);
      `)
      const insState = db.prepare('INSERT INTO journal_chat_state VALUES (?, ?, ?, ?)')
      const insRec = db.prepare('INSERT INTO agent_session_records VALUES (?, ?)')
      insState.run('sess-berth', '1d4cc02c-684c-4158-a622-f9049a2eae51::/workspace/berth', 100, 1)
      insRec.run('sess-berth', JSON.stringify({ provider: 'antigravity', conversationName: 'berth chat', location: { workspaceId: '1d4cc02c-684c-4158-a622-f9049a2eae51::/workspace/berth' }, providerHandleChain: [{ linkId: 'conv-berth-123456' }] }))
      insState.run('', '1d4cc02c-684c-4158-a622-f9049a2eae51::/workspace/berth', 500, 1)
      insState.run('   ', '1d4cc02c-684c-4158-a622-f9049a2eae51::/workspace/berth', 510, 1)
      insState.run('sess-extra', 'extra-uuid::/workspace/berth-extra', 300, 1)
      insRec.run('sess-extra', JSON.stringify({ provider: 'antigravity', conversationName: 'extra chat', location: { workspaceId: 'extra-uuid::/workspace/berth-extra' } }))
      insState.run('sess-other', 'other-uuid::/workspace/liandianqi', 200, 1)
      insRec.run('sess-other', JSON.stringify({ provider: 'antigravity', conversationName: 'other chat', location: { workspaceId: 'other-uuid::/workspace/liandianqi' } }))
      insState.run('sess-missing-rec', 'other-uuid::/workspace/liandianqi', 210, 1)
      insState.run('sess-corrupt-rec', 'other-uuid::/workspace/liandianqi', 220, 1)
      insRec.run('sess-corrupt-rec', '{broken-json')
      insState.run('sess-omit-loc', 'other-uuid::/workspace/liandianqi', 230, 1)
      insRec.run('sess-omit-loc', JSON.stringify({ provider: 'antigravity', conversationName: 'no location' }))
      insState.run('sess-no-ws', '', 240, 1)
      insRec.run('sess-no-ws', JSON.stringify({ provider: 'antigravity', conversationName: 'unowned' }))
      insState.run('sess-conflict', 'other-uuid::/workspace/liandianqi', 250, 1)
      insRec.run('sess-conflict', JSON.stringify({ provider: 'antigravity', conversationName: 'conflict', location: { workspaceId: '1d4cc02c-684c-4158-a622-f9049a2eae51::/workspace/berth' } }))
      for (let i = 0; i < 65; i += 1) insState.run('\u00a0\u3000\ufeff\t\n\r ', '1d4cc02c-684c-4158-a622-f9049a2eae51::/workspace/berth', 600 + i, 1)
    } finally { db.close() }

    const inspector = createSessionInspector({ dbPath, homeDir: tmpDir, mockMode: false })
    const berthIdentity = 'identity:wt2:local:7a275576-ef7d-446f-89cb-1a3e85534d9e'
    const matched = inspector.inspectSession('', berthIdentity, 'C:\\DEVELOP\\BERTH\\')
    assert.equal(matched?.sessionId, 'sess-berth')
    assert.equal(matched?.title, 'berth chat')
    assert.equal(inspector.inspectSession('', 'identity:wt2:local:unknown', '/workspace/berth-extra')?.sessionId, 'sess-extra')
    assert.equal(inspector.inspectSession('', 'identity:wt2:local:unknown', '/workspace/nowhere'), null)
    assert.equal(inspector.inspectSession('', '   ', '  ')?.sessionId, 'sess-extra')
    for (const crossId of ['sess-other', 'sess-missing-rec', 'sess-corrupt-rec', 'sess-omit-loc', 'sess-no-ws', 'sess-conflict']) {
      assert.equal(inspector.inspectSession(crossId, berthIdentity, '/workspace/berth'), null)
    }

    let listMode: 'throw' | 'malformed' | 'ok' = 'throw'
    async function callWsHost(method: 'workspace.readContext'): Promise<HostResult<'workspace.readContext'>>
    async function callWsHost(method: 'workspace.list', params?: HostParams<'workspace.list'>): Promise<HostResult<'workspace.list'>>
    async function callWsHost(method: 'workspace.readContext' | 'workspace.list', _params?: HostParams<'workspace.list'>) {
      if (method === 'workspace.readContext') return { workspaceId: berthIdentity, displayName: 'berth', branch: 'main', terminals: [] }
      if (listMode === 'throw') throw new Error('truncated list failure')
      if (listMode === 'malformed') return JSON.parse('{}')
      return { workspaces: [{ id: berthIdentity, kind: 'worktree', name: 'berth', path: '/workspace/berth', branch: 'main', hostId: 'local' }], truncated: false }
    }
    const mockOrca: WorkspaceHostApi = { host: { call: callWsHost } }

    const degradedWs = await readWorkspaceSummaryHost(mockOrca)
    assert.equal(degradedWs.workspaceId, berthIdentity)
    const blockedCross = await resolveSnapshotSession(mockOrca, degradedWs, 'sess-other', inspector.inspectSession)
    assert.equal(blockedCross.sessionId, '')
    assert.equal(blockedCross.activeSession, null)

    listMode = 'malformed'
    const malformedWs = await readWorkspaceSummaryHost(mockOrca)
    assert.equal(malformedWs.workspaceId, berthIdentity)
    const blockedMalformed = await resolveSnapshotSession(mockOrca, malformedWs, 'sess-other', inspector.inspectSession)
    assert.equal(blockedMalformed.sessionId, '')
    assert.equal(blockedMalformed.activeSession, null)

    listMode = 'ok'
    const fullWs = await readWorkspaceSummaryHost(mockOrca)
    assert.equal(fullWs.path, '/workspace/berth')
    const switchedToBerth = await resolveSnapshotSession(mockOrca, fullWs, 'sess-conflict', inspector.inspectSession)
    assert.equal(switchedToBerth.sessionId, '')
    assert.equal(switchedToBerth.activeSession?.sessionId, 'sess-berth')
  } finally { rmSync(tmpDir, { recursive: true, force: true }) }
})

test('chat enhancer orders sequence checks before workspace resync and respects window focus', () => {
  const calls: string[] = []
  const forwarded: Array<{ seq?: number; telemetry?: { activeContext?: { sessionId?: string } } }> = []
  const renderedCtx: Array<string | undefined> = []
  const winListeners = new Map<string, () => void>()
  let activeTabId = 'structured-agent-session-sess-berth'
  let hasFocus = true
  let onMutation: ((records: Array<{ target: unknown }>) => void) | null = null
  const tab = new DomNode('div')
  tab.setAttribute('data-testid', 'sortable-tab')
  tab.setAttribute('data-active', 'true')
  tab.getAttribute = (k: string) => k === 'data-active' ? 'true' : k === 'data-tab-id' ? activeTabId : null
  const page = new DomNode('document')
  page.root = true
  const body = new DomNode('body')
  const root = new DomNode('div')
  root.setAttribute('id', 'root')
  body.appendChild(root)
  page.appendChild(body)
  const noop = () => {}
  const docEl = new DomNode('html')
  const head = new DomNode('head')
  const sandbox = vm.createContext({
    setTimeout, clearTimeout,
    window: {
      location: { href: 'file:///app.html', protocol: 'file:' }, setTimeout, clearTimeout,
      addEventListener: (ev: string, fn: () => void) => { winListeners.set(ev, fn) },
      removeEventListener: (ev: string, fn: () => void) => { if (winListeners.get(ev) === fn) winListeners.delete(ev) },
      top: null
    },
    location: { href: 'file:///app.html', protocol: 'file:' },
    Element: DomNode,
    getComputedStyle: () => ({ getPropertyValue: () => '' }),
    document: Object.assign(page, {
      documentElement: docEl, head, body, activeElement: null, hasFocus: () => hasFocus,
      getElementById: (id: string) => id === 'root' ? root : null,
      querySelectorAll: () => [],
      querySelector: (sel: string) => sel.includes('sortable-tab') ? tab : null,
      addEventListener: noop, removeEventListener: noop,
      createElement: (tag: string) => new DomNode(tag),
      createElementNS: (_ns: string, tag: string) => new DomNode(tag)
    }),
    MutationObserver: class {
      cb: (records: Array<{ target: unknown }>) => void
      constructor(cb: (records: Array<{ target: unknown }>) => void) { this.cb = cb }
      observe(target: unknown) { if (target === root || target === body) onMutation = this.cb }
      disconnect() {}
    },
    __orcaPtDom: { updateComposerAndStatusBar: (tel?: { activeContext?: { sessionId?: string } }) => { renderedCtx.push(tel?.activeContext?.sessionId) } },
    __orcaPtWorkspace: { updateSnapshot: (snap: { seq?: number; telemetry?: { activeContext?: { sessionId?: string } } }) => { forwarded.push(snap) }, syncNavEntries: noop },
    __orcaPowertoolsHost: (raw: string) => {
      const { id, op, payload } = JSON.parse(raw)
      if (op === 'activeSession') calls.push(payload.sessionId)
      sandbox.__orcaPowertoolsReceive(id, { ok: true })
    }
  })
  sandbox.window.top = sandbox.window
  try {
    vm.runInContext(readFileSync(path.join(PLUGIN_ROOT, 'injected/chat-enhancer.js'), 'utf8'), sandbox)
    hasFocus = false
    sandbox.__orcaPowertoolsBoot({ allowedUrls: ['file:///app.html'] }, null)
    assert.deepEqual(calls, [])
    sandbox.__orcaPowertoolsUpdateSnapshot({ seq: 52, workspace: { workspaceId: 'ws-berth', path: '/workspace/berth' }, activeSession: { sessionId: 'sess-other' } })
    sandbox.__orcaPowertoolsUpdateSnapshot({ seq: 51, workspace: { workspaceId: 'ws-berth', path: '/workspace/berth' }, activeSession: { sessionId: 'sess-berth' } })
    assert.deepEqual(calls, [])
    assert.equal(forwarded.length, 0)
    hasFocus = true
    winListeners.get('focus')?.()
    assert.deepEqual(calls, ['sess-berth'])

    sandbox.__orcaPowertoolsDispose()
    calls.length = 0; forwarded.length = 0; renderedCtx.length = 0
    vm.runInContext(readFileSync(path.join(PLUGIN_ROOT, 'injected/chat-enhancer.js'), 'utf8'), sandbox)
    sandbox.__orcaPowertoolsBoot({ allowedUrls: ['file:///app.html'] }, null)
    assert.deepEqual(calls, ['sess-berth'])

    sandbox.__orcaPowertoolsUpdateSnapshot({ seq: 4, workspace: { workspaceId: 'ws-berth', path: '/workspace/berth' }, activeSession: { sessionId: 'sess-berth' } })
    assert.equal(calls.length, 1)
    assert.equal(forwarded.at(-1)?.seq, 4)

    sandbox.__orcaPowertoolsUpdateSnapshot({ seq: 3, workspace: { workspaceId: 'ws-other', path: 'C:/other' }, activeSession: null })
    assert.equal(calls.length, 1)
    assert.equal(forwarded.length, 1)

    sandbox.__orcaPowertoolsUpdateSnapshot({ seq: 5, workspace: { workspaceId: 'ws-berth', path: '/workspace/berth' }, activeSession: null })
    sandbox.__orcaPowertoolsUpdateSnapshot({ seq: 6, workspace: { workspaceId: 'ws-berth', path: '/workspace/berth' }, activeSession: null })
    assert.deepEqual(calls, ['sess-berth', 'sess-berth'])

    sandbox.__orcaPowertoolsUpdateSnapshot({ seq: 7, workspace: { workspaceId: 'ws-new', path: '/workspace/berth' }, activeSession: null })
    sandbox.__orcaPowertoolsUpdateSnapshot({ seq: 8, workspace: { workspaceId: 'ws-new', path: '/workspace/berth' }, activeSession: null })
    sandbox.__orcaPowertoolsUpdateSnapshot({ seq: 9, workspace: { workspaceId: 'ws-new', path: '/workspace/berth' }, activeSession: { sessionId: 'sess-berth' } })
    assert.deepEqual(calls, ['sess-berth', 'sess-berth', 'sess-berth'])

    hasFocus = false
    sandbox.__orcaPowertoolsUpdateSnapshot({ seq: 11, workspace: { workspaceId: 'ws-new', path: '/workspace/berth' }, activeSession: null })
    assert.equal(calls.length, 3)
    sandbox.__orcaPowertoolsUpdateSnapshot({ seq: 12, workspace: { workspaceId: 'ws-new', path: '/workspace/berth' }, activeSession: { sessionId: 'sess-other' } })
    assert.equal(calls.length, 3)
    sandbox.__orcaPowertoolsUpdateSnapshot({ seq: 10, workspace: { workspaceId: 'ws-new', path: '/workspace/berth' }, activeSession: { sessionId: 'sess-berth' } })
    assert.equal(forwarded.at(-1)?.seq, 11)

    hasFocus = true
    winListeners.get('focus')?.()
    assert.deepEqual(calls, ['sess-berth', 'sess-berth', 'sess-berth', 'sess-berth'])

    sandbox.__orcaPowertoolsUpdateSnapshot({ seq: 13, workspace: { workspaceId: 'ws-new', path: '/workspace/berth' }, activeSession: { sessionId: 'sess-other' } })
    sandbox.__orcaPowertoolsUpdateSnapshot({ seq: 14, workspace: { workspaceId: 'ws-new', path: '/workspace/berth' }, activeSession: { sessionId: 'sess-other' } })
    assert.equal(calls.length, 5)

    activeTabId = 'terminal-1'
    onMutation?.([{ target: tab }])
    const fwdBeforeTerm = forwarded.length
    sandbox.__orcaPowertoolsUpdateSnapshot({ seq: 10, workspace: { workspaceId: 'ws-new', path: '/workspace/berth' }, activeSession: null, telemetry: { activeContext: { sessionId: 'sess-berth', usedTokens: 999 } } })
    assert.equal(forwarded.length, fwdBeforeTerm)
    sandbox.__orcaPowertoolsUpdateSnapshot({ seq: 15, workspace: { workspaceId: 'ws-new', path: '/workspace/berth' }, activeSession: null, telemetry: { activeContext: { sessionId: 'sess-berth', usedTokens: 999 } } })
    assert.equal(forwarded.at(-1)?.seq, 15)
    assert.equal(forwarded.at(-1)?.telemetry?.activeContext, undefined)
    sandbox.__orcaPowertoolsUpdateTelemetry({ activeContext: { sessionId: 'sess-berth', usedTokens: 888 } })
    assert.equal(renderedCtx.at(-1), undefined)

    activeTabId = 'structured-agent-session-sess-new'
    onMutation?.([{ target: tab }])
    const callsAfterSwitch = calls.length
    sandbox.__orcaPowertoolsUpdateSnapshot({ seq: 17, workspace: { workspaceId: 'ws-new', path: '/workspace/berth' }, activeSession: { sessionId: 'sess-old' } })
    assert.equal(calls.length, callsAfterSwitch + 1)
    sandbox.__orcaPowertoolsUpdateSnapshot({ seq: 16, workspace: { workspaceId: 'ws-new', path: '/workspace/berth' }, activeSession: { sessionId: 'sess-new' } })
    assert.equal(forwarded.at(-1)?.seq, 15)
  } finally {
    sandbox.__orcaPowertoolsDispose()
    assert.equal(winListeners.has('focus'), false)
  }
})
