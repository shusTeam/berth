import { createMorphController, interpolateMorphPath, type MorphIconName } from './morph-core.ts'

export { createMorphController, interpolateMorphPath, type MorphIconName } from './morph-core.ts'

const SVG_NS = 'http://www.w3.org/2000/svg'

export interface MorphIconHandle {
  el: SVGSVGElement
  setState(active: boolean): void
  dispose(): void
}

export function createMorphIcon(
  name: MorphIconName,
  options?: { initialActive?: boolean; sizePx?: number }
): MorphIconHandle {
  const svg = document.createElementNS(SVG_NS, 'svg')
  const size = options?.sizePx ?? 15
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('aria-hidden', 'true')
  svg.classList.add('pt-morph-icon')
  svg.style.setProperty('--pt-icon-size', `${size}px`)

  const pathEl = document.createElementNS(SVG_NS, 'path')
  pathEl.setAttribute('fill', 'none')
  pathEl.setAttribute('stroke', 'currentColor')
  pathEl.setAttribute('stroke-width', '1.5')
  pathEl.setAttribute('stroke-linecap', 'round')
  pathEl.setAttribute('stroke-linejoin', 'round')
  svg.appendChild(pathEl)

  const controller = createMorphController(name, {
    initialActive: options?.initialActive,
    isReducedMotion: () =>
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches,
    onPathChange: (d) => {
      pathEl.setAttribute('d', d)
    }
  })

  return {
    el: svg,
    setState: controller.setState,
    dispose: controller.dispose
  }
}
