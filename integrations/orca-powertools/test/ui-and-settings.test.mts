import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import test, { type TestContext } from 'node:test'
import vm from 'node:vm'
import { CLAUDE_FULL_PRESET, DEFAULT_SETTINGS, RESPECTFUL_DEFAULTS_PRESET } from '../src/protocol.ts'
import { buildDotMatrixBar, buildMiniQuotaPill, buildPaceProgressBar } from '../src/panel-charts.ts'
import { createQuotaView, createReviewView } from '../src/panel-extra-tabs.ts'
import { createOverviewView, type OverviewUiState } from '../src/panel-overview-tab.ts'
import { bootstrapHtmlPanel, isValidOverviewSnapshot } from '../src/panel.ts'
import type { QuotaWindowPill } from '../src/protocol.ts'
import { mergeSettings, pickExtendedPrefs } from '../src/worker-prefs.ts'

test('respectful defaults, presets, and extended preference serialization', () => {
  assert.equal(DEFAULT_SETTINGS.enabled, true)
  assert.equal(DEFAULT_SETTINGS.composerSpeedPill, true)
  assert.equal(DEFAULT_SETTINGS.statusBarQuotas, true)
  assert.equal(DEFAULT_SETTINGS.sleekScrollbar, true)

  assert.equal(DEFAULT_SETTINGS.claudeModelPicker, false)
  assert.equal(DEFAULT_SETTINGS.autoExpandReasoning, false)
  assert.equal(DEFAULT_SETTINGS.selectionTranslateFab, false)
  assert.equal(DEFAULT_SETTINGS.translateConsent, false)
  assert.equal(DEFAULT_SETTINGS.translateMode, 'replace')
  assert.equal('claudeChatTheme' in DEFAULT_SETTINGS, false)
  assert.equal('globalFontOverride' in DEFAULT_SETTINGS, false)
  assert.equal('autoCollapseProcess' in DEFAULT_SETTINGS, false)

  const fullApplied = mergeSettings({ ...DEFAULT_SETTINGS, ...CLAUDE_FULL_PRESET })
  assert.equal(fullApplied.claudeModelPicker, true)
  assert.equal(fullApplied.autoExpandReasoning, true)
  assert.equal(fullApplied.translateConsent, false)

  const reverted = mergeSettings({ ...fullApplied, ...RESPECTFUL_DEFAULTS_PRESET })
  assert.equal(reverted.claudeModelPicker, false)
  assert.equal(reverted.autoExpandReasoning, false)
  assert.equal(reverted.composerSpeedPill, true)

  const ext = pickExtendedPrefs(fullApplied)
  assert.equal(ext.enabled, true)
  assert.equal(ext.claudeModelPicker, true)
  assert.equal(ext.autoExpandReasoning, true)
  assert.equal(ext.translateMode, 'replace')
  assert.equal(ext.migratedManifestV1, true)
})

test('chat styles preserve native Agent output and expand-all reasoning covers settled & active turns', () => {
  const stylesCode = readFileSync(path.resolve(import.meta.dirname, '..', 'injected', 'chat-styles.js'), 'utf8')
  const enhancerCode = readFileSync(path.resolve(import.meta.dirname, '..', 'injected', 'chat-enhancer.js'), 'utf8')
  const domCode = readFileSync(path.resolve(import.meta.dirname, '..', 'injected', 'chat-dom.js'), 'utf8')

  for (const forbidden of ['data-orca-pt-slot-hidden', 'data-orca-pt-step-hidden', '.native-chat-appearance', '#c5c3bc', '.orca-pt-code-head', '.orca-pt-file-pill', '.orca-pt-worker-card']) {
    assert.equal(stylesCode.includes(forbidden), false, `Found forbidden output-tampering token ${forbidden} in chat-styles.js`)
    assert.equal(domCode.includes(forbidden), false, `Found forbidden output-tampering token ${forbidden} in chat-dom.js`)
  }
  assert.equal(stylesCode.includes('.orca-pt-reasoning-zh { font-family: var(--chat-font-family, inherit); font-size: var(--chat-font-size,'), true)
  assert.equal(stylesCode.includes('font-size: var(--text-xs, 11px);'), true)
  assert.equal(stylesCode.includes('::-webkit-scrollbar-button'), true)
  assert.equal(stylesCode.includes('scrollbar-width'), false)
  assert.equal(enhancerCode.includes('handleScroll'), false)
  assert.equal(enhancerCode.includes('autoCollapseProcess'), false)
})

