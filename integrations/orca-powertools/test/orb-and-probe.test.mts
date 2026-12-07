import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { createActiveTurnProbe } from '../src/active-turn-probe.ts'
import { createOrbLoopController } from '../src/panel-orb-loop.ts'
import { ORB_PARTICLE_COUNT, computeOrbTargets, createStatusOrb, drawStatusOrbFrame, parseCssRgb, projectOrbParticle } from '../src/panel-orb.ts'
import { filterAgentsForWorkspace } from '../src/active-turn-probe.ts'
import type { ActiveSessionOverview, SessionOrbMode, SessionPhase, SessionPhaseInfo } from '../src/protocol-session.ts'

function withOrbDom(t: TestContext, opts?: { hidden?: boolean; reducedMotion?: boolean; lowPower?: boolean }) {
  const frames = new Map<number, FrameRequestCallback>()
  let nextId = 0
  let drawnArcs = 0
  let cleared = 0
  const docListeners = new Map<string, Set<() => void>>()

  const makeEl = (tag: string) => {
    const attrs = new Map<string, string>()
    const styles = new Map<string, string>()
    const children: unknown[] = []
    return {
      tagName: tag.toUpperCase(),
      className: '',
      hidden: false,
      width: 0,
      height: 0,
      children,
      dataset: opts?.lowPower ? { render: 'low' } : {},
      classList: { contains: (c: string) => c === 'dark' },
      style: {
        width: '',
        height: '',
        setProperty: (k: string, v: string) => styles.set(k, v)
      },
      setAttribute: (k: string, v: string) => attrs.set(k, v),
      getAttribute: (k: string) => attrs.get(k) ?? null,
      removeAttribute: (k: string) => attrs.delete(k),
      appendChild: (c: unknown) => { children.push(c); return c },
      addEventListener: () => {},
      removeEventListener: () => {},
      getContext: () => ({
        save: () => {},
        restore: () => {},
        setTransform: () => {},
        clearRect: () => { cleared += 1 },
        beginPath: () => {},
        moveTo: () => {},
        lineTo: () => {},
        stroke: () => {},
        fill: () => {},
        arc: () => { drawnArcs += 1 },
        strokeStyle: '',
        fillStyle: '',
        lineWidth: 1,
        lineCap: 'round',
        lineJoin: 'round'
      })
    }
  }

  const doc = {
    hidden: Boolean(opts?.hidden),
    visibilityState: opts?.hidden ? 'hidden' : 'visible',
    documentElement: makeEl('html'),
    createElement: (tag: string) => makeEl(tag),
    addEventListener: (ev: string, fn: () => void) => {
      if (!docListeners.has(ev)) docListeners.set(ev, new Set())
      docListeners.get(ev)!.add(fn)
    },
    removeEventListener: (ev: string, fn: () => void) => { docListeners.get(ev)?.delete(fn) }
  }
  const globals: Record<string, unknown> = {
    document: doc,
    window: {
      matchMedia: () => ({ matches: Boolean(opts?.reducedMotion) }),
      addEventListener: () => {},
      removeEventListener: () => {}
    },
    requestAnimationFrame: (cb: FrameRequestCallback) => { const id = ++nextId; frames.set(id, cb); return id },
    cancelAnimationFrame: (id: number) => { frames.delete(id) },
    getComputedStyle: () => ({
      getPropertyValue: (k: string) => k === '--sem-fg' ? '#f2f0e8' : k === '--sem-accent' ? 'rgb(217, 119, 87)' : '#4cb773'
    })
  }
  for (const [k, v] of Object.entries(globals)) {
    const prev = Object.getOwnPropertyDescriptor(globalThis, k)
    Object.defineProperty(globalThis, k, { configurable: true, value: v })
    t.after(() => prev ? Object.defineProperty(globalThis, k, prev) : Reflect.deleteProperty(globalThis, k))
  }
  return {
    doc,
    frames,
    docListeners,
    stats: () => ({ drawnArcs, cleared }),
    flushFrame: (ts: number) => {
      const entries = Array.from(frames.entries())
      frames.clear()
      for (const [, cb] of entries) cb(ts)
    }
  }
}

test('computeOrbTargets and projectOrbParticle produce bounded finite geometry for all 10 modes', () => {
  const cases: Array<[SessionOrbMode, SessionPhase]> = [
    ['idle', 'idle'], ['connecting', 'awaiting-first-token'], ['thinking', 'thinking'],
    ['searching', 'searching'], ['tool', 'tool'], ['streaming', 'streaming'],
    ['waiting', 'awaiting-user'], ['complete', 'complete'], ['error', 'error'], ['stalled', 'stalled']
  ]
  for (const [mode, phase] of cases) {
    const pts = computeOrbTargets(mode, phase, 2.5)
    assert.equal(pts.length, ORB_PARTICLE_COUNT)
    for (const p of pts) {
      assert.equal(Number.isFinite(p.x) && Number.isFinite(p.y) && Number.isFinite(p.z), true)
      const proj = projectOrbParticle(p.x, p.y, p.z, 39, 0.1, -0.1)
      assert.equal(Number.isFinite(proj.sx) && Number.isFinite(proj.sy), true)
      assert.equal(proj.sx >= 0 && proj.sx <= 39 && proj.sy >= 0 && proj.sy <= 39, true)
    }
  }
  assert.deepEqual(parseCssRgb('#a74628', [0, 0, 0]), [167, 70, 40])
  assert.deepEqual(parseCssRgb('rgb(25, 24, 22)', [0, 0, 0]), [25, 24, 22])
  assert.deepEqual(parseCssRgb('invalid', [1, 2, 3]), [1, 2, 3])
})

