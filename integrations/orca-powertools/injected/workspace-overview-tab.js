;(function initWorkspaceOverview() {
  // 概览页：筛选条 → 三张指标卡 → 53 周热力图 → 模型健康 → 用量分布 → 设备分布 → 模型数据表。
  // 数据只读 snap.telemetry.usage（后端按「本地日 × 来源 × 模型」聚合），筛选全部在前端完成。
  const view = { range: 'weekly', account: 'all', device: 'all', heat: 'tokens' }
  const RANGES = [['weekly', '本轮周限额内'], ['today', '今天'], ['7d', '最近 7 天'], ['30d', '最近 30 天'], ['all', '全部']]
  const SOURCE_NAMES = { 'claude-code': 'Claude Code', codex: 'Codex', antigravity: 'Antigravity', magpie: 'Magpie' }
  const QUOTA_IDS = { 'claude-code': ['orca:claude'], codex: ['orca:codex'], antigravity: ['orca:agy:'] }
  const COST_ICON = 'M6 3h12v18l-3-2-3 2-3-2-3 2V3Zm3 5h6M9 12h6M9 16h3'
  const pad = (value) => String(value).padStart(2, '0')
  const stamp = (ms) => { const d = new Date(ms); return pad(d.getMonth() + 1) + '/' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes()) }
  const fullDate = (ymd) => ymd.replace(/-/g, '/')
  const validRow = (row) => row && typeof row.ymd === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(row.ymd) && typeof row.model === 'string'

  function onClose() {}

  const sourceLabeler = (quotas) => (provider) => {
    const raw = SOURCE_NAMES[provider] || quotas.find((card) => card?.id === 'magpie:' + provider)?.name || provider || '未知来源'
    const clean = String(raw).trim().replace(/^https?:\/\//i, '').replace(/\/+$/, '')
    return clean.replace(/^https?-(?=[a-z0-9-]+(?:[.-][a-z0-9-]+)+$)/i, '')
  }

  function modelDisplayLabel(groupsOrItems, sourceLabel) {
    const counts = new Map()
    for (const item of groupsOrItems) {
      const m = item.model
      const p = item.provider
      if (!counts.has(m)) counts.set(m, new Set())
      if (p) counts.get(m).add(p)
    }
    return (item) => (counts.get(item.model)?.size || 0) > 1 ? item.model + ' (' + sourceLabel(item.provider) + ')' : item.model
  }

  /** 当前周限额周期：按账号匹配额度卡的 weekly 窗口，取最早开始的一轮。 */
  function weeklyWindow(quotas, account, now) {
    const ids = account === 'all' ? null : QUOTA_IDS[account] || ['magpie:' + account]
    const matches = (card) => ids ? ids.some((id) => id.endsWith(':') ? String(card.id).startsWith(id) : card.id === id) : card.active
    const found = []
    for (const card of quotas) {
      if (!card || !matches(card)) continue
      for (const win of card.windows || []) {
        if (win?.windowKind === 'weekly' && Number.isFinite(win.resetsAt) && win.resetsAt > now) {
          found.push({ start: Math.min(now, win.resetsAt - 7 * 86400000), reset: win.resetsAt, name: card.name })
        }
      }
    }
    return found.sort((a, b) => a.start - b.start)[0] || null
  }

  function resolveRange(key, { quotas, account, rows, now, charts }) {
    const today = new Date(now)
    const dayStart = (offset) => new Date(today.getFullYear(), today.getMonth(), today.getDate() - offset).getTime()
    const todayYmd = charts.ymdOf(today)
    const span = (startMs, label, title) => ({ startMs, startYmd: charts.ymdOf(new Date(startMs)), label, title })
    const between = (startMs) => fullDate(charts.ymdOf(new Date(startMs))) + ' - ' + fullDate(todayYmd)
    if (key === 'today') return span(dayStart(0), fullDate(todayYmd) + ' 00:00 - 现在')
    if (key === '7d') return span(dayStart(6), between(dayStart(6)))
    if (key === '30d') return span(dayStart(29), between(dayStart(29)))
    if (key === 'all') {
      const first = rows.reduce((min, row) => row.ymd < min ? row.ymd : min, todayYmd)
      const [y, m, d] = first.split('-').map(Number)
      return span(new Date(y, m - 1, d).getTime(), fullDate(first) + ' - ' + fullDate(todayYmd) + '（全部时间）')
    }
    const win = weeklyWindow(quotas, account, now)
    if (!win) return span(dayStart(6), '最近 7 天（暂未读取到周限额周期）')
    return span(win.start, stamp(win.start) + ' - 现在（' + stamp(win.reset) + ' 重置，按日统计）', win.name)
  }

  function renderOverviewTab(root, ctx) {
    const { ui, snap, rerender } = ctx
    const { el, tip, icon, svg } = ui
    const unknown = ui.copy?.unknown || '未知'
    const telemetry = snap?.telemetry || {}
    const quotas = Array.isArray(telemetry.quotas) ? telemetry.quotas : []
    const sourceLabel = sourceLabeler(quotas)
    const allRows = (Array.isArray(telemetry.usage?.rows) ? telemetry.usage.rows : []).filter(validRow)
    const set = (key, value) => { view[key] = value; rerender() }

    if (!allRows.length) {
      const card = el('section', 'pt-card')
      card.append(ui.emptyState({ icon: 'requests', title: '暂无用量数据',
        text: '最近 53 周内还没有可统计的请求：本机尚未在 Claude Code、Codex、Antigravity 或 Magpie 网关产生过模型请求。发起对话后，用量会自动出现在这里。',
        action: ['刷新数据', async () => { await ctx.callRpc?.('telemetry.refresh'); rerender() }] }))
      root.append(card)
      return
    }

    const charts = globalThis.__orcaPtWsOverviewCharts
    const fmt = charts.format(unknown)
    const accounts = [...new Set(allRows.map((row) => row.provider))]
    const devices = [...new Set(allRows.map((row) => row.device).filter(Boolean))]
    const showAccount = accounts.length > 1
    const showDevice = devices.length > 1
    if (!showAccount || !accounts.includes(view.account)) view.account = 'all'
    if (!showDevice || !devices.includes(view.device)) view.device = 'all'
    if (!RANGES.some(([key]) => key === view.range)) view.range = 'weekly'
    const now = Date.now()
    const matchScope = (row) => (view.account === 'all' || row.provider === view.account) && (view.device === 'all' || row.device === view.device)
    const wide = allRows.filter(matchScope)
    const range = resolveRange(view.range, { quotas, account: view.account, rows: wide, now, charts })
    const scoped = wide.filter((row) => row.ymd >= range.startYmd)

    const bar = el('div', 'pt-ws-filter pt-ov-filter')
    bar.append(ui.select('时间范围', RANGES, view.range, (value) => set('range', value)))
    if (showAccount) {
      bar.append(ui.select('账号', [['all', '全部账号'], ...accounts.map((id) => [id, sourceLabel(id)])], view.account, (value) => set('account', value)))
    }
    if (showDevice) bar.append(ui.select('设备', [['all', '全部设备'], ...devices.map((id) => [id, id])], view.device, (value) => set('device', value)))
    const rangeNote = el('span', 'pt-ws-desc pt-ws-num pt-ov-range', range.label)
    if (range.title) tip(rangeNote, range.title)
    bar.append(rangeNote)
    root.append(bar)

    const heat = charts.heatmap(ui, { rows: wide, metric: view.heat, now, fmt, onMetric: (value) => set('heat', value) })
    if (!scoped.length) {
      const card = el('section', 'pt-card')
      card.append(ui.emptyState({ icon: 'search', title: '此时间范围内暂无请求',
        text: '所选时间范围与账号下没有请求记录，可以换一个范围查看。',
        action: view.range === 'all' ? undefined : ['查看全部时间', () => set('range', 'all')] }))
      root.append(card, heat)
      return
    }

    const total = charts.summarize(scoped)
    const sparkStart = charts.ymdOf(new Date(Math.min(range.startMs, now - 6 * 86400000)))
    const spark = (valueOf) => charts.sparkline(ui, charts.dailySeries(scoped, sparkStart, now, valueOf))
    const glyph = (name) => name === 'cost'
      ? (() => { const node = svg('svg', { viewBox: '0 0 24 24', width: 15, height: 15, fill: 'none', stroke: 'currentColor', 'stroke-width': 1.65,
        'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': true }); node.append(svg('path', { d: COST_ICON })); return node })()
      : icon(name, 15)
    function metric(name, label, value, details, sparkNode, valueTip) {
      const card = el('section', 'pt-card pt-ov-kpi')
      const head = el('div', 'pt-ov-kpi-head')
      const mark = el('span', 'pt-ov-kpi-icon')
      mark.append(glyph(name))
      head.append(el('h2', 'pt-ov-kpi-title', label), mark)
      const big = el('strong', 'pt-ws-kpi-val pt-ov-kpi-value', value)
      if (valueTip) tip(big, valueTip)
      const body = el('div', 'pt-ov-kpi-details pt-ws-desc')
      body.append(...details)
      card.append(head, big, body, sparkNode)
      return card
    }
    const status = (tone, text) => { const node = el('span', 'pt-ov-status pt-ws-num', text); node.setAttribute('data-tone', tone); return node }
    const requestLine = el('span', 'pt-ov-status-line')
    requestLine.append(status('ok', fmt.count(total.success) + ' 成功'),
      total.errorTracked ? status('danger', fmt.count(total.errors) + ' 错误') : tip(status('muted', '错误 ' + unknown), '这些来源不记录失败请求'))
    const cacheLine = el('span', 'pt-ov-line')
    if (total.cacheHitPercent === null) cacheLine.append(el('span', '', '缓存命中 ' + unknown))
    else {
      const hit = el('span', 'pt-ws-num', fmt.percent(total.cacheHitPercent))
      hit.setAttribute('data-tone', total.cacheHitPercent >= 75 ? 'ok' : total.cacheHitPercent >= 40 ? 'muted' : 'warn')
      cacheLine.append(el('span', '', '缓存命中 '), hit, el('span', 'pt-ws-num', ' (' + fmt.compact(total.cacheReadTokens) + ')'))
      tip(cacheLine, '缓存读取 ' + fmt.count(total.cacheReadTokens) + ' / 总输入 ' + fmt.count(total.totalInput))
    }
    const costLine = el('span', 'pt-ov-line', '单次均价 ' + fmt.money(total.avgCost))
    if (total.partialCost) tip(costLine, '部分模型没有内置价格，仅统计 ' + fmt.count(total.pricedRequests) + ' 次已知价格的请求')
    const grid = el('div', 'pt-ov-kpi-grid')
    grid.append(
      metric('requests', '请求次数', fmt.count(total.requests), [requestLine], spark((row) => row.requests)),
      metric('tokens', '累计 Token', fmt.compact(total.totalTokens), [el('span', 'pt-ov-line pt-ws-num',
        fmt.compact(total.totalInput) + ' 输入 / ' + fmt.compact(total.outputTokens) + ' 输出'), cacheLine],
      spark((row) => row.inputTokens + row.cacheReadTokens + row.cacheWriteTokens + row.outputTokens), fmt.count(total.totalTokens) + ' Token'),
      metric('cost', '费用', fmt.money(total.costUsd), [costLine], spark((row) => row.costUsd),
        total.costUsd === null ? '暂无价格数据，费用未知' : '按内置公开 API 单价估算，不代表订阅实付账单'))
    root.append(grid, heat)

    const healthItems = (Array.isArray(telemetry.usage?.health) ? telemetry.usage.health : [])
      .filter((item) => item && (view.account === 'all' || item.provider === view.account))
      .map((item) => ({ ...item, points: (item.recent || []).filter((point) => Number.isFinite(point?.t) && point.t >= range.startMs) }))
      .filter((item) => item.points.length)
    const models = charts.groupRows(scoped, (row) => JSON.stringify([row.provider, row.model]))
    const modelLabel = modelDisplayLabel([...models.map((group) => group.first), ...healthItems], sourceLabel)
    root.append(charts.health(ui, { items: healthItems, unknown, sourceLabel, modelLabel }))

    const dist = charts.distribution(ui, { title: '用量分布', groups: models, nameOf: (group) => modelLabel(group.first), fmt, unknown })
    root.append(dist.card)
    if (showDevice && view.device === 'all') {
      root.append(charts.distribution(ui, { title: '设备分布', groups: charts.groupRows(scoped, (row) => row.device || '本机'),
        nameOf: (group) => group.key, fmt, unknown, extraColumn: { title: '设备' } }).card)
    }
    root.append(modelTable(models, dist.colorOf, modelLabel))

    function modelTable(groups, colorOf, labelOf) {
      const card = el('section', 'pt-card')
      card.append(el('h2', '', '模型数据'))
      const wrap = el('div', 'pt-ov-table-wrap')
      const table = el('table', 'pt-ov-table')
      const head = el('thead'), headRow = el('tr'), body = el('tbody')
      for (const label of ['模型', '请求次数', 'Token', '缓存命中', '费用', '平均速度', '峰值速度']) {
        const th = el('th', '', label)
        th.scope = 'col'
        headRow.append(th)
      }
      head.append(headRow)
      for (const group of groups) {
        const tr = el('tr'), name = el('td'), label = el('span', 'pt-ov-legend-name'), dot = el('span', 'pt-ov-dot')
        dot.style.setProperty('--pt-series', colorOf.get(group.key) || charts.seriesColor(5))
        label.append(dot, tip(el('span', 'pt-ov-ellipsis', labelOf(group.first)), group.first.model + ' / ' + sourceLabel(group.first.provider)))
        name.append(label)
        const cache = el('td', 'pt-ws-num', fmt.percent(group.cacheHitPercent))
        if (group.cacheHitPercent !== null) {
          cache.setAttribute('data-tone', group.cacheHitPercent >= 75 ? 'ok' : group.cacheHitPercent >= 40 ? 'muted' : 'warn')
          tip(cache, '缓存读取 ' + fmt.count(group.cacheReadTokens) + ' / 总输入 ' + fmt.count(group.totalInput))
        }
        const cost = el('td', 'pt-ws-num', fmt.money(group.costUsd))
        if (group.partialCost) tip(cost, '部分请求价格未知')
        tr.append(name, el('td', 'pt-ws-num', fmt.count(group.requests)),
          tip(el('td', 'pt-ws-num', fmt.compact(group.totalTokens)), '输入 ' + fmt.count(group.totalInput) + ' / 输出 ' + fmt.count(group.outputTokens)),
          cache, cost, el('td', 'pt-ws-num', fmt.speed(group.avgTps)), el('td', 'pt-ws-num', fmt.speed(group.peakTps)))
        body.append(tr)
      }
      table.append(head, body)
      wrap.append(table)
      card.append(wrap)
      return card
    }
  }

  globalThis.__orcaPtWsOverview = { renderOverviewTab, onClose }
})()
