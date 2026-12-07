;(function initOrcaComposerModelPicker() {
  if (typeof globalThis === 'undefined') return
  const H = globalThis.__orcaPtModelHelpers
  const L = globalThis.__orcaPtModelPickerList
  if (!H || !L) return
  const { makeEl, makeSvg, CHECK_PATH } = L

  const CHEV_RIGHT = 'M 9 6 L 15 12 L 9 18'
  const CHEV_LEFT = 'M 15 6 L 9 12 L 15 18'
  const FLYOUT_CLOSE_DELAY_MS = 365
  const MAIN_NAV_SEL = '.pt-model-list .pt-model-row, .pt-model-subtrigger, .pt-model-bool-row'

  const trackedControls = new Map()
  const flyoutMorphDisposers = []
  let popEl = null, rheostatEl = null, rheostatKey = '', paintKey = '', probeError = '', flyoutEl = null, activeWrap = null, activeShadow = null, activeSubmenu = '', searchQuery = '', lastError = ''
  let flyoutPinned = false, imeComposing = false, flyoutSearchIn = null, flyoutGroupBox = null, flyoutNotice = null, flyoutCtx = null, flyoutRenderGroups = null
  let hoverTimer = 0, pickerOpenGen = 0, outsideClickHandler = null, keydownHandler = null, resizeHandler = null, scrollHandler = null, resizeObserver = null
  let openedOnTab = '', closedOutside = { wrap: null, at: 0 }

  const activeRec = () => (activeWrap ? trackedControls.get(activeWrap) || null : null)
  const hostTabChanged = () => Boolean(openedOnTab && activeWrap && H.activeTabId(activeWrap) !== openedOnTab)

  function clearFlyoutMorphs() {
    while (flyoutMorphDisposers.length > 0) try { flyoutMorphDisposers.pop()?.() } catch {}
  }

  function clearHoverTimer() {
    if (hoverTimer) { window.clearTimeout?.(hoverTimer); hoverTimer = 0 }
  }

  function canAutoCloseHoverFlyout() {
    if (flyoutPinned || imeComposing || searchQuery.trim().length > 0 || flyoutEl?.getAttribute('data-docked') === '1') return false
    const activeEl = activeShadow?.activeElement || document.activeElement
    if (activeEl && (activeEl === flyoutSearchIn || flyoutEl?.contains?.(activeEl))) return false
    return true
  }

  function scheduleFlyoutClose() {
    clearHoverTimer()
    if (!canAutoCloseHoverFlyout()) return
    hoverTimer = window.setTimeout?.(() => {
      hoverTimer = 0
      if (canAutoCloseHoverFlyout()) removeFlyout()
    }, FLYOUT_CLOSE_DELAY_MS)
  }

  function resetFlyoutState() {
    activeSubmenu = ''
    flyoutPinned = false; imeComposing = false
    flyoutSearchIn = null; flyoutGroupBox = null; flyoutNotice = null; flyoutCtx = null; flyoutRenderGroups = null
  }

  function removeFlyout(opts) {
    clearHoverTimer()
    clearFlyoutMorphs()
    if (flyoutEl) { flyoutEl.remove(); flyoutEl = null }
    resetFlyoutState()
    if (popEl) {
      popEl.removeAttribute('data-subview-hidden')
      const subBtn = popEl.querySelector('.pt-model-subtrigger')
      subBtn?.setAttribute('aria-expanded', 'false')
      if (opts?.restoreFocus) {
        try { (subBtn?.isConnected ? subBtn : popEl)?.focus?.() } catch {}
      }
    }
  }

  function closePicker(opts) {
    pickerOpenGen += 1
    clearHoverTimer()
    clearFlyoutMorphs()
    const prevTrigger = activeRec()?.triggerBtn || null
    if (outsideClickHandler) { document.removeEventListener('pointerdown', outsideClickHandler, true); outsideClickHandler = null }
    if (keydownHandler) { document.removeEventListener('keydown', keydownHandler, true); keydownHandler = null }
    if (resizeHandler) { window.removeEventListener?.('resize', resizeHandler); resizeHandler = null }
    if (scrollHandler) { window.removeEventListener?.('scroll', scrollHandler, true); scrollHandler = null }
    if (resizeObserver) { try { resizeObserver.disconnect?.() } catch {}; resizeObserver = null }
    if (flyoutEl) { flyoutEl.remove(); flyoutEl = null }
    if (popEl) { popEl.remove(); popEl = null }
    for (const rec of trackedControls.values()) {
      rec.triggerBtn?.setAttribute('data-open', '0')
      rec.triggerBtn?.setAttribute('aria-expanded', 'false')
    }
    rheostatEl = null; rheostatKey = ''; paintKey = ''; probeError = ''
    activeWrap = null; activeShadow = null; openedOnTab = ''; searchQuery = ''; lastError = ''
    resetFlyoutState()
    if (opts?.restoreFocus && prevTrigger?.isConnected) {
      try { prevTrigger.focus?.() } catch {}
    }
  }

  const getFlyoutLayout = () => L.getFlyoutLayout(popEl)
  const positionFlyout = () => L.applyFlyoutLayout(popEl, flyoutEl)
  const positionPopover = () => L.applyPopoverLayout(popEl, activeRec()?.triggerBtn, flyoutEl)

  function syncTriggerUi(rec) {
    if (!rec.wrap.isConnected) return
    const opts = H.readSurfaceOptions(rec.surface)
    const mKind = opts?.modelOpt?.kind
    const choices = Array.isArray(mKind?.choices) ? mKind.choices : []
    const curVal = String(mKind?.currentValue || '')
    const labelText = H.formatChoiceLabel(choices.find((c) => c.value === curVal), curVal)
    const efforts = H.getDistinctEfforts(opts?.effortOpt)
    const writableEffort = H.isWritableOpt(opts?.effortOpt)
    const effVal = H.getEffortValue(opts?.effortOpt)
    const effItem = efforts.find((e) => e.value === effVal)
    const effText = effItem ? effItem.short : (effVal ? (H.EFFORT_SHORT[effVal.toLowerCase()] || effVal) : '')
    const showEff = Boolean(efforts.length >= 2 && writableEffort && effText)
    if (rec.nameSpan.textContent !== labelText) rec.nameSpan.textContent = labelText
    rec.effSpan.textContent = showEff ? effText : ''
    rec.effSpan.hidden = !showEff
    rec.triggerBtn.setAttribute('aria-label', `模型选择器 ${labelText}${showEff ? ` (${effText})` : ''}`)
    rec.triggerBtn.setAttribute('aria-expanded', activeWrap === rec.wrap && popEl ? 'true' : 'false')
  }

  async function commitOption(rec, key, value, opts) {
    if (hostTabChanged()) { closePicker(); return false }
    const myGen = pickerOpenGen
    const myToken = opts.token
    if (!rec.wrap.isConnected || activeRec() !== rec || !rebindIfSurfaceChanged(rec) ||
        rec.token !== myToken || myGen !== pickerOpenGen) return false
    const mySurface = rec.surface
    lastError = ''
    probeError = ''
    let ok = true, errMsg = ''
    try {
      const res = await Promise.resolve(mySurface.setOption(key, value))
      if (res && typeof res === 'object' && res.ok === false) { ok = false; errMsg = String(res.error || '切换未生效') }
    } catch (err) {
      ok = false; errMsg = err instanceof Error ? err.message : '写入失败'
    }
    if (myGen !== pickerOpenGen || !rebindIfSurfaceChanged(rec) || rec.token !== myToken) return false
    if (opts.probe && (!ok || H.getEffortValue(H.readSurfaceOptions(rec.surface)?.effortOpt) !== value)) {
      probeError = 'Orca 暂不支持在编排模式下调整思考等级'
      paintPopover(rec, rec.lastConfig, rec.lastDomCtx)
      return false
    }
    if (!ok) {
      lastError = errMsg || '参数写入失败'
      if (activeWrap === rec.wrap && popEl?.isConnected) paintPopover(rec, rec.lastConfig, rec.lastDomCtx)
      return false
    }
    syncTriggerUi(rec)
    if (opts?.closeOnOk) {
      closePicker()
      try { rec.focusComposer?.() } catch {}
    } else if (activeWrap === rec.wrap && popEl?.isConnected) {
      paintPopover(rec, rec.lastConfig, rec.lastDomCtx)
    }
    return true
  }

  function appendBoolRows(items, boolOpts, rec, token) {
    for (const bo of boolOpts) {
      const on = Boolean(bo.kind?.currentValue)
      const b = makeEl('button', 'pt-model-bool-row')
      b.setAttribute('role', 'switch')
      b.setAttribute('aria-checked', on ? 'true' : 'false')
      const sw = makeEl('span', 'pt-model-switch')
      sw.setAttribute('aria-hidden', 'true')
      sw.setAttribute('aria-checked', on ? 'true' : 'false')
      b.append(makeEl('span', '', H.cleanCopy(bo.label || bo.id)), sw)
      b.addEventListener('click', () => { void commitOption(rec, bo.id, !on, { closeOnOk: false, token }) })
      items.push(b)
    }
  }

  function setFlyoutNotice(text) {
    if (!flyoutNotice) return
    flyoutNotice.textContent = text
    flyoutNotice.hidden = !text
  }

  function flyoutRows() {
    return flyoutGroupBox ? flyoutGroupBox.querySelectorAll('.pt-model-grp-item .pt-model-row') : []
  }

  function buildFlyoutShell(shadow, placeholder) {
    if (!flyoutEl?.isConnected) {
      flyoutEl = makeEl('div', 'pt-model-flyout')
      flyoutEl.addEventListener('mouseenter', clearHoverTimer)
      flyoutEl.addEventListener('mouseleave', scheduleFlyoutClose)
      L.isolateKeys(flyoutEl)
      shadow.appendChild(flyoutEl)
    }
    const backBtn = makeEl('button', 'pt-model-back-btn')
    backBtn.append(makeSvg(CHEV_LEFT, 'pt-model-chev', '1.8'), makeEl('span', '', '返回'))
    backBtn.addEventListener('click', () => removeFlyout({ restoreFocus: true }))
    const sWrap = makeEl('div', 'pt-model-search-wrap')
    const sIn = makeEl('input', 'pt-model-input')
    sIn.placeholder = placeholder
    sIn.value = searchQuery
    sIn.setAttribute('aria-label', '搜索模型')
    sWrap.append(backBtn, sIn)
    const notice = makeEl('div', 'pt-model-err')
    notice.hidden = true
    notice.setAttribute('role', 'status')
    const grpBox = makeEl('div', 'pt-model-grp-scroll')
    flyoutSearchIn = sIn; flyoutGroupBox = grpBox; flyoutNotice = notice

    flyoutRenderGroups = () => {
      if (!flyoutCtx || !flyoutGroupBox?.isConnected) return
      clearFlyoutMorphs()
      const { rec: curRec, config: curCfg, domCtx: curDomCtx } = flyoutCtx
      const curToken = curRec.token
      const curOpts = H.readSurfaceOptions(curRec.surface)
      const modelId = curOpts?.modelOpt?.id || 'model'
      flyoutGroupBox.replaceChildren(...L.buildGroupNodes({
        choices: Array.isArray(curOpts?.modelOpt?.kind?.choices) ? curOpts.modelOpt.kind.choices : [],
        curVal: String(curOpts?.modelOpt?.kind?.currentValue || ''),
        canPickModel: H.isWritableOpt(curOpts?.modelOpt),
        cfg: curCfg, domCtx: curDomCtx, needle: searchQuery.trim().toLowerCase(), morphDisposers: flyoutMorphDisposers,
        onPick: (value) => { void commitOption(curRec, modelId, value, { closeOnOk: true, token: curToken }) },
        notify: setFlyoutNotice
      }))
    }

    sIn.addEventListener('focus', () => { clearHoverTimer(); flyoutPinned = true })
    sIn.addEventListener('compositionstart', () => { imeComposing = true; clearHoverTimer() })
    sIn.addEventListener('compositionend', () => { imeComposing = false; searchQuery = sIn.value; flyoutPinned = true; flyoutRenderGroups?.() })
    sIn.addEventListener('input', () => { searchQuery = sIn.value; flyoutPinned = true; clearHoverTimer(); if (!imeComposing) flyoutRenderGroups?.() })
    sIn.addEventListener('keydown', (ev) => {
      if (ev.isComposing || ev.keyCode === 229) return
      if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
        ev.preventDefault?.()
        L.moveFocus(flyoutRows(), null, ev.key === 'ArrowDown' ? 1 : -1)
      }
    })
    flyoutEl.replaceChildren(sWrap, notice, grpBox)
  }

  function renderFlyout(rec, config, domCtx, shadow, focusSearch = false, pinFlyout = false) {
    if (!popEl?.isConnected) return
    activeSubmenu = 'more'
    if (pinFlyout) flyoutPinned = true
    flyoutCtx = { rec, config, domCtx, shadow }
    popEl.querySelector('.pt-model-subtrigger')?.setAttribute('aria-expanded', 'true')
    const opts = H.readSurfaceOptions(rec.surface)
    const allChoices = Array.isArray(opts?.modelOpt?.kind?.choices) ? opts.modelOpt.kind.choices : []
    const nextPlaceholder = `搜索 ${allChoices.length} 个可用模型`
    if (!flyoutEl?.isConnected || !flyoutSearchIn?.isConnected || !flyoutGroupBox?.isConnected) buildFlyoutShell(shadow, nextPlaceholder)
    else if (flyoutSearchIn.placeholder !== nextPlaceholder) flyoutSearchIn.placeholder = nextPlaceholder
    if (!imeComposing) flyoutRenderGroups?.()
    positionFlyout()
    if (focusSearch) window.setTimeout?.(() => { if (flyoutSearchIn?.isConnected && typeof flyoutSearchIn.focus === 'function') flyoutSearchIn.focus() }, 15)
  }

  function effortNote(probe, singleReadonly, orchestrator, disabled) {
    if (probe) return '编排模式：会尝试设置思考等级，是否生效以 Orca 为准'
    if (singleReadonly) return orchestrator ? '编排模式下思考等级由 Orca 自动管理' : '当前模型只有一个固定档位'
    return disabled ? '当前模型不支持调整思考等级' : ''
  }

  function paintPopover(rec, config, domCtx) {
    if (!popEl?.isConnected) return
    const shadow = domCtx.ensureShadow()
    const opts = H.readSurfaceOptions(rec.surface)
    const allChoices = Array.isArray(opts?.modelOpt?.kind?.choices) ? opts.modelOpt.kind.choices : []
    const curVal = String(opts?.modelOpt?.kind?.currentValue || '')
    const canPickModel = H.isWritableOpt(opts?.modelOpt)
    const token = rec.token
    const signature = JSON.stringify([token, opts, config.pinnedComposerModels, config.effortRheostatStyle, config.effortRheostatSound, lastError, probeError])
    if (signature === paintKey) return
    paintKey = signature
    const curated = H.pickCurated(allChoices, curVal, H.parsePinnedSet(config))

    const children = [makeEl('div', 'pt-model-caption', '当前会话模型')]
    if (lastError) children.push(makeEl('div', 'pt-model-err', lastError))
    const curatedList = makeEl('div', 'pt-model-list')
    curated.forEach((c, idx) => {
      const row = makeEl('button', 'pt-model-row')
      const active = c.value === curVal
      row.setAttribute('aria-selected', active ? 'true' : 'false')
      row.setAttribute('data-choice-idx', String(idx))
      if (!canPickModel) row.disabled = true
      const lbl = H.formatChoiceLabel(c, c.value)
      const grp = H.formatGroupLabel(c.value)
      const left = makeEl('div', 'pt-model-row-main')
      left.appendChild(makeEl('span', 'pt-model-row-name', grp ? `${lbl} - ${grp}` : lbl))
      const sub = H.describeModel(c, lbl)
      if (sub) left.appendChild(makeEl('span', 'pt-model-row-sub', sub))
      const right = makeEl('span', active ? 'pt-model-check' : 'pt-model-key')
      if (active) right.appendChild(makeSvg(CHECK_PATH, '', '2.1'))
      else if (idx < 9) right.textContent = String(idx + 1)
      row.append(left, right)
      row.addEventListener('mouseenter', () => { clearHoverTimer(); if (activeSubmenu && canAutoCloseHoverFlyout()) scheduleFlyoutClose() })
      row.addEventListener('click', () => { if (canPickModel) void commitOption(rec, opts?.modelOpt?.id || 'model', c.value, { closeOnOk: true, token }) })
      curatedList.appendChild(row)
    })
    children.push(curatedList)

    if (allChoices.length > curated.length) {
      const btn = makeEl('button', 'pt-model-subtrigger')
      btn.setAttribute('aria-expanded', String(Boolean(activeSubmenu)))
      btn.setAttribute('aria-haspopup', 'menu')
      const right = makeEl('span', 'pt-model-row-right')
      right.append(makeEl('span', 'pt-model-val-hint', `全部 ${allChoices.length} 个`), makeSvg(CHEV_RIGHT, 'pt-model-chev', '1.8'))
      btn.append(makeEl('span', '', '更多模型'), right)
      btn.addEventListener('mouseenter', () => {
        clearHoverTimer()
        if (!activeSubmenu && shadow && getFlyoutLayout()?.mode !== 'docked') renderFlyout(rec, config, domCtx, shadow)
      })
      btn.addEventListener('mouseleave', scheduleFlyoutClose)
      btn.addEventListener('click', (ev) => {
        ev.stopPropagation()
        if (!shadow) return
        if (ev.detail && activeSubmenu && flyoutPinned) removeFlyout()
        else renderFlyout(rec, config, domCtx, shadow, true, true)
      })
      children.push(btn)
    } else if (activeSubmenu) removeFlyout()

    const boolOpts = opts?.boolOpts || []
    if (boolOpts.length) {
      children.push(makeEl('div', 'pt-model-divider'))
      appendBoolRows(children, boolOpts, rec, token)
    }
    const efforts = H.getDistinctEfforts(opts?.effortOpt)
    const writableEffort = H.isWritableOpt(opts?.effortOpt)
    const orchestrator = rec.agent === 'antigravity' && /orchestrator/i.test(curVal)
    const probe = !efforts.length && orchestrator && !opts?.effortOpt
    const restoreSliderFocus = Boolean(shadow?.activeElement && rheostatEl?.contains(shadow.activeElement))
    if (efforts.length || probe) {
      const choices = probe ? H.PROBE_EFFORTS : efforts
      const value = H.getEffortValue(opts?.effortOpt)
      const key = probe ? 'effort' : opts?.effortOpt?.id || 'effort'
      const disabled = !probe && !writableEffort
      const error = orchestrator && probe ? probeError : ''
      const note = effortNote(probe, choices.length <= 1, orchestrator, disabled)
      const signature = JSON.stringify([token, curVal, choices, value, key, disabled, probe, error, note, config.effortRheostatStyle, config.effortRheostatSound])
      if (signature !== rheostatKey) {
        rheostatKey = signature
        rheostatEl = globalThis.__orcaPtRheostat?.createRheostatControl({
          choices, value, config, disabled, probeMode: probe, error, note,
          onCommit: (nextVal) => commitOption(rec, key, nextVal, { closeOnOk: false, token, probe })
        })
      }
      if (rheostatEl) children.push(makeEl('div', 'pt-model-divider'), rheostatEl)
    } else {
      rheostatEl = null
      rheostatKey = ''
    }

    popEl.replaceChildren(...children)
    if (restoreSliderFocus) rheostatEl?.querySelector('[role="slider"]')?.focus()
    positionPopover()
    if (activeSubmenu && shadow) renderFlyout(rec, config, domCtx, shadow)
  }

  function rebindIfSurfaceChanged(rec) {
    if (!rec.wrap.isConnected) {
      rec.nativeBtn?.removeAttribute('data-orca-pt-native-model-hidden')
      return false
    }
    const fresh = rec.isBridged ? H.extractComposerSurface(rec.wrap) : H.extractDirectFiber(rec.wrap)
    if (!fresh) {
      rec.nativeBtn?.removeAttribute('data-orca-pt-native-model-hidden')
      return false
    }
    const sessionChanged = fresh.token !== rec.token || fresh.sessionKey !== rec.sessionKey || fresh.isBridged !== rec.isBridged ||
      (!rec.sessionKey && !rec.isBridged && (fresh.agent !== rec.agent || fresh.tabId !== rec.tabId || fresh.surface !== rec.surface || fresh.nativeBtn !== rec.nativeBtn))
    const surfaceChanged = sessionChanged || (!rec.isBridged && fresh.surface !== rec.surface)
    if (sessionChanged && activeWrap === rec.wrap) closePicker()
    if (rec.nativeBtn !== fresh.nativeBtn) rec.nativeBtn.removeAttribute('data-orca-pt-native-model-hidden')
    rec.nativeBtn = fresh.nativeBtn
    rec.focusComposer = fresh.focusComposer; rec.agent = fresh.agent; rec.tabId = fresh.tabId
    if (!rec.triggerBtn.isConnected || (rec.triggerBtn.parentNode && rec.triggerBtn.parentNode !== rec.wrap)) {
      try { rec.wrap.appendChild(rec.triggerBtn) } catch {}
    }
    if (rec.triggerBtn.isConnected) rec.nativeBtn.setAttribute('data-orca-pt-native-model-hidden', '1')
    else {
      rec.nativeBtn.removeAttribute('data-orca-pt-native-model-hidden')
      return false
    }
    if (!surfaceChanged) return true
    try { rec.unsub?.() } catch {}
    rec.surface = fresh.surface; rec.isBridged = fresh.isBridged; rec.token = fresh.token; rec.sessionKey = fresh.sessionKey
    subscribeRec(rec)
    if (activeWrap === rec.wrap && popEl?.isConnected) paintPopover(rec, rec.lastConfig, rec.lastDomCtx)
    return true
  }

  function subscribeRec(rec) {
    try {
      rec.unsub = rec.surface.subscribe?.(() => {
        syncTriggerUi(rec)
        if (activeWrap === rec.wrap && popEl?.isConnected) paintPopover(rec, rec.lastConfig, rec.lastDomCtx)
      }) || null
    } catch { rec.unsub = null }
  }

  function onPickerKeydown(ev, shadow) {
    if (!popEl?.isConnected) return
    if (ev.isComposing || ev.keyCode === 229 || ev.ctrlKey || ev.metaKey || ev.altKey) return
    const rec = activeRec()
    const path = typeof ev.composedPath === 'function' ? ev.composedPath() : []
    const activeEl = document.activeElement, shadowActive = shadow.activeElement
    if (path.some(H.isEditableEl) || H.isEditableEl(activeEl) || H.isEditableEl(shadowActive)) return
    const inPop = Boolean(path.includes(popEl) || (shadowActive && popEl.contains?.(shadowActive)))
    const inFlyout = Boolean(flyoutEl && (path.includes(flyoutEl) || (shadowActive && flyoutEl.contains?.(shadowActive))))
    const insidePicker = inPop || inFlyout || (rec && (path.includes(rec.triggerBtn) || activeEl === rec.triggerBtn)) || activeEl === document.body
    if (!insidePicker) return
    if (ev.key >= '1' && ev.key <= '9') {
      const target = popEl.querySelectorAll('.pt-model-list .pt-model-row')[Number(ev.key) - 1]
      if (target && !target.disabled && typeof target.click === 'function') { ev.preventDefault(); target.click() }
      return
    }
    const delta = ev.key === 'ArrowDown' ? 1 : ev.key === 'ArrowUp' ? -1 : 0
    if (inFlyout) {
      if (delta) { ev.preventDefault?.(); L.moveFocus(flyoutRows(), shadowActive, delta) }
      else if (ev.key === 'ArrowLeft') { ev.preventDefault?.(); removeFlyout({ restoreFocus: true }) }
      return
    }
    if (delta) { ev.preventDefault?.(); L.moveFocus(popEl.querySelectorAll(MAIN_NAV_SEL), shadowActive, delta); return }
    if (ev.key === 'ArrowRight' && shadowActive?.classList?.contains?.('pt-model-subtrigger') && rec) {
      ev.preventDefault?.()
      renderFlyout(rec, rec.lastConfig, rec.lastDomCtx, shadow, true, true)
    }
  }

  function openPickerFor(rec, config, domCtx) {
    if (activeWrap === rec.wrap && popEl?.isConnected) { closePicker({ restoreFocus: true }); return }
    const shadow = domCtx.ensureShadow()
    if (!shadow || !rebindIfSurfaceChanged(rec)) return
    closePicker()
    pickerOpenGen += 1
    try { rec.surface.demandModelCatalog?.() } catch {}
    activeWrap = rec.wrap
    openedOnTab = H.activeTabId(rec.wrap)
    activeShadow = shadow
    popEl = makeEl('div', 'pt-model-pop')
    popEl.tabIndex = -1
    L.isolateKeys(popEl)
    shadow.appendChild(popEl)
    rec.triggerBtn.setAttribute('data-open', '1')
    rec.triggerBtn.setAttribute('aria-expanded', 'true')
    rec.lastConfig = config; rec.lastDomCtx = domCtx
    paintPopover(rec, config, domCtx)
    try { popEl.focus?.() } catch {}

    resizeHandler = () => positionPopover()
    window.addEventListener?.('resize', resizeHandler)
    scrollHandler = () => positionPopover()
    window.addEventListener?.('scroll', scrollHandler, true)
    if (typeof ResizeObserver === 'function') {
      resizeObserver = new ResizeObserver(() => positionPopover())
      try { resizeObserver.observe(rec.triggerBtn) } catch {}
    }
    keydownHandler = (ev) => onPickerKeydown(ev, shadow)
    document.addEventListener('keydown', keydownHandler, true)
    outsideClickHandler = (ev) => {
      if (!popEl?.isConnected) return
      const path = typeof ev.composedPath === 'function' ? ev.composedPath() : []
      const curWrap = activeWrap, trigger = activeRec()?.triggerBtn
      const hitTrigger = path.some((n) => n === trigger || (n?.getAttribute?.('data-orca-pt-trigger') === '1' && curWrap?.contains?.(n)))
      if (path.includes(popEl) || (flyoutEl && path.includes(flyoutEl)) || hitTrigger) return
      closedOutside = { wrap: curWrap, at: Date.now() }
      closePicker()
    }
    document.addEventListener('pointerdown', outsideClickHandler, true)
  }

  // 同一会话重挂模型控件时保留浮层、搜索词和「更多模型」面板。
  function adoptActive(rec) {
    activeWrap = rec.wrap
    rec.triggerBtn.setAttribute('data-open', '1')
    rec.triggerBtn.setAttribute('aria-expanded', 'true')
    if (resizeObserver) { try { resizeObserver.disconnect?.(); resizeObserver.observe(rec.triggerBtn) } catch {} }
    if (flyoutCtx) flyoutCtx.rec = rec
    paintKey = ''
    paintPopover(rec, rec.lastConfig, rec.lastDomCtx)
  }

  function dropRec(wrap, rec) {
    try { rec.unsub?.() } catch {}
    rec.triggerBtn?.remove()
    rec.nativeBtn?.removeAttribute('data-orca-pt-native-model-hidden')
    trackedControls.delete(wrap)
  }

  function unmountAll() {
    closePicker()
    for (const [wrap, rec] of trackedControls.entries()) dropRec(wrap, rec)
  }

  function mountRec(wrap, probed, config, domCtx) {
    const triggerBtn = makeEl('button', 'orca-pt-model-trigger')
    triggerBtn.setAttribute('data-orca-pt-owned', '1')
    triggerBtn.setAttribute('data-orca-pt-trigger', '1')
    triggerBtn.setAttribute('data-open', '0')
    const nameSpan = makeEl('span', 'orca-pt-model-name')
    const effSpan = makeEl('span', 'orca-pt-model-effort-pill')
    triggerBtn.append(nameSpan, effSpan, makeSvg('M 6 9 L 12 15 L 18 9', 'orca-pt-model-chev', '1.8'))
    const rec = {
      wrap, nativeBtn: probed.nativeBtn, surface: probed.surface, focusComposer: probed.focusComposer,
      agent: probed.agent, tabId: probed.tabId, isBridged: probed.isBridged, token: probed.token, sessionKey: probed.sessionKey,
      triggerBtn, nameSpan, effSpan, lastConfig: config, lastDomCtx: domCtx, unsub: null
    }
    triggerBtn.addEventListener('click', (ev) => {
      ev.preventDefault(); ev.stopPropagation()
      if (closedOutside.wrap === rec.wrap && Date.now() - closedOutside.at < 300) {
        closedOutside.wrap = null; return
      }
      closedOutside.wrap = null
      openPickerFor(rec, rec.lastConfig, rec.lastDomCtx)
    })
    subscribeRec(rec)
    probed.nativeBtn.setAttribute('data-orca-pt-native-model-hidden', '1')
    wrap.appendChild(triggerBtn)
    trackedControls.set(wrap, rec)
    syncTriggerUi(rec)
    return rec
  }

  function scan(config, domCtx) {
    if (!config || config.enabled === false || !config.claudeModelPicker) { unmountAll(); return }
    if (hostTabChanged()) closePicker()
    let orphan = null
    for (const [wrap, rec] of trackedControls.entries()) {
      if (wrap.isConnected) continue
      if (activeWrap === wrap && popEl?.isConnected) {
        orphan = { token: rec.token, sessionKey: rec.sessionKey }
        activeWrap = null
      }
      dropRec(wrap, rec)
    }

    for (const wrap of document.querySelectorAll('[data-composer-control="model"]')) {
      if (!(wrap instanceof HTMLElement)) continue
      const existing = trackedControls.get(wrap)
      if (existing) {
        existing.lastConfig = config; existing.lastDomCtx = domCtx
        if (!rebindIfSurfaceChanged(existing)) {
          if (activeWrap === wrap) closePicker()
          dropRec(wrap, existing)
          continue
        }
        syncTriggerUi(existing)
        if (activeWrap === wrap && popEl?.isConnected) paintPopover(existing, config, domCtx)
        continue
      }
      const probed = H.extractComposerSurface(wrap)
      if (probed) mountRec(wrap, probed, config, domCtx)
    }

    if (orphan) {
      const recs = Array.from(trackedControls.values())
      const exact = orphan.token && recs.find((rec) => rec.token === orphan.token)
      const sameSession = orphan.sessionKey?.split('::').slice(1).join('::').trim()
        ? recs.filter((rec) => rec.sessionKey === orphan.sessionKey) : []
      const next = exact || (sameSession.length === 1 ? sameSession[0] : null)
      if (next) adoptActive(next)
      else closePicker()
    }
  }

  globalThis.__orcaPtModelPicker = {
    scan,
    closePicker: (opts) => {
      const arg = opts?.restoreFocus ? { restoreFocus: true } : undefined
      if (activeSubmenu && flyoutEl?.isConnected) removeFlyout(arg)
      else closePicker(arg)
    },
    closeAll: closePicker,
    isOpen: () => Boolean(popEl?.isConnected),
    dispose: unmountAll
  }
})()
