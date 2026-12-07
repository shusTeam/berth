import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import vm from 'node:vm'

const ROOT = path.resolve(import.meta.dirname, '..')

class StyleBag {
  map = new Map<string, string>()
  left = ''
  top = ''
  width = ''
  height = ''
  setProperty(k: string, v: string) { this.map.set(k, String(v)) }
  getPropertyValue(k: string) { return this.map.get(k) || '' }
}

class El {
  tagName: string
  className = ''
  textContent = ''
  type = ''
  hidden = false
  value = ''
  autocomplete = ''
  placeholder = ''
  root = false
  children: El[] = []
  parentElement: El | null = null
  attrs = new Map<string, string>()
  events = new Map<string, Set<(ev: Record<string, unknown>) => void>>()
  style = new StyleBag()
  rectBox = { left: 0, top: 0, width: 240, height: 44, right: 240, bottom: 44 }
  heightHook: ((el: El) => number) | null = null
  onFocus: (() => void) | null = null
  clicked = 0

  constructor(tag: string, cls = '', text = '') {
    this.tagName = tag
    this.className = cls
    this.textContent = text
  }
  get isConnected(): boolean { return this.root || Boolean(this.parentElement?.isConnected) }
  get firstChild(): El | null { return this.children[0] ?? null }
  get firstElementChild(): El | null { return this.children[0] ?? null }
  setAttribute(k: string, v: string) { this.attrs.set(k, String(v)) }
  getAttribute(k: string) { return this.attrs.get(k) ?? null }
  hasAttribute(k: string) { return this.attrs.has(k) }
  removeAttribute(k: string) { this.attrs.delete(k) }
  getRootNode(): El {
    let cur: El = this
    while (cur.parentElement) cur = cur.parentElement
    return cur
  }
  contains(node: unknown): boolean {
    if (!(node instanceof El)) return false
    let cur: El | null = node
    while (cur) {
      if (cur === this) return true
      cur = cur.parentElement
    }
    return false
  }
  append(...nodes: Array<El | string>) {
    for (const n of nodes) {
      if (typeof n === 'string') this.textContent += n
      else this.appendChild(n)
    }
  }
  appendChild(node: El): El {
    node.remove()
    node.parentElement = this
    this.children.push(node)
    return node
  }
  insertBefore(node: El, ref: El | null): El {
    node.remove()
    node.parentElement = this
    const idx = ref ? this.children.indexOf(ref) : -1
    if (idx >= 0) this.children.splice(idx, 0, node)
    else this.children.push(node)
    return node
  }
  replaceChildren(...nodes: El[]) {
    for (const c of [...this.children]) c.parentElement = null
    this.children = []
    this.append(...nodes)
  }
  remove() {
    if (!this.parentElement) return
    const idx = this.parentElement.children.indexOf(this)
    if (idx >= 0) this.parentElement.children.splice(idx, 1)
    this.parentElement = null
  }
  focus() { this.onFocus?.(); this.emit('focus') }
  click() { this.clicked += 1; this.emit('click') }
  addEventListener(t: string, fn: (ev: Record<string, unknown>) => void) {
    if (!this.events.has(t)) this.events.set(t, new Set())
    this.events.get(t)!.add(fn)
  }
  removeEventListener(t: string, fn: (ev: Record<string, unknown>) => void) { this.events.get(t)?.delete(fn) }
  dispatchEvent(ev: Record<string, unknown>) {
    const type = String(ev.type || '')
    for (const fn of [...(this.events.get(type) || [])]) fn({ target: this, preventDefault() {}, stopPropagation() {}, ...ev })
    return true
  }
  emit(t: string, extra: Record<string, unknown> = {}) {
    const ev = { type: t, target: this, preventDefault() {}, stopPropagation() {}, ...extra }
    for (const fn of [...(this.events.get(t) || [])]) fn(ev)
  }
  getBoundingClientRect() {
    const h = this.heightHook ? this.heightHook(this) : this.rectBox.height
    return { ...this.rectBox, height: h, bottom: this.rectBox.top + h }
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
    const clsAll = [...seg.matchAll(/\.([\w-]+)/g)].map((m) => m[1])
    for (const c of clsAll) {
      if (!node.className.split(/\s+/).includes(c)) return false
    }
    const stripped = seg.replace(/\.[\w-]+/g, '').replace(/\[[^\]]+\]/g, '')
    const tag = stripped.trim()
    if (tag && node.tagName.toLowerCase() !== tag.toLowerCase()) return false
    for (const attr of seg.matchAll(/\[([\w-]+)(?:="([^"]*)")?\]/g)) {
      const val = node.getAttribute(attr[1])
      if (attr[2] !== undefined ? val !== attr[2] : val === null) return false
    }
    return Boolean(tag || clsAll.length || seg.includes('['))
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
  const docRoot = new El('html'); docRoot.root = true
  const head = new El('head'); const body = new El('body')
  docRoot.append(head, body)
  const shadow = new El('div', 'shadow-root'); shadow.root = true
  let focusedEl: El | null = null
  let resizeCb: (() => void) | null = null

  const createEl = (tag: string) => {
    const el = new El(tag)
    el.onFocus = () => { focusedEl = el }
    return el
  }

  class MockEvent {
    type: string
    bubbles: boolean
    constructor(type: string, opts: { bubbles?: boolean } = {}) {
      this.type = type
      this.bubbles = Boolean(opts.bubbles)
    }
  }

  const sandbox = vm.createContext({
    CSS: { escape: (s: string) => s },
    Element: El,
    Event: MockEvent,
    performance: { now: () => 1000 },
    requestAnimationFrame: (fn: (ts: number) => void) => { fn(1160); return 1 },
    cancelAnimationFrame: () => {},
    window: { setTimeout, clearTimeout, matchMedia: () => ({ matches: false }) },
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
    ResizeObserver: class {
      constructor(cb: () => void) { resizeCb = cb }
      observe() {}
      disconnect() { resizeCb = null }
    },
    document: Object.assign(docRoot, {
      head,
      body,
      get activeElement() { return focusedEl },
      createElement: createEl
    })
  })

  for (const rel of [
    'injected/sidebar-worktree-styles.js',
    'injected/sidebar-worktree-chips.js',
    'injected/sidebar-worktree-tree.js',
    'injected/workspace-ui-select.js'
  ]) {
    vm.runInContext(readFileSync(path.join(ROOT, rel), 'utf8'), sandbox)
  }

  return {
    sandbox,
    head,
    body,
    shadow,
    getFocused: () => focusedEl,
    triggerResize: () => resizeCb?.(),
    createEl
  }
}

function buildSidebarDom(h: ReturnType<typeof makeHarness>) {
  const header = h.createEl('div'); header.setAttribute('data-sidebar-section-header', 'projects')
  const projectsList = h.createEl('div'); projectsList.setAttribute('data-sidebar-projects-list', 'true')
  const container = h.createEl('div'); container.setAttribute('data-worktree-sidebar-container', 'true')
  container.rectBox = { left: 11, top: 75, width: 251, height: 401, right: 262, bottom: 476 }
  const content = h.createEl('div'); content.setAttribute('data-worktree-sidebar-content', 'true')

  const makeCard = (wtId: string, name: string) => {
    const vrow = h.createEl('div'); vrow.setAttribute('data-worktree-virtual-row', 'true')
    const opt = h.createEl('div'); opt.setAttribute('role', 'option'); opt.setAttribute('data-worktree-id', wtId)
    const surf = h.createEl('button'); surf.setAttribute('data-worktree-card-surface', 'true')
    const meta = h.createEl('div'); meta.setAttribute('data-worktree-card-meta-row', 'true')
    opt.append(surf, meta); vrow.appendChild(opt); content.appendChild(vrow)
    return { vrow, opt, surf, meta, name }
  }

  const mainCard = makeCard('wt_main', 'searobin')
  const childCard = makeCard('wt_child_1', 'pt-backend-core')
  const tallCard = makeCard('wt_tall', 'unstable-row')
  tallCard.vrow.heightHook = (rowEl) => (rowEl.querySelector('[data-pt-sb-chip="1"]') ? 49 : 44)

  container.appendChild(content)
  projectsList.appendChild(container)
  h.body.append(header, projectsList)
  return { header, projectsList, container, content, mainCard, childCard, tallCard }
}

function sampleSnap() {
  return {
    orchestration: {
      tree: [
        {
          worktreeId: 'wt_main',
          displayName: 'searobin',
          branch: 'shusfun/feat-powertool-task',
          isMainWorktree: true,
          isActive: true,
          childStats: { working: 1, waiting: 1, done: 2, total: 4 },
          children: [
            {
              worktreeId: 'wt_child_1',
              displayName: 'pt-backend-core',
              branch: 'pt-backend-core',
              roleId: 'backend',
              roleLabel: '后端 / 对接',
              roleShort: '后',
              model: 'gpt-5.4-codex',
              state: 'working',
              dispatchId: 'ctx_1',
              hasOpenQuestion: false
            },
            {
              worktreeId: 'wt_child_done_1',
              displayName: 'done-a',
              roleId: 'frontend',
              roleShort: '前',
              model: 'gemini-2.5-flash-lite',
              state: 'done',
              dispatchId: 'ctx_2',
              hasOpenQuestion: false
            },
            {
              worktreeId: 'wt_child_done_2',
              displayName: 'done-b',
              roleId: 'diff-review',
              roleShort: '审',
              model: 'gpt-5.3-codex',
              state: 'succeeded',
              dispatchId: 'ctx_3',
              hasOpenQuestion: false
            },
            {
              worktreeId: 'wt_tall',
              displayName: 'unstable-row',
              roleId: 'plan-review',
              roleShort: '方',
              model: 'claude-opus-4-6',
              state: 'waiting',
              hasOpenQuestion: true
            }
          ]
        }
      ],
      adoptCandidates: [
        {
          childWorktreeId: 'wt_orphan',
          childName: 'orphan-wt',
          parentWorktreeId: 'wt_main',
          parentName: 'searobin'
        }
      ]
    }
  }
}

test('L2 sidebar chips render specs, trip height breaker >= 1px, pause on drag, and dispose cleanly', () => {
  const h = makeHarness()
  const dom = buildSidebarDom(h)
  const sidebar = h.sandbox.__orcaPtSidebar

  const cfg = { enabled: true, sidebarWorktreeView: 'native' }
  sidebar.scan(sampleSnap(), cfg, { ensureShadow: () => h.shadow, callHost: async () => ({ ok: true }) })

  const childChip = dom.childCard.meta.querySelector('[data-pt-sb-chip="1"]')
  assert.ok(childChip, 'child chip should be inserted in meta row')
  assert.equal(childChip.querySelector('.orca-pt-wt-chip-txt')?.textContent, '后 sol')
  assert.equal(childChip.getAttribute('data-tone'), 'accent')

  const mainChip = dom.mainCard.meta.querySelector('[data-pt-sb-chip="1"]')
  assert.ok(mainChip, 'parent summary chip should be inserted')
  assert.equal(mainChip.querySelector('.orca-pt-wt-chip-txt')?.textContent, '子4 1运行 1待答')
  assert.equal(mainChip.getAttribute('data-tone'), 'warn')

  // Height breaker tripped on tallCard
  assert.equal(dom.tallCard.meta.querySelector('[data-pt-sb-chip="1"]'), null)
  assert.equal(dom.tallCard.opt.getAttribute('data-orca-pt-chip-skip'), '1')

  // Dragging skips mutations (remove child chip manually first, drag must NOT re-insert it)
  childChip.remove()
  const dragMark = h.createEl('div'); dragMark.setAttribute('data-dragging', 'true')
  dom.content.appendChild(dragMark)
  h.sandbox.__orcaPtSidebarChips.scan(sampleSnap(), cfg)
  assert.equal(dom.childCard.meta.querySelector('[data-pt-sb-chip="1"]'), null, 'must pause mutations while dragging')
  dragMark.remove()

  // Full dispose cleanup
  sidebar.dispose()
  assert.equal(h.body.querySelectorAll('[data-orca-pt-owned="1"]').length, 0)
  assert.equal(h.body.querySelectorAll('[data-orca-pt-chip-skip]').length, 0)
  assert.equal(h.head.querySelectorAll('style[data-orca-pt-sidebar-style="1"]').length, 0)
})

test('L3 sidebar tree overlay toggles optimistically, rolls back on RPC failure, folds done items, adopts, and unmounts on native', async () => {
  const h = makeHarness()
  const dom = buildSidebarDom(h)
  const sidebar = h.sandbox.__orcaPtSidebar
  const rpcCalls: Array<{ op: string; payload: unknown }> = []
  const openedPages: Array<{ tab: string; opts: unknown }> = []
  let localCfg = { enabled: true, sidebarWorktreeView: 'native', dismissedAdoptHash: '' }
  h.sandbox.__orcaPowertoolsOpenPage = (tab: string, opts: unknown) => { openedPages.push({ tab, opts }) }

  let rpcResult: unknown = { ok: true }
  const wsCtx = {
    ensureShadow: () => h.shadow,
    applyConfigLocal: (patch: Record<string, unknown>) => { localCfg = { ...localCfg, ...patch } },
    callHost: async (op: string, payload: unknown) => {
      rpcCalls.push({ op, payload })
      if (rpcResult instanceof Error) throw rpcResult
      return rpcResult
    }
  }

  sidebar.scan(sampleSnap(), localCfg, wsCtx)
  const toggleBtn = dom.header.querySelector('.orca-pt-sb-mode-toggle')
  assert.ok(toggleBtn)
  assert.equal(toggleBtn.textContent, '原生')

  // Click toggle -> optimistic tree
  toggleBtn.click()
  await new Promise((r) => setTimeout(r, 0))
  assert.equal(localCfg.sidebarWorktreeView, 'tree')
  assert.equal(toggleBtn.textContent, '编排树')
  assert.equal(dom.content.getAttribute('data-orca-pt-tree-cover'), '1')
  assert.equal(rpcCalls[0]?.op, 'updateSettings')

  const overlay = h.shadow.querySelector('.pt-tree-overlay')
  assert.ok(overlay)
  assert.equal(overlay.style.width, '251px')
  assert.equal(overlay.querySelector('.pt-tree-meter-fill')?.style.getPropertyValue('--pt-pct'), '50%')

  // Read-only: zero stop or remove buttons inside tree rows
  assert.equal(overlay.querySelectorAll('.pt-tree-node').some((n) => /停|删|stop|remove/i.test(n.textContent)), false)

  // Folded done children (done-a, done-b -> 2 items folded initially)
  const foldBtn = overlay.querySelector('.pt-tree-folded-done')
  assert.ok(foldBtn && foldBtn.textContent.includes('2'))
  foldBtn.click()
  assert.equal(overlay.querySelector('.pt-tree-folded-done'), null)
  assert.ok(overlay.querySelector('[data-worktree-id="wt_child_done_1"]'))

  // Resize tracking updates overlay geometry
  dom.container.rectBox = { left: 15, top: 75, width: 299, height: 505, right: 314, bottom: 580 }
  h.triggerResize()
  assert.equal(overlay.style.width, '299px')

  // Filter waiting only keeps parent + wt_tall
  overlay.querySelector('[data-filter-id="waiting"]')?.click()
  const visibleIds = overlay.querySelectorAll('.pt-tree-node').map((n) => n.getAttribute('data-worktree-id'))
  assert.deepEqual(visibleIds, ['wt_main', 'wt_tall'])

  // Clicking row with dispatchId delegates open action
  overlay.querySelector('[data-worktree-id="wt_main"]')?.click()
  overlay.querySelector('[data-filter-id="all"]')?.click()
  overlay.querySelector('[data-worktree-id="wt_child_1"]')?.click()
  assert.deepEqual(JSON.parse(JSON.stringify(rpcCalls.at(-1))), { op: 'subagent.action', payload: { dispatchId: 'ctx_1', action: 'open' } })

  // Rollback when switching back fails
  rpcResult = { ok: false }
  toggleBtn.click()
  await new Promise((r) => setTimeout(r, 0))
  assert.equal(localCfg.sidebarWorktreeView, 'tree', 'should roll back to tree on ok:false')
  assert.ok(h.shadow.querySelector('.pt-tree-overlay'))

  // Succeeding toggle back to native unmounts overlay cleanly
  rpcResult = { ok: true }
  toggleBtn.click()
  await new Promise((r) => setTimeout(r, 0))
  assert.equal(localCfg.sidebarWorktreeView, 'native')
  assert.equal(h.shadow.querySelector('.pt-tree-overlay'), null)
  assert.equal(dom.content.getAttribute('data-orca-pt-tree-cover'), null)

  // Adopt banner actions: 归拢 opens collab adopt, 忽略 persists hash
  const adoptBanner = dom.projectsList.querySelector('.orca-pt-sb-adopt-banner')
  assert.ok(adoptBanner)
  const [adoptBtn, ignoreBtn] = adoptBanner.querySelectorAll('button')
  adoptBtn.click()
  assert.deepEqual(JSON.parse(JSON.stringify(openedPages[0])), { tab: 'collab', opts: { section: 'adopt' } })
  ignoreBtn.click()
  await new Promise((r) => setTimeout(r, 0))
  assert.equal(localCfg.dismissedAdoptHash, 'wt_orphan->wt_main')
  assert.equal(dom.projectsList.querySelector('.orca-pt-sb-adopt-banner'), null)
  sidebar.scan(sampleSnap(), localCfg, wsCtx)
  assert.equal(dom.projectsList.querySelector('.orca-pt-sb-adopt-banner'), null)

  sidebar.dispose()
})

test('workspace-ui-select customSelect & modelPicker handle selection, filtering, keyboard Escape, and disabled state', () => {
  const h = makeHarness()
  const uiSelect = h.sandbox.__orcaPtWsSelect
  const ui = {
    el: (tag: string, cls = '', text = '') => {
      const node = h.createEl(tag)
      node.className = cls
      node.textContent = text
      return node
    },
    field: (tag: string, label: string, val = '') => {
      const node = h.createEl(tag)
      node.value = val
      node.setAttribute('aria-label', label)
      return node
    },
    icon: () => {
      const svg = h.createEl('svg')
      svg.appendChild(h.createEl('path'))
      return svg
    }
  }

  let selected = 'high'
  const sel = uiSelect.customSelect(ui, () => h.body, '推理强度', [['medium', '中'], ['high', '高'], ['xhigh', '超高']], selected, (v: string) => { selected = v })
  h.body.appendChild(sel)
  const trigger = sel.querySelector('.pt-ws-select-trigger')!
  const list = sel.querySelector('.pt-ws-select-list')!
  assert.equal(list.hidden, true)
  trigger.click()
  assert.equal(list.hidden, false)
  sel.querySelector('[data-value="xhigh"]')?.click()
  assert.equal(selected, 'xhigh')
  assert.equal(list.hidden, true)
  assert.equal(h.getFocused(), trigger)

  trigger.click()
  assert.equal(list.hidden, false)
  trigger.emit('keydown', { key: 'Escape' })
  assert.equal(list.hidden, true)

  sel.disabled = true
  trigger.click()
  assert.equal(list.hidden, true)
  sel.value = 'medium'
  assert.equal(sel.value, 'medium')

  let modelVal = 'gemini-2.5-flash-lite'
  const picker = uiSelect.modelPicker(
    ui,
    '模型',
    [
      { slug: 'gemini-2.5-flash-lite', displayName: 'Hydrogen', group: 'antigravity' },
      { slug: 'gpt-5.4-codex', displayName: 'GPT-5.4 Codex', group: 'codex' }
    ],
    modelVal,
    (v: string) => { modelVal = v }
  )
  h.body.appendChild(picker)
  const input = picker.querySelector('input')!
  const choices = picker.querySelector('.pt-ws-cat-list')!
  input.value = 'sol'
  input.emit('input')
  assert.equal(choices.hidden, false)
  assert.ok(choices.querySelectorAll('.pt-ws-pick-row').length >= 1)
  input.emit('keydown', { key: 'Escape' })
  assert.equal(choices.hidden, true)
  assert.equal(input.value, 'gemini-2.5-flash-lite')

  input.value = 'custom/new-model'
  input.emit('keydown', { key: 'Enter', isComposing: false })
  assert.equal(modelVal, 'custom/new-model')
})

test('sidebar-worktree-tree renders level-3 grandchildren under done level-2 parent across all and waiting filters', () => {
  const h = makeHarness()
  const dom = buildSidebarDom(h)
  const snap = sampleSnap()
  const main = snap.orchestration.tree[0] as Record<string, unknown> & { children: Array<Record<string, unknown>> }
  main.children[1].childStats = { working: 0, waiting: 1, done: 0, total: 1 }
  main.children[1].children = [
    { worktreeId: 'wt_grandchild_1', displayName: 'grandchild-fix', roleId: 'frontend', roleShort: '孙', model: 'gemini-2.5-flash-lite', state: 'waiting', hasOpenQuestion: true }
  ]
  const cfg = { enabled: true, sidebarWorktreeView: 'tree' }
  const ctx = {
    isDisposed: () => false,
    ensureShadow: () => h.shadow,
    getConfig: () => cfg,
    applyConfigLocal() {},
    async callHost() { return { ok: true } }
  }
  const sb = h.sandbox.__orcaPtSidebar
  sb.scan(snap, cfg, ctx)
  const g1 = h.shadow.querySelector('[data-worktree-id="wt_grandchild_1"]')!
  assert.ok(g1, 'grandchild must render under all filter')
  assert.equal(g1.style.getPropertyValue('--pt-depth'), '2')
  const doneParent = h.shadow.querySelector('[data-worktree-id="wt_child_done_1"]')!
  assert.ok(doneParent.querySelector('.pt-tree-meter'), 'level-2 parent with children must show progress meter')

  h.shadow.querySelector('.pt-tree-filter[data-filter-id="waiting"]')!.click()
  assert.ok(h.shadow.querySelector('[data-worktree-id="wt_child_done_1"]'), 'done level-2 parent kept when grandchild matches')
  assert.ok(h.shadow.querySelector('[data-worktree-id="wt_grandchild_1"]'), 'waiting grandchild visible under waiting filter')
  sb.dispose()
  void dom
})
