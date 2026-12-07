;(function initOrcaSidebarWorktreeTree() {
  if (typeof globalThis === 'undefined') return

  const MODE_BTN_SEL = '.orca-pt-sb-mode-toggle[data-orca-pt-owned="1"]'
  const ADOPT_SEL = '.orca-pt-sb-adopt-banner[data-orca-pt-owned="1"]'
  const COVER_ATTR = 'data-orca-pt-tree-cover'
  const OVERLAY_SEL = '.pt-tree-overlay'

  let latestSnap = null
  let latestConfig = null
  let latestCtx = null
  let filterMode = 'all' // 'all' | 'active' | 'waiting' | 'done'
  const expandedDoneParents = new Set()
  let overlayEl = null
  let listResizeObs = null
  let observedListEl = null

  function makeEl(tag, cls, text) {
    const node = document.createElement(tag)
    if (tag === 'button') node.type = 'button'
    if (cls) node.className = cls
    if (text !== undefined) node.textContent = text
    return node
  }

  function ensureShadowStyle(shadow) {
    const css = globalThis.__orcaPtSidebarStyles?.SHADOW_CSS
    if (!shadow || !css) return
    let st = shadow.querySelector('style[data-orca-pt-sidebar-shadow="1"]')
    if (!st) {
      st = makeEl('style')
      st.setAttribute('data-orca-pt-sidebar-shadow', '1')
      st.textContent = css
      shadow.appendChild(st)
    } else if (st.textContent !== css) {
      st.textContent = css
    }
  }

  function computeAdoptHash(candidates) {
    if (!Array.isArray(candidates) || !candidates.length) return ''
    return candidates.map((c) => `${c.childWorktreeId}->${c.parentWorktreeId}`).sort().join('|')
  }

  function isLiveState(state, hasOpenQuestion) {
    if (hasOpenQuestion) return true
    return ['working', 'running', 'waiting', 'blocked', 'ready', 'active'].includes(String(state || '').toLowerCase())
  }

  function toneForNode(node) {
    if (node.hasOpenQuestion || node.state === 'waiting' || node.state === 'blocked') return 'warn'
    if (node.state === 'failed' || node.state === 'error') return 'danger'
    if (isLiveState(node.state, false)) return 'accent'
    if (node.state === 'done' || node.state === 'succeeded') return 'ok'
    return 'neutral'
  }

  function compactModel(raw) {
    return globalThis.__orcaPtSidebarChips?.compactModelName?.(raw) || String(raw || '').split('/').pop() || ''
  }

  function syncModeToggle() {
    const hdr = document.querySelector?.('[data-sidebar-section-header="projects"]')
    if (!hdr) return
    const viewMode = latestConfig?.sidebarWorktreeView === 'tree' ? 'tree' : 'native'
    let btn = hdr.querySelector(MODE_BTN_SEL)
    if (!btn) {
      btn = makeEl('button', 'orca-pt-sb-mode-toggle')
      btn.setAttribute('data-orca-pt-owned', '1')
      btn.setAttribute('data-pt-tip', '切换工作树视图：原生列表 / 编排树')
      btn.addEventListener('click', (ev) => {
        ev.stopPropagation()
        if (!latestCtx?.callHost) return
        const prev = latestConfig?.sidebarWorktreeView === 'tree' ? 'tree' : 'native'
        const next = prev === 'tree' ? 'native' : 'tree'
        latestConfig = { ...(latestConfig || {}), sidebarWorktreeView: next }
        latestCtx.applyConfigLocal?.({ sidebarWorktreeView: next })
        syncModeToggle()
        syncOverlay()
        void Promise.resolve(latestCtx.callHost('updateSettings', { sidebarWorktreeView: next })).then((res) => {
          if (res && res.ok === false) {
            latestConfig = { ...(latestConfig || {}), sidebarWorktreeView: prev }
            latestCtx.applyConfigLocal?.({ sidebarWorktreeView: prev })
            syncModeToggle()
            syncOverlay()
          }
        }).catch(() => {
          latestConfig = { ...(latestConfig || {}), sidebarWorktreeView: prev }
          syncModeToggle()
          syncOverlay()
        })
      })
      hdr.appendChild(btn)
    }
    btn.textContent = viewMode === 'tree' ? '编排树' : '原生'
    btn.setAttribute('data-active', viewMode === 'tree' ? '1' : '0')
  }

  function syncAdoptBanner() {
    const hostList = document.querySelector?.('[data-sidebar-projects-list]')
    if (!hostList) return
    const cands = Array.isArray(latestSnap?.orchestration?.adoptCandidates) ? latestSnap.orchestration.adoptCandidates : []
    const hash = computeAdoptHash(cands)
    const dismissed = String(latestConfig?.dismissedAdoptHash || '')
    let banner = hostList.querySelector(ADOPT_SEL)
    if (!hash || hash === dismissed) {
      banner?.remove()
      return
    }
    if (!banner) {
      banner = makeEl('div', 'orca-pt-sb-adopt-banner')
      banner.setAttribute('data-orca-pt-owned', '1')
      const copy = makeEl('span', 'orca-pt-sb-adopt-copy')
      const acts = makeEl('span', 'orca-pt-sb-adopt-acts')
      const viewBtn = makeEl('button', 'orca-pt-sb-adopt-btn', '归拢')
      viewBtn.setAttribute('data-primary', '1')
      viewBtn.addEventListener('click', (ev) => {
        ev.stopPropagation()
        globalThis.__orcaPowertoolsOpenPage?.('collab', { section: 'adopt' })
      })
      const dismissBtn = makeEl('button', 'orca-pt-sb-adopt-btn', '忽略')
      dismissBtn.addEventListener('click', (ev) => {
        ev.stopPropagation()
        banner?.remove()
        if (latestConfig) latestConfig = { ...latestConfig, dismissedAdoptHash: hash }
        latestCtx?.applyConfigLocal?.({ dismissedAdoptHash: hash })
        void latestCtx?.callHost?.('updateSettings', { dismissedAdoptHash: hash })
      })
      acts.append(viewBtn, dismissBtn)
      banner.append(copy, acts)
      hostList.insertBefore(banner, hostList.firstChild || null)
    }
    const copyEl = banner.querySelector('.orca-pt-sb-adopt-copy')
    const txt = `${cands.length} 个子工作树可归拢到父级`
    if (copyEl && copyEl.textContent !== txt) copyEl.textContent = txt
    banner.setAttribute('data-pt-tip', cands.map((c) => `${c.childName} 归属 ${c.parentName}`).slice(0, 6).join('\n'))
  }

  function setNativeCover(on) {
    const content = document.querySelector?.('[data-worktree-sidebar-content="true"]')
    if (!content) return
    if (on) content.setAttribute(COVER_ATTR, '1')
    else content.removeAttribute(COVER_ATTR)
  }

  function matchFilter(node) {
    if (filterMode === 'all') return true
    if (filterMode === 'waiting') return Boolean(node.hasOpenQuestion || node.state === 'waiting' || node.state === 'blocked')
    if (filterMode === 'active') return isLiveState(node.state, node.hasOpenQuestion)
    if (filterMode === 'done') return !isLiveState(node.state, node.hasOpenQuestion)
    return true
  }

  function hasMatchingSubtree(node, ancestors = new Set()) {
    if (!node?.worktreeId || ancestors.has(node.worktreeId)) return false
    if (matchFilter(node)) return true
    const next = new Set(ancestors)
    next.add(node.worktreeId)
    return Array.isArray(node.children) && node.children.some((c) => hasMatchingSubtree(c, next))
  }

  function createTreeRow(node, depth, isParent) {
    const btn = makeEl('button', 'pt-tree-node')
    btn.setAttribute('data-kind', isParent ? 'parent' : 'child')
    btn.setAttribute('data-worktree-id', node.worktreeId)
    if (node.isActive) btn.setAttribute('data-active', '1')
    btn.style.setProperty('--pt-depth', String(Math.min(4, depth)))

    const dot = makeEl('span', 'pt-tree-dot')
    dot.setAttribute('data-tone', toneForNode(node))
    btn.appendChild(dot)

    if (!isParent) {
      const roleShort = node.roleShort || (node.roleLabel ? String(node.roleLabel).slice(0, 1) : '子')
      btn.appendChild(makeEl('span', 'pt-tree-role', roleShort))
    }

    const nodeLabel = node.displayName || node.branch || node.worktreeId
    btn.appendChild(makeEl('span', 'pt-tree-label', nodeLabel))

    const hasStats = Boolean(node.childStats && node.childStats.total > 0)
    if (hasStats && (isParent || (Array.isArray(node.children) && node.children.length > 0))) {
      const pct = Math.round((node.childStats.done / node.childStats.total) * 100)
      const meter = makeEl('span', 'pt-tree-meter')
      const fill = makeEl('span', 'pt-tree-meter-fill')
      fill.style.setProperty('--pt-pct', `${pct}%`)
      meter.appendChild(fill)
      btn.append(meter, makeEl('span', 'pt-tree-meta', `${node.childStats.done}/${node.childStats.total}`))
    } else if (!isParent) {
      const mShort = compactModel(node.model || node.agent)
      if (mShort) btn.appendChild(makeEl('span', 'pt-tree-meta', mShort))
    }

    btn.setAttribute('data-pt-tip', [
      nodeLabel,
      node.branch ? `分支: ${node.branch}` : '',
      node.roleLabel ? `角色: ${node.roleLabel}` : '',
      node.model ? `模型: ${node.model}` : '',
      '左栏只读：点击切换至该工作树'
    ].filter(Boolean).join('\n'))

    btn.addEventListener('click', () => {
      if (node.dispatchId && latestCtx?.callHost) {
        void latestCtx.callHost('subagent.action', { dispatchId: node.dispatchId, action: 'open' })
      } else {
        const nativeOpt = document.querySelector?.(`[role="option"][data-worktree-id="${CSS?.escape?.(node.worktreeId) || node.worktreeId}"] [data-worktree-card-surface]`)
        nativeOpt?.click?.()
      }
    })
    return btn
  }

  function appendSubtree(items, node, depth, scrollBox, ancestors) {
    if (!node?.worktreeId || ancestors.has(node.worktreeId)) return
    const children = Array.isArray(node.children) ? node.children : []
    const visibleChildren = children.filter((c) => hasMatchingSubtree(c, ancestors))
    if (!matchFilter(node) && !visibleChildren.length) return

    const nextAncestors = new Set(ancestors)
    nextAncestors.add(node.worktreeId)
    items.push(createTreeRow(node, depth, depth === 0))

    const expandedKids = []
    const doneLeafKids = []
    for (const kid of visibleChildren) {
      if (!kid?.worktreeId || nextAncestors.has(kid.worktreeId)) continue
      const kidChildren = Array.isArray(kid.children) ? kid.children : []
      const kidHasVisibleSub = kidChildren.some((gc) => hasMatchingSubtree(gc, nextAncestors))
      if (isLiveState(kid.state, kid.hasOpenQuestion) || kidHasVisibleSub) expandedKids.push(kid)
      else doneLeafKids.push(kid)
    }

    for (const kid of expandedKids) appendSubtree(items, kid, depth + 1, scrollBox, nextAncestors)
    if (doneLeafKids.length > 0) {
      if (filterMode === 'done' || expandedDoneParents.has(node.worktreeId) || doneLeafKids.length <= 1) {
        for (const kid of doneLeafKids) appendSubtree(items, kid, depth + 1, scrollBox, nextAncestors)
      } else {
        const foldBtn = makeEl('button', 'pt-tree-folded-done', `已交付 ${doneLeafKids.length} 项（点击展开）`)
        foldBtn.style.setProperty('--pt-depth', String(Math.min(4, depth + 1)))
        foldBtn.addEventListener('click', () => {
          expandedDoneParents.add(node.worktreeId)
          renderTreeRows(scrollBox)
        })
        items.push(foldBtn)
      }
    }
  }

  function renderTreeRows(scrollBox) {
    const roots = Array.isArray(latestSnap?.orchestration?.tree) ? latestSnap.orchestration.tree : []
    const items = []
    for (const rootNode of roots) appendSubtree(items, rootNode, 0, scrollBox, new Set())
    if (!items.length) items.push(makeEl('div', 'pt-tree-empty', '当前筛选下无工作树记录'))
    scrollBox.replaceChildren(...items)
  }

  function positionOverlay() {
    if (!overlayEl) return
    const listBox = document.querySelector?.('[data-worktree-sidebar-container="true"]') || document.querySelector?.('[data-sidebar-projects-list]')
    const rect = listBox?.getBoundingClientRect?.()
    if (!rect || rect.width <= 0 || rect.height <= 0) return
    overlayEl.style.left = `${Math.round(rect.left)}px`
    overlayEl.style.top = `${Math.round(rect.top)}px`
    overlayEl.style.width = `${Math.round(rect.width)}px`
    overlayEl.style.height = `${Math.round(rect.height)}px`
  }

  function removeOverlay() {
    listResizeObs?.disconnect(); listResizeObs = null; observedListEl = null
    setNativeCover(false)
    overlayEl?.remove(); overlayEl = null
  }

  function syncOverlay() {
    const treeOn = Boolean(latestConfig && latestConfig.enabled !== false && latestConfig.sidebarWorktreeView === 'tree')
    if (!treeOn) { removeOverlay(); return }
    const shadow = latestCtx?.ensureShadow?.()
    const listBox = document.querySelector?.('[data-worktree-sidebar-container="true"]') || document.querySelector?.('[data-sidebar-projects-list]')
    if (!shadow || !listBox) { removeOverlay(); return }
    ensureShadowStyle(shadow)
    setNativeCover(true)

    if (!overlayEl?.isConnected) {
      overlayEl = makeEl('div', 'pt-tree-overlay')
      overlayEl.setAttribute('data-orca-pt-owned', '1')
      const bar = makeEl('div', 'pt-tree-bar')
      const filters = makeEl('div', 'pt-tree-filters')
      for (const [id, label] of [['all', '全部'], ['active', '进行中'], ['waiting', '待答'], ['done', '已交付']]) {
        const b = makeEl('button', 'pt-tree-filter', label)
        b.setAttribute('data-filter-id', id)
        b.addEventListener('click', () => {
          filterMode = id
          syncOverlay()
        })
        filters.appendChild(b)
      }
      const scrollBox = makeEl('div', 'pt-tree-scroll')
      bar.appendChild(filters)
      overlayEl.append(bar, scrollBox)
      shadow.appendChild(overlayEl)
    }

    for (const btn of overlayEl.querySelectorAll('.pt-tree-filter')) {
      btn.setAttribute('aria-pressed', btn.getAttribute('data-filter-id') === filterMode ? 'true' : 'false')
    }
    if (observedListEl !== listBox && typeof ResizeObserver === 'function') {
      listResizeObs?.disconnect()
      observedListEl = listBox
      listResizeObs = new ResizeObserver(() => positionOverlay())
      try { listResizeObs.observe(listBox) } catch {}
    }
    positionOverlay()
    const scrollBox = overlayEl.querySelector('.pt-tree-scroll')
    if (scrollBox) renderTreeRows(scrollBox)
  }

  function scan(snap, cfg, wsCtx) {
    if (snap) latestSnap = snap
    if (cfg) latestConfig = cfg
    if (wsCtx) latestCtx = wsCtx
    if (!latestConfig || latestConfig.enabled === false) { dispose(); return }
    syncModeToggle()
    syncAdoptBanner()
    globalThis.__orcaPtSidebarChips?.scan?.(latestSnap, latestConfig)
    syncOverlay()
  }

  function dispose() {
    removeOverlay()
    expandedDoneParents.clear()
    globalThis.__orcaPtSidebarChips?.dispose?.()
    latestSnap = null; latestConfig = null; latestCtx = null
    if (typeof document !== 'undefined') {
      document.querySelectorAll(`${MODE_BTN_SEL}, ${ADOPT_SEL}, [${COVER_ATTR}]`).forEach((el) => {
        if (el.hasAttribute(COVER_ATTR)) el.removeAttribute(COVER_ATTR)
        else el.remove()
      })
    }
  }

  globalThis.__orcaPtSidebar = { scan, dispose, computeAdoptHash, setFilter: (m) => { filterMode = m; syncOverlay() } }
})()
