import { createMorphIcon } from './morph-icons.ts'
import { el, setPanelTip, type PanelTone } from './panel-dom.ts'
import type { QuotaWeeklyPace, QuotaWindowPill } from './protocol.ts'
import { UI_COPY } from './ui-copy.ts'

const SVG_NS = 'http://www.w3.org/2000/svg'

export function setBarPercent(node: HTMLElement, percent: number): void {
  node.style.setProperty('--pt-percent', `${Number(clampPercent(percent).toFixed(1))}%`)
}

// 界面百分比统一保留 1 位小数，与工作台额度页一致。
export function percentText(percent: number): string {
  return `${clampPercent(percent).toFixed(1)}%`
}

function signedPercent(value: number): string {
  return `${Number.isFinite(value) ? Math.abs(value).toFixed(1) : '0.0'}%`
}

export function clampPercent(percent: number): number {
  return Number.isFinite(percent) ? Math.max(0, Math.min(100, percent)) : 0
}

export function buildDotMatrixBar(percent: number, tone: PanelTone): HTMLElement {
  const count = 20
  const value = clampPercent(percent)
  const filled = Math.round(value * count / 100)
  const bar = el('div', 'pt-dot-matrix')
  bar.setAttribute('data-tone', tone)
  bar.setAttribute('role', 'progressbar')
  bar.setAttribute('aria-label', '任务进度')
  bar.setAttribute('aria-valuenow', String(value))
  for (let i = 0; i < count; i++) {
    const dot = el('span', 'pt-matrix-dot')
    if (i < filled) dot.dataset.filled = 'true'
    if (tone === 'accent' && i === Math.max(0, filled - 1)) dot.dataset.leading = 'true'
    bar.appendChild(dot)
  }
  return bar
}

function windowLabel(win: QuotaWindowPill, compact: boolean): string {
  if (win.windowKind === 'weekly') return compact ? '周' : '周限额'
  if (win.windowKind === '5h') return compact ? '5h' : '5 小时限额'
  return win.label
}

export function paceStatus(pace: QuotaWeeklyPace): { label: string; tone: PanelTone } {
  const copy = UI_COPY.pace[pace.status] ?? UI_COPY.pace.steady
  const tone: PanelTone = copy.tone === 'muted' ? 'neutral' : copy.tone
  if (pace.status === 'surplus') return { label: `${copy.label} +${signedPercent(pace.deltaPercent)}`, tone }
  if (pace.status === 'fast') return { label: `${copy.label} ${signedPercent(pace.deltaPercent)}`, tone }
  return { label: copy.label, tone }
}

export function buildMiniQuotaPill(win: QuotaWindowPill): HTMLElement {
  const label = windowLabel(win, true)
  const percent = percentText(win.remainingPercent)
  const pill = el('span', 'pt-ov-qpill pt-mono')
  pill.dataset.tone = win.tone
  const fill = el('span', 'pt-ov-qpill-bar')
  setBarPercent(fill, win.remainingPercent)
  setPanelTip(pill, [`${label} 剩余 ${percent}`, win.resetText, win.pace && paceStatus(win.pace).label].filter(Boolean).join(' / '))
  pill.append(el('span', 'pt-qpill-label', label), el('strong', '', percent), fill)
  return pill
}

