;(function initWorkspaceOverviewCharts() {
  // 概览看板的数据聚合、格式化与图表（细折线、53 周热力图、模型健康、环形分布）。
  // 只依赖调用方传入的 ui 原语，不读写全局页面状态。
  const DAY_MS = 86400000
  const SERIES = ['--pt-accent', '--pt-blue', '--pt-warn', '--pt-ok', '--pt-danger', '--pt-muted']
  const integer = new Intl.NumberFormat('zh-CN')
  const finite = (value) => typeof value === 'number' && Number.isFinite(value)
  const num = (value) => finite(value) && value > 0 ? value : 0
  const pad = (value) => String(value).padStart(2, '0')
  const ymdOf = (date) => date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate())
  const shortDate = (ymd) => ymd.slice(5).replace('-', '/')
  const trim = (text) => text.replace(/\.?0+$/, '')

  function format(unknown) {
    const count = (value) => finite(value) ? integer.format(value) : unknown
    const compact = (value) => {
      if (!finite(value)) return unknown
      for (const [size, unit] of [[1e9, 'B'], [1e6, 'M'], [1e3, 'K']]) if (Math.abs(value) >= size) return trim((value / size).toFixed(2)) + unit
      return count(value)
    }
    const money = (value) => !finite(value) ? unknown : value > 0 && value < 0.01 ? '$' + value.toFixed(4) : '$' + value.toFixed(2)
    const percent = (value) => finite(value) ? value.toFixed(1) + '%' : unknown
    const speed = (value) => finite(value) ? value.toFixed(1) + ' tok/s' : unknown
    return { count, compact, money, percent, speed }
  }

  function emptyTotals() {
    return { requests: 0, success: 0, errors: 0, errorTracked: 0, inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0,
      cacheUnknown: 0, costUsd: null, pricedRequests: 0, speedOutputTokens: 0, speedMs: 0, peakTps: null }
  }

  /** 把若干行用量合并为一组总计，并派生 Token 合计、缓存命中、均速、单次均价。 */
  function summarize(rows) {
    const total = emptyTotals()
    for (const row of rows) {
      for (const key of ['requests', 'success', 'errors', 'errorTracked', 'inputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'outputTokens',
        'cacheUnknown', 'pricedRequests', 'speedOutputTokens', 'speedMs']) total[key] += num(row[key])
      if (finite(row.costUsd)) total.costUsd = (total.costUsd ?? 0) + row.costUsd
      if (finite(row.peakTps)) total.peakTps = Math.max(total.peakTps ?? 0, row.peakTps)
    }
    const totalInput = total.inputTokens + total.cacheReadTokens + total.cacheWriteTokens
    const cacheKnown = total.success > total.cacheUnknown
    return { ...total, totalInput, totalTokens: totalInput + total.outputTokens,
      cacheHitPercent: cacheKnown && totalInput > 0 ? total.cacheReadTokens / totalInput * 100 : null,
      avgTps: total.speedMs > 0 ? total.speedOutputTokens * 1000 / total.speedMs : null,
      avgCost: finite(total.costUsd) && total.pricedRequests > 0 ? total.costUsd / total.pricedRequests : null,
      partialCost: finite(total.costUsd) && total.pricedRequests < total.success }
  }

  /** 按 key 分组汇总，按 Token 降序。 */
  function groupRows(rows, keyOf) {
    const groups = new Map()
    for (const row of rows) {
      const key = keyOf(row)
      if (!groups.has(key)) groups.set(key, [])
      groups.get(key).push(row)
    }
    return [...groups].map(([key, list]) => ({ key, first: list[0], ...summarize(list) }))
      .sort((a, b) => b.totalTokens - a.totalTokens || b.requests - a.requests)
  }

  const seriesColor = (index) => 'var(' + SERIES[Math.min(index, SERIES.length - 1)] + ', var(--pt-muted))'

  function sparkline(ui, values) {
    const chart = ui.svg('svg', { viewBox: '0 0 120 33', preserveAspectRatio: 'none', class: 'pt-ov-spark', 'aria-hidden': 'true' })
    if (!values.length) return chart
    const max = Math.max(1e-9, ...values)
    const coords = values.map((value, i) => [values.length === 1 ? 60 : i * 120 / (values.length - 1), 31 - num(value) * 27 / max])
    const line = coords.map(([x, y]) => x.toFixed(2) + ',' + y.toFixed(2)).join(' ')
    chart.append(ui.svg('polygon', { points: '0,33 ' + line + ' 120,33', class: 'pt-ov-spark-area' }),
      ui.svg('polyline', { points: line, fill: 'none', stroke: 'currentColor', 'stroke-width': 1.5, 'vector-effect': 'non-scaling-stroke' }))
    return chart
  }

  /** 日序列：从 startYmd 到今天每天一个值。 */
  function dailySeries(rows, startYmd, now, valueOf) {
    const byDay = new Map()
    for (const row of rows) byDay.set(row.ymd, (byDay.get(row.ymd) || 0) + num(valueOf(row)))
    const today = new Date(now)
    const series = []
    for (let i = 0; i < 371; i += 1) {
      const ymd = ymdOf(new Date(today.getFullYear(), today.getMonth(), today.getDate() - i))
      if (ymd < startYmd) break
      series.unshift(byDay.get(ymd) || 0)
    }
    return series
  }

  const HEAT_METRICS = [['tokens', 'Token'], ['requests', '请求'], ['cost', '费用']]
  const heatValue = { tokens: (row) => num(row.inputTokens) + num(row.cacheReadTokens) + num(row.cacheWriteTokens) + num(row.outputTokens),
    requests: (row) => num(row.requests), cost: (row) => num(row.costUsd) }

  /** 53 周（371 格）日历热力图，列为周、行为周日到周六。 */
  function heatmap(ui, { rows, metric, now, onMetric, fmt }) {
    const card = ui.el('section', 'pt-card pt-ov-heat-card')
    const head = ui.el('div', 'pt-ws-card-head')
    head.append(ui.el('h2', '', '用量热力图'), ui.segmented('热力图指标', HEAT_METRICS, metric, onMetric))
    const valueOf = heatValue[metric] || heatValue.tokens
    const days = new Map()
    for (const row of rows) {
      const day = days.get(row.ymd) || { value: 0, requests: 0, unpriced: 0 }
      day.value += valueOf(row)
      day.requests += num(row.requests)
      day.unpriced += Math.max(0, num(row.success) - num(row.pricedRequests))
      days.set(row.ymd, day)
    }
    const today = new Date(now)
    const start = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 364 - today.getDay())
    const todayYmd = ymdOf(today)
    const max = Math.max(1e-9, ...[...days.values()].map((day) => day.value))
    const label = { tokens: (v) => fmt.compact(v) + ' Token', requests: (v) => fmt.count(v) + ' 次请求', cost: (v) => fmt.money(v) }[metric] || ((v) => fmt.compact(v))
    const grid = ui.el('div', 'pt-ov-heat-grid')
    grid.setAttribute('role', 'img')
    grid.setAttribute('aria-label', '最近 53 周每日用量')
    const ticks = []
    for (let i = 0; i < 371; i += 1) {
      const ymd = ymdOf(new Date(start.getFullYear(), start.getMonth(), start.getDate() + i))
      if (i % 91 === 0 || i === 364) ticks.push(shortDate(ymd))
      const cell = ui.el('span', 'pt-ov-heat-cell')
      if (ymd > todayYmd) { cell.setAttribute('data-future', '1'); grid.append(cell); continue }
      const day = days.get(ymd)
      const value = day ? day.value : 0
      cell.setAttribute('data-level', String(value > 0 ? Math.max(1, Math.ceil(value / max * 4)) : 0))
      const unpriced = metric === 'cost' && day?.unpriced
      // 费用全部未知的日子写「未知」，不显示 $0.00
      ui.tip(cell, ymd + '：' + (unpriced && !value ? fmt.money(null) : label(value) + (unpriced ? '（' + day.unpriced + ' 次价格未知）' : '')))
      grid.append(cell)
    }
    const axis = ui.el('div', 'pt-ov-heat-axis pt-ws-desc pt-ws-num')
    for (const tick of ticks) axis.append(ui.el('span', '', tick))
    card.append(head, grid, axis)
    return card
  }

  /** 模型健康：每个模型一行 32 格最近请求成败，右侧成功率。 */
  function health(ui, { items, unknown, sourceLabel, modelLabel }) {
    const card = ui.el('section', 'pt-card')
    const head = ui.el('div', 'pt-ws-card-head')
    let ok = 0, tracked = 0
    const body = ui.el('div', 'pt-ov-health')
    for (const item of items) {
      const points = item.points.slice(-32)
      const row = ui.el('div', 'pt-ov-health-row')
      const displayName = modelLabel(item)
      const name = ui.tip(ui.el('span', 'pt-ov-health-name', displayName), item.model + ' / ' + sourceLabel(item.provider))
      const rail = ui.el('div', 'pt-ov-health-rail')
      for (let i = 0; i < 32 - points.length; i += 1) rail.append(ui.el('span', 'pt-ov-health-cell'))
      for (const point of points) {
        const cell = ui.el('span', 'pt-ov-health-cell')
        cell.setAttribute('data-state', point.ok ? 'ok' : 'error')
        const at = new Date(point.t)
        ui.tip(cell, shortDate(ymdOf(at)) + ' ' + pad(at.getHours()) + ':' + pad(at.getMinutes()) + ' ' + (point.ok ? '成功' : '失败'))
        rail.append(cell)
      }
      const good = points.filter((point) => point.ok).length
      const rate = item.errorTracked && points.length ? good / points.length * 100 : null
      if (item.errorTracked) { ok += good; tracked += points.length }
      const rateNode = ui.el('span', 'pt-ov-health-rate pt-ws-num', rate === null ? unknown : Math.round(rate) + '%')
      if (rate === null) ui.tip(rateNode, '该来源不记录失败请求，成功率未知')
      row.append(name, rail, rateNode)
      body.append(row)
    }
    head.append(ui.el('h2', '', '模型健康时间线'), ui.el('span', 'pt-ws-desc pt-ws-num', tracked ? Math.round(ok / tracked * 100) + '% 成功' : '成功率' + unknown))
    if (!items.length) body.append(ui.el('p', 'pt-ws-desc', '此时间范围内暂无请求'))
    card.append(head, body)
    return card
  }

  /** 环形图：中心写总量，扇区按 entries 的 value 占比。 */
  function ring(ui, { entries, total, centerText, caption, label, tipOf }) {
    const figure = ui.el('figure', 'pt-ov-ring')
    const chart = ui.svg('svg', { viewBox: '0 0 151 151', class: 'pt-ov-ring-svg', role: 'img', 'aria-label': label })
    const geometry = { cx: 75.5, cy: 75.5, r: 61, fill: 'none', 'stroke-width': 15 }
    const circumference = 2 * Math.PI * geometry.r
    chart.append(ui.svg('circle', { ...geometry, class: 'pt-ov-ring-track' }))
    let offset = 0
    for (const entry of entries) {
      if (!(entry.value > 0 && total > 0)) continue
      const length = entry.value / total * circumference
      const arc = ui.svg('circle', { ...geometry, class: 'pt-ov-ring-seg', transform: 'rotate(-90 75.5 75.5)',
        'stroke-dasharray': length.toFixed(3) + ' ' + Math.max(0, circumference - length).toFixed(3), 'stroke-dashoffset': (-offset).toFixed(3) })
      arc.style.setProperty('--pt-series', entry.color)
      ui.tip(arc, tipOf(entry))
      chart.append(arc)
      offset += length
    }
    const center = ui.el('div', 'pt-ov-ring-center')
    center.append(ui.el('strong', 'pt-ov-ring-total pt-ws-num', centerText), ui.el('span', 'pt-ws-desc', caption))
    figure.append(chart, center)
    return figure
  }

  /** 分布卡：Token 与费用两个环形图 + 图例表。groups 为 groupRows 结果。 */
  function distribution(ui, { title, groups, nameOf, fmt, unknown, extraColumn }) {
    const card = ui.el('section', 'pt-card')
    card.append(ui.el('h2', '', title))
    const top = groups.slice(0, 5)
    const rest = groups.slice(5)
    const entries = top.map((group, index) => ({ ...group, name: nameOf(group), color: seriesColor(index) }))
    if (rest.length) entries.push({ ...summarize(rest), key: '__other__', name: '其他', color: seriesColor(SERIES.length - 1) })
    const all = summarize(groups)
    const charts = ui.el('div', 'pt-ov-rings')
    const share = (value, total) => total > 0 ? ' (' + (value / total * 100).toFixed(1) + '%)' : ''
    charts.append(
      ring(ui, { entries: entries.map((entry) => ({ ...entry, value: entry.totalTokens })), total: all.totalTokens,
        centerText: fmt.compact(all.totalTokens), caption: 'Token', label: title + '：Token 占比',
        tipOf: (entry) => entry.name + '：' + fmt.compact(entry.value) + share(entry.value, all.totalTokens) }),
      ring(ui, { entries: entries.map((entry) => ({ ...entry, value: num(entry.costUsd) })), total: num(all.costUsd),
        centerText: fmt.money(all.costUsd), caption: '费用 (USD)', label: title + '：费用占比',
        tipOf: (entry) => entry.name + '：' + fmt.money(entry.value) + share(entry.value, num(all.costUsd)) }))
    card.append(charts)
    if (all.costUsd === null) card.append(ui.el('p', 'pt-ws-desc pt-ov-note', '暂无价格数据，费用显示为' + unknown))
    else if (all.partialCost) card.append(ui.el('p', 'pt-ws-desc pt-ov-note', '部分模型没有内置价格，费用仅统计已知价格的请求'))
    const legend = ui.el('div', 'pt-ov-legend')
    legend.setAttribute('data-columns', extraColumn ? '4' : '3')
    const head = ui.el('div', 'pt-ov-legend-row pt-ov-legend-head pt-ws-desc')
    head.append(ui.el('span', '', extraColumn ? extraColumn.title : '模型'), ...(extraColumn ? [ui.el('span', '', '请求次数')] : []),
      ui.el('span', '', 'Token'), ui.el('span', '', '费用'))
    legend.append(head)
    for (const entry of entries) {
      const row = ui.el('div', 'pt-ov-legend-row')
      const label = ui.el('span', 'pt-ov-legend-name')
      const dot = ui.el('span', 'pt-ov-dot')
      dot.style.setProperty('--pt-series', entry.color)
      label.append(dot, ui.tip(ui.el('span', 'pt-ov-ellipsis', entry.name), entry.name))
      row.append(label, ...(extraColumn ? [ui.el('span', 'pt-ws-num', fmt.count(entry.requests))] : []),
        ui.tip(ui.el('span', 'pt-ws-num', fmt.compact(entry.totalTokens)), fmt.count(entry.totalTokens) + ' Token'),
        ui.el('span', 'pt-ws-num', fmt.money(entry.costUsd)))
      legend.append(row)
    }
    card.append(legend)
    return { card, colorOf: new Map(entries.map((entry) => [entry.key, entry.color])) }
  }

  globalThis.__orcaPtWsOverviewCharts = { DAY_MS, ymdOf, shortDate, format, summarize, groupRows, sparkline, dailySeries, heatmap, health, distribution, seriesColor }
})()