class MiniDomEl {
  tagName: string
  className = ''
  dataset: Record<string, string> = {}
  hidden = false
  style = { getPropertyValue: (key: string) => this.attrs.get('style:' + key),
    setProperty: (key: string, value: string) => this.attrs.set('style:' + key, value) }
  attrs = new Map<string, string>()
  children: MiniDomEl[] = []
  parentNode: MiniDomEl | null = null
  listeners = new Map<string, Array<(ev: { stopPropagation(): void }) => void>>()
  appendCount = 0
  focusedCount = 0
  private _text = ''
  constructor(tag = 'div', cls = '', text = '') {
    this.tagName = tag.toUpperCase()
    this.className = cls
    this._text = text
  }
  get textContent() {
    return this.children.length > 0 ? this.children.map((c) => c.textContent).join('\n') : this._text
  }
  set textContent(v: string) {
    this._text = String(v ?? '')
    this.children = []
  }
  descendants(): MiniDomEl[] { return [this, ...this.children.flatMap((child) => child.descendants())] }
  click() { for (const listener of this.listeners.get('click') ?? []) listener({ stopPropagation() {} }) }
  get innerText() { return this.textContent }
  get childNodes() { return this.children }
  get classList() {
    const self = this
    return {
      contains: (c: string) => self.className.split(/\s+/).includes(c),
      add: (...names: string[]) => {
        const parts = self.className.split(/\s+/).filter(Boolean)
        for (const name of names) if (!parts.includes(name)) parts.push(name)
        self.className = parts.join(' ')
      },
      remove: (c: string) => {
        self.className = self.className.split(/\s+/).filter((x) => x && x !== c).join(' ')
      }
    }
  }
  get firstElementChild() { return this.children[0] || null }
  get lastElementChild() { return this.children[this.children.length - 1] || null }
  focus() { this.focusedCount += 1 }
  get nextElementSibling() {
    if (!this.parentNode) return null
    const idx = this.parentNode.children.indexOf(this)
    return idx >= 0 && idx + 1 < this.parentNode.children.length ? this.parentNode.children[idx + 1] : null
  }
  setAttribute(k: string, v: string) { this.attrs.set(k, String(v)) }
  getAttribute(k: string) { return this.attrs.has(k) ? this.attrs.get(k)! : null }
  hasAttribute(k: string) { return this.attrs.has(k) }
  removeAttribute(k: string) { this.attrs.delete(k) }
  append(...nodes: MiniDomEl[]) { for (const n of nodes) this.appendChild(n) }
  appendChild(n: MiniDomEl) { this.appendCount += 1; n.parentNode = this; this.children.push(n); return n }
  prepend(n: MiniDomEl) { n.parentNode = this; this.children.unshift(n) }
  after(n: MiniDomEl) {
    if (!this.parentNode) return
    const idx = this.parentNode.children.indexOf(this)
    n.parentNode = this.parentNode
    this.parentNode.children.splice(idx + 1, 0, n)
  }
  replaceChildren(...nodes: MiniDomEl[]) {
    this.children = []
    for (const n of nodes) this.appendChild(n)
  }
  remove() {
    if (!this.parentNode) return
    this.parentNode.children = this.parentNode.children.filter((c) => c !== this)
    this.parentNode = null
  }
  addEventListener(type: string, fn: (ev: { stopPropagation(): void }) => void) {
    const list = this.listeners.get(type) || []
    list.push(fn)
    this.listeners.set(type, list)
  }
  removeEventListener(type: string, fn: (ev: { stopPropagation(): void }) => void) {
    this.listeners.set(type, (this.listeners.get(type) ?? []).filter((listener) => listener !== fn))
  }
  matches(sel: string): boolean {
    const parts = sel.split(',').map((s) => s.trim())
    return parts.some((s) => {
      if (s.includes(':scope >')) return this.matches(s.replace(':scope >', '').trim())
      if (s.includes(':not([data-orca-pt-owned="1"])') && this.getAttribute('data-orca-pt-owned') === '1') return false
      if (!s.includes(':not([data-orca-pt-owned="1"])') && s.includes('[data-orca-pt-owned="1"]') && this.getAttribute('data-orca-pt-owned') !== '1') return false
      const base = s.replace(/:not\([^)]+\)/g, '').replace(/\[data-orca-pt-owned="1"\]/g, '').trim()
      if (!base && s.includes('[data-orca-pt-owned="1"]')) return this.getAttribute('data-orca-pt-owned') === '1'
      if (!base.includes('[') && base.includes(' ')) {
        const [pSel, cSel] = base.split(/\s+/)
        return this.matches(cSel) && Boolean(this.parentNode?.closest(pSel))
      }
      if (base === 'button[class*="group/reasoning"][aria-expanded="true"]') {
        return this.tagName === 'BUTTON' && this.className.includes('group/reasoning') && this.getAttribute('aria-expanded') === 'true'
      }
      if (base === 'button[class*="group/reasoning"]') {
        return this.tagName === 'BUTTON' && this.className.includes('group/reasoning')
      }
      if (base === 'div[class*="group/reasoning"]') {
        return this.tagName === 'DIV' && this.className.includes('group/reasoning')
      }
      if (base === '[data-native-chat-turn-activity="true"]') {
        return this.getAttribute('data-native-chat-turn-activity') === 'true'
      }
      if (base === '[data-slot="collapsible"]') {
        return this.getAttribute('data-slot') === 'collapsible'
      }
      if (base === '[data-slot="collapsible-content"]') {
        return this.getAttribute('data-slot') === 'collapsible-content'
      }
      if (base === '[data-native-chat-message-tone="faint"]') {
        return this.getAttribute('data-native-chat-message-tone') === 'faint'
      }
      if (base === 'button[data-slot="collapsible-trigger"]') {
        return this.tagName === 'BUTTON' && this.getAttribute('data-slot') === 'collapsible-trigger'
      }
      if (base === 'button') return this.tagName === 'BUTTON'
      if (base.startsWith('.orca-pt-reasoning-bar')) return this.className.includes('orca-pt-reasoning-bar')
      if (base.startsWith('.orca-pt-reasoning-zh')) return this.className.includes('orca-pt-reasoning-zh')
      if (base.startsWith('.orca-pt-composer-capsule')) return this.className.includes('orca-pt-composer-capsule')
      if (base === '.native-chat-markdown') return this.className.includes('native-chat-markdown')
      if (base === '.scrollbar-sleek') return this.className.includes('scrollbar-sleek')
      if (base === '[data-orca-pt-zh-active]') return this.hasAttribute('data-orca-pt-zh-active')
      if (base === '[data-orca-pt-bilingual-open]') return this.hasAttribute('data-orca-pt-bilingual-open')
      if (base === '[data-orca-pt-hidden-native]') return this.hasAttribute('data-orca-pt-hidden-native')
      if (base === 'p' || base === 'p, li') return this.tagName === 'P' || this.tagName === 'LI'
      if (base === 'li') return this.tagName === 'LI'
      if (base === 'div') return this.tagName === 'DIV'
      return false
    })
  }
  closest(sel: string): MiniDomEl | null {
    let cur: MiniDomEl | null = this
    while (cur) {
      if (cur.matches(sel)) return cur
      cur = cur.parentNode
    }
    return null
  }
  querySelectorAll(sel: string): MiniDomEl[] {
    const out: MiniDomEl[] = []
    const directOnly = sel.includes(':scope >')
    const walk = (node: MiniDomEl, depth: number) => {
      for (const c of node.children) {
        if (c.matches(sel)) out.push(c)
        if (!directOnly || depth === 0) walk(c, depth + 1)
      }
    }
    walk(this, 0)
    return out
  }
  querySelector(sel: string): MiniDomEl | null {
    return this.querySelectorAll(sel)[0] || null
  }
}

