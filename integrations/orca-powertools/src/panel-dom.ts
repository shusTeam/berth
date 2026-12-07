import { createMorphIcon, type MorphIconName } from './morph-icons.ts'

export type PanelTone = 'accent' | 'ok' | 'warn' | 'danger' | 'neutral'

const PANEL_ICON_PATHS = {
  expand: 'M9 4H4v5m11-5h5v5M4 15v5h5m11-5v5h-5',
  focus: 'M13 5h6v6m0-6-8 8m-2-7H5v13h13v-4',
  inspect: 'M16 16l4 4M17 11a6 6 0 1 1-12 0 6 6 0 0 1 12 0Z',
  settings: 'M9 3h6l1 4 4 1v6l-4 2-1 5H9l-1-5-4-2V8l4-1Zm6 9a3 3 0 1 0-6 0 3 3 0 0 0 6 0Z',
  check: 'm5 12 4 4 10-10',
  pending: 'M19 12a7 7 0 1 1-14 0 7 7 0 0 1 14 0Z',
  running: 'M19 12a7 7 0 1 1-7-7m0 3v4l3 2',
  failed: 'M19 12a7 7 0 1 1-14 0 7 7 0 0 1 14 0ZM12 8v4m0 3h.01',
  skipped: 'M19 12a7 7 0 1 1-14 0 7 7 0 0 1 14 0ZM7 17 17 7'
} as const

export function panelIcon(name: keyof typeof PANEL_ICON_PATHS): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg'
  const svg = document.createElementNS(ns, 'svg')
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('aria-hidden', 'true')
  svg.classList.add('pt-morph-icon', 'pt-icon-' + name)
  const path = document.createElementNS(ns, 'path')
  path.setAttribute('d', PANEL_ICON_PATHS[name])
  path.setAttribute('fill', 'none')
  path.setAttribute('stroke', 'currentColor')
  path.setAttribute('stroke-width', '1.5')
  path.setAttribute('stroke-linecap', 'round')
  path.setAttribute('stroke-linejoin', 'round')
  svg.appendChild(path)
  return svg
}

export function setPanelTip(node: Element, label: string): void {
  node.setAttribute('aria-label', label)
  node.setAttribute('data-pt-tip', label)
}

export function createIconButton(name: keyof typeof PANEL_ICON_PATHS, label: string, onClick: () => void): HTMLButtonElement {
  const button = el('button', 'pt-icon-btn')
  setPanelTip(button, label)
  button.appendChild(panelIcon(name))
  button.addEventListener('click', onClick)
  return button
}

export interface OrcaHtmlPluginApi {
  plugin: {
    request<T = unknown>(name: string, input?: unknown): Promise<T>
    on(event: string, fn: (payload: unknown) => void): { dispose(): void }
  }
  on?(event: string, fn: (payload: unknown) => void): { dispose(): void }
  theme?: { get?(): Promise<{ colorScheme?: string }> }
}

export function getOrcaClient(): OrcaHtmlPluginApi | null {
  return (globalThis as { orca?: OrcaHtmlPluginApi }).orca ?? null
}

export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  cls?: string,
  text?: string
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  if (tag === 'button') (node as HTMLButtonElement).type = 'button'
  if (cls) node.className = cls
  if (text !== undefined) node.textContent = text
  return node
}

export function formatRelTime(ts?: number): string {
  if (!ts || !Number.isFinite(ts)) return '未知'
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000))
  if (diffSec < 60) return '刚刚'
  const min = Math.floor(diffSec / 60)
  if (min < 60) return `${min} 分钟前`
  const hr = Math.floor(min / 60)
  if (hr < 24) return `${hr} 小时前`
  return `${Math.floor(hr / 24)} 天前`
}

export function badgeTone(st: string): PanelTone {
  if (st === 'working' || st === 'in_progress' || st === 'running') return 'accent'
  if (st === 'done' || st === 'completed' || st === 'PASS') return 'ok'
  if (st === 'waiting' || st === 'blocked' || st === 'NEEDS_CHANGES') return 'warn'
  if (st === 'failed' || st === 'ERROR' || st === 'P0') return 'danger'
  return 'neutral'
}

