;(function initWorkspaceQuotas() {
  let showIdle = false
  const percent = (value) => Number.isFinite(value) ? Math.min(100, Math.max(0, value)) : null
  // 百分比统一保留 1 位小数
  const readable = (value) => percent(value) === null ? '—' : percent(value).toFixed(1) + '%'
  const WINDOW_FALLBACK = { '5h': '5 小时窗口', weekly: '周限额', monthly: '30 天限额' }

  function resetCountdown(window) {
    if (!Number.isFinite(window.resetsAt)) return window.resetText ? window.resetText + ' 重置' : ''
    const minutes = Math.ceil((window.resetsAt - Date.now()) / 60000)
    if (minutes <= 0) return '等待重置'
    if (minutes < 60) return minutes + ' 分钟后重置'
    const hours = Math.floor(minutes / 60)
    if (hours < 24) return hours + ' 小时 ' + minutes % 60 + ' 分钟后重置'
    return Math.floor(hours / 24) + ' 天 ' + hours % 24 + ' 小时后重置'
  }

  function renderQuotasTab(root, { ui, snap, callRpc, openTab }) {
    const { el, button, icon, tip } = ui
    const terms = ui.copy.raw.quotaTerm || {}
    const quotas = Array.isArray(snap?.telemetry?.quotas) ? snap.telemetry.quotas : []
    const active = quotas.filter((quota) => quota.active)
    const idle = quotas.filter((quota) => quota.active === false)
    // 术语说明只挂在本页首次出现的位置，避免每张卡片重复弹提示
    const explained = new Set()
    const firstTime = (key) => !explained.has(key) && Boolean(explained.add(key))
    const configure = ['去供应商页配置', () => openTab('providers'), true]

    const header = el('div', 'pt-ws-card-head')
    const heading = el('div', 'pt-ws-inline')
    heading.append(el('h2', '', '当前路由额度'))
    if (quotas.length) heading.append(el('span', 'pt-ws-badge', active.length + ' 个使用中'))
    const refresh = button('刷新额度', () => ui.runBusy(refresh, () => callRpc('telemetry.refresh')))
    header.append(heading, refresh)
    root.append(header)

    if (!quotas.length) {
      const empty = el('section', 'pt-card')
      empty.append(ui.emptyState({ icon: 'plug', title: '还没有额度数据',
        text: '添加自定义 API 账号，或在 Magpie / Orca 里登录账号后，额度会显示在这里。', action: configure }))
      root.append(empty)
      return
    }
    if (active.length) {
      const grid = el('div', 'pt-ws-quotas-grid')
      grid.append(...active.map(account))
      root.append(grid)
    } else {
      const empty = el('section', 'pt-card')
      empty.append(ui.emptyState({ icon: 'plug', title: '当前没有使用中的账号',
        text: '下方的闲置账号都不在当前路由里。启用自定义 API 账号或切换路由后会显示在这里。', action: configure }))
      root.append(empty)
    }

    if (idle.length) {
      const footer = el('section', 'pt-ws-stack')
      const toggle = el('button', 'pt-ws-summary')
      const list = el('div', 'pt-ws-quotas-grid')
      toggle.append(icon('arrow', 13), el('span', 'pt-ws-desc', '闲置账号（' + idle.length + '）：未启用的自定义 API 与不在当前路由的账号'))
      // 折叠就地切换，不整页重绘，避免页面跳动
      const sync = () => { toggle.setAttribute('aria-expanded', String(showIdle)); list.hidden = !showIdle }
      toggle.addEventListener('click', () => { showIdle = !showIdle; sync() })
      list.append(...idle.map(account))
      sync()
      footer.append(toggle, list)
      root.append(footer)
    }

    function account(quota) {
      const card = el('section', 'pt-card pt-ws-stack')
      const head = el('div', 'pt-ws-card-head')
      head.append(el('h3', '', quota.name))
      const role = String(quota.routeRole || '')
      if (role) {
        const badge = el('span', 'pt-ws-badge', ui.copy.routeRole(role) || role)
        badge.setAttribute('data-tone', quota.active ? 'ok' : 'muted')
        head.append(badge)
      }
      card.append(head)
      const windows = Array.isArray(quota.windows) ? quota.windows : []
      if (quota.kind === 'windows' && windows.length) card.append(...windows.map(drawWindow))
      else if (quota.kind === 'balance') {
        const row = el('div', 'pt-ws-card-head')
        const status = el('span', 'pt-ws-badge pt-ws-status', quota.error ? '读取失败' : quota.balanceText ? '可用' : '待更新')
        status.setAttribute('data-tone', quota.error ? 'danger' : quota.balanceText ? 'ok' : 'muted')
        row.append(el('strong', 'pt-ws-quota-balance pt-ws-num', quota.balanceText || '—'), status)
        card.append(row)
      }
      if (quota.usageSummaryText) card.append(el('p', 'pt-ws-desc', quota.usageSummaryText))
      else if (!windows.length && quota.kind !== 'balance' && !quota.error) card.append(el('p', 'pt-ws-desc', '暂无额度读数'))
      if (quota.error) {
        const error = el('p', 'pt-ws-desc', quota.error)
        error.setAttribute('data-tone', 'danger')
        card.append(error)
      }
      return card
    }

    function drawWindow(window) {
      const pane = el('div', 'pt-ws-quota-window')
      const line = el('div', 'pt-ws-card-head')
      const kind = window.windowKind
      const label = terms[kind]?.label || WINDOW_FALLBACK[kind] || window.label
      const name = el('span', 'pt-ws-label', label)
      if (terms[kind]?.tip && firstTime(kind)) tip(name, terms[kind].tip)
      line.append(name, el('strong', 'pt-ws-num', '剩余 ' + readable(window.remainingPercent)))
      const meter = el('div', 'pt-ws-quota-meter')
      const bar = el('div', 'pt-ws-meter-bar')
      bar.setAttribute('role', 'progressbar')
      bar.setAttribute('aria-label', label + '剩余比例')
      if (percent(window.remainingPercent) !== null) bar.setAttribute('aria-valuenow', String(percent(window.remainingPercent)))
      const fill = el('div', 'pt-ws-meter-fill')
      fill.setAttribute('data-tone', window.tone || 'ok')
      fill.style.setProperty('--pt-remaining', (percent(window.remainingPercent) ?? 0) + '%')
      bar.append(fill)
      meter.append(bar)
      const pace = window.pace
      if (percent(pace?.expectedRemainingPercent) !== null) {
        const expected = '按时间均匀消耗，此刻应剩余 ' + readable(pace.expectedRemainingPercent)
        const tick = tip(el('span', 'pt-ws-pace-tick'), firstTime('paceTick') && terms.paceTick ? terms.paceTick + '。' + expected : expected)
        tick.style.setProperty('--pt-pace', percent(pace.expectedRemainingPercent) + '%')
        meter.append(tick)
      }
      pane.append(line, meter)
      if (pace) {
        const meta = el('div', 'pt-ws-card-head pt-ws-desc')
        const { label: paceText, tone } = ui.copy.pace(pace.status)
        const state = el('span', 'pt-ws-badge', paceText)
        state.setAttribute('data-tone', tone)
        meta.append(el('span', 'pt-ws-num', '第 ' + pace.dayIndex + ' / ' + pace.totalCycleDays + ' 天'), state)
        const projection = pace.willLastUntilReset === true ? '预计能用到重置' : Number.isFinite(pace.projectedDaysLeft) ?
          '按当前速度还能用 ' + pace.projectedDaysLeft.toFixed(1) + ' 天' : ''
        const budget = el('div', 'pt-ws-card-head pt-ws-desc')
        budget.append(el('span', 'pt-ws-num', '之后每天可用 ' + readable(pace.dailyBudgetPercent)), el('span', '', projection))
        pane.append(meta, budget)
      }
      const reset = resetCountdown(window)
      if (reset) pane.append(el('p', 'pt-ws-desc pt-ws-num', reset))
      return pane
    }
  }

  globalThis.__orcaPtWsQuotas = { renderQuotasTab }
})()
