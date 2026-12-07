;(function initOrcaPowertoolsDom() {
  if (typeof globalThis === 'undefined') return

  // 状态栏中被插件隐藏的原生额度项（闲置的 Codex / Cursor 官号）统一打这个标记。
  const HIDDEN_NATIVE = 'data-orca-pt-hidden-native'
  const ROUTE_ROLE_FALLBACK = { primary: '主用', fallback: '备用', override: '接管', official: '官方账号' }

  function routeRoleLabel(role) {
    const key = String(role || '').trim()
    if (!key) return ''
    const map = globalThis.__orcaPtCopy?.routeRole || ROUTE_ROLE_FALLBACK
    return map[key] || ROUTE_ROLE_FALLBACK[key] || ''
  }

  function shortBal(bal) {
    const m = String(bal || '').match(/^([$¥])(\d+(?:\.\d+)?)$/)
    if (!m) return String(bal || '')
    const n = Number(m[2])
    return n >= 1000 ? `${m[1]}${(n / 1000).toFixed(1)}k` : String(bal)
  }

  function disposeDomEnhancements() {
    globalThis.__orcaPtInstruments?.disposeComposerInstruments?.()
    document.querySelectorAll('.orca-pt-composer-capsule[data-orca-pt-owned="1"], .orca-pt-sb-quotas[data-orca-pt-owned="1"]').forEach((el) => el.remove())
    document.querySelectorAll(`[${HIDDEN_NATIVE}]`).forEach((el) => el.removeAttribute(HIDDEN_NATIVE))
  }

  function hideIdleOfficial(trigger, quotas, on) {
    trigger.querySelectorAll(`[${HIDDEN_NATIVE}]`).forEach((el) => el.removeAttribute(HIDDEN_NATIVE))
    if (!on) return
    const idle = (id) => !quotas.some((q) => q.id === id && q.active)
    for (const [label, id] of [['Codex', 'orca:codex'], ['Cursor', 'orca:cursor']]) {
      if (!idle(id)) continue
      const quota = quotas.find((q) => q.id === id)
      const span = trigger.querySelector(quota
        ? `[aria-label^="${label} "], [title^="${label} "]`
        : `[aria-label^="${label} "][aria-label*=" 0%"], [title^="${label} "][title*=" 0%"]`)
      if (!(span instanceof HTMLElement)) continue
      const parent = span.parentElement
      const target = parent && parent !== trigger && parent.children.length === 1 ? parent : span
      target.setAttribute(HIDDEN_NATIVE, '1')
    }
  }

  function syncQuotaItem(item, q) {
    const val = q.balanceText ? shortBal(q.balanceText) : q.windows?.[0] ? `剩余 ${q.windows[0].remainingPercent}%` : '计量'
    const role = routeRoleLabel(q.routeRole)
    const aria = `${q.name} ${val}，查看额度`
    const tip = `${q.name}${role ? `（${role}）` : ''}：${val}，点击查看额度`
    const [nameEl, valueEl] = item.children
    if (nameEl.textContent !== q.name) nameEl.textContent = q.name
    if (valueEl.textContent !== val) valueEl.textContent = val
    if (item.getAttribute('aria-label') !== aria) item.setAttribute('aria-label', aria)
    if (item.getAttribute('data-pt-tip') !== tip) item.setAttribute('data-pt-tip', tip)
  }

  function updateComposerAndStatusBar(tel, cfg, ctx) {
    if (ctx.isDisposed()) return
    globalThis.__orcaPtInstruments?.renderComposerInstruments?.(tel, cfg, ctx)

    const usageRow = document.querySelector('[data-usage-area] [data-usage-row]')
    const trigger = usageRow?.querySelector('[data-usage-trigger]')
    if (!usageRow || !trigger) return
    const on = Boolean(cfg?.enabled && tel)
    const quotas = Array.isArray(tel?.quotas) ? tel.quotas.filter(Boolean) : []
    hideIdleOfficial(trigger, quotas, on && cfg?.hideIdleOfficialQuotas !== false)

    const routeQuotas = on && cfg?.statusBarQuotas ? quotas.filter((q) => q.active && q.source !== 'orca-official').slice(0, 3) : []
    let sbBox = usageRow.querySelector('.orca-pt-sb-quotas[data-orca-pt-owned="1"]')
    if (routeQuotas.length === 0) { sbBox?.remove(); return }
    if (!sbBox) {
      sbBox = ctx.makeEl('div', 'orca-pt-sb-quotas')
      sbBox.setAttribute('data-orca-pt-owned', '1')
      usageRow.appendChild(sbBox)
    }
    const existingById = new Map()
    for (const child of Array.from(sbBox.children || [])) {
      const qid = child.getAttribute?.('data-quota-id')
      if (qid) existingById.set(qid, child)
      else child.remove()
    }
    const keepIds = new Set(routeQuotas.map((q) => q.id))
    for (const [qid, el] of existingById.entries()) {
      if (!keepIds.has(qid)) { el.remove(); existingById.delete(qid) }
    }
    routeQuotas.forEach((q, idx) => {
      let item = existingById.get(q.id)
      if (!item) {
        item = ctx.makeEl('button', 'orca-pt-sb-item')
        item.append(ctx.makeEl('span', 'orca-pt-sb-name'), ctx.makeEl('span', 'orca-pt-sb-value'))
        item.setAttribute('data-quota-id', q.id)
        item.setAttribute('data-pt-tip-place', 'top')
        item.addEventListener('click', (ev) => {
          ev.stopPropagation()
          if (!globalThis.__orcaPowertoolsOpenPage?.('quotas')) void ctx.callHost('openOverview', {})
        })
      }
      syncQuotaItem(item, q)
      if (sbBox.children[idx] !== item) sbBox.insertBefore(item, sbBox.children[idx] || null)
    })
  }

  globalThis.__orcaPtDom = { updateComposerAndStatusBar, disposeDomEnhancements }
})()