test('statusOrb pauses under hidden document, obeys prefers-reduced-motion vs always, and snaps & stops after converging to complete', (t) => {
  const dom = withOrbDom(t, { hidden: true })
  const info = (phase: SessionPhase, orbMode: SessionOrbMode, label: string): SessionPhaseInfo => ({
    phase, label, orbMode, sinceAt: 1000, lastEventAt: 1000
  })

  const orb = createStatusOrb({ size: 39 })
  orb.update(info('thinking', 'thinking', '深入推理思考'))
  assert.equal(orb.canvas.getAttribute('data-orb-mode'), 'thinking')
  assert.equal(dom.frames.size, 0, 'Hidden document must never schedule rAF')

  // Unhide document -> animation resumes
  dom.doc.hidden = false
  dom.doc.visibilityState = 'visible'
  for (const fn of dom.docListeners.get('visibilitychange') ?? []) fn()
  assert.equal(dom.frames.size > 0, true, 'Visible document starts rAF loop')
  dom.flushFrame(16)
  assert.equal(dom.stats().drawnArcs > 0, true)

  // Switch to terminal 'complete' -> morphs briefly, then auto-converges and stops rAF
  orb.update(info('complete', 'complete', '本轮已完成'), { percent: 100 })
  assert.equal(orb.el.getAttribute('role'), 'progressbar')
  assert.equal(orb.el.getAttribute('aria-valuenow'), '100')
  for (let ms = 64; ms < 4000; ms += 48) {
    if (dom.frames.size === 0) break
    dom.flushFrame(ms)
  }
  assert.equal(dom.frames.size, 0, 'Settled complete orb must stop scheduling rAF')
  orb.dispose()
})

test('statusOrb honors prefers-reduced-motion auto vs always and lowPower 64-particle stride', (t) => {
  const dom = withOrbDom(t, { hidden: false, reducedMotion: true, lowPower: true })
  const info: SessionPhaseInfo = { phase: 'searching', label: '检索查阅代码', orbMode: 'searching', sinceAt: 1000, lastEventAt: 1000 }
  const orb = createStatusOrb({ size: 39, motionMode: 'auto' })
  orb.update(info)
  assert.equal(dom.frames.size, 0, 'auto motionMode must draw statically without rAF when prefers-reduced-motion is active')
  assert.equal(dom.stats().drawnArcs > 0 && dom.stats().drawnArcs <= 64, true, 'low-power draws at most 64 particles')

  orb.update(info, { motionMode: 'always' })
  assert.equal(dom.frames.size > 0, true, 'always motionMode animates even under prefers-reduced-motion')
  orb.setPaused(true)
  const pausedDrawCount = dom.stats().drawnArcs
  dom.flushFrame(16)
  assert.equal(dom.frames.size, 0, 'paused orb must stop scheduling rAF')
  assert.equal(dom.stats().drawnArcs, pausedDrawCount)
  orb.setPaused(false)
  assert.equal(dom.frames.size > 0, true, 'unpaused orb resumes rAF animation')
  orb.dispose()
  assert.equal(createOrbLoopController().size(), 0)
  void drawStatusOrbFrame
})

test('activeTurnProbe runs only while visible and active, fires only on stamp/stall delta, and workspace filter isolates missing workspaceId', async (t) => {
  let stamp = 'e1:1::0'
  let nowVal = 10_000
  let pushes = 0
  const session: ActiveSessionOverview = {
    sessionId: 's-parent',
    title: '任务',
    provider: 'claude',
    sessionActive: true,
    phase: { phase: 'thinking', label: '思考中', orbMode: 'thinking', sinceAt: 10_000, lastEventAt: 10_000 },
    layers: { runningToolCount: 0, activeSubagentCount: 0, activeParallelCount: 0 },
    plan: null,
    subagents: [],
    recentTools: []
  }

  const probe = createActiveTurnProbe({
    mockMode: false,
    intervalMs: 250,
    readProbeStamp: () => stamp,
    onChanged: () => { pushes += 1 },
    now: () => nowVal
  })
  t.after(() => probe.dispose())

  probe.syncSession(session)
  assert.equal(probe.isRunning(), false, 'Must not run timer while both panel & workspace are hidden')

  probe.setVisibility('panel', true)
  assert.equal(probe.isRunning(), true)

  await probe.tick()
  assert.equal(pushes, 0, 'Unchanged stamp must not trigger snapshot push')

  stamp = 'e1:2::0'
  await probe.tick()
  assert.equal(pushes, 1)

  nowVal = 110_000
  await probe.tick()
  assert.equal(pushes, 2, 'Crossing 90s stall threshold triggers phase refresh')

  probe.setVisibility('panel', false)
  assert.equal(probe.isRunning(), false)
  probe.dispose()

  const filtered = filterAgentsForWorkspace(
    [
      { id: '1', sessionId: 's-child', parentSessionId: 's-parent', title: 'Child', agent: 'codex', roleLabel: 'Worker', state: 'working', latestStepText: '', startedAt: 1, updatedAt: 1, isWorker: true, canSendMain: false },
      { id: '2', sessionId: 's-orphan-other-ws', title: 'Other', agent: 'claude', roleLabel: 'Chat', state: 'working', latestStepText: '', startedAt: 1, updatedAt: 1, isWorker: false, canSendMain: true }
    ],
    'w::C:/ws-a',
    'C:\\ws-a',
    's-parent'
  )
  assert.deepEqual(filtered.map((r) => r.id), ['1'])
})