test('reasoning translator handles English vs Chinese blocks and dispose cleans shell enhancements', async () => {
  const rootDoc = new MiniDomEl('div')
  const capsule = new MiniDomEl('button', 'orca-pt-composer-capsule', '120 tok/s')
  capsule.setAttribute('data-orca-pt-owned', '1')
  rootDoc.appendChild(capsule)

  const enBtn = new MiniDomEl('button', 'group/reasoning')
  enBtn.setAttribute('aria-expanded', 'true')
  const enScroller = new MiniDomEl('div', 'scrollbar-sleek')
  const enBody = new MiniDomEl('div', 'native-chat-markdown')
  enBody.appendChild(new MiniDomEl('p', '', 'Investigating the worker lifecycle reveals a race condition during reconnect.'))
  enScroller.appendChild(enBody)
  rootDoc.append(enBtn, enScroller)

  const zhBtn = new MiniDomEl('button', 'group/reasoning')
  zhBtn.setAttribute('aria-expanded', 'true')
  const zhScroller = new MiniDomEl('div', 'scrollbar-sleek')
  const zhBody = new MiniDomEl('div', 'native-chat-markdown')
  zhBody.appendChild(new MiniDomEl('p', '', '正在核对本地插件配置文件和代理连接状态，请稍等确认完成。'))
  zhScroller.appendChild(zhBody)
  rootDoc.append(zhBtn, zhScroller)

  // Live popped-out "思考中" block without group/reasoning class or aria-expanded
  const liveBtn = new MiniDomEl('button', 'flex items-center', '思考中')
  liveBtn.setAttribute('data-slot', 'collapsible-trigger')
  const liveWrap = new MiniDomEl('div', 'collapsible-height-content')
  const livePara = new MiniDomEl('p', '', 'Target identifiers located within style rules confirm dead code elimination targets.')
  liveWrap.appendChild(livePara)
  rootDoc.append(liveBtn, liveWrap)

  const sb: Record<string, unknown> = {
    Element: MiniDomEl,
    HTMLElement: MiniDomEl,
    document: {
      querySelectorAll: (s: string) => rootDoc.querySelectorAll(s),
      querySelector: (s: string) => rootDoc.querySelector(s),
      createElement: (t: string) => new MiniDomEl(t)
    },
    window: { setTimeout, clearTimeout },
    setTimeout,
    clearTimeout,
    globalThis: {}
  }
  sb.globalThis = sb
  vm.runInNewContext(readFileSync(path.resolve(import.meta.dirname, '..', 'injected', 'chat-dom.js'), 'utf8'), sb)
  vm.runInNewContext(readFileSync(path.resolve(import.meta.dirname, '..', 'injected', 'reasoning-translate.js'), 'utf8'), sb)

  const domApi = (sb as { __orcaPtDom: { disposeDomEnhancements: () => void } }).__orcaPtDom
  const rtApi = (sb as {
    __orcaPtReasoningTranslate: {
      scanReasoningBlocks: (cfg: Record<string, unknown>, ctx: Record<string, unknown>) => void
      translateOpenReasoningNow: (cfg: Record<string, unknown>, ctx: Record<string, unknown>) => boolean
      dispose: () => void
    }
  }).__orcaPtReasoningTranslate

  const translatedInputs: string[] = []
  const ctx = {
    makeEl: (tag: string, cls?: string, text?: string) => new MiniDomEl(tag, cls || '', text || ''),
    isDisposed: () => false,
    callHost: async (op: string, payload: Record<string, unknown>) => {
      if (op === 'translate') {
        translatedInputs.push(String(payload.text || ''))
        return { ok: true, translatedText: '排查工作线程生命周期发现重连阶段存在竞态条件。' }
      }
      return { ok: true }
    }
  }

  const unauthCfg = { enabled: true, translateConsent: false, targetLang: 'zh-CN', translateMode: 'replace' }
  assert.equal(rtApi.translateOpenReasoningNow(unauthCfg, ctx), true)
  assert.equal(translatedInputs.length, 0)
  const consentBtn = enScroller.querySelector('.orca-pt-reasoning-bar button')
  const liveConsentBtn = liveWrap.querySelector('.orca-pt-reasoning-bar button')
  // 授权提示全局只出现一处：落在最新（手动触发）的英文思考块上，并写明外发目标
  assert.equal(consentBtn, null)
  assert.match(liveConsentBtn?.textContent || '', /授权并翻译/)
  assert.match(liveWrap.querySelector('.orca-pt-reasoning-bar')?.textContent || '', /Google 翻译 \/ 微软翻译/)
  assert.equal((liveConsentBtn?.focusedCount || 0) >= 1, true)

  rtApi.scanReasoningBlocks({ enabled: true, translateConsent: true, targetLang: 'zh-CN', translateMode: 'replace' }, ctx)
  await new Promise((r) => setTimeout(r, 20))

  assert.equal(translatedInputs.length, 2)
  assert.equal(enScroller.getAttribute('data-orca-pt-zh-active'), '1')
  assert.equal(liveWrap.getAttribute('data-orca-pt-zh-active'), '1')
  assert.equal(enScroller.querySelector('.orca-pt-reasoning-bar button')?.textContent, '显示原文')
  assert.equal(enScroller.querySelector('.orca-pt-reasoning-zh')?.textContent, '排查工作线程生命周期发现重连阶段存在竞态条件。')
  assert.equal(zhScroller.hasAttribute('data-orca-pt-zh-active'), false)

  // Regression: growing streaming paragraph retains translated fallback immediately while awaiting refreshed tail
  livePara.textContent = 'Target identifiers located within style rules confirm dead code elimination targets and streaming keeps growing smoothly.'
  rtApi.scanReasoningBlocks({ enabled: true, translateConsent: true, targetLang: 'zh-CN', translateMode: 'replace' }, ctx)
  assert.equal(liveWrap.getAttribute('data-orca-pt-zh-active'), '1')
  assert.equal(liveWrap.querySelector('.orca-pt-reasoning-zh')?.textContent, '排查工作线程生命周期发现重连阶段存在竞态条件。')

  // Regression: Orca Yp popped-out live thinking places <button class="absolute inset-0"> inside group/reasoning header (nextElementSibling === null)
  const ypRoot = new MiniDomEl('div')
  ypRoot.setAttribute('data-slot', 'collapsible')
  const ypHdr = new MiniDomEl('div', 'group/reasoning relative flex min-h-6')
  ypHdr.setAttribute('data-native-chat-turn-activity', 'true')
  ypHdr.setAttribute('data-state', 'open')
  const ypLabel = new MiniDomEl('span', '', '思考中')
  const ypBtn = new MiniDomEl('button', 'absolute inset-0 rounded-md')
  ypBtn.setAttribute('data-slot', 'collapsible-trigger')
  ypBtn.setAttribute('aria-expanded', 'true')
  ypHdr.append(ypLabel, ypBtn)
  const ypContent = new MiniDomEl('div', 'collapsible-height-content')
  ypContent.setAttribute('data-slot', 'collapsible-content')
  const ypScroller = new MiniDomEl('div', 'scrollbar-sleek')
  ypScroller.setAttribute('data-native-chat-message-tone', 'faint')
  const ypMd = new MiniDomEl('div', 'native-chat-markdown')
  const ypPara = new MiniDomEl('p', '', 'Evaluating Orca collapsible trigger placement inside live activity row.')
  ypMd.appendChild(ypPara)
  ypScroller.appendChild(ypMd)
  ypContent.appendChild(ypScroller)
  ypRoot.append(ypHdr, ypContent)
  rootDoc.appendChild(ypRoot)
  assert.equal(ypBtn.nextElementSibling, null)

  rtApi.scanReasoningBlocks({ enabled: true, translateConsent: true, targetLang: 'zh-CN', translateMode: 'replace' }, ctx)
  await new Promise((r) => setTimeout(r, 400))
  assert.equal(translatedInputs.includes('Evaluating Orca collapsible trigger placement inside live activity row.'), true)
  assert.equal(ypScroller.getAttribute('data-orca-pt-zh-active'), '1')
  assert.equal(ypScroller.querySelector('.orca-pt-reasoning-zh')?.textContent, '排查工作线程生命周期发现重连阶段存在竞态条件。')

  ypPara.textContent = 'Evaluating Orca collapsible trigger placement inside live activity row while streaming tokens append.'
  rtApi.scanReasoningBlocks({ enabled: true, translateConsent: true, targetLang: 'zh-CN', translateMode: 'replace' }, ctx)
  assert.equal(ypScroller.getAttribute('data-orca-pt-zh-active'), '1')
  assert.equal(ypScroller.querySelector('.orca-pt-reasoning-zh')?.textContent, '排查工作线程生命周期发现重连阶段存在竞态条件。')

  rtApi.dispose()
  domApi.disposeDomEnhancements()
  assert.equal(rootDoc.querySelector('.orca-pt-composer-capsule'), null)
  assert.equal(enScroller.hasAttribute('data-orca-pt-zh-active'), false)
})

