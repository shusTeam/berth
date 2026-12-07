;(function initOrcaComposerInstruments() {
  const svgNs = 'http://www.w3.org/2000/svg'
  const counts = new Intl.NumberFormat('zh-CN')
  const compactCounts = new Intl.NumberFormat('zh-CN', { notation: 'compact', maximumFractionDigits: 1 })
  const labels = { context: '上下文用量', speed: '会话速率与吞吐', quota: '账号与渠道额度' }
  // 配速文案与工作台、面板同源（src/ui-copy.ts 经注入包写入 __orcaPtCopy），这里只保留同值兜底。
  const PACE_FALLBACK = { untouched: '未使用', early: '周期刚开始', steady: '节奏正常', surplus: '有结余', fast: '用得偏快' }
  const paceLabel = (status) => globalThis.__orcaPtCopy?.pace?.[status]?.label || PACE_FALLBACK[status] || globalThis.__orcaPtCopy?.unknown || '未知'
  const EMPTY = '—'
  const notes = {
    context: '环形表示当前会话上下文已用比例',
    speed: '仪表指针表示最近一次请求的输出速率',
    quota: '环形表示额度剩余比例：外圈为第一个窗口（通常 5 小时），内圈为第二个窗口（通常每周）'
  }
  const emptyCopy = {
    context: '暂无上下文用量数据，开始对话后自动更新',
    speed: '暂无速率数据，下一次请求完成后自动更新',
    quota: '暂无可用的账号额度数据'
  }
  let box, pop, active, latest, hiddenNativeContext = null, gradientSequence = 0, repositionTries = 0
  const nextFrame = (fn) => typeof requestAnimationFrame === 'function' ? requestAnimationFrame(fn) : window.setTimeout?.(fn, 17)
  const buttons = new Map()

  function restoreNativeContext() {
    if (hiddenNativeContext) {
      hiddenNativeContext.removeAttribute('data-orca-pt-native-context-hidden')
      hiddenNativeContext = null
    }
    document.querySelectorAll('[data-orca-pt-native-context-hidden]').forEach((node) => {
      node.removeAttribute('data-orca-pt-native-context-hidden')
    })
  }

  const list = (value) => Array.isArray(value) ? value.filter(Boolean) : []
  const percent = (value) => Math.min(100, Math.max(0, value))
  const ratio = (used, max) => Number.isFinite(used) && max > 0 ? percent(used / max * 100) : undefined
  const pct = (value) => Number.isFinite(value) ? `${Math.round(value)}%` : '未知'
  const tok = (value) => Number.isFinite(value) ? counts.format(value) : '未知'
  const tps = (value) => Number.isFinite(value) ? value.toFixed(1) : '未知'
  const latency = (value) => Number.isFinite(value) ? `${Math.round(value)} ms` : '未知'
  const contextPercent = (data) => Number.isFinite(data.usedPercent) ? percent(data.usedPercent) : ratio(data.usedTokens, data.maxTokens)
  const contextTokens = (data) => `${tok(data.usedTokens)}${data.maxTokens > 0 ? ` / ${tok(data.maxTokens)}` : ''} tokens`

  function svg(tag, attrs) {
    const node = document.createElementNS(svgNs, tag)
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v))
    return node
  }

  function graphic() {
    return svg('svg', { viewBox: '0 0 24 24', class: 'pt-inst-icon', 'aria-hidden': 'true' })
  }

  function ring(icon, radius, value, tone = 'accent') {
    const props = { cx: 12, cy: 12, r: radius, fill: 'none', 'stroke-width': 1.8 }
    icon.appendChild(svg('circle', { ...props, class: 'pt-inst-ring-base' }))
    if (!Number.isFinite(value)) return
    icon.appendChild(svg('circle', {
      ...props, class: 'pt-inst-ring-value', 'data-tone': tone, pathLength: 100,
      'stroke-dasharray': `${percent(value)} 100`, transform: 'rotate(-90 12 12)', 'stroke-linecap': 'round'
    }))
  }

  function speedDial(value) {
    const icon = graphic()
    const rotation = -114 + 228 * Math.min(1, Math.log1p(value) / Math.log1p(300))
    icon.append(
      svg('path', { d: 'M 5 18 A 9 9 0 1 1 19 18 M 12 4 V 6 M 5.5 8 L 7 9 M 18.5 8 L 17 9', class: 'pt-inst-dial-arc', fill: 'none' }),
      svg('path', { d: 'M 12 5.5 L 11 12 Q 12 14 13 12 Z', class: 'pt-inst-dial-needle', transform: `rotate(${rotation} 12 12)` }),
      svg('circle', { cx: 12, cy: 12, r: 1.5, class: 'pt-inst-dial-needle' })
    )
    return icon
  }

  function quotaWindows(account) {
    const windows = list(account?.windows).filter((entry) => Number.isFinite(entry.remainingPercent))
    const short = windows.find((entry) => entry.windowKind === '5h')
    const weekly = windows.find((entry) => entry.windowKind === 'weekly')
    return [short, weekly, ...windows.filter((entry) => entry !== short && entry !== weekly)].filter(Boolean)
  }

  function quotaSummary(accounts) {
    const windowed = accounts.map((account) => ({ account, windows: quotaWindows(account) })).filter((entry) => entry.windows.length)
    return windowed.find(({ windows }) => windows[0].windowKind === '5h' && windows[1]?.windowKind === 'weekly') || windowed[0] || { account: null, windows: [] }
  }

  // 每个已开启的指示器都占一个固定位置：无数据时显示占位，不再整体销毁或让原生上下文按钮时隐时现。
  function buttonSpecs(tel, cfg) {
    const specs = []
    const context = tel?.activeContext
    if (cfg?.composerContextRing !== false) {
      const has = Number.isFinite(context?.usedTokens) && context.usedTokens > 0
      const usage = has ? contextPercent(context) : undefined
      const value = !has ? EMPTY : Number.isFinite(usage) ? pct(usage) : compactCounts.format(context.usedTokens)
      specs.push({
        kind: 'context', empty: !has, value, key: [has, usage, context?.usedTokens],
        tip: has ? `上下文已用 ${value}，点击查看详情` : '上下文用量：暂无数据',
        icon: () => { const icon = graphic(); ring(icon, 9, usage); return icon }
      })
    }
    if (cfg?.composerSpeedPill !== false) {
      const has = Number.isFinite(tel?.latestTps) && tel.latestTps > 0
      const value = has ? `${tps(tel.latestTps)} tok/s` : EMPTY
      specs.push({
        kind: 'speed', empty: !has, value, key: [has, tel?.latestTps],
        tip: has ? `最近输出速率 ${value}，点击查看详情` : '会话速率：暂无数据',
        icon: () => speedDial(has ? tel.latestTps : 0)
      })
    }
    if (cfg?.composerQuotaRing !== false) {
      const { account, windows: all } = quotaSummary(list(tel?.quotas).filter((q) => q.active))
      const windows = all.slice(0, 2)
      const has = windows.length > 0
      const value = has ? windows.map((window) => pct(window.remainingPercent)).join(' / ') : EMPTY
      const detail = windows.map((window) => `${windowLabel(window)} ${pct(window.remainingPercent)}`).join(' / ')
      specs.push({
        kind: 'quota', empty: !has, value, key: [has, account?.name, windows.map((window) => [window.remainingPercent, window.tone])],
        tip: has ? `${account?.name || '当前账号'} 剩余 ${detail}，点击查看详情` : '账号额度：暂无数据',
        icon: () => {
          const icon = graphic()
          if (!has) { ring(icon, 9.5); ring(icon, 5.4); return icon }
          windows.forEach((window, index) => ring(icon, index ? 5.4 : 9.5, window.remainingPercent, window.tone || 'ok'))
          return icon
        }
      })
    }
    return specs
  }

  function line(ctx, label, value, cls = 'pt-inst-row') {
    const row = ctx.makeEl('div', cls)
    row.append(ctx.makeEl('span', 'pt-inst-label', label), ctx.makeEl('span', 'pt-inst-value', value))
    return row
  }

  function bar(ctx, usage, tone, expected) {
    const scale = ctx.makeEl('div', 'pt-inst-meter')
    if (Number.isFinite(usage)) {
      const fill = ctx.makeEl('span', 'pt-inst-fill')
      fill.setAttribute('data-tone', tone)
      fill.style.setProperty('--pt-inst-percent', `${percent(usage)}%`)
      scale.appendChild(fill)
    }
    if (Number.isFinite(expected)) {
      const tick = ctx.makeEl('span', 'pt-inst-pace-tick')
      tick.style.setProperty('--pt-inst-percent', `${percent(expected)}%`)
      tick.setAttribute('aria-label', `计划剩余 ${pct(expected)}`)
      scale.appendChild(tick)
    }
    return scale
  }

  function showContext(body, tel, ctx) {
    const context = tel.activeContext
    const usage = contextPercent(context)
    body.append(line(ctx, context.model || '上下文总用量', contextTokens(context)))
    if (Number.isFinite(usage)) body.append(bar(ctx, usage, 'accent'))
    const reused = context.cacheReadTokens, fresh = context.inputTokens
    const hasInput = Number.isFinite(reused) && Number.isFinite(fresh)
    const reuse = hasInput ? ratio(reused, reused + fresh) : undefined
    const split = ctx.makeEl('div', 'pt-inst-cache-bar')
    if (Number.isFinite(reuse)) split.style.setProperty('--pt-inst-percent', `${reuse}%`)
    else split.setAttribute('data-empty', '1')
    split.setAttribute('aria-label', '本步缓存复用占比')
    const cache = ctx.makeEl('div', 'pt-inst-section')
    cache.append(
      split,
      line(ctx, '缓存复用上下文', `${tok(reused)} tokens / ${pct(reuse)}`, 'pt-inst-row pt-inst-cache-read'),
      line(ctx, '本步新增输入', `${tok(fresh)} tokens / ${pct(reuse == null ? undefined : 100 - reuse)}`, 'pt-inst-row pt-inst-cache-new')
    )
    body.appendChild(cache)
    const models = list(context.models)
    if (models.length < 2) return
    const maxModelTokens = Math.max(1, ...models.map((model) => Number(model.usedTokens) || 0))
    const modelList = ctx.makeEl('div', 'pt-inst-section pt-inst-context-models')
    for (const model of models) {
      const row = line(ctx, model.shortName || model.fullName, contextTokens(model))
      const name = row.firstElementChild
      if (model.isCurrent) {
        const dot = ctx.makeEl('span', 'pt-inst-current')
        dot.setAttribute('aria-label', '当前模型')
        name.appendChild(dot)
      }
      const role = model.role === 'planner' ? '规划' : model.role === 'execution' ? '执行' : ''
      if (role) name.appendChild(ctx.makeEl('span', 'pt-inst-role', role))
      row.setAttribute('data-pt-tip', model.fullName || model.shortName || '')
      const modelUsage = contextPercent(model)
      const fill = Number.isFinite(modelUsage) ? modelUsage : ratio(model.usedTokens, maxModelTokens)
      modelList.append(row)
      if (Number.isFinite(fill)) modelList.append(bar(ctx, fill, model.isCurrent ? 'accent' : 'muted'))
    }
    body.appendChild(modelList)
  }

  function smoothPath(points) {
    let path = ''
    points.forEach(([x, y], i) => {
      if (i === 0) { path = `M ${x} ${y}`; return }
      const [prevX, prevY] = points[i - 1]
      const third = (x - prevX) / 3
      path += ` C ${prevX + third} ${prevY}, ${x - third} ${y}, ${x} ${y}`
    })
    return path
  }

  function reportSpeedPoint(point) {
    const parts = []
    const time = new Date(Number.isFinite(point.t) ? point.t : NaN)
    if (point.model) parts.push(point.model)
    if (Number.isFinite(time.getTime())) parts.push(time.toLocaleTimeString('zh-CN', { hour12: false }))
    parts.push(`${tps(point.tps)} tok/s`)
    if (point.tpsMode) parts.push(`TTFT ${latency(point.ttftMs)}`, point.tpsMode === 'stream' ? '流式' : '整包')
    if (Number.isFinite(point.cacheHitPercent)) parts.push(`缓存 ${pct(point.cacheHitPercent)}`)
    return parts.join(' / ')
  }

  function speedChart(points, readout, average) {
    const chart = svg('svg', { viewBox: '0 0 360 91', class: 'pt-inst-spark', 'aria-label': '近期请求输出速率和缓存命中率' })
    const max = Math.max(1, average, ...points.map((point) => point.tps))
    const x = (index) => points.length === 1 ? 180 : 9 + index * 342 / (points.length - 1)
    const y = (speed) => 81 - speed / max * 70
    const coordinates = points.map((point, index) => [x(index), y(point.tps)])
    const trace = smoothPath(coordinates)
    const gradientId = `pt-inst-spark-fill-${++gradientSequence}`
    const defs = svg('defs', {})
    const gradient = svg('linearGradient', { id: gradientId, x2: '0%', y2: '100%' })
    gradient.append(svg('stop', { offset: '0%', class: 'pt-inst-area-top' }), svg('stop', { offset: '100%', class: 'pt-inst-area-bottom' }))
    defs.appendChild(gradient)
    chart.append(
      defs,
      svg('path', { d: `${trace} L ${x(points.length - 1)} 81 L ${x(0)} 81 Z`, fill: `url(#${gradientId})` }),
      svg('path', { d: `M 9 ${y(average)} H 351`, class: 'pt-inst-average', fill: 'none' }),
      svg('path', { d: trace, class: 'pt-inst-speed-path', fill: 'none' })
    )
    // Missing cache observations split the overlay into independent segments.
    let segment = [], cacheTrace = ''
    points.forEach((point, index) => {
      if (Number.isFinite(point.cacheHitPercent)) segment.push([x(index), 81 - percent(point.cacheHitPercent) * 0.7])
      else { cacheTrace += ` ${smoothPath(segment)}`; segment = [] }
    })
    cacheTrace += ` ${smoothPath(segment)}`
    if (cacheTrace.trim()) chart.appendChild(svg('path', { d: cacheTrace, class: 'pt-inst-cache-path', fill: 'none' }))
    coordinates.forEach(([cx, cy], index) => {
      const label = reportSpeedPoint(points[index])
      const point = svg('circle', { cx, cy, r: 8, class: 'pt-inst-point', tabindex: 0, 'aria-label': label })
      const reset = () => { readout.textContent = reportSpeedPoint(points.at(-1)) }
      point.addEventListener('pointerenter', () => { readout.textContent = label })
      point.addEventListener('focus', () => { readout.textContent = label })
      point.addEventListener('pointerleave', reset)
      point.addEventListener('blur', reset)
      chart.appendChild(point)
    })
    return chart
  }

  function showSpeed(body, tel, ctx) {
    const requests = list(tel.recentRequests).filter((point) => Number.isFinite(point.tps) && point.tps >= 0)
    const series = Array.isArray(tel.recentTpsSeries) ? tel.recentTpsSeries : []
    const points = (requests.length ? requests : series.filter((v) => Number.isFinite(v) && v >= 0).map((value) => ({ tps: value }))).slice(-14)
    const average = points.length ? points.reduce((sum, point) => sum + point.tps, 0) / points.length : undefined
    if (points.length) {
      const readout = ctx.makeEl('div', 'pt-inst-readout', reportSpeedPoint(points.at(-1)))
      body.append(speedChart(points, readout, average), readout)
    }
    const totals = tel.totals || {}
    const summary = ctx.makeEl('div', 'pt-inst-summary')
    summary.append(
      ctx.makeEl('span', '', `最新 ${tps(tel.latestTps)} tok/s`),
      ctx.makeEl('span', '', `均速 ${tps(totals.avgTps ?? average)} tok/s`),
      ctx.makeEl('span', '', `输出 ${tok(totals.outputTokens)} tokens`)
    )
    body.appendChild(summary)
    for (const model of list(tel.byModel).slice(0, 5)) {
      body.appendChild(line(ctx, model.model || '未知模型', `均 ${tps(model.avgTps)} / 峰 ${tps(model.peakTps)} tok/s`))
    }
  }

  function windowLabel(window) {
    if (window.windowKind === '5h') return '5h'
    if (window.windowKind === 'weekly') return '周'
    if (window.windowKind === 'monthly') return '月'
    return window.label || '额度'
  }

  function showQuota(body, tel, ctx) {
    for (const account of list(tel.quotas).filter((q) => q.active)) {
      const section = ctx.makeEl('div', 'pt-inst-section pt-inst-quota-account')
      const role = globalThis.__orcaPtCopy?.routeRole?.[account.routeRole] || ''
      section.appendChild(line(ctx, account.name, account.balanceText || account.usageSummaryText || role))
      for (const window of quotaWindows(account)) {
        const pace = window.windowKind === 'weekly' ? window.pace : null
        const read = line(ctx, windowLabel(window), pct(window.remainingPercent))
        if (window.resetText) read.setAttribute('data-pt-tip', window.resetText)
        section.append(read, bar(ctx, window.remainingPercent, window.tone || 'ok', pace?.expectedRemainingPercent))
        if (pace) {
          const projection = pace.willLastUntilReset === true ? '预计可撑到重置'
            : Number.isFinite(pace.projectedDaysLeft) ? `预计可撑 ${pace.projectedDaysLeft.toFixed(1)} 天` : '预计可用天数未知'
          section.append(
            line(ctx, `第 ${pace.dayIndex} / ${pace.totalCycleDays} 天`, paceLabel(pace.status), 'pt-inst-row pt-inst-pace'),
            line(ctx, `后续日均 ${pct(pace.dailyBudgetPercent)}/天`, projection, 'pt-inst-row pt-inst-pace')
          )
        }
      }
      if (account.error) section.appendChild(ctx.makeEl('div', 'pt-inst-feedback', '额度读取失败'))
      body.appendChild(section)
    }
  }

  function iconButton(ctx, label, path, act) {
    const button = ctx.makeEl('button', 'pt-btn pt-inst-icon-btn')
    button.setAttribute('aria-label', label)
    button.setAttribute('data-pt-tip', label)
    const icon = graphic()
    icon.appendChild(svg('path', { d: path, fill: 'none', stroke: 'currentColor', 'stroke-width': 1.8, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }))
    button.appendChild(icon)
    button.addEventListener('click', act)
    return button
  }

  let popListeners = null
  let anchoredCard = null

  function repositionPop() {
    if (!pop?.node?.isConnected || !active || !latest?.ctx) return
    const anchor = buttons.get(active)?.button
    if (!anchor?.isConnected) { closePop(); return }
    const rect = anchor.getBoundingClientRect()
    // 锚点尚未布局或刚被替换（尺寸为 0）时不按 0,0 定位：先隐藏，下一帧再试，连续失败就关闭。
    if (!(rect.width > 0 || rect.height > 0)) {
      pop.node.style.visibility = 'hidden'
      if (repositionTries++ < 3) nextFrame(repositionPop)
      else closePop()
      return
    }
    repositionTries = 0
    pop.node.style.visibility = ''
    const bounds = pop.node.getBoundingClientRect()
    const width = bounds.width || 361
    const pos = latest.ctx.clampCoords(rect.right - width, rect.top - bounds.height - 7, width, bounds.height)
    pop.node.style.left = `${pos.left}px`
    pop.node.style.top = `${pos.top}px`
  }

  function closePop(restoreFocus = false) {
    if (popListeners) {
      window.removeEventListener?.('resize', popListeners.onMove)
      window.removeEventListener?.('scroll', popListeners.onMove, true)
      popListeners = null
    }
    if (!pop) return
    const anchor = buttons.get(active)?.button
    anchor?.setAttribute('aria-expanded', 'false')
    pop.node.remove()
    pop = null
    active = null
    if (restoreFocus && anchor?.isConnected) anchor.focus()
  }

  function jump(page) {
    closePop()
    globalThis.__orcaPowertoolsOpenPage?.(page)
  }

  function paintPop(tel) {
    const empty = Boolean(buttons.get(active)?.empty)
    const snapshot = [empty, active === 'context' ? tel?.activeContext : active === 'quota' ? tel?.quotas
      : [tel?.latestTps, tel?.recentRequests, tel?.recentTpsSeries, tel?.totals, tel?.byModel]]
    const signature = JSON.stringify(snapshot)
    if (pop.signature === signature) return
    pop.signature = signature
    pop.body.replaceChildren(latest.ctx.makeEl('div', 'pt-inst-note', notes[active]))
    if (empty) { pop.body.appendChild(latest.ctx.makeEl('div', 'pt-inst-empty', emptyCopy[active])); return }
    const render = { context: showContext, speed: showSpeed, quota: showQuota }[active]
    render(pop.body, tel, latest.ctx)
  }

  function openPop(kind, anchor) {
    const { tel, cfg, ctx } = latest
    if (active === kind && pop?.node.isConnected) { closePop(true); return }
    closePop()
    const shadow = ctx.ensureShadow()
    if (!shadow) return
    ctx.setPinnedCard?.(false)
    ctx.closePopover(true)
    const node = ctx.makeEl('div', 'pt-popover pt-inst-pop')
    node.setAttribute('role', 'dialog')
    node.setAttribute('aria-label', labels[kind])
    node.setAttribute('data-tone', cfg?.composerIndicatorTone === 'muted' ? 'muted' : 'semantic')
    const head = ctx.makeEl('div', 'pt-pop-head')
    const actions = ctx.makeEl('div', 'pt-pop-actions')
    const feedback = ctx.makeEl('div', 'pt-inst-feedback')
    feedback.hidden = true
    feedback.setAttribute('role', 'status')
    if (kind === 'speed') {
      const detail = ctx.makeEl('button', 'pt-btn', '完整看板')
      detail.addEventListener('click', () => jump('overview'))
      actions.appendChild(detail)
    }
    if (kind === 'quota') {
      const refresh = iconButton(ctx, '刷新额度', 'M 20 7 V 3 M 20 7 H 16 M 20 7 A 8 8 0 1 0 20 16', async () => {
        refresh.disabled = true
        feedback.hidden = true
        try {
          const result = await ctx.callHost('telemetry.refresh', {})
          if (result?.ok === false) throw new Error('refresh failed')
        } catch {
          feedback.textContent = '额度刷新失败'
          feedback.hidden = false
        } finally { refresh.disabled = false }
      })
      actions.appendChild(refresh)
    }
    const close = iconButton(ctx, '关闭', 'M 6 6 L 18 18 M 18 6 L 6 18', () => closePop(true))
    actions.appendChild(close)
    head.append(ctx.makeEl('span', 'pt-pop-title', labels[kind]), actions)
    const body = ctx.makeEl('div', 'pt-inst-body')
    node.append(head, feedback, body)
    if (kind === 'quota') {
      const all = ctx.makeEl('button', 'pt-btn pt-inst-footer', '查看全部额度')
      all.addEventListener('click', () => jump('quotas'))
      node.appendChild(all)
    }
    shadow.appendChild(node)
    anchor.setAttribute('aria-expanded', 'true')
    active = kind
    pop = { node, body, signature: '' }
    ctx.setCurrentCard(node)
    paintPop(tel)
    repositionPop()
    const onMove = () => repositionPop()
    window.addEventListener?.('resize', onMove)
    window.addEventListener?.('scroll', onMove, true)
    popListeners = { onMove }
    close.focus?.()
  }

  function disposeComposerInstruments() {
    closePop()
    restoreNativeContext()
    box?.remove()
    box = null
    anchoredCard = null
    buttons.clear()
    latest = null
  }

  function findActiveComposerCard() {
    const cards = Array.from(document.querySelectorAll('.native-chat-composer-card'))
    const hasMain = (c) => Boolean(c.querySelector?.('[data-composer-control="context"], [data-composer-control="model"], [data-composer-action-row], .native-chat-composer-actions'))
    const visible = (c) => {
      const r = c.getBoundingClientRect?.()
      return !r || (r.width > 0 && r.height > 0)
    }
    if (cards.length <= 1) {
      anchoredCard = cards[0] || null
      return anchoredCard
    }
    if (anchoredCard && anchoredCard.isConnected && cards.includes(anchoredCard) && visible(anchoredCard) && hasMain(anchoredCard)) {
      return anchoredCard
    }
    anchoredCard = cards.find((c) => visible(c) && hasMain(c)) || cards.find(visible) || cards.find(hasMain) || cards[0]
    return anchoredCard
  }

  function placeInstrumentsBox(boxEl, nativeAnchor, controls) {
    if (nativeAnchor?.parentElement) {
      const parent = nativeAnchor.parentElement
      if (boxEl.parentElement !== parent || nativeAnchor.nextElementSibling !== boxEl) {
        if (typeof nativeAnchor.after === 'function') nativeAnchor.after(boxEl)
        else parent.insertBefore(boxEl, nativeAnchor.nextElementSibling || null)
      }
      return
    }
    if (!controls) return
    const children = Array.from(controls.children || [])
    const dictation = children.find((c) => c !== boxEl && c.getAttribute?.('data-composer-control') === 'dictation')
    const model = children.find((c) => c !== boxEl && c.getAttribute?.('data-composer-control') === 'model')
    let beforeNode = dictation || null
    if (!beforeNode && model) {
      beforeNode = model.nextElementSibling === boxEl ? boxEl.nextElementSibling : model.nextElementSibling
    }
    if (!beforeNode) {
      beforeNode = children.find((c) => c !== boxEl && c !== model && (c.tagName === 'BUTTON' || Boolean(c.querySelector?.('button')))) || null
    }
    if (boxEl.parentElement !== controls || (boxEl.nextElementSibling ?? null) !== (beforeNode || null)) {
      controls.insertBefore(boxEl, beforeNode || null)
    }
  }

  function renderComposerInstruments(tel, cfg, ctx) {
    const card = findActiveComposerCard()
    const ctxControl = card?.querySelector('[data-composer-control="context"]')
    const controls = card?.querySelector('[data-composer-action-row], .native-chat-composer-actions')
      || card?.querySelector('[data-composer-control="model"]')?.parentElement
    let nativeAnchor = ctxControl?.querySelector('button[data-native-chat-context-usage], button[aria-label*="上下文"], button[aria-label*="Context"]')
      || Array.from(ctxControl?.children || []).find((c) => c !== box && Boolean(c.querySelector?.('button')))
      || controls?.querySelector('button[data-native-chat-context-usage], button[aria-label*="上下文"], button[aria-label*="Context"]')
      || null
    if (nativeAnchor?.closest?.('.orca-pt-instruments')) nativeAnchor = null
    if (ctxControl && nativeAnchor && ctxControl.contains?.(nativeAnchor)) {
      while (nativeAnchor.parentElement && nativeAnchor.parentElement !== ctxControl) {
        nativeAnchor = nativeAnchor.parentElement
      }
    }
    const specs = cfg?.enabled === false || ctx.isDisposed?.() ? [] : buttonSpecs(tel, cfg)
    if ((!nativeAnchor && !controls) || !specs.length) { disposeComposerInstruments(); return }
    if (!box) {
      box = ctx.makeEl('div', 'orca-pt-instruments')
      box.setAttribute('data-orca-pt-owned', '1')
    }
    placeInstrumentsBox(box, nativeAnchor, controls)
    if (nativeAnchor && specs.some((spec) => spec.kind === 'context')) {
      if (hiddenNativeContext && hiddenNativeContext !== nativeAnchor) hiddenNativeContext.removeAttribute('data-orca-pt-native-context-hidden')
      hiddenNativeContext = nativeAnchor
      nativeAnchor.setAttribute('data-orca-pt-native-context-hidden', '1')
    } else restoreNativeContext()
    latest = { tel, cfg, ctx }
    const tone = cfg?.composerIndicatorTone === 'muted' ? 'muted' : 'semantic'
    box.setAttribute('data-tone', tone)
    box.setAttribute('data-compact', cfg?.composerIndicatorCompact ? '1' : '0')
    for (const [kind, { button }] of buttons) {
      if (specs.some((spec) => spec.kind === kind)) continue
      if (active === kind) closePop()
      button.remove()
      buttons.delete(kind)
    }
    specs.forEach(({ kind, value, key, icon, tip, empty }, index) => {
      let entry = buttons.get(kind)
      if (!entry) {
        const button = ctx.makeEl('button', 'orca-pt-instrument')
        button.setAttribute('data-instrument', kind)
        button.setAttribute('aria-haspopup', 'dialog')
        button.setAttribute('aria-expanded', 'false')
        button.addEventListener('click', (event) => { event.stopPropagation(); openPop(kind, button) })
        entry = { button, key: '' }
        buttons.set(kind, entry)
      }
      const { button } = entry
      entry.empty = empty
      if (box.children[index] !== button) box.insertBefore(button, box.children[index] || null)
      const signature = JSON.stringify(key)
      if (entry.key === signature) return
      entry.key = signature
      if (empty) button.setAttribute('data-empty', '1')
      else button.removeAttribute('data-empty')
      button.setAttribute('aria-label', `${labels[kind]} ${empty ? '暂无数据' : value}`)
      button.setAttribute('data-pt-tip', tip)
      button.replaceChildren(icon(), ctx.makeEl('span', 'pt-inst-indicator-value', value))
    })
    if (pop?.node.isConnected) {
      pop.node.setAttribute('data-tone', tone)
      paintPop(tel)
    } else closePop()
  }

  globalThis.__orcaPtInstruments = { renderComposerInstruments, disposeComposerInstruments }
})()
