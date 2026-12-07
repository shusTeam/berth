;(function initOrcaSidebarWorktreeChips() {
  if (typeof globalThis === 'undefined') return

  const SKIP_ATTR = 'data-orca-pt-chip-skip'
  const CHIP_SEL = '[data-pt-sb-chip="1"]'
  let sidebarObserver = null
  let observedRoot = null
  let rafId = 0
  let latestSnap = null
  let latestConfig = null
  let byWorktreeId = new Map()

  const reqFrame = (fn) => (typeof requestAnimationFrame === 'function' ? requestAnimationFrame(fn) : window.setTimeout?.(fn, 16))
  const cancelFrame = (id) => {
    if (!id) return
    if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(id)
    else window.clearTimeout?.(id)
  }

  function compactModelName(raw) {
    const clean = String(raw || '').trim()
    if (!clean) return ''
    const seg = clean.includes('/') ? clean.split('/').pop() || clean : clean
    const stripped = seg
      .replace(/^gemini-pro-orchestrator-?/i, 'orch-')
      .replace(/^gemini-2\.5-/i, '')
      .replace(/^claude-/i, '')
      .replace(/^gpt-[0-9.]+-?/i, '')
      .replace(/-+$/g, '')
    const text = stripped || seg
    return text.length > 9 ? text.slice(0, 9) : text
  }

  function stateTone(state, hasOpenQuestion) {
    if (hasOpenQuestion || state === 'waiting' || state === 'blocked') return 'warn'
    if (state === 'failed' || state === 'error') return 'danger'
    if (state === 'working' || state === 'running' || state === 'ready' || state === 'active') return 'accent'
    if (state === 'done' || state === 'succeeded') return 'ok'
    return 'neutral'
  }

  function buildWorktreeIndex(snap) {
    const map = new Map()
    const walk = (nodes) => {
      if (!Array.isArray(nodes)) return
      for (const n of nodes) {
        if (!n || typeof n !== 'object') continue
        if (n.worktreeId) map.set(n.worktreeId, n)
        if (Array.isArray(n.children)) walk(n.children)
      }
    }
    walk(snap?.orchestration?.tree)
    return map
  }

  function formatChipSpec(node) {
    if (!node) return null
    const stats = node.childStats
    if (stats && stats.total > 0) {
      const parts = []
      if (stats.working > 0) parts.push(`${stats.working}运行`)
      if (stats.waiting > 0) parts.push(`${stats.waiting}待答`)
      if (stats.done > 0 && parts.length < 2) parts.push(`${stats.done}交付`)
      const text = parts.length ? `子${stats.total} ${parts.join(' ')}` : `子${stats.total}`
      const tone = stats.waiting > 0 ? 'warn' : stats.working > 0 ? 'accent' : 'neutral'
      const tip = `名下子工作树 ${stats.total} 个（运行 ${stats.working} / 待答 ${stats.waiting} / 已交付 ${stats.done}）`
      return { text, tone, tip }
    }
    if (node.roleId || node.roleShort || node.dispatchId) {
      const roleShort = node.roleShort || (node.roleLabel ? String(node.roleLabel).slice(0, 1) : '子')
      const modelShort = compactModelName(node.model || node.agent)
      const text = [roleShort, modelShort].filter(Boolean).join(' ')
      const tone = stateTone(node.state, node.hasOpenQuestion)
      const statusText = node.hasOpenQuestion ? '待回答' : node.state === 'working' ? '工作中' : node.state === 'failed' ? '异常' : '已交付'
      const tip = [
        node.roleLabel || node.roleId || '子代理工作树',
        node.model || node.agent || '',
        statusText,
        node.inferredParentWorktreeId ? '可归拢到父工作树' : ''
      ].filter(Boolean).join(' / ')
      return { text, tone, tip }
    }
    return null
  }

  function isDraggingSidebar() {
    if (typeof document === 'undefined') return false
    return Boolean(document.querySelector('[data-worktree-sidebar-content] [data-dragging="true"], [data-worktree-sidebar-content] [aria-grabbed="true"]'))
  }

  function ensureStylesInjected() {
    const css = globalThis.__orcaPtSidebarStyles?.PAGE_CSS
    if (!css || typeof document === 'undefined' || !document.head) return
    let styleEl = document.head.querySelector('style[data-orca-pt-sidebar-style="1"]')
    if (!styleEl) {
      styleEl = document.createElement('style')
      styleEl.setAttribute('data-orca-pt-sidebar-style', '1')
      styleEl.setAttribute('data-orca-pt-owned', '1')
      styleEl.textContent = css
      document.head.appendChild(styleEl)
    } else if (styleEl.textContent !== css) {
      styleEl.textContent = css
    }
  }

  function syncCard(optionEl) {
    const wtId = optionEl.getAttribute('data-worktree-id')
    const metaRow = optionEl.querySelector?.('[data-worktree-card-meta-row]')
    const existing = optionEl.querySelector?.(CHIP_SEL)
    if (!wtId || !metaRow || optionEl.getAttribute(SKIP_ATTR) === '1') {
      existing?.remove()
      return
    }
    const spec = formatChipSpec(byWorktreeId.get(wtId))
    if (!spec) {
      existing?.remove()
      return
    }
    const rowEl = optionEl.closest?.('[data-worktree-virtual-row="true"]') || optionEl
    const hBefore = rowEl.getBoundingClientRect?.()?.height || 0
    let chip = existing
    let inserted = false
    if (!chip) {
      chip = document.createElement('span')
      chip.className = 'orca-pt-wt-chip'
      chip.setAttribute('data-orca-pt-owned', '1')
      chip.setAttribute('data-pt-sb-chip', '1')
      const dot = document.createElement('span')
      dot.className = 'orca-pt-wt-dot'
      dot.setAttribute('aria-hidden', 'true')
      const txt = document.createElement('span')
      txt.className = 'orca-pt-wt-chip-txt'
      chip.append(dot, txt)
      metaRow.appendChild(chip)
      inserted = true
    } else if (chip.parentElement !== metaRow) {
      metaRow.appendChild(chip)
      inserted = true
    }
    chip.setAttribute('data-tone', spec.tone)
    chip.setAttribute('data-pt-tip', spec.tip)
    const txtEl = chip.querySelector('.orca-pt-wt-chip-txt')
    if (txtEl && txtEl.textContent !== spec.text) txtEl.textContent = spec.text
    if (inserted && hBefore > 0) {
      const hAfter = rowEl.getBoundingClientRect?.()?.height || 0
      if (Math.abs(hAfter - hBefore) >= 1) {
        chip.remove()
        optionEl.setAttribute(SKIP_ATTR, '1')
      }
    }
  }

  function paintNow() {
    if (!latestConfig || latestConfig.enabled === false) { dispose(); return }
    if (isDraggingSidebar()) return
    ensureStylesInjected()
    const content = document.querySelector?.('[data-worktree-sidebar-content="true"]')
    if (!content) return
    ensureObserver(content)
    const options = content.querySelectorAll?.('[role="option"][data-worktree-id]') || []
    for (const opt of options) syncCard(opt)
  }

  function schedulePaint() {
    if (rafId) return
    rafId = reqFrame(() => {
      rafId = 0
      paintNow()
    })
  }

  function ensureObserver(content) {
    if (observedRoot === content && sidebarObserver) return
    sidebarObserver?.disconnect()
    observedRoot = content
    if (typeof MutationObserver !== 'function') return
    sidebarObserver = new MutationObserver((muts) => {
      const internalOnly = muts.every((m) => {
        const el = m.target instanceof Element ? m.target : m.target?.parentElement
        return Boolean(el?.closest?.('[data-orca-pt-owned="1"]'))
      })
      if (!internalOnly) schedulePaint()
    })
    sidebarObserver.observe(content, { childList: true, subtree: true, attributes: false })
  }

  function scan(snap, cfg) {
    latestSnap = snap
    latestConfig = cfg
    if (!cfg || cfg.enabled === false) { dispose(); return }
    byWorktreeId = buildWorktreeIndex(snap)
    paintNow()
  }

  function dispose() {
    cancelFrame(rafId); rafId = 0
    sidebarObserver?.disconnect(); sidebarObserver = null; observedRoot = null
    latestSnap = null; latestConfig = null; byWorktreeId.clear()
    if (typeof document !== 'undefined') {
      document.querySelectorAll(CHIP_SEL).forEach((el) => el.remove())
      document.querySelectorAll(`[${SKIP_ATTR}]`).forEach((el) => el.removeAttribute(SKIP_ATTR))
      document.querySelectorAll('style[data-orca-pt-sidebar-style="1"]').forEach((el) => el.remove())
    }
  }

  globalThis.__orcaPtSidebarChips = { scan, dispose, compactModelName, formatChipSpec }
})()