export function buildPaceProgressBar(win: QuotaWindowPill): HTMLElement {
  const block = el('div', 'pt-pace-block')
  const label = windowLabel(win, false)
  const heading = el('div', 'pt-pace-heading')
  heading.append(el('span', 'pt-pace-name', label), el('span', 'pt-meta pt-mono', win.resetText || '重置时间未知'),
    el('strong', 'pt-mono', percentText(win.remainingPercent)))
  const bar = el('div', 'pt-pace-bar')
  bar.dataset.tone = win.tone
  bar.setAttribute('role', 'meter')
  bar.setAttribute('aria-label', `${label}剩余`)
  bar.setAttribute('aria-valuemin', '0')
  bar.setAttribute('aria-valuemax', '100')
  bar.setAttribute('aria-valuenow', String(clampPercent(win.remainingPercent)))
  const fill = el('span', 'pt-pace-fill')
  setBarPercent(fill, win.remainingPercent)
  bar.appendChild(fill)
  block.append(heading, bar)

  const pace = win.pace
  if (!pace || pace.status === 'untouched') return block
  const tick = el('span', 'pt-pace-tick')
  setBarPercent(tick, pace.expectedRemainingPercent)
  setPanelTip(tick, `${UI_COPY.quotaTerm.expectedRemaining} ${percentText(pace.expectedRemainingPercent)}`)
  bar.appendChild(tick)
  if (win.windowKind && win.windowKind !== 'weekly') return block

  const status = paceStatus(pace)
  const statusLabel = el('span', 'pt-pace-status', status.label)
  statusLabel.dataset.tone = status.tone
  const day = el('div', 'pt-pace-meta pt-mono')
  day.append(el('span', '', `第 ${pace.dayIndex} / ${pace.totalCycleDays} 天`), statusLabel)
  block.appendChild(day)
  if (pace.status === 'early') return block

  const budget = el('div', 'pt-pace-meta pt-mono')
  budget.appendChild(el('span', '', `后续日均 ${percentText(pace.dailyBudgetPercent)}/天`))
  if (pace.willLastUntilReset) budget.appendChild(el('span', '', '预计可撑至重置'))
  else if (pace.projectedDaysLeft != null) {
    budget.appendChild(el('span', '', `预计可撑 ${pace.projectedDaysLeft.toFixed(1)} 天`))
  }
  block.appendChild(budget)
  return block
}

export function buildMiniSparkSvg(series: readonly number[], width = 71, height = 21): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg')
  svg.classList.add('pt-mini-spark')
  svg.setAttribute('viewBox', `0 0 ${width} ${height}`)
  svg.setAttribute('width', String(width))
  svg.setAttribute('height', String(height))
  svg.setAttribute('aria-hidden', 'true')
  const values = series.filter(Number.isFinite)
  if (!values.length) return svg
  const min = Math.min(...values)
  const max = Math.max(...values)
  const inset = 1
  const points = values.map((value, index) => {
    const x = inset + index * (width - 2 * inset) / Math.max(1, values.length - 1)
    const y = min === max ? height / 2 : height - inset - (value - min) * (height - 2 * inset) / (max - min)
    return `${x.toFixed(2)},${y.toFixed(2)}`
  })
  if (points.length === 1) points.push(`${width - inset},${height / 2}`)
  const polyline = document.createElementNS(SVG_NS, 'polyline')
  polyline.setAttribute('points', points.join(' '))
  svg.appendChild(polyline)
  return svg
}

export function buildCollapsibleSection(opts: {
  id: string
  title: string
  badge?: string
  badgeTone?: string
  open: boolean
  onToggle: () => void
  actionEl?: HTMLElement
  children: HTMLElement[]
}): HTMLElement {
  const section = el('section', 'pt-fold')
  const header = el('div', 'pt-fold-head')
  const toggle = el('button', 'pt-fold-toggle')
  const body = el('div', 'pt-fold-body')
  const clip = el('div', 'pt-fold-clip')
  const content = el('div', 'pt-fold-content')
  body.id = `pt-fold-${opts.id}`
  const chevron = createMorphIcon('chevron', { initialActive: opts.open, sizePx: 13 })
  toggle.setAttribute('aria-controls', body.id)
  toggle.append(chevron.el, el('span', 'pt-fold-title', opts.title))
  if (opts.badge !== undefined) {
    const badge = el('span', 'pt-badge pt-fold-badge pt-mono', opts.badge)
    if (opts.badgeTone) badge.dataset.tone = opts.badgeTone
    toggle.appendChild(badge)
  }
  header.appendChild(toggle)
  if (opts.actionEl) header.appendChild(opts.actionEl)
  content.append(...opts.children)
  clip.appendChild(content)
  body.appendChild(clip)
  section.append(header, body)

  let open = opts.open
  const sync = () => {
    toggle.setAttribute('aria-expanded', String(open))
    body.inert = !open
    chevron.setState(open)
  }
  sync()
  toggle.addEventListener('click', () => {
    open = !open
    sync()
    opts.onToggle()
  })
  return section
}

export function readFoldState(id: string, fallback: boolean): boolean {
  try {
    const value = localStorage.getItem('orca-powertools.sidebar.' + id)
    return value === 'open' ? true : value === 'closed' ? false : fallback
  } catch {
    return fallback
  }
}

export function writeFoldState(id: string, open: boolean): void {
  try {
    localStorage.setItem('orca-powertools.sidebar.' + id, open ? 'open' : 'closed')
  } catch {
    // The live view still updates when the host blocks storage.
  }
}
