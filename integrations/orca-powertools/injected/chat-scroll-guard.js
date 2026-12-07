;(function initOrcaChatScrollGuard() {
  if (typeof globalThis === 'undefined') return

  const BOTTOM_UNLOCK_PX = 48
  const USER_INTENT_MS = 320
  const ANCHOR_TIMEOUT_MS = 3000
  const FUSE_WINDOW_MS = 1000
  const FUSE_LIMIT = 3
  const FUSE_COOLDOWN_MS = 2000
  const SHOW_MORE_RE = /^(?:加载更早的消息|显示更多|展示更多|查看更多|load earlier|show more)$/i

  const scrollerStates = new WeakMap()
  const attachedScrollers = new Set()
  let globalListenersInstalled = false
  let enabled = true
  let anchorObs = null
  let anchorTimer = 0
  let anchorRaf = 0

  const nowMs = () => Date.now()
  const reqFrame = (fn) => (typeof requestAnimationFrame === 'function' ? requestAnimationFrame(fn) : window.setTimeout?.(fn, 16))
  const cancelFrame = (id) => {
    if (!id) return
    if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(id)
    else window.clearTimeout?.(id)
  }

  function clearAnchorPending() {
    if (anchorObs) { try { anchorObs.disconnect() } catch {}; anchorObs = null }
    if (anchorTimer) { window.clearTimeout?.(anchorTimer); anchorTimer = 0 }
    if (anchorRaf) { cancelFrame(anchorRaf); anchorRaf = 0 }
  }

  function cssEscape(str) {
    if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') return CSS.escape(str)
    return String(str).replace(/["\\]/g, '\\$&')
  }

  function resolveTabKey(sc) {
    const scope = sc?.closest?.('[data-native-chat-composer-scope]')?.getAttribute?.('data-native-chat-composer-scope')
    if (scope) return scope
    const overlay = sc?.closest?.('[data-structured-agent-session-overlay-tab-id]')?.getAttribute?.('data-structured-agent-session-overlay-tab-id')
    if (overlay) return overlay
    return document.querySelector?.('[data-testid="sortable-tab"][data-active="true"]')?.getAttribute?.('data-tab-id') || ''
  }

  function writeScrollTopSafe(sc, state, top) {
    if (!sc || !state) return
    const maxTop = Math.max(0, (sc.scrollHeight || 0) - (sc.clientHeight || 0))
    const clamped = Math.max(0, Math.min(maxTop, top))
    state.selfWriting = true
    try {
      sc.scrollTop = clamped
      state.lastWrittenTop = sc.scrollTop
      state.lastWrittenUntil = nowMs() + 60
    } finally {
      state.selfWriting = false
    }
  }

  function unlockState(state) {
    if (!state) return
    state.locked = false
    state.targetScrollTop = 0
    state.restoreScheduled = false
  }

  function unlockAll() {
    for (const sc of attachedScrollers) {
      const st = scrollerStates.get(sc)
      if (st) unlockState(st)
    }
  }

  function bindScroller(sc) {
    if (!sc || attachedScrollers.has(sc)) return scrollerStates.get(sc) || null
    const state = {
      locked: false,
      targetScrollTop: 0,
      distFromBottom: 0,
      userIntentUntil: 0,
      restoreTimes: [],
      cooldownUntil: 0,
      restoreScheduled: false,
      selfWriting: false,
      lastWrittenTop: null,
      lastWrittenUntil: 0,
      tabKey: resolveTabKey(sc),
      onWheel: null,
      onPointerDown: null,
      onScroll: null
    }

    state.onWheel = (ev) => {
      if (!enabled) return
      state.lastWrittenTop = null
      const curTab = resolveTabKey(sc)
      if (curTab !== state.tabKey) { state.tabKey = curTab; unlockState(state) }
      if (typeof ev?.deltaY === 'number' && ev.deltaY < 0) {
        state.userIntentUntil = nowMs() + USER_INTENT_MS
      } else if (typeof ev?.deltaY === 'number' && ev.deltaY > 0) {
        state.userIntentUntil = nowMs() + USER_INTENT_MS
        const dist = Math.max(0, sc.scrollHeight - sc.scrollTop - sc.clientHeight)
        if (dist <= BOTTOM_UNLOCK_PX) unlockState(state)
      }
    }

    state.onPointerDown = (ev) => {
      if (!enabled) return
      state.lastWrittenTop = null
      const rect = sc.getBoundingClientRect?.()
      if (rect && typeof ev?.clientX === 'number' && ev.clientX >= rect.right - 22) {
        state.userIntentUntil = nowMs() + 500
      }
    }

    state.onScroll = () => {
      if (!enabled || state.selfWriting) return
      const t = nowMs()
      if (t > state.userIntentUntil && state.lastWrittenTop !== null && t <= state.lastWrittenUntil && Math.abs((sc.scrollTop || 0) - state.lastWrittenTop) <= 1) {
        state.lastWrittenTop = null
        return
      }
      state.lastWrittenTop = null
      const curTab = resolveTabKey(sc)
      if (curTab !== state.tabKey) {
        state.tabKey = curTab
        unlockState(state)
        return
      }
      const dist = Math.max(0, (sc.scrollHeight || 0) - (sc.scrollTop || 0) - (sc.clientHeight || 0))
      state.distFromBottom = dist
      if (t <= state.userIntentUntil) {
        if (dist <= BOTTOM_UNLOCK_PX) unlockState(state)
        else {
          state.locked = true
          state.targetScrollTop = sc.scrollTop
        }
        return
      }
      if (!state.locked || t < state.cooldownUntil) return
      const jumpedToBottom = dist <= 6 && sc.scrollTop - state.targetScrollTop > 80
      if (!jumpedToBottom) return

      state.restoreTimes = state.restoreTimes.filter((ts) => t - ts < FUSE_WINDOW_MS)
      if (state.restoreTimes.length >= FUSE_LIMIT) {
        unlockState(state)
        state.cooldownUntil = t + FUSE_COOLDOWN_MS
        return
      }
      state.restoreTimes.push(t)
      if (state.restoreScheduled) return
      state.restoreScheduled = true
      const desired = state.targetScrollTop
      reqFrame(() => {
        state.restoreScheduled = false
        if (!enabled || !state.locked || !sc.isConnected) return
        writeScrollTopSafe(sc, state, desired)
      })
    }

    sc.addEventListener('wheel', state.onWheel, { passive: true })
    sc.addEventListener('pointerdown', state.onPointerDown, { passive: true })
    sc.addEventListener('scroll', state.onScroll, { passive: true })
    scrollerStates.set(sc, state)
    attachedScrollers.add(sc)
    return state
  }

  function unbindScroller(sc) {
    const state = scrollerStates.get(sc)
    if (state) {
      try { sc.removeEventListener('wheel', state.onWheel) } catch {}
      try { sc.removeEventListener('pointerdown', state.onPointerDown) } catch {}
      try { sc.removeEventListener('scroll', state.onScroll) } catch {}
      scrollerStates.delete(sc)
    }
    attachedScrollers.delete(sc)
  }

  function captureTopAnchor(sc) {
    const scRect = sc.getBoundingClientRect?.()
    const rows = Array.from(sc.querySelectorAll?.('[data-native-chat-row-key]') || [])
    if (!scRect || !rows.length) return null
    let primary = null, backup = null
    for (let i = 0; i < rows.length; i += 1) {
      const r = rows[i].getBoundingClientRect?.()
      if (!r || r.height <= 0) continue
      if (r.top >= scRect.top - 2 || (!primary && r.bottom > scRect.top + 4)) {
        primary = { key: rows[i].getAttribute('data-native-chat-row-key'), offset: r.top - scRect.top }
        const nextRow = rows[i + 1]
        if (nextRow) {
          const nr = nextRow.getBoundingClientRect?.()
          if (nr) backup = { key: nextRow.getAttribute('data-native-chat-row-key'), offset: nr.top - scRect.top }
        }
        break
      }
    }
    return primary?.key ? { primary, backup, prevRowCount: rows.length, prevScrollTop: sc.scrollTop, scRectTop: scRect.top } : null
  }

  function isShowMoreBtn(target) {
    const btn = target instanceof Element ? target.closest('button') : null
    if (!btn) return null
    if (btn.closest('[data-native-chat-older-history]')) return btn
    if (!btn.closest('[data-native-chat-scroll="true"]')) return null
    const txt = String(btn.textContent || btn.getAttribute('aria-label') || '').trim()
    return SHOW_MORE_RE.test(txt) ? btn : null
  }

  function armAnchorCompensation(sc, snap) {
    clearAnchorPending()
    const state = bindScroller(sc)
    const apply = () => {
      if (!enabled || !sc.isConnected) return
      const scRect = sc.getBoundingClientRect?.()
      if (!scRect) return
      const findRow = (item) => {
        if (!item?.key) return null
        return sc.querySelector?.(`[data-native-chat-row-key="${cssEscape(item.key)}"]`) || null
      }
      let ref = snap.primary, el = findRow(ref)
      if (!el && snap.backup) { ref = snap.backup; el = findRow(ref) }
      if (!el) return
      const curTop = (el.getBoundingClientRect?.()?.top ?? 0) - scRect.top
      const delta = curTop - ref.offset
      if (Math.abs(delta) >= 2 && (Math.abs(sc.scrollTop - snap.prevScrollTop) > 10 || delta > 2 || sc.scrollTop < 8)) {
        writeScrollTopSafe(sc, state, sc.scrollTop + delta)
      }
    }
    const targetNode = sc.querySelector?.('[data-native-chat-window]') || sc
    if (typeof MutationObserver === 'function') {
      anchorObs = new MutationObserver(() => {
        if (!enabled) { clearAnchorPending(); return }
        if (anchorRaf) return
        anchorRaf = reqFrame(() => {
          anchorRaf = 0
          clearAnchorPending()
          apply()
        })
      })
      anchorObs.observe(targetNode, { childList: true, subtree: true })
    }
    anchorTimer = window.setTimeout?.(() => clearAnchorPending(), ANCHOR_TIMEOUT_MS) || 0
  }

  function onDocPointerDown(ev) {
    if (!enabled) return
    const target = ev.target
    if (!(target instanceof Element)) return
    const jumpBtn = target.closest('[data-native-chat-jump-latest]')
      || (target.closest('button')?.getAttribute?.('aria-label')?.match(/跳到最新消息|jump to latest|scroll to bottom/i) ? target.closest('button') : null)
    if (jumpBtn) { unlockAll(); return }

    const showBtn = isShowMoreBtn(target)
    if (!showBtn) return
    const sc = showBtn.closest('[data-native-chat-scroll="true"]') || document.querySelector?.('[data-native-chat-scroll="true"]')
    if (!sc) return
    const snap = captureTopAnchor(sc)
    if (snap) armAnchorCompensation(sc, snap)
  }

  function onDocClick(ev) {
    if (!enabled) return
    const target = ev.target
    if (!(target instanceof Element)) return
    const card = target.closest('.native-chat-composer-card')
    if (card && target.closest('button[type="submit"], button[aria-label*="发送"], button[aria-label*="Send"]')) {
      unlockAll()
    }
  }

  function onDocKeyDown(ev) {
    if (!enabled || ev.isComposing || ev.keyCode === 229) return
    if (ev.key === 'Enter' && !ev.shiftKey) {
      const target = ev.target
      if (target instanceof Element && target.closest('.native-chat-composer-card')) {
        unlockAll()
        return
      }
    }
    if (ev.key === 'PageUp' || ev.key === 'Home' || ev.key === 'ArrowUp') {
      const target = ev.target
      if (target instanceof Element && target.closest('input, textarea, [contenteditable="true"]')) return
      const t = nowMs() + USER_INTENT_MS
      for (const sc of attachedScrollers) {
        const st = scrollerStates.get(sc)
        if (st) st.userIntentUntil = t
      }
    }
  }

  function installGlobal() {
    if (globalListenersInstalled) return
    document.addEventListener('pointerdown', onDocPointerDown, true)
    document.addEventListener('click', onDocClick, true)
    document.addEventListener('keydown', onDocKeyDown, true)
    globalListenersInstalled = true
  }

  function removeGlobal() {
    if (!globalListenersInstalled) return
    document.removeEventListener('pointerdown', onDocPointerDown, true)
    document.removeEventListener('click', onDocClick, true)
    document.removeEventListener('keydown', onDocKeyDown, true)
    globalListenersInstalled = false
  }

  function sync(cfg) {
    enabled = Boolean(!cfg || (cfg.enabled !== false && cfg.chatScrollGuard !== false))
    if (!enabled) { dispose(); return }
    installGlobal()
    const live = new Set(Array.from(document.querySelectorAll?.('[data-native-chat-scroll="true"]') || []))
    for (const sc of Array.from(attachedScrollers)) {
      if (!sc.isConnected || !live.has(sc)) unbindScroller(sc)
      else {
        const st = scrollerStates.get(sc)
        const curTab = resolveTabKey(sc)
        if (st && st.tabKey !== curTab) { st.tabKey = curTab; unlockState(st) }
      }
    }
    for (const sc of live) bindScroller(sc)
  }

  function isLocked(el) {
    if (!enabled || !el) return false
    const direct = scrollerStates.get(el)
    if (direct?.locked) return true
    const parent = el.closest?.('[data-native-chat-scroll="true"]')
    return Boolean(parent && scrollerStates.get(parent)?.locked)
  }

  function dispose() {
    clearAnchorPending()
    removeGlobal()
    for (const sc of Array.from(attachedScrollers)) unbindScroller(sc)
    attachedScrollers.clear()
  }

  globalThis.__orcaPtScrollGuard = { sync, isLocked, dispose }
})()
