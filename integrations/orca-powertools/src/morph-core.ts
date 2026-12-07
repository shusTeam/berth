export type MorphIconName = 'chevron' | 'translate' | 'copyCheck' | 'pin' | 'refresh' | 'plusClose' | 'sendCheck' | 'steerBolt'

export interface ParsedSegment {
  cmd: 'M' | 'L'
  coords: number[]
}

export const MORPH_PAIR_DEFS: Record<MorphIconName, [string, string]> = {
  chevron: ['M 9 6 L 15 12 L 9 18', 'M 6 9 L 12 15 L 18 9'],
  translate: [
    'M 5 7 L 13 7 M 9 5 L 9 7 M 6 11 L 12 17 M 12 11 L 6 17',
    'M 5 12 L 10 17 M 10 17 L 19 8 M 5 20 L 12 20 M 12 20 L 19 20'
  ],
  copyCheck: [
    'M 9 9 L 19 9 L 19 19 L 9 19 L 9 9 M 5 15 L 5 5 L 15 5',
    'M 5 12 L 10 17 L 19 7 L 10 17 L 5 12 M 5 12 L 10 17 L 19 7'
  ],
  pin: [
    'M 14 4 L 20 10 L 16 14 L 17 18 L 6 7 L 10 8 L 14 4 M 10 14 L 4 20',
    'M 8 5 L 16 5 L 15 11 L 18 14 L 6 14 L 9 11 L 8 5 M 12 14 L 12 21'
  ],
  refresh: [
    'M 5 12 L 9 6 L 17 6 M 19 12 L 15 18 L 7 18',
    'M 19 12 L 15 18 L 7 18 M 5 12 L 9 6 L 17 6'
  ],
  plusClose: [
    'M 5 12 L 19 12 M 12 5 L 12 19',
    'M 7 7 L 17 17 M 17 7 L 7 17'
  ],
  sendCheck: [
    'M 12 19 L 12 5 M 6 11 L 12 5 L 18 11',
    'M 5 12 L 10 17 M 10 17 L 14 12 L 19 7'
  ],
  steerBolt: [
    'M 5 9 L 12 9 L 19 9 M 5 15 L 10 15 L 15 15',
    'M 13 4 L 7 12 L 12 12 M 12 12 L 17 12 L 11 20'
  ]
}

function parsePathSegments(d: string): ParsedSegment[] {
  const tokens = d.trim().split(/\s+/)
  const out: ParsedSegment[] = []
  for (let i = 0; i < tokens.length; i += 3) {
    const cmd = tokens[i]
    if (cmd !== 'M' && cmd !== 'L') {
      throw new Error(`Unsupported SVG morph path command: ${cmd}`)
    }
    out.push({ cmd, coords: [Number(tokens[i + 1]), Number(tokens[i + 2])] })
  }
  return out
}

const PARSED_PAIRS: Record<MorphIconName, { a: ParsedSegment[]; b: ParsedSegment[] }> = {
  chevron: { a: parsePathSegments(MORPH_PAIR_DEFS.chevron[0]), b: parsePathSegments(MORPH_PAIR_DEFS.chevron[1]) },
  translate: { a: parsePathSegments(MORPH_PAIR_DEFS.translate[0]), b: parsePathSegments(MORPH_PAIR_DEFS.translate[1]) },
  copyCheck: { a: parsePathSegments(MORPH_PAIR_DEFS.copyCheck[0]), b: parsePathSegments(MORPH_PAIR_DEFS.copyCheck[1]) },
  pin: { a: parsePathSegments(MORPH_PAIR_DEFS.pin[0]), b: parsePathSegments(MORPH_PAIR_DEFS.pin[1]) },
  refresh: { a: parsePathSegments(MORPH_PAIR_DEFS.refresh[0]), b: parsePathSegments(MORPH_PAIR_DEFS.refresh[1]) },
  plusClose: { a: parsePathSegments(MORPH_PAIR_DEFS.plusClose[0]), b: parsePathSegments(MORPH_PAIR_DEFS.plusClose[1]) },
  sendCheck: { a: parsePathSegments(MORPH_PAIR_DEFS.sendCheck[0]), b: parsePathSegments(MORPH_PAIR_DEFS.sendCheck[1]) },
  steerBolt: { a: parsePathSegments(MORPH_PAIR_DEFS.steerBolt[0]), b: parsePathSegments(MORPH_PAIR_DEFS.steerBolt[1]) }
}

export function interpolateMorphPath(name: MorphIconName, progress: number): string {
  const pair = PARSED_PAIRS[name]
  const t = Math.max(0, Math.min(1, progress))
  return pair.a
    .map((segA, i) => {
      const segB = pair.b[i] ?? segA
      const x = segA.coords[0] + (segB.coords[0] - segA.coords[0]) * t
      const y = segA.coords[1] + (segB.coords[1] - segA.coords[1]) * t
      return `${segA.cmd} ${x.toFixed(2)} ${y.toFixed(2)}`
    })
    .join(' ')
}

export function createMorphController(
  name: MorphIconName,
  options: {
    initialActive?: boolean
    durationMs?: number
    onPathChange: (d: string, currentT: number) => void
    isReducedMotion?: () => boolean
  }
) {
  let current = options.initialActive ? 1 : 0
  let target = current
  let rafId = 0
  const duration = options.durationMs ?? 175

  const emit = (): void => {
    options.onPathChange(interpolateMorphPath(name, current), current)
  }

  emit()

  function setState(active: boolean): void {
    const nextTarget = active ? 1 : 0
    if (nextTarget === target && rafId === 0) return
    target = nextTarget
    if (rafId && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(rafId)
      rafId = 0
    }
    const reduced = options.isReducedMotion ? options.isReducedMotion() : false
    if (reduced || typeof requestAnimationFrame !== 'function') {
      current = target
      emit()
      return
    }
    const startVal = current
    const startTime = performance.now()
    const tick = (now: number): void => {
      const ratio = Math.min(1, (now - startTime) / duration)
      const eased = 1 - Math.pow(1 - ratio, 3)
      current = startVal + (target - startVal) * eased
      emit()
      if (ratio < 1) {
        rafId = requestAnimationFrame(tick)
      } else {
        rafId = 0
      }
    }
    rafId = requestAnimationFrame(tick)
  }

  function dispose(): void {
    if (rafId && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(rafId)
      rafId = 0
    }
  }

  return {
    setState,
    getProgress: () => current,
    dispose
  }
}