export function createMorphIconButton(opts: {
  icon: MorphIconName
  label: string
  initialActive?: boolean
  onClick: () => void
}): { btn: HTMLButtonElement; setActive: (v: boolean) => void; dispose: () => void } {
  const btn = el('button', 'pt-icon-btn')
  setPanelTip(btn, opts.label)
  let active = Boolean(opts.initialActive)
  const handle = createMorphIcon(opts.icon, { initialActive: active, sizePx: 15 })
  btn.appendChild(handle.el)

  btn.addEventListener('mouseenter', () => { if (!active) handle.setState(true) })
  btn.addEventListener('mouseleave', () => handle.setState(active))
  btn.addEventListener('focus', () => { if (!active) handle.setState(true) })
  btn.addEventListener('blur', () => handle.setState(active))
  btn.addEventListener('click', opts.onClick)

  return {
    btn,
    setActive(v: boolean) {
      active = v
      handle.setState(v)
    },
    dispose: handle.dispose
  }
}

export function installPanelTooltip(root: HTMLElement): () => void {
  const tip = el('div', 'pt-panel-tip')
  document.body.appendChild(tip)
  let currentTarget: Element | null = null

  const showFor = (target: Element) => {
    const msg = target.getAttribute('data-pt-tip')
    if (!msg) return
    currentTarget = target
    tip.textContent = msg
    const r = target.getBoundingClientRect()
    tip.setAttribute('data-open', '1')
    const tw = tip.offsetWidth || 111
    const th = tip.offsetHeight || 25
    const left = Math.max(7, Math.min(window.innerWidth - tw - 7, r.left + r.width / 2 - tw / 2))
    const top = r.bottom + 5 + th > window.innerHeight ? Math.max(7, r.top - th - 5) : r.bottom + 5
    tip.style.left = `${Math.round(left)}px`
    tip.style.top = `${Math.round(top)}px`
  }

  const hide = () => {
    currentTarget = null
    tip.removeAttribute('data-open')
  }

  const onOver = (ev: Event) => {
    const t = ev.target instanceof Element ? ev.target.closest('[data-pt-tip]') : null
    if (t && t !== currentTarget) showFor(t)
  }
  const onOut = (ev: Event) => {
    if (!currentTarget) return
    const rel = (ev as MouseEvent).relatedTarget
    if (rel instanceof Element && currentTarget.contains(rel)) return
    hide()
  }

  root.addEventListener('mouseover', onOver)
  root.addEventListener('mouseout', onOut)
  root.addEventListener('focusin', onOver)
  root.addEventListener('focusout', hide)

  return () => {
    root.removeEventListener('mouseover', onOver)
    root.removeEventListener('mouseout', onOut)
    root.removeEventListener('focusin', onOver)
    root.removeEventListener('focusout', hide)
    tip.remove()
  }
}

export function installPanelScrollbars(root: HTMLElement): () => void {
  const timers = new Map<Element, number>()
  const onScroll = (ev: Event) => {
    const target = ev.target
    if (!(target instanceof Element)) return
    target.setAttribute('data-pt-scrolling', '1')
    const prev = timers.get(target)
    if (prev) window.clearTimeout(prev)
    timers.set(target, window.setTimeout(() => {
      timers.delete(target)
      target.removeAttribute('data-pt-scrolling')
    }, 720))
  }
  root.addEventListener('scroll', onScroll, true)
  return () => {
    root.removeEventListener('scroll', onScroll, true)
    for (const [node, timer] of timers) {
      window.clearTimeout(timer)
      node.removeAttribute('data-pt-scrolling')
    }
    timers.clear()
  }
}

export function compactDefined<T extends Record<string, unknown>>(raw: T): Partial<T> {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(raw)) {
    if (v !== undefined) out[k] = v
  }
  return out as Partial<T>
}
