import { setPanelTip } from './panel-dom.ts'
import { isLowPowerRender, isOrbForeground, isReducedMotionActive, sharedOrbLoop } from './panel-orb-loop.ts'
import type { OrbMotionMode, SessionOrbMode, SessionPhase, SessionPhaseInfo } from './protocol-session.ts'

export interface OrbParticle {
  x: number
  y: number
  z: number
  a: number
  r: number
}

export interface OrbChannels {
  edge: number
  check: number
  stop: number
  err: number
}

export interface OrbColors {
  ink: readonly [number, number, number]
  accent: readonly [number, number, number]
  ok: readonly [number, number, number]
  warn: readonly [number, number, number]
  danger: readonly [number, number, number]
  muted: readonly [number, number, number]
}

export const ORB_PARTICLE_COUNT = 128

const ORB_SEEDS = (() => {
  const out = []
  const ga = Math.PI * (3 - Math.sqrt(5))
  const rings = 8
  const perRing = 16
  for (let i = 0; i < ORB_PARTICLE_COUNT; i += 1) {
    const fy = 1 - ((i + 0.5) / ORB_PARTICLE_COUNT) * 2
    const fr = Math.sqrt(Math.max(0, 1 - fy * fy))
    const fth = ga * i
    const row = Math.floor(i / perRing)
    const col = i % perRing
    const latPhi = ((row + 0.8) / (rings + 0.6)) * Math.PI
    const latTh = (col / perRing) * Math.PI * 2
    const h1 = ((i * 37 + 13) % 97) / 97
    const h2 = ((i * 53 + 29) % 89) / 89
    const h3 = ((i * 71 + 7) % 83) / 83
    out.push({
      fx: Math.cos(fth) * fr, fy, fz: Math.sin(fth) * fr, fth, row, latPhi, latTh, h1, h2, h3,
      nodePhi: Math.acos(1 - 2 * ((i % 26) + 0.5) / 26),
      nodeTh: Math.PI * (1 + Math.sqrt(5)) * (i % 26)
    })
  }
  return out
})()

export function rot3(x: number, y: number, z: number, ax: number, ay: number): [number, number, number] {
  const ca = Math.cos(ay), sa = Math.sin(ay), x1 = x * ca + z * sa, z1 = -x * sa + z * ca
  const cb = Math.cos(ax), sb = Math.sin(ax), y2 = y * cb - z1 * sb, z2 = y * sb + z1 * cb
  return [x1, y2, z2]
}

