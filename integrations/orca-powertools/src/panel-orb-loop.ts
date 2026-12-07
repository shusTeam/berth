export interface OrbLoopParticipant {
  step(nowMs: number, dtSec: number): boolean
  isActive(): boolean
  drawStatic(): void
}

export function isReducedMotionActive(): boolean {
  try {
    return Boolean(typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches)
  } catch {
    return false
  }
}

export function isLowPowerRender(): boolean {
  try {
    return typeof document !== 'undefined' && document.documentElement?.dataset?.render === 'low'
  } catch {
    return false
  }
}

export function isOrbForeground(): boolean {
  try {
    if (typeof document === 'undefined') return true
    return !(document.hidden || document.visibilityState === 'hidden')
  } catch {
    return true
  }
}

export function createOrbLoopController() {
  const entries = new Set<OrbLoopParticipant>()
  let rafId = 0
  let lastMs = 0
  let lastDrawMs = 0
  let listening = false
  let disposed = false

  function stopRaf(): void {
    if (rafId && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(rafId)
    rafId = 0
    lastMs = 0
  }

  function onWake(): void {
    if (disposed || entries.size === 0 || !isOrbForeground()) {
      stopRaf()
      return
    }
    const anyActive = Array.from(entries).some((e) => e.isActive())
    if (!anyActive) {
      stopRaf()
      return
    }
    if (!rafId && typeof requestAnimationFrame === 'function') {
      lastMs = 0
      rafId = requestAnimationFrame(tick)
    }
  }

  function installListeners(): void {
    if (listening || typeof document === 'undefined') return
    listening = true
    document.addEventListener?.('visibilitychange', onWake)
  }

  function removeListeners(): void {
    if (!listening || typeof document === 'undefined') return
    listening = false
    document.removeEventListener?.('visibilitychange', onWake)
  }

  function tick(now: number): void {
    rafId = 0
    if (disposed || !isOrbForeground()) {
      lastMs = 0
      return
    }
    const lowPower = isLowPowerRender()
    if (lowPower && lastDrawMs && now - lastDrawMs < 50) {
      rafId = requestAnimationFrame(tick)
      return
    }
    const dt = lastMs ? Math.min(0.05, Math.max(0.001, (now - lastMs) / 1000)) : 0.016
    lastMs = now
    lastDrawMs = now

    let anyNeedsMore = false
    for (const entry of Array.from(entries)) {
      if (entry.step(now, dt)) anyNeedsMore = true
    }
    if (anyNeedsMore && isOrbForeground() && typeof requestAnimationFrame === 'function') {
      rafId = requestAnimationFrame(tick)
    } else {
      lastMs = 0
    }
  }

  function register(entry: OrbLoopParticipant): () => void {
    disposed = false
    entries.add(entry)
    installListeners()
    onWake()
    return () => {
      entries.delete(entry)
      if (entries.size === 0) {
        stopRaf()
        removeListeners()
      }
    }
  }

  function wake(): void {
    onWake()
  }

  function reset(): void {
    entries.clear()
    stopRaf()
    removeListeners()
  }

  return {
    register,
    wake,
    reset,
    isRunning: () => rafId !== 0,
    size: () => entries.size
  }
}

export const sharedOrbLoop = createOrbLoopController()