const weeklyWindow = {
  label: 'weekly', windowKind: 'weekly', remainingPercent: 25, usedPercent: 75, tone: 'warn', resetText: '3 天后重置',
  pace: { dayIndex: 4, totalCycleDays: 7, expectedRemainingPercent: 50, deltaPercent: -25,
    status: 'fast', dailyBudgetPercent: 8, projectedDaysLeft: 1.2, isFinalDay: false }
} satisfies QuotaWindowPill

function withPanelDom(t: TestContext, extras?: { document: object; window: object; orca: object }) {
  const storage = new Map<string, string>()
  const docObj: { hidden?: boolean; visibilityState?: string } & Record<string, unknown> = {
    createElement: (tag: string) => new MiniDomEl(tag), createElementNS: (_ns: string, tag: string) => new MiniDomEl(tag),
    createTextNode: (value: string) => new MiniDomEl('#text', '', value), ...extras?.document
  }
  const globals = {
    document: docObj,
    window: { matchMedia: () => ({ matches: true }), ...extras?.window },
    ...(extras && { orca: extras.orca }),
    localStorage: { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => storage.set(key, value) }
  }
  for (const [key, value] of Object.entries(globals)) {
    const original = Object.getOwnPropertyDescriptor(globalThis, key)
    Object.defineProperty(globalThis, key, { configurable: true, value })
    t.after(() => original ? Object.defineProperty(globalThis, key, original) : Reflect.deleteProperty(globalThis, key))
  }
  const nodes = (node: HTMLElement | SVGSVGElement, cls: string): MiniDomEl[] => {
    assert.ok(node instanceof MiniDomEl)
    return node.descendants().filter((child) => child.classList.contains(cls))
  }
  return { nodes, storage, doc: docObj }
}