export function orbParticleTarget(mode: SessionOrbMode, phase: SessionPhase, i: number, t: number): OrbParticle {
  const s = ORB_SEEDS[i]
  if (mode === 'complete' || mode === 'error' || mode === 'stalled') {
    const ang = (i / ORB_PARTICLE_COUNT) * Math.PI * 2 - Math.PI / 2
    const jitter = mode === 'error' ? (((i * 3) % 5) - 2) * 0.045 : 0
    const visible = mode === 'stalled' ? i % 4 === 0 : i % 3 === 0
    const rad = 1.02 + jitter
    const [x, y, z] = rot3(Math.cos(ang) * rad, Math.sin(ang) * rad, 0, 0.12, -0.08)
    return { x, y, z, a: visible ? (mode === 'stalled' ? 0.62 : 0.82) : 0, r: visible ? 0.78 : 0.4 }
  }
  if (mode === 'idle') {
    const ang = (i / ORB_PARTICLE_COUNT) * Math.PI * 2
    const visible = i % 4 === 0
    return { x: Math.cos(ang) * 0.94, y: Math.sin(ang) * 0.94, z: 0, a: visible ? 0.44 : 0, r: 0.72 }
  }
  if (mode === 'waiting') {
    const b = Math.sin(t * 1.9)
    const outer = i < 84
    const idx = outer ? i : i - 84
    const cnt = outer ? 84 : 44
    const ang = (idx / cnt) * Math.PI * 2 + (outer ? t * 0.22 : -t * 0.3)
    const rad = outer ? 0.98 + b * 0.07 : 0.66 - b * 0.05
    const visible = idx % 2 === 0
    const [x, y, z] = rot3(Math.cos(ang) * rad, Math.sin(ang) * rad, Math.sin(ang * 2) * 0.06, 0.12, Math.sin(t * 0.5) * 0.12)
    return { x, y, z, a: visible ? (outer ? 0.84 : 0.46) : 0, r: outer ? 0.76 : 0.6 }
  }
  if (mode === 'thinking') {
    const lock = Math.sin(t * 0.85)
    const rowDir = s.row % 2 === 0 ? 1 : -1
    const th = s.latTh + t * 0.42 * rowDir + Math.max(0, lock) * 0.55 * rowDir
    const sp = Math.sin(s.latPhi), cp = Math.cos(s.latPhi)
    const [x, y, z] = rot3(sp * Math.cos(th), cp, sp * Math.sin(th), 0.32, t * 0.38)
    return { x, y, z, a: 0.84, r: 0.72 }
  }
  if (mode === 'searching') {
    const [x, y, z] = rot3(s.fx, s.fy, s.fz, 0.26, t * 0.52)
    const scan = (t * 2.1) % (Math.PI * 2)
    const ang = (Math.atan2(x, z) + Math.PI * 2) % (Math.PI * 2)
    let diff = Math.abs(ang - scan)
    if (diff > Math.PI) diff = Math.PI * 2 - diff
    const beam = Math.max(0, 1 - diff / 0.52)
    return { x, y, z, a: 0.36 + beam * 0.64, r: 0.62 + beam * 0.44 }
  }
  if (mode === 'streaming') {
    const col = i % 16, row = Math.floor(i / 16)
    const u = (col / 16) * Math.PI * 2 + t * 0.42
    const v = ((row + 0.6) / 8.2) * Math.PI
    const sp = Math.sin(v), cp = Math.cos(v)
    const ripple = Math.sin(u * 2 - t * 2.8 + row * 0.65) * 0.11 * sp
    const rad = 0.98 + ripple
    const [x, y, z] = rot3(sp * Math.cos(u) * rad, cp * rad, sp * Math.sin(u) * rad, 0.26, t * 0.32)
    const crest = 0.5 + 0.5 * Math.sin(u * 2 - t * 2.8 + row * 0.65)
    return { x, y, z, a: 0.34 + crest * 0.64, r: 0.62 + crest * 0.3 }
  }
  if (mode === 'tool') {
    const phi0 = Math.acos(Math.max(-1, Math.min(1, s.fy)))
    const th = s.fth + t * (0.9 + 0.55 * Math.sin(phi0 * 2 - t * 1.2))
    const phi = Math.max(0.14, Math.min(Math.PI - 0.14, phi0 + Math.sin(t * 1.7 + s.h1 * 6.283) * 0.16))
    const sp = Math.sin(phi), cp = Math.cos(phi)
    const rad = 0.96 + 0.06 * Math.sin(t * 2.4 + s.h2 * 6.283)
    const [x, y, z] = rot3(sp * Math.cos(th) * rad, cp * rad, sp * Math.sin(th) * rad, 0.24, t * 0.45)
    const pulse = 0.5 + 0.5 * Math.sin(t * 3.2 + s.h3 * 6.283)
    return { x, y, z, a: 0.36 + pulse * 0.6, r: 0.6 + pulse * 0.34 }
  }
  // connecting: awaiting-first-token / queued / subagent-wait / retrying
  const nodeLimit = phase === 'awaiting-first-token' || phase === 'queued' ? 18 : 26
  const speedMul = phase === 'retrying' ? 1.55 : phase === 'queued' ? 0.65 : 1
  if (i < nodeLimit) {
    const phi = s.nodePhi + Math.sin(t * (0.24 + s.h1 * 0.3) * speedMul + s.h2 * 6.283) * 0.22
    const th = s.nodeTh + t * (0.28 + s.h3 * 0.26) * speedMul
    const [x, y, z] = rot3(Math.sin(phi) * Math.cos(th), Math.cos(phi), Math.sin(phi) * Math.sin(th), 0.22, t * 0.22 * speedMul)
    return { x, y, z, a: 0.94, r: phase === 'awaiting-first-token' ? 0.92 : 0.86 }
  }
  const [x, y, z] = rot3(s.fx * 0.96, s.fy * 0.96, s.fz * 0.96, 0.22, t * 0.26)
  return { x, y, z, a: 0.22, r: 0.52 }
}

