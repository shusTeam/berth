;(function initOrcaPowertoolsEnhancer() {
  if (typeof window === 'undefined' || window !== window.top) return
  if (globalThis.__orcaPowertoolsBoot) return

  const HOST_ID = 'orca-powertools-host'
  const FALLBACK_SHADOW_CSS =
    ':host{position:fixed;inset:0;pointer-events:none;z-index:2147483000}.pt-popover{position:fixed;pointer-events:auto;width:391px;padding:11px;border-radius:11px;border:1px solid #2a313d;background:#181b21;color:#eceff4;font-size:13px}.pt-btn{height:23px;padding:0 7px;border-radius:5px;border:1px solid #2a313d;background:transparent;color:inherit;font-size:11px;cursor:pointer}'
  const MORPH_PAIRS = {
    pin: ['M 14 4 L 20 10 L 16 14 L 17 18 L 6 7 L 10 8 L 14 4 M 10 14 L 4 20', 'M 8 5 L 16 5 L 15 11 L 18 14 L 6 14 L 9 11 L 8 5 M 12 14 L 12 21'],
    copyCheck: ['M 9 9 L 19 9 L 19 19 L 9 19 L 9 9 M 5 15 L 5 5 L 15 5', 'M 5 12 L 10 17 L 19 7 L 10 17 L 5 12 M 5 12 L 10 17 L 19 7']
  }

  let config = {
    enabled: true, claudeModelPicker: false, pinnedComposerModels: '',
    sleekScrollbar: true, autoExpandReasoning: false,
    selectionTranslateFab: false, translateConsent: false, targetLang: 'zh-CN', translateMode: 'replace',
    effortRheostatStyle: 'rheostat', effortRheostatSound: false,
    composerContextRing: true, composerSpeedPill: true, composerQuotaRing: true,
    composerIndicatorTone: 'semantic', composerIndicatorCompact: false, statusBarQuotas: true,
    sidebarWorktreeView: 'native', chatScrollGuard: true, dismissedAdoptHash: '', compactCompletedSubtrees: true,
    proxyMode: 'auto', allowedUrls: []
  }
  let telemetry = null, latestFullSnap = null
  const MAX_KEYS = 400
  const userCollapsedKeys = new Set(), autoExpandedKeys = new Set()
  const userCollapsedWeak = new WeakSet(), autoExpandedWeak = new WeakSet()
  const pendingCalls = new Map(), activeTimers = new Set(), morphAnimators = new Set(), scrollListeners = new Map()
  const tooltipDisposers = []
  let lastSnapshotSeq = 0, lastSnapWorkspaceKey = '', resyncedWorkspaceKey = '', syncedToHostSessionId = null
  let activeSyntheticClickBtn = null, hostEl = null, shadow = null, observer = null, themeObserver = null
  let scanTimer = 0, followUpTimer = 0, selectionTimer = 0, lastReportedSessionId = null, currentCard = null, pinnedCard = false, activeSelectionFab = null, domReadyHandler = null, disposed = false

  function isLocationPermitted() {
    if (typeof location === 'undefined' || location.protocol !== 'file:') return false
    const bare = String(location.href || '').split(/[?#]/)[0].toLowerCase()
    return Array.isArray(config.allowedUrls) && config.allowedUrls.length > 0 && config.allowedUrls.includes(bare)
  }

  function scheduleOwnedTimeout(fn, ms) {
    const tid = window.setTimeout(() => { activeTimers.delete(tid); if (!disposed) fn() }, ms)
    activeTimers.add(tid)
    return tid
  }
  const clearOwnedTimer = (id) => { if (typeof clearTimeout === 'function') clearTimeout(id); else window.clearTimeout?.(id) }

  function rememberKey(setObj, key) {
    if (!key) return
    if (setObj.has(key)) setObj.delete(key)
    setObj.add(key)
    while (setObj.size > MAX_KEYS) {
      const oldest = setObj.values().next().value
      if (oldest === undefined) break
      setObj.delete(oldest)
    }
  }

  const STEP_BTN_SEL = 'button[class*="group/reasoning"], div[class*="group/reasoning"] button'

  function getStableBtnKey(btn) {
    const row = btn.closest('[data-native-chat-row-key], [data-item-id], [data-message-id], [data-turn-id]')
    if (!row) return ''
    const base = row.getAttribute('data-native-chat-row-key') || row.getAttribute('data-item-id') || row.getAttribute('data-message-id') || row.getAttribute('data-turn-id')
    if (!base) return ''
    const all = Array.from(row.querySelectorAll(STEP_BTN_SEL))
    const sid = lastReportedSessionId || 'default'
    return `${sid}::${base}#${Math.max(0, all.indexOf(btn))}`
  }

  function createLocalMorphController(pathEl, pairName, initialActive) {
    const parseCoords = (d) => {
      const parts = d.trim().split(/\s+/)
      const out = []
      for (let i = 0; i < parts.length; i += 3) out.push({ cmd: parts[i], x: Number(parts[i + 1]), y: Number(parts[i + 2]) })
      return out
    }
    const pair = MORPH_PAIRS[pairName]
    const segA = parseCoords(pair[0]), segB = parseCoords(pair[1])
    let current = initialActive ? 1 : 0, target = current, rafId = 0
    const draw = (t) => pathEl.setAttribute('d', segA.map((a, i) => {
      const b = segB[i] || a
      return `${a.cmd} ${(a.x + (b.x - a.x) * t).toFixed(2)} ${(a.y + (b.y - a.y) * t).toFixed(2)}`
    }).join(' '))
    draw(current)
    const setState = (active) => {
      const next = active ? 1 : 0
      if (next === target && rafId === 0) return
      target = next
      if (rafId && typeof cancelAnimationFrame === 'function') { cancelAnimationFrame(rafId); rafId = 0 }
      const reduce = typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches
      if (reduce || typeof requestAnimationFrame !== 'function' || disposed) { current = target; draw(current); return }
      const startVal = current, start = performance.now()
      const step = (now) => {
        if (disposed) return
        const ratio = Math.min(1, (now - start) / 175)
        current = startVal + (target - startVal) * (1 - Math.pow(1 - ratio, 3))
        draw(current)
        rafId = ratio < 1 ? requestAnimationFrame(step) : 0
      }
      rafId = requestAnimationFrame(step)
    }
    const dispose = () => { morphAnimators.delete(dispose); if (rafId && typeof cancelAnimationFrame === 'function') { cancelAnimationFrame(rafId); rafId = 0 } }
    morphAnimators.add(dispose)
    return { setState, dispose }
  }

  function makeEl(tag, className, text) {
    const el = document.createElement(tag)
    if (tag === 'button') el.type = 'button'
    if (className) el.className = className
    if (text !== undefined) el.textContent = text
    return el
  }

  function makeSvg(d, cls) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
    for (const [k, v] of [['viewBox', '0 0 24 24'], ['class', cls || 'pt-icon'], ['aria-hidden', 'true']]) svg.setAttribute(k, v)
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path')
    for (const [k, v] of [['fill', 'none'], ['stroke', 'currentColor'], ['stroke-width', '1.5'], ['stroke-linecap', 'round'], ['stroke-linejoin', 'round'], ['d', d]]) path.setAttribute(k, v)
    svg.appendChild(path)
    return { svg, path }
  }

  function syncThemeFromOrcaRoot() {
    if (!hostEl) return
    const docEl = document.documentElement
    const isDark = docEl.classList.contains('dark') || (!docEl.classList.contains('light') && typeof window.matchMedia === 'function' && window.matchMedia('(prefers-color-scheme: dark)').matches)
    hostEl.setAttribute('data-theme', isDark ? 'dark' : 'light')
    try {
      const cs = getComputedStyle(docEl)
      const tokenPairs = [
        ['--background', '--pt-bg'], ['--card', '--pt-surface'], ['--secondary', '--pt-surface-2'],
        ['--foreground', '--pt-fg'], ['--muted-foreground', '--pt-muted'], ['--border', '--pt-border'],
        ['--primary', '--pt-accent'], ['--primary-foreground', '--pt-accent-fg'], ['--destructive', '--pt-danger']
      ]
      for (const [src, dst] of tokenPairs) {
        const value = cs.getPropertyValue(src).trim()
        if (value) hostEl.style.setProperty(dst, value)
        else hostEl.style.removeProperty(dst)
      }
    } catch {}
  }

  function setFlagAttr(el, attr, on) {
    if (on) el.setAttribute(attr, '1')
    else el.removeAttribute(attr)
  }

  function syncRootAppearanceAttrs() {
    const docEl = document.documentElement, on = config.enabled !== false
    setFlagAttr(docEl, 'data-orca-pt-sleek-scroll', Boolean(on && config.sleekScrollbar))
    setFlagAttr(docEl, 'data-orca-pt-claude-picker', Boolean(on && config.claudeModelPicker))
  }

  const SLOW_HOST_OPS = new Set(['subagent.start', 'review.start', 'review.rereview', 'subagent.cleanupExecute', 'subagent.action'])

  function callHost(op, payload) {
    return new Promise((resolve) => {
      const binding = globalThis.__orcaPowertoolsHost
      if (typeof binding !== 'function' || disposed) { resolve({ ok: false, error: '主机通道尚未就绪' }); return }
      const id = `pt_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`
      const timeoutMs = SLOW_HOST_OPS.has(op) ? 45000 : 15000
      const timer = window.setTimeout(() => {
        const entry = pendingCalls.get(id); if (!entry) return
        pendingCalls.delete(id); entry.resolve({ ok: false, error: `主机调用超时 (${op})` })
      }, timeoutMs)
      pendingCalls.set(id, { resolve, timer })
      try { binding(JSON.stringify({ id, op, payload: payload || {} })) }
      catch (err) { clearOwnedTimer(timer); pendingCalls.delete(id); resolve({ ok: false, error: err instanceof Error ? err.message : '主机调用失败' }) }
    })
  }

  globalThis.__orcaPowertoolsReceive = function (id, result) {
    const entry = pendingCalls.get(id); if (!entry) return
    clearOwnedTimer(entry.timer); pendingCalls.delete(id); entry.resolve(result)
  }

  function ensureStylesInjected() {
    const styles = globalThis.__orcaPtStyles || { PAGE_CSS: '', SHADOW_CSS: FALLBACK_SHADOW_CSS }
    if (document.head && styles.PAGE_CSS) {
      let ps = document.head.querySelector('style[data-orca-pt-page-style="1"]')
      if (!ps) {
        ps = document.createElement('style')
        ps.setAttribute('data-orca-pt-page-style', '1')
        ps.textContent = styles.PAGE_CSS
        document.head.appendChild(ps)
      } else if (ps.textContent !== styles.PAGE_CSS) {
        ps.textContent = styles.PAGE_CSS
      }
    }
    syncRootAppearanceAttrs()
    return styles.SHADOW_CSS || FALLBACK_SHADOW_CSS
  }

  function ensureShadow() {
    if (!document.body) return null
    const shadowCss = ensureStylesInjected()
    if (hostEl?.isConnected && hostEl.parentElement === document.body && shadow) {
      const style = shadow.querySelector('style[data-orca-pt-shadow-style]')
      if (style && style.textContent !== shadowCss) style.textContent = shadowCss
      syncThemeFromOrcaRoot(); syncRootAppearanceAttrs()
      return shadow
    }
    for (const child of Array.from(document.body.children)) {
      if (child instanceof Element && (child.id === HOST_ID || child.getAttribute('data-orca-pt-owned') === '1')) child.remove()
    }
    hostEl = document.createElement('div'); hostEl.id = HOST_ID; hostEl.setAttribute('data-orca-pt-owned', '1')
    shadow = hostEl.attachShadow({ mode: 'open' })
    const st = document.createElement('style')
    st.setAttribute('data-orca-pt-shadow-style', '1')
    st.textContent = shadowCss
    shadow.appendChild(st); document.body.appendChild(hostEl)
    syncThemeFromOrcaRoot(); syncRootAppearanceAttrs()
    const stopShadowTip = globalThis.__orcaPtTooltip?.install?.(shadow, () => shadow, () => disposed)
    if (stopShadowTip) tooltipDisposers.push(stopShadowTip)
    return shadow
  }

  function clampCoords(left, top, width, height) {
    const maxL = Math.max(9, window.innerWidth - width - 11)
    const maxT = Math.max(9, window.innerHeight - height - 11)
    return { left: Math.min(maxL, Math.max(9, Math.round(left))), top: Math.min(maxT, Math.max(9, Math.round(top))) }
  }

  function clearSelectionFab() { activeSelectionFab?.remove(); activeSelectionFab = null }
  function closePopover(force) { if (!force && pinnedCard) return; currentCard?.remove(); currentCard = null }

  function findReasoningContent(btn) {
    const hdr = btn.closest('div[class*="group/reasoning"], [data-native-chat-turn-activity="true"]')
    if (hdr && hdr !== btn && hdr.nextElementSibling) return hdr.nextElementSibling
    if (btn.nextElementSibling) return btn.nextElementSibling
    const root = btn.closest('[data-slot="collapsible"]')
    if (root) {
      const content = root.querySelector(':scope > [data-slot="collapsible-content"]')
      if (content && !content.contains(btn)) return content
    }
    return null
  }

  function isButtonCollapsed(btn) {
    const exp = btn.getAttribute('aria-expanded')
    const st = btn.getAttribute('data-state')
    const hdrState = btn.closest('div[class*="group/reasoning"], [data-native-chat-turn-activity="true"]')?.getAttribute('data-state')
    if (exp === 'false' || st === 'closed' || hdrState === 'closed') return true
    if (exp === 'true' || st === 'open' || hdrState === 'open') return false
    const sib = findReasoningContent(btn)
    if (sib) return sib.getBoundingClientRect().height < 5
    return true
  }

  function syntheticToggleBtn(btn) {
    activeSyntheticClickBtn = btn
    try { btn.click() } finally { activeSyntheticClickBtn = null }
  }

  function applyConfigLocal(nextCfg) {
    if (!nextCfg || typeof nextCfg !== 'object') return
    config = { ...config, ...nextCfg }
    globalThis.__orcaPtReasoningTranslate?.syncConfig?.(config); syncRootAppearanceAttrs(); scheduleScan()
  }
  const domCtx = {
    makeEl, makeSvg, copyPair: MORPH_PAIRS.copyCheck, pinPair: MORPH_PAIRS.pin, createLocalMorphController, scheduleOwnedTimeout,
    ensureShadow, clampCoords, closePopover, callHost, getConfig: () => config, applyConfigLocal,
    getTelemetry: () => telemetry, setCurrentCard: (el) => { currentCard = el },
    isPinnedCard: () => pinnedCard, setPinnedCard: (v) => { pinnedCard = v }, isDisposed: () => disposed
  }
  const wsCtx = { ensureShadow, callHost, closePopover, getConfig: () => config, isDisposed: () => disposed, applyConfigLocal }

  function clearTurnFoldMarkers() {
    let clearedWindow = false
    document.querySelectorAll('[data-native-chat-window], [data-native-chat-row-key]').forEach((el) => {
      for (const attr of Array.from(el.attributes)) {
        if (!attr.name.startsWith('data-orca-pt-')) continue
        if (el.hasAttribute('data-native-chat-window')) clearedWindow = true
        el.removeAttribute(attr.name)
      }
    })
    document.querySelectorAll('.orca-pt-turn-meta[data-orca-pt-owned="1"], .orca-pt-step-fold[data-orca-pt-owned="1"]').forEach((el) => el.remove())
    if (clearedWindow) try { window.dispatchEvent(new Event('resize')) } catch {}
  }

  function scheduleFollowUpScan(ms) {
    if (followUpTimer || disposed) return
    followUpTimer = window.setTimeout(() => { followUpTimer = 0; if (!disposed) scanTurnsLifecycle() }, ms)
  }

  const isFocusedWindow = () => typeof document.hasFocus !== 'function' || document.hasFocus()
  function syncActiveChatTabSession() {
    const tabId = document.querySelector('[data-testid="sortable-tab"][data-active="true"]')?.getAttribute('data-tab-id') || ''
    const m = tabId.match(/^structured-agent-session-(.+)$/)
    const sid = m ? m[1].trim() : ''
    if (sid !== lastReportedSessionId) {
      const keepBootContext = lastReportedSessionId === null && telemetry?.activeContext?.sessionId === sid
      lastReportedSessionId = sid; lastSnapWorkspaceKey = ''; resyncedWorkspaceKey = ''
      if (telemetry?.activeContext && !keepBootContext) {
        telemetry = { ...telemetry, activeContext: undefined }
        globalThis.__orcaPtDom?.updateComposerAndStatusBar(telemetry, config, domCtx)
      }
    }
    if (isFocusedWindow() && sid !== syncedToHostSessionId) {
      syncedToHostSessionId = sid
      void callHost('activeSession', { sessionId: sid })
    }
  }

  function sanitizeTelemetryForActiveSession(tel) {
    if (!tel?.activeContext) return tel
    if (lastReportedSessionId === '' || (lastReportedSessionId && tel.activeContext.sessionId && tel.activeContext.sessionId !== lastReportedSessionId)) {
      return { ...tel, activeContext: undefined }
    }
    return tel
  }

  function canAutoOpenBtn(btn) {
    const key = getStableBtnKey(btn)
    return !((key && (userCollapsedKeys.has(key) || autoExpandedKeys.has(key))) || userCollapsedWeak.has(btn) || autoExpandedWeak.has(btn))
  }

  function autoOpenBtn(btn) {
    const key = getStableBtnKey(btn)
    syntheticToggleBtn(btn)
    if (key) rememberKey(autoExpandedKeys, key)
    else autoExpandedWeak.add(btn)
  }

  function cleanupScrollListeners(activeSet) {
    for (const [sc, fn] of Array.from(scrollListeners.entries())) {
      if (activeSet && activeSet.has(sc) && sc.isConnected) continue
      try { sc.removeEventListener('scroll', fn) } catch {}
      delete sc.dataset.orcaPtBound
      delete sc.dataset.orcaPtFollow
      scrollListeners.delete(sc)
    }
  }

  function bindFollowScroll(sc) {
    if (scrollListeners.has(sc)) return
    sc.dataset.orcaPtBound = '1'; sc.dataset.orcaPtFollow = '1'
    const onScroll = () => { sc.dataset.orcaPtFollow = sc.scrollHeight - sc.scrollTop - sc.clientHeight < 75 ? '1' : '0' }
    scrollListeners.set(sc, onScroll)
    sc.addEventListener('scroll', onScroll, { passive: true })
  }

  // 先统一读（折叠态、滚动尺寸），再统一写（展开、贴底），流式期间每次扫描只触发一次布局计算。
  function scanTurnsLifecycle() {
    if (disposed) return
    if (config.enabled === false || !config.autoExpandReasoning) {
      cleanupScrollListeners(null)
      return
    }
    const toOpen = [], follow = [], activeScrollers = new Set()
    for (const rb of document.querySelectorAll(STEP_BTN_SEL)) {
      if (!(rb instanceof HTMLElement)) continue
      const row = rb.closest('[data-native-chat-row-key]')
      if (row?.hasAttribute('data-row-offscreen')) continue
      if (isButtonCollapsed(rb)) { if (canAutoOpenBtn(rb)) toOpen.push(rb); continue }
      const isLive = Boolean(rb.closest('[data-native-chat-turn-activity="true"]') || row?.querySelector('[data-native-chat-turn-status="active"], [data-native-chat-tool-run-state="live"]'))
      if (!isLive) continue
      const scope = findReasoningContent(rb) || rb.parentElement
      const scrollers = scope ? Array.from(scope.matches?.('.scrollbar-sleek') ? [scope] : scope.querySelectorAll('.scrollbar-sleek')) : []
      for (const sc of scrollers) {
        if (sc.hasAttribute('data-native-chat-window')) continue
        if (globalThis.__orcaPtScrollGuard?.isLocked?.(sc)) continue
        activeScrollers.add(sc)
        bindFollowScroll(sc)
        if (sc.dataset.orcaPtFollow === '0') continue
        const height = sc.scrollHeight, client = sc.clientHeight
        if (height > client + 4 && height - sc.scrollTop - client > 1) follow.push([sc, height])
      }
    }
    for (const [sc, height] of follow) sc.scrollTop = height
    for (const rb of toOpen) autoOpenBtn(rb)
    cleanupScrollListeners(activeScrollers)
    if (toOpen.length) scheduleFollowUpScan(95)
  }

  function scheduleScan() {
    if (scanTimer || disposed) return
    scanTimer = window.setTimeout(() => {
      scanTimer = 0
      if (disposed) return
      ensureStylesInjected()
      syncActiveChatTabSession()
      globalThis.__orcaPtWorkspace?.onHostScan?.()
      scanTurnsLifecycle()
      globalThis.__orcaPtScrollGuard?.sync?.(config)
      globalThis.__orcaPtSidebar?.scan?.(latestFullSnap, config, wsCtx)
      globalThis.__orcaPtModelPicker?.scan?.(config, domCtx)
      globalThis.__orcaPtReasoningTranslate?.scanReasoningBlocks?.(config, domCtx)
      globalThis.__orcaPtDom?.updateComposerAndStatusBar(telemetry, config, domCtx)
      globalThis.__orcaPtWorkspace?.syncNavEntries(config, telemetry, wsCtx)
    }, 165)
  }

  const openTranslationCard = (sourceText, rect) => globalThis.__orcaPtTranslationCard?.open(sourceText, rect, domCtx)

  function isEditableTarget(node) {
    const el = node instanceof Element ? node : node?.parentElement
    return Boolean(el && el.closest('input, textarea, [contenteditable="true"], .xterm, .monaco-editor'))
  }

  function handleSelectionChange() {
    if (selectionTimer) clearTimeout(selectionTimer)
    selectionTimer = window.setTimeout(() => {
      selectionTimer = 0
      if (disposed || config.enabled === false || !config.selectionTranslateFab) { clearSelectionFab(); return }
      const sel = document.getSelection()
      if (!sel || sel.isCollapsed || isEditableTarget(sel.anchorNode)) { clearSelectionFab(); return }
      const text = sel.toString().trim()
      if (text.length < 4 || text.length > 4000 || sel.rangeCount === 0) { clearSelectionFab(); return }
      const rect = sel.getRangeAt(0).getBoundingClientRect()
      if (rect.width === 0 && rect.height === 0) return
      const rootShadow = ensureShadow()
      if (!rootShadow) return
      clearSelectionFab()
      const fab = makeEl('button', 'pt-fab')
      const pos = clampCoords(rect.right + 7, rect.top - 5, 81, 29)
      fab.style.left = `${pos.left}px`; fab.style.top = `${pos.top}px`
      fab.append(makeSvg('M 5 7 L 13 7 M 9 5 L 9 7 M 6 11 L 12 17 M 12 11 L 6 17').svg, document.createTextNode('翻译'))
      fab.addEventListener('click', (ev) => { ev.stopPropagation(); clearSelectionFab(); openTranslationCard(text, rect) })
      rootShadow.appendChild(fab); activeSelectionFab = fab
    }, 111)
  }

  function handleGlobalClick(ev) {
    const evPath = typeof ev.composedPath === 'function' ? ev.composedPath() : []
    if (hostEl && evPath.includes(hostEl)) return
    const target = ev.target
    if (target instanceof Element) {
      const btn = target.closest(STEP_BTN_SEL)
      if (btn instanceof HTMLElement && ev.isTrusted && btn !== activeSyntheticClickBtn) {
        const key = getStableBtnKey(btn)
        scheduleOwnedTimeout(() => {
          const collapsed = isButtonCollapsed(btn)
          if (key) { if (collapsed) rememberKey(userCollapsedKeys, key); else userCollapsedKeys.delete(key) }
          else { if (collapsed) userCollapsedWeak.add(btn); else userCollapsedWeak.delete(btn) }
        }, 35)
        return
      }
      if (!btn && !target.closest('.orca-pt-instruments, .orca-pt-sb-item')) closePopover(false)
    }
  }

  function handleKeydown(ev) {
    if (ev.key !== 'Escape' || ev.isComposing || ev.keyCode === 229) return
    if (globalThis.__orcaPtModelPicker?.isOpen?.()) { ev.preventDefault?.(); globalThis.__orcaPtModelPicker.closePicker({ restoreFocus: true }); return }
    pinnedCard = false; clearSelectionFab(); closePopover(true)
  }
  function handleBlur() { clearSelectionFab(); closePopover(false) }
  function handleFocus() { if (!disposed) { syncedToHostSessionId = null; resyncedWorkspaceKey = ''; syncActiveChatTabSession() } }

  function mountUiNow() {
    if (disposed || !document.body || !isLocationPermitted()) return
    clearTurnFoldMarkers()
    ensureShadow()
    observer?.disconnect(); themeObserver?.disconnect()
    observer = new MutationObserver((mutations) => {
      if (disposed) return
      let relevant = false
      for (const mut of mutations) {
        const rawT = mut.target
        const t = rawT instanceof Element ? rawT : rawT?.parentElement
        if (!(t instanceof Element)) { relevant = true; break }
        if (t.closest('[data-orca-pt-owned="1"], [data-panel-id], [data-testid*="plugin"], webview')) continue
        if (t.closest('.bg-worktree-sidebar') && !t.closest('div[data-contextual-tour-target="sidebar-navigation"]') && document.querySelector('.orca-pt-sidebar-top-btn[data-orca-pt-owned="1"]')) continue
        relevant = true
        break
      }
      if (relevant) { syncActiveChatTabSession(); scheduleScan() }
    })
    observer.observe(document.getElementById('root') || document.body, {
      childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['aria-expanded', 'data-state', 'data-active', 'data-tab-id']
    })
    themeObserver = new MutationObserver(() => syncThemeFromOrcaRoot())
    themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'style'] })
    const stopDocTip = globalThis.__orcaPtTooltip?.install?.(document, () => shadow, () => disposed)
    if (stopDocTip) tooltipDisposers.push(stopDocTip)
    document.addEventListener('click', handleGlobalClick, true)
    document.addEventListener('selectionchange', handleSelectionChange, true)
    document.addEventListener('keydown', handleKeydown, true)
    window.addEventListener('blur', handleBlur); window.addEventListener('focus', handleFocus)
    syncActiveChatTabSession()
    void callHost('mounted', { url: location.href })
    scheduleScan()
  }

  globalThis.__orcaPowertoolsOpenPage = (tab, options) => { if (disposed || !document.body) return false; void globalThis.__orcaPtWorkspace?.openPage(tab || 'overview', wsCtx, options || {}); return true }
  globalThis.__orcaPowertoolsUpdateSnapshot = (nextSnap) => {
    if (!nextSnap || typeof nextSnap !== 'object') return
    if (typeof nextSnap.seq === 'number') {
      if (nextSnap.seq < lastSnapshotSeq) return
      lastSnapshotSeq = nextSnap.seq
    }
    latestFullSnap = nextSnap
    globalThis.__orcaPtSidebar?.scan?.(latestFullSnap, config, wsCtx)
    const snapSid = String(nextSnap.activeSession?.sessionId || '').trim()
    const rawWsId = String(nextSnap.workspace?.workspaceId || '').trim()
    const rawWsPath = String(nextSnap.workspace?.path || '').trim()
    const wsKey = rawWsId || rawWsPath ? `${rawWsId}::${rawWsPath}` : ''
    const canResync = Boolean(lastReportedSessionId && wsKey && snapSid !== lastReportedSessionId && isFocusedWindow())
    if (lastReportedSessionId && snapSid && snapSid !== lastReportedSessionId) {
      if (canResync && resyncedWorkspaceKey !== wsKey) {
        lastSnapWorkspaceKey = wsKey; resyncedWorkspaceKey = wsKey; syncedToHostSessionId = lastReportedSessionId
        void callHost('activeSession', { sessionId: lastReportedSessionId })
      }
      return
    }
    if (wsKey) {
      if (wsKey !== lastSnapWorkspaceKey) { lastSnapWorkspaceKey = wsKey; resyncedWorkspaceKey = '' }
      if (canResync && resyncedWorkspaceKey !== wsKey) { resyncedWorkspaceKey = wsKey; syncedToHostSessionId = lastReportedSessionId; void callHost('activeSession', { sessionId: lastReportedSessionId }) }
      else if (snapSid === lastReportedSessionId) resyncedWorkspaceKey = ''
    }
    if (nextSnap.telemetry) { telemetry = sanitizeTelemetryForActiveSession(nextSnap.telemetry); nextSnap = { ...nextSnap, telemetry } }
    globalThis.__orcaPtWorkspace?.updateSnapshot(nextSnap); scheduleScan()
  }
  globalThis.__orcaPowertoolsUpdateConfig = applyConfigLocal
  globalThis.__orcaPowertoolsUpdateTelemetry = (nextTel) => {
    if (!nextTel || typeof nextTel !== 'object') return
    telemetry = sanitizeTelemetryForActiveSession(nextTel)
    globalThis.__orcaPtDom?.updateComposerAndStatusBar(telemetry, config, domCtx)
    globalThis.__orcaPtWorkspace?.syncNavEntries(config, telemetry, wsCtx)
  }
  globalThis.__orcaPowertoolsTranslateSelection = () => {
    if (typeof document.hasFocus === 'function' && !document.hasFocus()) return false
    const sel = document.getSelection()
    if (sel && !sel.isCollapsed && sel.rangeCount > 0 && !isEditableTarget(sel.anchorNode)) {
      const txt = sel.toString().trim()
      if (txt) { openTranslationCard(txt, sel.getRangeAt(0).getBoundingClientRect()); return true }
    }
    return Boolean(globalThis.__orcaPtReasoningTranslate?.translateOpenReasoningNow?.(config, domCtx))
  }
  globalThis.__orcaPowertoolsBoot = (initialCfg, initialTelemetry) => {
    disposed = false; lastSnapshotSeq = 0; lastSnapWorkspaceKey = ''; resyncedWorkspaceKey = ''; syncedToHostSessionId = null; lastReportedSessionId = null
    if (initialCfg && typeof initialCfg === 'object') { config = { ...config, ...initialCfg }; globalThis.__orcaPtReasoningTranslate?.syncConfig?.(config) }
    if (initialTelemetry && typeof initialTelemetry === 'object') telemetry = initialTelemetry
    if (!isLocationPermitted()) return
    if (document.body) mountUiNow()
    else if (!domReadyHandler) { domReadyHandler = () => { domReadyHandler = null; mountUiNow() }; document.addEventListener('DOMContentLoaded', domReadyHandler, { once: true }) }
  }
  globalThis.__orcaPowertoolsDispose = () => {
    disposed = true; lastSnapshotSeq = 0; lastSnapWorkspaceKey = ''; resyncedWorkspaceKey = ''; syncedToHostSessionId = null
    if (domReadyHandler) document.removeEventListener('DOMContentLoaded', domReadyHandler); domReadyHandler = null
    if (scanTimer) clearOwnedTimer(scanTimer); if (followUpTimer) clearOwnedTimer(followUpTimer); if (selectionTimer) clearOwnedTimer(selectionTimer); scanTimer = 0; followUpTimer = 0; selectionTimer = 0; lastReportedSessionId = null
    for (const tid of activeTimers) clearOwnedTimer(tid); activeTimers.clear()
    for (const stopAnim of morphAnimators) try { stopAnim() } catch {}; morphAnimators.clear()
    cleanupScrollListeners(null); while (tooltipDisposers.length > 0) try { tooltipDisposers.pop()?.() } catch {}
    globalThis.__orcaPtRheostat?.dispose?.(); globalThis.__orcaPtWorkspace?.dispose?.(); globalThis.__orcaPtModelPicker?.dispose?.(); globalThis.__orcaPtScrollGuard?.dispose?.(); globalThis.__orcaPtSidebar?.dispose?.(); globalThis.__orcaPtDom?.disposeDomEnhancements?.(); globalThis.__orcaPtReasoningTranslate?.dispose?.()
    latestFullSnap = null
    observer?.disconnect(); themeObserver?.disconnect(); observer = null; themeObserver = null
    document.removeEventListener('click', handleGlobalClick, true)
    document.removeEventListener('selectionchange', handleSelectionChange, true); document.removeEventListener('keydown', handleKeydown, true)
    window.removeEventListener('blur', handleBlur); window.removeEventListener('focus', handleFocus)
    for (const entry of pendingCalls.values()) { clearOwnedTimer(entry.timer); try { entry.resolve({ ok: false, error: '增强组件已卸载' }) } catch {} }
    pendingCalls.clear()
    document.querySelectorAll('[data-orca-pt-owned="1"], style[data-orca-pt-page-style="1"]').forEach((el) => el.remove())
    for (const attr of ['data-orca-pt-sleek-scroll', 'data-orca-pt-claude-picker']) document.documentElement.removeAttribute(attr)
    clearTurnFoldMarkers()
    for (const attr of ['data-orca-pt-hidden-native', 'data-orca-pt-native-model-hidden', 'data-orca-pt-native-context-hidden']) document.querySelectorAll(`[${attr}]`).forEach((el) => el.removeAttribute(attr))
    clearSelectionFab(); closePopover(true); hostEl?.remove(); hostEl = null; shadow = null
    for (const k of ['__orcaPowertoolsReceive', '__orcaPowertoolsUpdateConfig', '__orcaPowertoolsUpdateTelemetry', '__orcaPowertoolsUpdateSnapshot', '__orcaPowertoolsOpenPage', '__orcaPowertoolsTranslateSelection', '__orcaPowertoolsBoot', '__orcaPowertoolsDispose']) delete globalThis[k]
  }
})()