function sidebarSnapshot() {
  const at = Date.now()
  const raw = {
    workspace: { displayName: 'Berth', branch: 'main', path: '' }, cdp: { connected: true }, settings: DEFAULT_SETTINGS,
    updatedAt: at, agents: [{ id: 's1', sessionId: 's1', workspaceId: 'fixture-workspace', kind: 'chat', canSendMain: true,
      title: '面板任务', agent: 'codex', roleLabel: '主对话', startedAt: at, updatedAt: at, latestStepText: '', state: 'working' }], activeSession: { sessionId: 's1', title: '面板任务', provider: 'codex', sessionActive: true,
      phase: { phase: 'tool', label: '正在执行工具', detail: '检查', orbMode: 'tool', sinceAt: at, lastEventAt: at, turnStartedAt: at },
      layers: { runningToolCount: 1, activeSubagentCount: 0, activeParallelCount: 0 },
      plan: { doneCount: 1, totalCount: 2, updatedAt: at, steps: [{ title: '读取', status: 'done' }, { title: '检查', status: 'in_progress' }] },
      subagents: [{ id: 'sub', source: 'codex-agent', role: '审查', state: 'done', updatedAt: at }],
      recentTools: [{ name: '检查', summary: '读取结果', state: 'completed' }] },
    telemetry: { updatedAt: at, recentTpsSeries: [10, 25, 15], activeContext: { usedPercent: 37 }, latestTps: 15, latestCacheHitPercent: 0,
      byModel: [{ model: 'Fast', provider: 'A', avgTps: 50 }, { model: 'Half', provider: 'A', avgTps: 25 }],
      quotas: [{ name: '主渠道', source: 'magpie', active: true, windows: [weeklyWindow] },
        { name: '闲置', source: 'orca-official', active: false, windows: [weeklyWindow] }] },
    reviews: [{ id: 'run', workspaceId: 'fixture-workspace', scopeLabel: 'Diff', status: 'completed', verdict: 'NEEDS_CHANGES', round: 1, maxRounds: 2,
      summary: '存在问题', model: 'codex', effort: 'high', findings: [{ id: 'f1', title: '检查回归', severity: 'P1', impact: '边界', evidence: '日志' }] }]
  }
  assert.ok(isValidOverviewSnapshot(raw))
  return raw
}
test('sidebar renders the latest snapshot while Electron reports the webview hidden', async (t) => {
  const host = new MiniDomEl('div', 'pt-app')
  const snap = sidebarSnapshot()
  const frames = new Map<number, FrameRequestCallback>()
  const timers = new Map<number, () => void>()
  const pluginEvents = new Map<string, (payload: unknown) => void>()
  const windowEvents = new Map<string, () => void>()
  const subscribed = new Set<string>()
  const subscribe = (type: string, callback: (payload: unknown) => void) => {
    subscribed.add(type)
    pluginEvents.set(type, callback)
    return () => { subscribed.delete(type); pluginEvents.delete(type) }
  }
  let nextHandle = 0
  withPanelDom(t, {
    document: { hidden: true, visibilityState: 'hidden', body: host, documentElement: new MiniDomEl('html'),
      querySelector: (selector: string) => selector === '.pt-app' ? host : null },
    window: {
      requestAnimationFrame: (callback: FrameRequestCallback) => { frames.set(++nextHandle, callback); return nextHandle },
      cancelAnimationFrame: (handle: number) => frames.delete(handle),
      setTimeout: (callback: () => void, delay: number) => {
        assert.ok(delay === 16 || delay === 3500)
        timers.set(++nextHandle, callback)
        return nextHandle
      },
      clearTimeout: (handle: number) => timers.delete(handle),
      addEventListener: (type: string, callback: () => void) => windowEvents.set(type, callback)
    },
    orca: { on: subscribe, plugin: { request: async () => snap, on: subscribe } }
  })
  bootstrapHtmlPanel()
  await Promise.resolve()
  assert.match(host.textContent, /连接中/)
  pluginEvents.get('state.updated')?.({ ...snap, workspace: { ...snap.workspace, displayName: '最新工作区' } })
  assert.equal(frames.size, 1)
  assert.equal(timers.size, 1)
  const [fallback] = timers.values()
  fallback()
  assert.equal(frames.size, 0)
  assert.match(host.textContent, /最新工作区\s+已连接 Orca 页面/)
  const body = host.descendants().find((node) => node.classList.contains('pt-body'))
  assert.match(body?.textContent || '', /面板任务/)

  pluginEvents.get('state.updated')?.(snap)
  const [frame] = frames.values()
  frame(0)
  assert.equal(timers.size, 0)
  assert.match(host.textContent, /Berth\s+已连接 Orca 页面/)

  pluginEvents.get('state.updated')?.(snap)
  pluginEvents.get('toast')?.({ tone: 'success', message: '等待清理的提示' })
  assert.equal(frames.size, 1)
  assert.equal(timers.size, 2)
  assert.deepEqual([...subscribed], ['theme', 'state.updated', 'review.updated', 'toast', 'openManualTranslate'])
  windowEvents.get('unload')?.()
  assert.equal(frames.size, 0)
  assert.equal(timers.size, 0)
  assert.equal(subscribed.size, 0)
})