export function computeOrbTargets(mode: SessionOrbMode, phase: SessionPhase, t: number): OrbParticle[] {
  return Array.from({ length: ORB_PARTICLE_COUNT }, (_, i) => orbParticleTarget(mode, phase, i, t))
}

export function projectOrbParticle(
  x: number, y: number, z: number, size: number, tiltX = 0, tiltY = 0
): { sx: number; sy: number; z: number; s: number; d: number } {
  const cx = size / 2, cy = size / 2, rad = size * 0.39, fov = 3.4
  const [rx, ry, rz] = tiltX || tiltY ? rot3(x, y, z, tiltX, tiltY) : [x, y, z]
  const s = fov / (fov - rz)
  return { sx: cx + rx * rad * s, sy: cy + ry * rad * s, z: rz, s, d: (rz + 1) * 0.5 }
}

export function parseCssRgb(raw: string, fallback: readonly [number, number, number]): readonly [number, number, number] {
  const s = String(raw || '').trim()
  if (s.startsWith('#')) {
    const hex = s.slice(1)
    if (hex.length === 3) {
      return [parseInt(hex[0] + hex[0], 16), parseInt(hex[1] + hex[1], 16), parseInt(hex[2] + hex[2], 16)]
    }
    if (hex.length >= 6) {
      return [parseInt(hex.slice(0, 2), 16), parseInt(hex.slice(2, 4), 16), parseInt(hex.slice(4, 6), 16)]
    }
  }
  const m = s.match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i)
  if (m) return [Number(m[1]), Number(m[2]), Number(m[3])]
  return fallback
}

export function resolveOrbColors(host: Element): OrbColors {
  const isDark = Boolean(typeof document !== 'undefined' && document.documentElement?.classList?.contains('dark'))
  const fallbackInk: readonly [number, number, number] = isDark ? [242, 240, 232] : [25, 24, 22]
  try {
    const cs = getComputedStyle(host)
    return {
      ink: parseCssRgb(cs.getPropertyValue('--sem-fg'), fallbackInk),
      accent: parseCssRgb(cs.getPropertyValue('--sem-accent'), isDark ? [217, 119, 87] : [167, 70, 40]),
      ok: parseCssRgb(cs.getPropertyValue('--sem-ok'), isDark ? [76, 183, 115] : [23, 106, 58]),
      warn: parseCssRgb(cs.getPropertyValue('--sem-warn'), isDark ? [224, 159, 62] : [131, 82, 14]),
      danger: parseCssRgb(cs.getPropertyValue('--sem-danger'), isDark ? [241, 126, 130] : [197, 48, 48]),
      muted: parseCssRgb(cs.getPropertyValue('--sem-muted'), isDark ? [168, 164, 155] : [97, 94, 86])
    }
  } catch {
    return {
      ink: fallbackInk,
      accent: isDark ? [217, 119, 87] : [167, 70, 40],
      ok: isDark ? [76, 183, 115] : [23, 106, 58],
      warn: isDark ? [224, 159, 62] : [131, 82, 14],
      danger: isDark ? [241, 126, 130] : [197, 48, 48],
      muted: isDark ? [168, 164, 155] : [97, 94, 86]
    }
  }
}

