;(function initWorkspacePage() {
  const TABS = [
    ['overview', '概览', '__orcaPtWsOverview', 'renderOverviewTab'],
    ['quotas', '额度', '__orcaPtWsQuotas', 'renderQuotasTab'],
    ['collab', '协作与审查', '__orcaPtWsCollab', 'renderCollabTab'],
    ['providers', '供应商', '__orcaPtWsProviders', 'renderProvidersTab'],
    ['settings', '设置', '__orcaPtWsSettings', 'renderSettingsTab']
  ]
  const ICONS = {
    bolt: 'M13 2 3 14h9l-1 8 10-12h-9l1-8z',
    refresh: 'M20 7v5h-5M4 17v-5h5m-4 0a7 7 0 0 1 12-5l3 5M4 12l3 5a7 7 0 0 0 12-5',
    close: 'M6 6l12 12M18 6 6 18',
    search: 'M16 16l5 5M18 11a7 7 0 1 1-14 0 7 7 0 0 1 14 0Z',
    arrow: 'm9 6 6 6-6 6',
    back: 'm15 6-6 6 6 6',
    chevron: 'm6 9 6 6 6-6',
    check: 'm5 12 5 5L20 7',
    requests: 'M8 6h12M8 12h12M8 18h12M4 6h.01M4 12h.01M4 18h.01',
    tokens: 'm12 3 9 5-9 5-9-5 9-5Zm-9 9 9 5 9-5M3 16l9 5 9-5',
    speed: 'M4 18a9 9 0 1 1 16 0M12 14l4-5',
    plus: 'M12 5v14M5 12h14',
    copy: 'M9 9h10v10H9zM5 15V5h10',
    grip: 'M9 6h.01M15 6h.01M9 12h.01M15 12h.01M9 18h.01M15 18h.01',
    plug: 'M9 3v5M15 3v5M7 8h10v3a5 5 0 0 1-10 0V8Zm5 8v5',
    eye: 'M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12Zm10 3a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z',
    eyeOff: 'M3 3l18 18M10.6 5.1A10 10 0 0 1 12 5c6 0 10 7 10 7a17 17 0 0 1-3.2 3.9M6.6 6.6C3.9 8.3 2 12 2 12s4 7 10 7a9.7 9.7 0 0 0 4.4-1M9.9 9.9a3 3 0 0 0 4.2 4.2'
  }
  const providerDraft = {}
  const pendingSettings = new Map()
  let page, scroll, head, body, shadow, master, badge, tabs, observer, returnFocus
  let host, snap, lastConfirmedSettings, openedTabId, observedSide, toaster, renderDeferred = false
  let activeTab = 'overview', settingsCat = 'appearance', collabSection = '', openGen = 0, settingsRev = 0
  let lastConfirmedRev = 0, lastConfirmedSeq = -1, inFlightSettingsOps = 0, lifetime = 0, lastVis = null

  function el(tag, cls, content) {
    const node = document.createElement(tag)
    if (tag === 'button') node.type = 'button'
    if (cls) node.className = cls
    if (content !== undefined) node.textContent = content
    return node
  }

  function svg(tag, attrs = {}) {
    const node = document.createElementNS('http://www.w3.org/2000/svg', tag)
    for (const [key, val] of Object.entries(attrs)) node.setAttribute(key, String(val))
    return node
  }

  function icon(name, size = 15) {
    const node = svg('svg', { viewBox: '0 0 24 24', width: size, height: size, fill: 'none',
      stroke: 'currentColor', 'stroke-width': 1.65, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': true })
    node.append(svg('path', { d: ICONS[name] }))
    return node
  }

  function tip(node, label) {
    node.setAttribute('data-pt-tip', label)
    node.setAttribute('aria-label', label)
    return node
  }

  function button(label, action, { primary, glyph, ghost } = {}) {
    const node = el('button', glyph ? 'pt-btn pt-ws-icon-btn' : primary ? 'pt-btn pt-btn-primary' : ghost ? 'pt-btn pt-btn-ghost' : 'pt-btn',
      glyph ? undefined : label)
    if (glyph) tip(node, label).append(icon(glyph))
    node.addEventListener('click', action)
    return node
  }

  function field(tag, label, value = '') {
    const node = el(tag, tag === 'textarea' ? 'pt-ws-textarea' : 'pt-ws-input')
    node.setAttribute('aria-label', label)
    if (tag !== 'select') node.value = value
    return node
  }

  function select(...args) {
    return globalThis.__orcaPtWsSelect.customSelect(ui, () => shadow || document, ...args)
  }

  function segmented(label, options, current, onChange) {
    const group = el('div', 'pt-ws-seg')
    group.setAttribute('role', 'group')
    group.setAttribute('aria-label', label)
    for (const [key, text] of options) {
      const item = el('button', 'pt-ws-seg-btn', text)
      item.setAttribute('aria-pressed', String(current === key))
      item.addEventListener('click', () => {
        for (const other of group.children) other.setAttribute('aria-pressed', String(other === item))
        onChange(key)
      })
      group.append(item)
    }
    return group
  }

  function slidingTabs(label, options, onChange) {
    const list = el('div', 'pt-ws-tabs')
    const indicator = el('span', 'pt-ws-tab-track')
    const items = new Map()
    let frame, selected
    list.setAttribute('role', 'tablist')
    list.setAttribute('aria-label', label)
    list.append(indicator)
    function measure() {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => {
        if (!selected?.isConnected) return
        const { offsetLeft, offsetWidth, offsetTop, offsetHeight } = selected
        for (const [name, value] of [['x', offsetLeft], ['w', offsetWidth], ['y', offsetTop], ['h', offsetHeight]]) {
          list.style.setProperty('--pt-tab-' + name, value + 'px')
        }
        list.setAttribute('data-measured', '1')
      })
    }
    function update(key) {
      selected = items.get(key)
      for (const node of items.values()) {
        node.setAttribute('aria-selected', String(node === selected))
        node.tabIndex = node === selected ? 0 : -1
      }
      measure()
    }
    for (const [key, caption] of options) {
      const item = el('button', 'pt-ws-tab', caption)
      item.setAttribute('role', 'tab')
      item.addEventListener('click', () => onChange(key))
      items.set(key, item)
      list.append(item)
    }
    list.addEventListener('keydown', (event) => {
      const keys = [...items.keys()]
      const index = [...items.values()].indexOf(event.target)
      const next = { ArrowRight: (index + 1) % keys.length, ArrowLeft: (index + keys.length - 1) % keys.length,
        Home: 0, End: keys.length - 1 }[event.key]
      if (next === undefined) return
      event.preventDefault()
      onChange(keys[next])
      items.get(keys[next]).focus()
    })
    list.addEventListener('pt-measure', measure)
    return { list, update }
  }

  function switchControl(label, on, action, visualOnly = false) {
    const node = el('button', 'pt-ws-toggle')
    const track = el('span', 'pt-ws-switch')
    node.setAttribute('role', 'switch')
    node.setAttribute('aria-checked', String(on))
    if (visualOnly) tip(node, label)
    else node.append(el('span', 'pt-ws-label', label))
    node.append(track)
    node.addEventListener('click', () => action(node.getAttribute('aria-checked') !== 'true'))
    return node
  }

  const kit = globalThis.__orcaPtWsKit
  const ui = { el, svg, icon, tip, button, field, select, segmented, slidingTabs, switchControl,
    modelPicker: (...args) => globalThis.__orcaPtWsSelect.modelPicker(ui, ...args),
    runBusy: kit.runBusy, copy: kit.copy,
    confirmButton: (...args) => kit.confirmButton(ui, ...args),
    emptyState: (opts) => kit.emptyState(ui, opts),
    fieldError: (control, message) => kit.fieldError(ui, control, message) }
  function optimisticPatch() { return Object.assign({}, ...pendingSettings.values()) }
  function config() { return { ...host?.getConfig?.(), ...optimisticPatch() } }

  function resetDraft() {
    Object.assign(providerDraft, { open: false, step: 'preset', id: '', name: '', protocol: 'openai', protocolSource: 'auto', baseUrl: '', apiKey: '',
      models: [], discoveredModels: [], billingEndpoint: '', presetQuery: '', catalogQuery: '', advancedOpen: false, pickerOpen: false, errors: {}, testResult: null,
      clientRequestId: '', manualModelInput: '', inputRev: 0, editRev: (providerDraft.editRev || 0) + 1 })
  }
  // 无参数：新增（先选预设）；带 id：编辑已有；不带 id 的条目：按副本进入表单。新增草稿带固定提交标识，超时重试不会建出重复供应商。
  function editProvider(item) {
    resetDraft()
    const requestId = globalThis.crypto?.randomUUID?.() || Date.now().toString(36) + Math.random().toString(36).slice(2)
    Object.assign(providerDraft, { open: true, clientRequestId: item?.id ? '' : requestId })
    if (!item) return
    Object.assign(providerDraft, { step: 'form', id: item.id || '', name: item.name || '', protocol: item.protocol || 'openai', protocolSource: 'user',
      baseUrl: item.baseUrl || '', models: [...(item.models || [])], discoveredModels: [...(item.discoveredModels || [])],
      billingEndpoint: item.billingEndpoint || '', advancedOpen: Boolean(item.billingEndpoint) })
  }

  // 反馈统一走浮动提示：成功自动消失，错误常驻可关闭；工作台未打开时静默丢弃。
  function notify(message, tone = 'ok') { toaster?.show(message, tone) }

  function acceptSnapshot(next, requestRev = settingsRev) {
    if (!next || typeof next !== 'object' || !next.workspace || typeof next.workspace !== 'object' || !next.cdp || typeof next.cdp !== 'object') return false
    if (!next.settings || typeof next.settings !== 'object' || Array.isArray(next.settings) || ('updatedAt' in next && !Number.isFinite(next.updatedAt))) return false
    if (next.telemetry !== undefined && next.telemetry !== null && (typeof next.telemetry !== 'object' || Array.isArray(next.telemetry) || ('updatedAt' in next.telemetry && !Number.isFinite(next.telemetry.updatedAt)) || ('latestTps' in next.telemetry && next.telemetry.latestTps !== undefined && !Number.isFinite(next.telemetry.latestTps)))) return false
    const seq = Number.isFinite(next.seq) ? next.seq : lastConfirmedSeq
    if (seq < lastConfirmedSeq) return false
    lastConfirmedSeq = seq
    if (requestRev === settingsRev && !inFlightSettingsOps) {
      lastConfirmedSettings = { ...next.settings }
      host?.applyConfigLocal?.(lastConfirmedSettings)
    }
    snap = { ...next, settings: lastConfirmedSettings || next.settings }
    return true
  }

  async function request(op, input) {
    try {
      const clean = input && typeof input === 'object' ? JSON.parse(JSON.stringify(input)) : {}
      return await host.callHost(op, clean)
    } catch (error) { return { ok: false, error: error instanceof Error ? error.message : String(error) } }
  }

  async function save(op, input, inPlace, successMessage) {
    const rev = ++settingsRev
    const owner = lifetime
    lastConfirmedSettings ??= { ...config() }
    const patch = op === 'updateSettings' ? { ...input } : {}
    // Proxy credentials are only sent to the worker. Its response carries the redacted endpoint.
    delete patch.customProxyUrl
    delete patch.clearProxyAuth
    pendingSettings.set(rev, patch)
    inFlightSettingsOps += 1
    notify('')
    host.applyConfigLocal?.(patch)
    syncControls()
    if (!inPlace) renderBody()
    const result = await request(op, input)
    if (owner !== lifetime) return result
    inFlightSettingsOps -= 1
    pendingSettings.delete(rev)
    const ok = result?.ok !== false && Boolean(result?.settings || op === 'settings.import' && result?.ok === true)
    if (result?.settings && ok && rev >= lastConfirmedRev) {
      lastConfirmedRev = rev
      lastConfirmedSettings = { ...result.settings }
      for (const seq of pendingSettings.keys()) if (seq < rev) pendingSettings.delete(seq)
      if (snap) snap = { ...snap, settings: lastConfirmedSettings }
    }
    host?.applyConfigLocal?.({ ...lastConfirmedSettings, ...optimisticPatch() })
    if (ok && op !== 'updateSettings') {
      const next = await request('getFullState', {})
      if (owner !== lifetime) return result
      acceptSnapshot(next, rev)
    }
    if (rev === settingsRev) {
      if (!ok) notify(result?.error || '设置保存失败，已恢复上次确认状态', 'danger')
      else {
        const okText = typeof successMessage === 'function' ? successMessage(result) : (typeof successMessage === 'string' ? successMessage : '')
        if (typeof result.warning === 'string' && result.warning) notify(okText ? `${okText}；${result.warning}` : result.warning, 'warn')
        else if (okText) notify(okText, 'ok')
      }
    }
    syncControls()
    if (!inPlace || !ok) renderBody()
    return ok ? result : { ...result, ok: false }
  }

  async function callRpc(op, input = {}, options = {}) {
    if (!host?.callHost) return { ok: false, error: '主机通道尚未就绪' }
    if (op === 'updateSettings' || op === 'settings.import' || op === 'settings.reset') return save(op, input, options.inPlace, options.successMessage)
    const gen = openGen, tab = activeTab, rev = settingsRev, owner = lifetime
    const result = await request(op, input)
    if (options.local) return result
    if (!result || result.ok === false) {
      notify(result?.error || '操作失败', 'danger')
      return result
    }
    if (gen !== openGen || tab !== activeTab) return result
    if (op === 'models.catalog' && Array.isArray(result.models) && snap) snap = { ...snap, modelCatalog: result }
    else if (!acceptSnapshot(result, rev)) {
      const next = await request('getFullState', {})
      if (owner !== lifetime) return result
      acceptSnapshot(next, rev)
    }
    if (result.run?.id && snap && ['review.start', 'review.rereview'].includes(op)) {
      const latest = snap.reviews?.find((run) => run.id === result.run.id)
      if (!latest || latest.updatedAt < result.run.updatedAt) {
        snap = { ...snap, reviews: [result.run, ...(snap.reviews || []).filter((run) => run.id !== result.run.id)] }
      }
    }
    if (gen === openGen && tab === activeTab) renderBody()
    return result
  }

  function setSettingsCat(value) { settingsCat = value }

  function syncVis() {
    const v = Boolean(page?.isConnected && activeTab === 'overview' && !document.hidden)
    if (v !== lastVis) { lastVis = v; if (host?.callHost) void request('overview.visibility', { source: 'workspace', visible: v }) }
  }

  function bindPageEvents(on) {
    const m = on ? 'addEventListener' : 'removeEventListener'
    window[m]('keydown', escape); window[m]('blur', blur)
    window[m]('resize', positionPageBounds, on ? { passive: true } : undefined)
    document[m]('pointerdown', outside, true); document[m]('visibilitychange', syncVis)
  }

  function openTab(id) {
    if (!TABS.some(([name]) => id === name)) return
    if (activeTab === 'overview' && id !== 'overview') globalThis.__orcaPtWsOverview?.onClose?.()
    if (id !== 'collab') collabSection = ''
    activeTab = id
    syncVis()
    if (!scroll) return
    scroll.scrollTop = 0
    syncControls()
    renderBody()
  }

  function buildTabCtx() {
    return { ui, cfg: config(), snap, settingsCat, setSettingsCat, collabSection, clearCollabSection: () => { collabSection = '' },
      openTab, providerDraft, editProvider, resetDraft, getConfig: config, getOpenGen: () => openGen, callRpc, notify, rerender: renderBody }
  }

  function syncControls() {
    if (!page) return
    const cfg = config(), enabled = cfg.enabled !== false
    master.setAttribute('aria-checked', String(enabled))
    badge.textContent = enabled ? '增强就绪' : '已暂停'
    badge.setAttribute('data-tone', enabled ? 'ok' : 'muted')
    tabs.update(activeTab)
    for (const toggle of body.querySelectorAll('[data-setting-key]')) {
      toggle.setAttribute('aria-checked', String(Boolean(cfg[toggle.getAttribute('data-setting-key')])))
    }
  }

  function renderBody() {
    if (!page?.isConnected) return
    const prevTop = scroll.scrollTop
    const [, label, api, render] = TABS.find(([id]) => id === activeTab)
    const panel = el('div', 'pt-ws-panel')
    panel.setAttribute('role', 'tabpanel')
    panel.setAttribute('aria-label', label)
    renderDeferred = false
    body.replaceChildren(panel)
    globalThis[api]?.[render]?.(panel, buildTabCtx())
    scroll.scrollTop = prevTop
    syncScroll()
  }

  function syncScroll() { head?.setAttribute('data-scrolled', scroll.scrollTop > 3 ? '1' : '0') }

  function positionPageBounds() {
    if (!page?.isConnected) return
    const sidebar = document.querySelector('.bg-worktree-sidebar')?.getBoundingClientRect()
    let dock = window.innerWidth
    for (const element of document.querySelectorAll('webview, [data-panel-id]')) {
      const rect = element.getBoundingClientRect()
      if (rect.width >= 180 && rect.height >= 200 && rect.right >= window.innerWidth - 7 && rect.left >= window.innerWidth * .45) dock = Math.min(dock, rect.left)
    }
    page.style.left = (sidebar?.width >= 45 ? Math.max(0, Math.round(sidebar.right + 9)) : 0) + 'px'
    page.style.right = Math.max(0, Math.round(window.innerWidth - dock)) + 'px'
    for (const list of page.querySelectorAll('.pt-ws-tabs')) list.dispatchEvent(new Event('pt-measure'))
  }

  function hostTabId() { return document.querySelector('[data-testid="sortable-tab"][data-active="true"]')?.getAttribute('data-tab-id') || '' }
  function onHostScan() {
    if (!page?.isConnected) return
    const sideEl = document.querySelector('.bg-worktree-sidebar')
    if (observer && sideEl && sideEl !== observedSide) { observedSide = sideEl; observer.observe(sideEl) }
    const current = hostTabId()
    if (openedTabId && current && current !== openedTabId) closePage()
    else positionPageBounds()
  }
  function outside(event) {
    if (event.button !== 0 || event.composedPath().includes(page)) return
    if (!event.target?.closest?.('.orca-pt-sidebar-top-btn, .orca-pt-titlebar-btn')) closePage()
  }
  function escape(event) {
    if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return
    const active = shadow?.activeElement
    // 输入框里按 Esc 只退出输入，不关闭整个工作台，避免丢掉正在填写的内容。
    if (['INPUT', 'TEXTAREA'].includes(active?.tagName)) { active.blur(); return }
    closePage(true)
  }
  function blur() { if (['WEBVIEW', 'IFRAME'].includes(document.activeElement?.tagName)) closePage() }

  function mount() {
    page = el('section', 'pt-ws-page')
    page.setAttribute('role', 'dialog')
    page.setAttribute('aria-label', 'Powertools 工作台')
    head = el('header', 'pt-ws-head')
    const inner = el('div', 'pt-ws-head-inner')
    const brand = el('div', 'pt-ws-title-wrap')
    const mark = el('span', 'pt-ws-brand-icon')
    mark.append(icon('bolt', 19))
    badge = el('span', 'pt-ws-live pt-ws-badge')
    master = switchControl('界面增强', true, (enabled) => void callRpc('updateSettings', { enabled }, { inPlace: true }))
    brand.append(mark, el('h1', 'pt-ws-h1', 'Powertools'), badge, master)
    const tools = el('div', 'pt-ws-head-tools')
    tabs = slidingTabs('Powertools', TABS, openTab)
    const refresh = button('刷新数据', () => void ui.runBusy(refresh, async () => {
      const result = await callRpc('telemetry.refresh')
      if (result && result.ok !== false) notify('已于 ' + new Date().toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' }) + ' 刷新')
    }), { glyph: 'refresh' })
    tools.append(tabs.list, refresh, button('关闭工作台', () => closePage(true), { glyph: 'close' }))
    inner.append(brand, tools)
    head.append(inner)
    scroll = el('div', 'pt-ws-scroll')
    body = el('div', 'pt-ws-body-inner')
    scroll.append(body)
    scroll.addEventListener('scroll', syncScroll, { passive: true })
    page.append(head, scroll)
    page.addEventListener('focusout', flushDeferred)
    page.addEventListener('pointerup', flushDeferred)
    shadow.append(page)
    toaster = kit.createToaster(ui, () => page)
    bindPageEvents(true)
    if (typeof ResizeObserver === 'function') {
      observer = new ResizeObserver(positionPageBounds)
      observedSide = document.querySelector('.bg-worktree-sidebar')
      for (const element of [document.body, observedSide, page]) if (element) observer.observe(element)
    }
    positionPageBounds()
  }

  async function openPage(tab, ctx, { category, action, section } = {}) {
    if (ctx) host = ctx
    host?.closePopover?.()
    shadow = host?.ensureShadow?.()
    if (!shadow) return
    const wasOpen = Boolean(page?.isConnected)
    if (!wasOpen) { returnFocus = document.activeElement; mount() }
    if (!wasOpen) requestAnimationFrame(() => page?.querySelector('.pt-ws-head .pt-ws-tab[aria-selected="true"]')?.focus())
    const gen = ++openGen, rev = settingsRev
    openedTabId = hostTabId()
    if (tab === 'settings' && category) setSettingsCat(category)
    collabSection = tab === 'collab' && typeof section === 'string' ? section : ''
    openTab(TABS.some(([id]) => id === tab) ? tab : activeTab)
    syncNavButtons()
    if (action === 'manualTranslate') page.querySelector('[data-pt-manual-translate]')?.dispatchEvent(new Event('pt-open-manual'))
    if (!host.callHost) return
    const next = await request('getFullState', {})
    if (gen !== openGen || !acceptSnapshot(next, rev)) return
    syncControls()
    if (!editorFocused()) renderBody()
    else renderDeferred = true
  }

  function closePage(restoreFocus = false) {
    // 关闭不清草稿：草稿只在保存成功或显式取消时清空。
    openGen += 1; collabSection = ''; observedSide = null; toaster?.dispose(); toaster = null; renderDeferred = false
    globalThis.__orcaPtWsOverview?.onClose?.(); globalThis.__orcaPtWsSettings?.onClose?.(); globalThis.__orcaPtTooltip?.hideNow?.()
    observer?.disconnect(); bindPageEvents(false); page?.remove()
    page = scroll = head = body = shadow = master = badge = tabs = observer = null
    syncVis(); syncNavButtons()
    if (restoreFocus && returnFocus?.isConnected) returnFocus.focus()
    returnFocus = null
  }

  // 有输入焦点或浮层（自研下拉、模型组合框）打开时，推送暂缓整页重绘，空闲后合并一次。
  function editorFocused() {
    if (['INPUT', 'TEXTAREA', 'SELECT'].includes(shadow?.activeElement?.tagName)) return true
    return Boolean(page?.querySelector('.pt-ws-select[data-open="1"], .pt-ws-model-picker[data-open="1"]'))
  }
  function flushDeferred() {
    if (!renderDeferred) return
    requestAnimationFrame(() => { if (renderDeferred && page?.isConnected && !editorFocused()) renderBody() })
  }
  function updateSnapshot(next) {
    const prevRolesRev = snap?.roles?.revision
    if (!acceptSnapshot(next) || !page?.isConnected) return
    syncControls()
    const rolesChanged = activeTab === 'settings' && next?.roles?.revision !== prevRolesRev
    if (!['overview', 'quotas', 'collab'].includes(activeTab) && !rolesChanged) return
    if (editorFocused()) {
      renderDeferred = true
      if (activeTab === 'collab') body.querySelector('.pt-ws-panel')?.__ptSyncReviewTargets?.(snap)
    } else renderBody()
  }

  const ENTRY_SELECTOR = '.orca-pt-sidebar-top-btn, .orca-pt-titlebar-btn'
  function syncNavButtons() {
    for (const node of document.querySelectorAll(ENTRY_SELECTOR)) node.setAttribute('data-active', page?.isConnected ? '1' : '0')
  }

  function ensureEntrypoints(cfg, telemetry, ctx) {
    if (!document.body || ctx?.isDisposed?.()) return
    if (ctx) host = ctx
    const side = document.querySelector('.bg-worktree-sidebar')
    const nav = document.querySelector('[data-contextual-tour-target="sidebar-navigation"]')
    const sidebarVisible = nav && side?.getBoundingClientRect().width >= 45
    const toggle = document.querySelector('button.sidebar-toggle')
    const cls = sidebarVisible ? 'orca-pt-sidebar-top-btn' : 'orca-pt-titlebar-btn'
    for (const node of document.querySelectorAll(ENTRY_SELECTOR)) if (node.className !== cls) node.remove()
    const parent = sidebarVisible ? nav : toggle?.parentElement
    if (!parent) return
    let entry = parent.querySelector('.' + cls)
    if (!entry) {
      entry = tip(el('button', cls), '打开 Powertools 工作台')
      entry.setAttribute('data-orca-pt-owned', '1')
      entry.setAttribute('data-pt-tip-place', sidebarVisible ? 'right' : 'bottom')
      if (sidebarVisible) {
        const mark = el('span', 'orca-pt-sidebar-left')
        mark.append(icon('bolt'), el('span', '', 'Powertools'))
        entry.append(mark, el('span', 'orca-pt-sidebar-badge'))
      } else entry.append(icon('bolt'))
      entry.addEventListener('click', () => page?.isConnected ? closePage(true) : void openPage(activeTab))
    }
    if (sidebarVisible) {
      if (entry.parentElement !== parent) parent.append(entry)
    } else if (toggle?.nextSibling !== entry) {
      parent.insertBefore(entry, toggle.nextSibling)
    }
    const readout = entry.querySelector('.orca-pt-sidebar-badge')
    if (readout) {
      const next = cfg?.enabled === false ? '已暂停' : Number.isFinite(telemetry?.latestTps) ? telemetry.latestTps.toFixed(1) + ' tok/s' : '就绪'
      if (readout.textContent !== next) readout.textContent = next
    }
    syncNavButtons()
  }

  function dispose() {
    closePage(); resetDraft(); lifetime += 1; lastConfirmedSettings = snap = host = null
    lastConfirmedSeq = -1; inFlightSettingsOps = 0; lastVis = null; pendingSettings.clear()
    for (const node of document.querySelectorAll(ENTRY_SELECTOR)) node.remove()
  }

  resetDraft()
  globalThis.__orcaPtWorkspace = { syncNavEntries: ensureEntrypoints, openPage, closePage, updateSnapshot, onHostScan,
    isOpen: () => Boolean(page?.isConnected), dispose }
})()