test('sidebar chart builders expose dot counts, quota tips and weekly pace marks', (t) => {
  const { nodes } = withPanelDom(t)
  const matrix = buildDotMatrixBar(42, 'accent')
  const dots = nodes(matrix, 'pt-matrix-dot')
  assert.equal(dots.length, 20)
  assert.equal(dots.filter((dot) => dot.dataset.filled === 'true').length, 8)
  assert.equal(dots[7].dataset.leading, 'true')
  const pill = buildMiniQuotaPill(weeklyWindow)
  assert.match(String(pill.getAttribute('data-pt-tip')), /周 剩余 25.0%.*3 天后重置.*用得偏快 25.0%/)
  assert.equal(nodes(pill, 'pt-ov-qpill-bar')[0].style.getPropertyValue('--pt-percent'), '25%')
  const pace = buildPaceProgressBar(weeklyWindow)
  assert.equal(nodes(pace, 'pt-pace-tick')[0].style.getPropertyValue('--pt-percent'), '50%')
  assert.match(String(pace.textContent), /后续日均 8.0%\/天.*预计可撑 1.2 天/s)
  for (const status of ['untouched', 'early'] as const) {
    const partial = buildPaceProgressBar({ ...weeklyWindow, pace: { ...weeklyWindow.pace, status } })
    assert.equal(nodes(partial, 'pt-pace-tick').length, status === 'early' ? 1 : 0)
    assert.doesNotMatch(String(partial.textContent), /后续日均/)
  }
})