export function drawStatusOrbFrame(
  ctx: CanvasRenderingContext2D,
  size: number,
  particles: readonly OrbParticle[],
  channels: OrbChannels,
  mode: SessionOrbMode,
  phase: SessionPhase,
  t: number,
  colors: OrbColors,
  tiltX: number,
  tiltY: number,
  stride = 1
): void {
  const cx = size / 2, cy = size / 2, unit = size / 44
  const tint = phase === 'retrying' || mode === 'stalled' || mode === 'waiting'
    ? colors.warn
    : mode === 'error'
      ? colors.danger
      : mode === 'complete'
        ? colors.ok
        : mode === 'idle'
          ? colors.muted
          : phase === 'awaiting-first-token' || phase === 'queued'
            ? colors.accent
            : colors.ink
  const rgba = (a: number) => `rgba(${tint[0]},${tint[1]},${tint[2]},${Math.max(0, Math.min(1, a)).toFixed(3)})`
  ctx.clearRect(0, 0, size, size)

  const projected: Array<{ sx: number; sy: number; z: number; s: number; d: number; x: number; y: number; a: number; r: number }> = []
  for (let i = 0; i < particles.length; i += stride) {
    const p = particles[i]
    projected.push({ ...projectOrbParticle(p.x, p.y, p.z, size, tiltX, tiltY), x: p.x, y: p.y, a: p.a, r: p.r })
  }

  if (channels.edge > 0.01) {
    ctx.lineWidth = Math.max(0.55, unit * 0.6)
    const nodeCount = Math.min(26, projected.length)
    const activeEdges: Array<[typeof projected[number], typeof projected[number]]> = []
    for (let i = 0; i < nodeCount; i += 1) {
      const a0 = particles[i * stride], pa = projected[i]
      for (let j = i + 1; j < nodeCount; j += 1) {
        const b0 = particles[j * stride]
        const dist = Math.hypot(a0.x - b0.x, a0.y - b0.y, a0.z - b0.z)
        if (dist < 0.95) {
          const pb = projected[j]
          const fade = (1 - dist / 0.95) * (0.2 + 0.8 * ((pa.d + pb.d) * 0.5)) * channels.edge
          ctx.strokeStyle = rgba(fade * 0.42)
          ctx.beginPath(); ctx.moveTo(pa.sx, pa.sy); ctx.lineTo(pb.sx, pb.sy); ctx.stroke()
          if (activeEdges.length < 4 && fade > 0.22) activeEdges.push([pa, pb])
        }
      }
    }
    for (let k = 0; k < activeEdges.length; k += 1) {
      const [pa, pb] = activeEdges[k], u = (t * 0.85 + k * 0.33) % 1
      ctx.fillStyle = rgba(0.9 * channels.edge)
      ctx.beginPath(); ctx.arc(pa.sx + (pb.sx - pa.sx) * u, pa.sy + (pb.sy - pa.sy) * u, Math.max(0.75, unit * 0.95), 0, Math.PI * 2); ctx.fill()
    }
  }

  projected.sort((a, b) => a.z - b.z)
  for (const p of projected) {
    if (p.a < 0.015) continue
    const depthAlpha = p.a * (0.16 + 0.84 * Math.pow(p.d, 1.15))
    ctx.fillStyle = rgba(depthAlpha * 0.92)
    ctx.beginPath()
    ctx.arc(p.sx, p.sy, Math.max(0.45, p.r * unit * p.s * (stride > 1 ? 1.15 : 1)), 0, Math.PI * 2)
    ctx.fill()
  }

  if (channels.check > 0.02 || channels.stop > 0.02 || channels.err > 0.02) {
    ctx.save()
    ctx.lineCap = 'round'; ctx.lineJoin = 'round'
    ctx.lineWidth = Math.max(1.65, size * 0.045)
    if (channels.check > 0.02) {
      ctx.strokeStyle = rgba(0.9 * channels.check)
      ctx.beginPath()
      ctx.moveTo(cx - size * 0.12, cy + size * 0.01)
      ctx.lineTo(cx - size * 0.03, cy + size * 0.1)
      ctx.lineTo(cx + size * 0.13, cy - size * 0.09)
      ctx.stroke()
    }
    if (channels.stop > 0.02) {
      ctx.strokeStyle = rgba(0.8 * channels.stop)
      ctx.beginPath()
      ctx.moveTo(cx - size * 0.09, cy); ctx.lineTo(cx + size * 0.09, cy)
      ctx.stroke()
    }
    if (channels.err > 0.02) {
      ctx.strokeStyle = rgba(0.92 * channels.err); ctx.fillStyle = rgba(0.92 * channels.err)
      ctx.beginPath(); ctx.moveTo(cx, cy - size * 0.12); ctx.lineTo(cx, cy + size * 0.03); ctx.stroke()
      ctx.beginPath(); ctx.arc(cx, cy + size * 0.11, Math.max(1.1, size * 0.028), 0, Math.PI * 2); ctx.fill()
    }
    ctx.restore()
  }
}

export interface StatusOrbController {
  el: HTMLElement
  canvas: HTMLCanvasElement
  update(phaseInfo: SessionPhaseInfo, opts?: { percent?: number; motionMode?: OrbMotionMode; hidden?: boolean }): void
  setPaused(paused: boolean): void
  dispose(): void
}

