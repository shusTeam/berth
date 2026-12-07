;(function initOrcaMainSurfaceBridge() {
  if (typeof globalThis === 'undefined' || globalThis.__orcaPtMainSurfaceBridge) return

  const tracked = new Map()
  const byToken = new Map()
  let nextToken = 1

  function dropRecord(wrap) {
    const rec = tracked.get(wrap)
    if (!rec) return
    tracked.delete(wrap)
    byToken.delete(rec.token)
    try { rec.unsub?.() } catch {}
  }

  function sweepDisconnected() {
    for (const wrap of tracked.keys()) {
      if (!wrap.isConnected) dropRecord(wrap)
    }
  }

  function serializeSnapshot(surface) {
    let snap = null
    try { snap = surface.getSnapshot() } catch {}
    if (!Array.isArray(snap)) return []
    return snap.map((o) => o && typeof o === 'object' ? {
      id: String(o.id || ''),
      label: String(o.label || ''),
      category: String(o.category || ''),
      settable: o.settable !== false,
      disabled: Boolean(o.disabled),
      readOnly: Boolean(o.readOnly),
      valueSource: typeof o.valueSource === 'string'
        ? o.valueSource
        : (typeof o.kind?.valueSource === 'string' ? o.kind.valueSource : ''),
      kind: o.kind && typeof o.kind === 'object' ? {
        type: String(o.kind.type || ''),
        valueSource: typeof o.kind.valueSource === 'string' ? o.kind.valueSource : '',
        currentValue: typeof o.kind.currentValue === 'boolean' ? o.kind.currentValue : String(o.kind.currentValue ?? ''),
        choices: Array.isArray(o.kind.choices) ? o.kind.choices.map((c) => ({
          value: String(c?.value ?? ''),
          label: String(c?.label ?? ''),
          description: c?.description ? String(c.description) : ''
        })) : []
      } : null
    } : null).filter(Boolean)
  }

  function pushSnapshot(wrap, surface) {
    if (!wrap.isConnected) {
      dropRecord(wrap)
      return
    }
    const rec = tracked.get(wrap)
    if (!rec || rec.surface !== surface) return
    try {
      wrap.setAttribute('data-orca-pt-snap', JSON.stringify(serializeSnapshot(surface)))
      wrap.dispatchEvent(new Event('orca-pt-surface-push'))
    } catch {}
  }

  function queryEsc(v) {
    return typeof CSS !== 'undefined' && typeof CSS.escape === 'function' ? CSS.escape(v) : String(v).replace(/["\\]/g, '\\$&')
  }

  function readDomSessionContext(wrap) {
    const scope = wrap?.closest?.('[data-native-chat-composer-scope]')?.getAttribute?.('data-native-chat-composer-scope') || ''
    const overlay = wrap?.closest?.('[data-structured-agent-session-overlay-tab-id]')?.getAttribute?.('data-structured-agent-session-overlay-tab-id') || ''
    const ownTab = wrap?.closest?.('[data-tab-id]')?.getAttribute?.('data-tab-id') || ''
    const groupBody = wrap?.closest?.('[data-tab-group-body-id]')
    const groupId = groupBody?.getAttribute?.('data-tab-group-body-id') || ''
    let activeTab = ''
    if (groupId && typeof document !== 'undefined') {
      const strip = document.querySelector?.(`[data-tab-group-strip-id="${queryEsc(groupId)}"]`)
      activeTab = strip?.querySelector?.('[data-testid="sortable-tab"][data-active="true"]')?.getAttribute?.('data-tab-id') || ''
    } else if (!activeTab && (!wrap || (!scope && !overlay && !ownTab && !groupId)) && typeof document !== 'undefined') {
      const pane = wrap?.closest?.('[data-pane-card], [data-retained-pane-host]')
      const strip = pane?.querySelector?.('[data-tab-group-strip-id]')
      const strips = strip ? [strip] : (document.querySelectorAll?.('[data-tab-group-strip-id]') || [])
      if (strip) activeTab = strip.querySelector?.('[data-testid="sortable-tab"][data-active="true"]')?.getAttribute?.('data-tab-id') || ''
      else if (strips.length <= 1) activeTab = document.querySelector?.('[data-testid="sortable-tab"][data-active="true"]')?.getAttribute?.('data-tab-id') || ''
    }
    const domScope = scope || overlay || ownTab || (groupId && activeTab ? `${groupId}:${activeTab}` : '')
    return { tabId: ownTab || activeTab || overlay, domScope }
  }

  function extractFiberSurface(wrap) {
    const nativeBtn = wrap.querySelector('button:not([data-orca-pt-owned="1"])')
    if (!nativeBtn || !nativeBtn.isConnected) return null
    const fk = Object.keys(nativeBtn).find((k) => k.startsWith('__reactFiber'))
    let cur = fk ? nativeBtn[fk] : null
    let surface = null
    let focusComposer = null
    let agent = ''
    let sid = ''
    for (let i = 0; i < 48 && cur; i += 1, cur = cur.return) {
      const p = cur.memoizedProps
      if (!p || typeof p !== 'object') continue
      if (!surface && p.surface && typeof p.surface.getSnapshot === 'function' && typeof p.surface.setOption === 'function') {
        surface = p.surface
        focusComposer = typeof p.focusComposer === 'function' ? p.focusComposer : null
      }
      if (!agent && typeof p.agent === 'string') agent = p.agent
      sid ||= [p.sessionId, p.conversationId, p.threadId].find((id) => typeof id === 'string' && id.trim()) || ''
      if (surface && agent && sid) break
    }
    if (!surface) return null
    const dom = readDomSessionContext(wrap)
    const cleanSid = sid.trim()
    const sessionKey = cleanSid ? `${agent}::${cleanSid}` : dom.domScope ? `${agent}::dom:${dom.domScope}` : ''
    return { nativeBtn, surface, focusComposer, agent, tabId: dom.tabId, sessionKey }
  }

  function resolveRecord(wrap) {
    sweepDisconnected()
    if (!wrap.isConnected) {
      dropRecord(wrap)
      return null
    }
    const fresh = extractFiberSurface(wrap)
    const prev = tracked.get(wrap)
    if (!fresh) return null
    const sameSession = prev && prev.sessionKey === fresh.sessionKey &&
      (fresh.sessionKey || (prev.agent === fresh.agent && prev.tabId === fresh.tabId && prev.surface === fresh.surface && prev.nativeBtn === fresh.nativeBtn))
    if (sameSession && prev.surface === fresh.surface && prev.nativeBtn === fresh.nativeBtn) {
      return Object.assign(prev, fresh)
    }
    if (sameSession) {
      try { prev.unsub?.() } catch {}
    } else if (prev) dropRecord(wrap)
    wrap.removeAttribute('data-orca-pt-snap')
    let unsub = null
    try {
      if (typeof fresh.surface.subscribe === 'function') {
        unsub = fresh.surface.subscribe(() => pushSnapshot(wrap, fresh.surface))
      }
    } catch {}
    if (sameSession) return Object.assign(prev, fresh, { unsub })
    const token = `s-${nextToken++}`
    const rec = { ...fresh, unsub, token }
    tracked.set(wrap, rec)
    byToken.set(token, wrap)
    return rec
  }

  function emitAck(wrap, reqId, ok, error) {
    if (!reqId || !wrap.isConnected) return
    try {
      wrap.setAttribute('data-orca-pt-ack', JSON.stringify({ reqId, ok, ...(error ? { error } : {}) }))
      wrap.dispatchEvent(new Event('orca-pt-surface-ack'))
    } catch {}
  }

  function onDocumentUnsub() {
    sweepDisconnected()
    const token = document.documentElement?.getAttribute('data-orca-pt-unsub-token') || ''
    document.documentElement?.removeAttribute('data-orca-pt-unsub-token')
    if (!token) return
    const wrap = byToken.get(token)
    if (wrap) dropRecord(wrap)
  }

  function onSurfaceCall(ev) {
    const wrap = ev?.target
    if (!wrap || typeof wrap.getAttribute !== 'function' || wrap.getAttribute('data-composer-control') !== 'model') return
    const raw = wrap.getAttribute('data-orca-pt-req')
    wrap.removeAttribute('data-orca-pt-req')
    if (!raw) return
    let req
    try { req = JSON.parse(raw) } catch { return }
    const op = String(req?.op || '')
    if (op === 'unsub') {
      const cur = tracked.get(wrap)
      if (cur && (!req.token || cur.token === req.token)) dropRecord(wrap)
      sweepDisconnected()
      return
    }
    const rec = resolveRecord(wrap)
    if (!rec) {
      wrap.setAttribute('data-orca-pt-res', JSON.stringify({ ok: false, error: '未检测到有效模型上下文' }))
      return
    }
    if (op === 'probe' || op === 'snapshot') {
      wrap.setAttribute('data-orca-pt-res', JSON.stringify({ ok: true, token: rec.token, sessionKey: rec.sessionKey, agent: rec.agent || '', snap: serializeSnapshot(rec.surface) }))
    } else if (op === 'demand') {
      wrap.setAttribute('data-orca-pt-res', '{"ok":true}')
      const { surface } = rec
      Promise.resolve().then(() => surface.demandModelCatalog?.()).then(() => pushSnapshot(wrap, surface)).catch(() => {})
    } else if (op === 'setOption') {
      const reqId = typeof req.reqId === 'string' ? req.reqId : ''
      if (rec.token !== req.token) {
        wrap.setAttribute('data-orca-pt-res', JSON.stringify({ ok: false, error: '当前会话已切换，已取消跨会话写入' }))
        return
      }
      wrap.setAttribute('data-orca-pt-res', JSON.stringify({ ok: true, pending: Boolean(reqId) }))
      const val = typeof req.value === 'boolean' ? req.value : String(req.value ?? '')
      const { surface } = rec
      let pending
      try {
        pending = surface.setOption(String(req.key || ''), val)
      } catch (err) {
        emitAck(wrap, reqId, false, err instanceof Error ? err.message : '模型或参数写入失败')
        return
      }
      Promise.resolve(pending).then((res) => {
        if (byToken.get(req.token) !== wrap) return
        const current = resolveRecord(wrap)
        if (current?.token !== req.token) {
          emitAck(wrap, reqId, false, '当前会话已切换，已取消跨会话写入')
          return
        }
        pushSnapshot(wrap, current.surface)
        if (res && typeof res === 'object' && res.ok === false) {
          emitAck(wrap, reqId, false, String(res.error || '切换未生效'))
        } else {
          emitAck(wrap, reqId, true)
        }
      }).catch((err) => {
        emitAck(wrap, reqId, false, err instanceof Error ? err.message : '模型或参数写入失败')
      })
    } else if (op === 'focus') {
      wrap.setAttribute('data-orca-pt-res', '{"ok":true}')
      try { rec.focusComposer?.() } catch {}
    }
  }

  function dispose() {
    document.removeEventListener('orca-pt-surface-call', onSurfaceCall, true)
    document.removeEventListener('orca-pt-surface-unsub', onDocumentUnsub, true)
    document.removeEventListener('orca-pt-surface-dispose-all', dispose, true)
    for (const wrap of Array.from(tracked.keys())) dropRecord(wrap)
    byToken.clear()
    delete globalThis.__orcaPtMainSurfaceBridge
  }

  document.addEventListener('orca-pt-surface-call', onSurfaceCall, true)
  document.addEventListener('orca-pt-surface-unsub', onDocumentUnsub, true)
  document.addEventListener('orca-pt-surface-dispose-all', dispose, true)
  globalThis.__orcaPtMainSurfaceBridge = { dispose }
})()