test('sidebar overview persists progress folds and routes active quota rows', (t) => {
  const { nodes, storage } = withPanelDom(t)
  const snap = sidebarSnapshot()
  for (const change of [{ telemetry: { ...snap.telemetry, recentTpsSeries: ['5'] } },
    { activeSession: { ...snap.activeSession, subagents: null } }, { reviews: [{ ...snap.reviews[0], findings: [null] }] }]) {
    assert.equal(isValidOverviewSnapshot({ ...snap, ...change }), false)
  }
  let tab = ''
  const ui: OverviewUiState = { agentScope: 'workspace', expandedAgentId: '', expandedDetail: null,
    detailLoading: false, offlineToolsOpen: false, manualTranslateOpen: false }
  const overview = createOverviewView({ getUiState: () => ui, onToggleScope() {}, onFocusAgent() {}, onInspectAgent() {},
    onSwitchTab: (value) => { tab = value }, onManualTranslate: async () => ({ ok: true }), onPatchShortcut() {}, onReconnectCdp() {}, onDismissEmergency() {} })
  overview.update(snap)
  assert.equal(nodes(overview.el, 'pt-emergency')[0].hidden, true)
  assert.match(String(nodes(overview.el, 'pt-telemetry')[0].textContent), /缓存命中.*0.0%.*37.0%/s)
  assert.equal(nodes(overview.el, 'pt-mini-spark').length, 1)
  const progress = nodes(overview.el, 'pt-fold-toggle')[0]
  progress.click()
  assert.equal(progress.getAttribute('aria-expanded'), 'false')
  assert.equal(storage.get('orca-powertools.sidebar.progress'), 'closed')
  ui.manualTranslateOpen = true
  overview.update({ ...snap, activeSession: null })
  assert.equal(nodes(overview.el, 'pt-emergency')[0].hidden, false)
  assert.equal(nodes(overview.el, 'pt-fold-toggle')[0].getAttribute('aria-expanded'), 'false')
  nodes(overview.el, 'pt-ov-quota-row')[0].click()
  assert.equal(tab, 'quota')
})