const ANIMATED_MODES = new Set<SessionOrbMode>(['connecting', 'thinking', 'searching', 'tool', 'streaming', 'waiting'])

export function createStatusOrb(opts?: { size?: number; motionMode?: OrbMotionMode }): StatusOrbController {
  const size = opts?.size ?? 39
  const wrap = document.createElement('div')
  wrap.className = 'pt-orb-wrap'
  const canvas = document.createElement('canvas')
  canvas.className = 'pt-orb-canvas'
  canvas.style.width = `${size}px`
  canvas.style.height = `${size}px`
  wrap.appendChild(canvas)

  let mode: SessionOrbMode = 'idle'
  let phase: SessionPhase = 'idle'
  let motionMode: OrbMotionMode = opts?.motionMode ?? 'auto'
  let isVisibleInViewport = true
  let pausedByHost = false
  let disposed = false
  let t = 1.2
  let tiltX = 0, tiltY = 0, targetX = 0, targetY = 0
  let settled = false
  const particles = computeOrbTargets(mode, phase, t)
  const channels: OrbChannels = { edge: 0, check: 0, stop: 0, err: 0 }

  function shouldAnimate(): boolean {
    if (disposed || pausedByHost || wrap.hidden || !isVisibleInViewport) return false
    if (!ANIMATED_MODES.has(mode)) return false
    return !(isReducedMotionActive() && motionMode !== 'always')
  }

  function getStride(): number {
    return isLowPowerRender() ? 2 : 1
  }

  function drawNow(): void {
    if (typeof canvas.getContext !== 'function') return
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    const dpr = Math.min(3, Math.max(2, Number(globalThis.devicePixelRatio) || 2))
    const pxW = Math.round(size * dpr)
    if (canvas.width !== pxW || canvas.height !== pxW) {
      canvas.width = pxW
      canvas.height = pxW
    }
    ctx.save()
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    drawStatusOrbFrame(ctx, size, particles, channels, mode, phase, t, resolveOrbColors(wrap), tiltX, tiltY, getStride())
    ctx.restore()
  }

  function snapToTarget(): void {
    const target = computeOrbTargets(mode, phase, t)
    for (let i = 0; i < ORB_PARTICLE_COUNT; i += 1) particles[i] = target[i]
    channels.edge = mode === 'connecting' ? 1 : 0
    channels.check = mode === 'complete' ? 1 : 0
    channels.stop = mode === 'stalled' ? 1 : 0
    channels.err = mode === 'error' ? 1 : 0
    settled = true
    drawNow()
  }

  const unregister = sharedOrbLoop.register({
    isActive: () => !(isReducedMotionActive() && motionMode !== 'always') && !pausedByHost && !wrap.hidden && isVisibleInViewport && (shouldAnimate() || !settled) && isOrbForeground() && !disposed,
    drawStatic: () => snapToTarget(),
    step: (_nowMs, dt) => {
      if (disposed || pausedByHost || wrap.hidden || !isVisibleInViewport) return false
      const anim = shouldAnimate()
      if (isReducedMotionActive() && motionMode !== 'always') {
        snapToTarget()
        return false
      }
      if (anim) t += dt
      const k = 1 - Math.exp(-dt * 6.2)
      tiltX += (targetX - tiltX) * Math.min(1, dt * 10)
      tiltY += (targetY - tiltY) * Math.min(1, dt * 10)
      let maxDelta = 0
      for (let i = 0; i < ORB_PARTICLE_COUNT; i += 1) {
        const p = particles[i], tg = orbParticleTarget(mode, phase, i, t)
        const dx = tg.x - p.x, dy = tg.y - p.y, dz = tg.z - p.z, da = tg.a - p.a
        p.x += dx * k; p.y += dy * k; p.z += dz * k; p.a += da * k; p.r += (tg.r - p.r) * k
        maxDelta = Math.max(maxDelta, Math.abs(dx) + Math.abs(dy) + Math.abs(dz) + Math.abs(da))
      }
      const chT: OrbChannels = {
        edge: mode === 'connecting' ? 1 : 0,
        check: mode === 'complete' ? 1 : 0,
        stop: mode === 'stalled' ? 1 : 0,
        err: mode === 'error' ? 1 : 0
      }
      for (const key of ['edge', 'check', 'stop', 'err'] as const) {
        const diff = chT[key] - channels[key]
        channels[key] += diff * k
        maxDelta = Math.max(maxDelta, Math.abs(diff))
      }
      drawNow()
      if (!anim && maxDelta < 0.004 && Math.abs(tiltX) < 0.002 && Math.abs(tiltY) < 0.002) {
        snapToTarget()
        return false
      }
      settled = false
      return true
    }
  })

  const observer = typeof IntersectionObserver === 'function'
    ? new IntersectionObserver((entries) => {
        isVisibleInViewport = Boolean(entries[0]?.isIntersecting)
        if (isVisibleInViewport) sharedOrbLoop.wake()
      })
    : null
  observer?.observe(wrap)

  const themeObserver = typeof MutationObserver === 'function' && typeof document !== 'undefined' && document.documentElement
    ? new MutationObserver(() => {
        if (disposed || wrap.hidden) return
        drawNow()
        sharedOrbLoop.wake()
      })
    : null
  if (themeObserver && typeof document !== 'undefined' && document.documentElement) {
    themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'data-render'] })
  }

  const onMove = (e: PointerEvent) => {
    const r = wrap.getBoundingClientRect?.()
    if (!r || !r.width || !r.height) return
    targetY = (((e.clientX - r.left) / r.width) * 2 - 1) * 0.28
    targetX = -(((e.clientY - r.top) / r.height) * 2 - 1) * 0.28
  }
  const onLeave = () => { targetX = 0; targetY = 0 }
  wrap.addEventListener?.('pointermove', onMove)
  wrap.addEventListener?.('pointerleave', onLeave)

  function update(phaseInfo: SessionPhaseInfo, updateOpts?: { percent?: number; motionMode?: OrbMotionMode; hidden?: boolean }): void {
    const hidden = Boolean(updateOpts?.hidden)
    wrap.hidden = hidden
    const nextMotion = updateOpts?.motionMode ?? motionMode
    const modeChanged = mode !== phaseInfo.orbMode || phase !== phaseInfo.phase || nextMotion !== motionMode
    mode = phaseInfo.orbMode
    phase = phaseInfo.phase
    motionMode = nextMotion

    wrap.setAttribute('data-orb-mode', mode)
    wrap.setAttribute('data-phase', phase)
    canvas.setAttribute('data-orb-mode', mode)
    canvas.setAttribute('data-phase', phase)
    const tipText = [phaseInfo.label, phaseInfo.detail, updateOpts?.percent !== undefined ? `${updateOpts.percent}%` : ''].filter(Boolean).join(' / ')
    wrap.setAttribute('role', updateOpts?.percent !== undefined ? 'progressbar' : 'img')
    if (updateOpts?.percent !== undefined) {
      wrap.setAttribute('aria-valuenow', String(updateOpts.percent))
      wrap.setAttribute('aria-valuemin', '0')
      wrap.setAttribute('aria-valuemax', '100')
    } else {
      wrap.removeAttribute('aria-valuenow')
      wrap.removeAttribute('aria-valuemin')
      wrap.removeAttribute('aria-valuemax')
    }
    setPanelTip(wrap, tipText)
    if (hidden) return
    if (modeChanged) settled = false
    if (!ANIMATED_MODES.has(mode)) { targetX = 0; targetY = 0 }
    if (isReducedMotionActive() && motionMode !== 'always') snapToTarget()
    else {
      if (modeChanged) drawNow()
      sharedOrbLoop.wake()
    }
  }

  function setPaused(paused: boolean): void {
    const nextPaused = Boolean(paused)
    if (pausedByHost === nextPaused) return
    pausedByHost = nextPaused
    if (!pausedByHost && !disposed && !wrap.hidden) {
      drawNow()
    }
    sharedOrbLoop.wake()
  }

  return {
    el: wrap,
    canvas,
    update,
    setPaused,
    dispose() {
      disposed = true
      unregister()
      observer?.disconnect()
      themeObserver?.disconnect()
      wrap.removeEventListener?.('pointermove', onMove)
      wrap.removeEventListener?.('pointerleave', onLeave)
    }
  }
}