test('sidebar quotas scale speed bars and reviews send checked findings', (t) => {
  const { nodes } = withPanelDom(t)
  const snap = sidebarSnapshot()
  const quota = createQuotaView({ onRefreshTelemetry() {}, onOpenWorkspaceProviders() {} })
  quota.update(snap)
  assert.equal(nodes(quota.el, 'pt-fold-toggle')[0].getAttribute('aria-expanded'), 'false')
  assert.deepEqual(nodes(quota.el, 'pt-speed-fill').map((bar) => bar.style.getPropertyValue('--pt-percent')), ['100%', '50%'])
  const sent: string[][] = []
  const review = createReviewView({ onOpenWorkspaceReviews() {}, onStartReview() {}, onOpenLocation() {},
    onSendToMain: (id, findings, sid) => { sent.push([id, ...findings, sid || '']) }, onRereview() {} })
  review.update(snap)
  assert.equal(nodes(review.el, 'pt-finding-row')[0].dataset.severity, 'P1')
  const check = nodes(review.el, 'pt-check-pill')[0]
  check.click()
  assert.equal(check.getAttribute('aria-checked'), 'true')
  nodes(review.el, 'pt-btn').find((btn) => btn.textContent === '发回主对话')?.click()
  assert.deepEqual(sent, [['run', 'f1', 's1']])
  quota.dispose()
  review.dispose()
})

test('sidebar pauses clock timer and reports overview visibility on tab switch, visibilitychange and unload', async (t) => {
  const host = new MiniDomEl('div', 'pt-app')
  const snap = sidebarSnapshot()
  const intervals = new Map<number, () => void>(), docEvents = new Map<string, Set<() => void>>(), windowEvents = new Map<string, () => void>()
  const visCalls: boolean[] = []
  let nextHandle = 0
  const doc = {
    hidden: false, visibilityState: 'visible', body: host, documentElement: new MiniDomEl('html'),
    querySelector: (sel: string) => sel === '.pt-app' ? host : null,
    addEventListener: (ev: string, fn: () => void) => { (docEvents.get(ev) ?? docEvents.set(ev, new Set()).get(ev))!.add(fn) },
    removeEventListener: (ev: string, fn: () => void) => { docEvents.get(ev)?.delete(fn) }
  }
  const panelEnv = withPanelDom(t, { document: doc,
    window: {
      requestAnimationFrame: (cb: FrameRequestCallback) => { const id = ++nextHandle; queueMicrotask(() => { if (!docEvents.has('cancelled:' + id)) cb(0) }); return id },
      cancelAnimationFrame: (id: number) => { docEvents.set('cancelled:' + id, new Set()) },
      setTimeout: (cb: () => void) => { queueMicrotask(cb); return ++nextHandle }, clearTimeout: () => {},
      setInterval: (cb: () => void, ms: number) => { if (ms === 1000) intervals.set(++nextHandle, cb); return nextHandle },
      clearInterval: (id: number) => { intervals.delete(id) },
      addEventListener: (type: string, callback: () => void) => windowEvents.set(type, callback)
    },
    orca: {
      on: () => () => {},
      plugin: {
        on: () => () => {},
        request: async (op: string, payload?: { visible?: boolean }) => {
          if (op === 'overview.visibility') { visCalls.push(Boolean(payload?.visible)); return { ok: true } }
          return snap
        }
      }
    }
  })

  bootstrapHtmlPanel()
  await new Promise(setImmediate)
  assert.deepEqual(visCalls, [true])
  assert.equal(intervals.size, 1, 'active session starts 1s overview clock timer')

  const tabs = host.descendants().filter((el) => el.getAttribute('role') === 'tab')
  const reviewTab = tabs.find((el) => el.textContent.includes('审查'))
  const overviewTab = tabs.find((el) => el.textContent.includes('概览'))
  assert.ok(reviewTab && overviewTab)

  reviewTab.click()
  assert.deepEqual(visCalls, [true, false])
  assert.equal(intervals.size, 0, 'switching away from overview stops 1s clock timer')

  overviewTab.click()
  assert.deepEqual(visCalls, [true, false, true])
  assert.equal(intervals.size, 1, 'returning to overview restores 1s clock timer')

  panelEnv.doc.hidden = true
  panelEnv.doc.visibilityState = 'hidden'
  for (const fn of docEvents.get('visibilitychange') ?? []) fn()
  assert.deepEqual(visCalls, [true, false, true, false])
  assert.equal(intervals.size, 0)

  windowEvents.get('unload')?.()
  assert.equal(intervals.size, 0)
  assert.equal(visCalls.at(-1), false)
})
