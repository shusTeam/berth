;(function initOrcaComposerModelHelpers() {
  if (typeof globalThis === 'undefined') return

  const EFFORT_LABELS = { none: '关闭', minimal: '极简', low: '低', medium: '中', high: '高', xhigh: '极高', max: '最大', ultra: '极致' }
  const EFFORT_SHORT = { none: '关', minimal: '极简', low: '低', medium: '中', high: '高', xhigh: '极高', max: '最大', ultra: '极致' }
  const PROBE_EFFORTS = ['low', 'medium', 'high', 'xhigh'].map((value) => ({
    value, label: EFFORT_LABELS[value], short: EFFORT_SHORT[value]
  }))
  const cleanCopy = (s) => String(s || '').replace(/\u00b7/g, ' - ').replace(/\s+/g, ' ').trim()
  const PIN_LIMIT = 5
  let reqSeq = 1

  const queryEsc = (v) => (typeof CSS !== 'undefined' && typeof CSS.escape === 'function' ? CSS.escape(v) : String(v).replace(/["\\]/g, '\\$&'))

  function readTabContext(wrap) {
    const scope = wrap?.closest?.('[data-native-chat-composer-scope]')?.getAttribute?.('data-native-chat-composer-scope') || ''
    const overlay = wrap?.closest?.('[data-structured-agent-session-overlay-tab-id]')?.getAttribute?.('data-structured-agent-session-overlay-tab-id') || ''
    const ownTab = wrap?.closest?.('[data-tab-id]')?.getAttribute?.('data-tab-id') || ''
    const groupBody = wrap?.closest?.('[data-tab-group-body-id]')
    const groupId = groupBody?.getAttribute?.('data-tab-group-body-id') || ''
    let tabId = ownTab || ''
    if (groupId && typeof document !== 'undefined') {
      const strip = document.querySelector?.(`[data-tab-group-strip-id="${queryEsc(groupId)}"]`)
      if (strip) tabId = strip.querySelector?.('[data-testid="sortable-tab"][data-active="true"]')?.getAttribute?.('data-tab-id') || tabId
    } else if (!tabId && typeof document !== 'undefined') {
      const pane = wrap?.closest?.('[data-pane-card], [data-retained-pane-host]')
      const strip = pane?.querySelector?.('[data-tab-group-strip-id]')
      const strips = strip ? [strip] : (document.querySelectorAll?.('[data-tab-group-strip-id]') || [])
      if (strip) tabId = strip.querySelector?.('[data-testid="sortable-tab"][data-active="true"]')?.getAttribute?.('data-tab-id') || tabId
      else if (!wrap || strips.length <= 1) tabId = document.querySelector?.('[data-testid="sortable-tab"][data-active="true"]')?.getAttribute?.('data-tab-id') || tabId
    }
    const domScope = scope || overlay || ownTab || (groupId && tabId ? `${groupId}:${tabId}` : '')
    return { scope, overlay, groupId, tabId: tabId || overlay, domScope }
  }

  const activeTabId = (wrap) => {
    const ctx = readTabContext(wrap)
    return ctx.domScope || ctx.tabId || ''
  }

  function callMainBridge(wrap, reqObj) {
    wrap.setAttribute('data-orca-pt-req', JSON.stringify(reqObj))
    wrap.dispatchEvent(new Event('orca-pt-surface-call'))
    const raw = wrap.getAttribute('data-orca-pt-res')
    if (raw !== null) wrap.removeAttribute('data-orca-pt-res')
    if (!raw) return null
    try { return JSON.parse(raw) } catch { return null }
  }

  function unsubMainToken(wrap, token) {
    if (wrap?.isConnected) callMainBridge(wrap, { op: 'unsub', ...(token ? { token } : {}) })
    if (token && document.documentElement && typeof document.dispatchEvent === 'function') {
      document.documentElement.setAttribute('data-orca-pt-unsub-token', token)
      document.dispatchEvent(new Event('orca-pt-surface-unsub'))
    }
  }

  function createBridgedSurface(wrap, initialSnap, token) {
    let latestSnap = initialSnap
    const readPushedOrSync = (allowRpc) => {
      const pushed = wrap.getAttribute('data-orca-pt-snap')
      if (pushed) {
        wrap.removeAttribute('data-orca-pt-snap')
        try { latestSnap = JSON.parse(pushed) } catch {}
      } else if (allowRpc && wrap.isConnected) {
        const r = callMainBridge(wrap, { op: 'snapshot' })
        if (r?.ok && r.token === token && Array.isArray(r.snap)) latestSnap = r.snap
      }
      return latestSnap
    }
    return {
      getSnapshot: () => readPushedOrSync(true),
      demandModelCatalog: () => { if (wrap.isConnected) callMainBridge(wrap, { op: 'demand' }); return Promise.resolve() },
      setOption: (k, v) => {
        if (!wrap.isConnected) return Promise.resolve({ ok: false, error: '当前会话输入区已卸载' })
        const reqId = `opt-${reqSeq++}`
        return new Promise((resolve) => {
          let done = false
          const finish = (res) => {
            if (done) return
            done = true
            try { window.clearTimeout?.(tid) } catch {}
            wrap.removeEventListener('orca-pt-surface-ack', onAck)
            resolve(res)
          }
          const onAck = () => {
            const raw = wrap.getAttribute('data-orca-pt-ack')
            if (!raw) return
            try {
              const parsed = JSON.parse(raw)
              if (parsed && parsed.reqId === reqId) {
                wrap.removeAttribute('data-orca-pt-ack')
                finish({ ok: Boolean(parsed.ok), ...(parsed.error ? { error: String(parsed.error) } : {}) })
              }
            } catch {}
          }
          const tid = window.setTimeout ? window.setTimeout(() => finish({ ok: false, error: '写入超时，请重试' }), 2500) : 0
          wrap.addEventListener('orca-pt-surface-ack', onAck)
          const r = callMainBridge(wrap, { op: 'setOption', key: k, value: v, reqId, ...(token ? { token } : {}) })
          if (!r || r.ok === false) finish({ ok: false, error: String(r?.error || '模型切换通道不可用') })
          else if (!r.pending) finish({ ok: true })
        })
      },
      subscribe: (fn) => {
        const onPush = () => { readPushedOrSync(false); fn() }
        wrap.addEventListener('orca-pt-surface-push', onPush)
        return () => {
          wrap.removeEventListener('orca-pt-surface-push', onPush)
          unsubMainToken(wrap, token)
        }
      }
    }
  }

  function extractDirectFiber(wrap) {
    const nativeBtn = wrap.querySelector('button:not([data-orca-pt-owned="1"])')
    if (!(nativeBtn instanceof HTMLButtonElement) || !nativeBtn.isConnected) return null
    const fk = Object.keys(nativeBtn).find((k) => k.startsWith('__reactFiber'))
    let cur = fk ? nativeBtn[fk] : null
    let surface = null, focusComposer = null, agent = '', sid = ''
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
    const ctx = readTabContext(wrap)
    const cleanSid = sid.trim()
    const sessionKey = cleanSid ? `${agent}::${cleanSid}` : ctx.domScope ? `${agent}::dom:${ctx.domScope}` : ''
    return surface ? { nativeBtn, surface, focusComposer, agent, tabId: ctx.tabId, isBridged: false, token: '', sessionKey } : null
  }

  function extractComposerSurface(wrap) {
    const direct = extractDirectFiber(wrap)
    if (direct) return direct
    const nativeBtn = wrap.querySelector('button:not([data-orca-pt-owned="1"])')
    if (!(nativeBtn instanceof HTMLButtonElement) || !nativeBtn.isConnected) return null
    const probed = callMainBridge(wrap, { op: 'probe' })
    if (!probed || !probed.ok || !Array.isArray(probed.snap)) return null
    const token = String(probed.token || '')
    return {
      nativeBtn,
      agent: probed.agent || '',
      isBridged: true,
      token,
      sessionKey: String(probed.sessionKey || ''),
      focusComposer: () => { if (wrap.isConnected) callMainBridge(wrap, { op: 'focus' }) },
      surface: createBridgedSurface(wrap, probed.snap, token)
    }
  }

  function isWritableOpt(o) {
    return Boolean(o && o.settable !== false && !o.disabled && !o.readOnly)
  }

  function readSurfaceOptions(surface) {
    let snap = null
    try { snap = surface.getSnapshot() } catch {}
    if (!Array.isArray(snap)) return null
    const modelOpt = snap.find((o) => o && (o.category === 'model' || o.id === 'model'))
    const effortOpt = snap.find((o) => o && (o.category === 'thought_level' || o.id === 'effort'))
    const boolOpts = snap.filter((o) => o && isWritableOpt(o) && o.kind?.type === 'boolean')
    return { modelOpt, effortOpt, boolOpts }
  }

  function getEffortValue(effortOpt) {
    if (!effortOpt) return ''
    const src = String(effortOpt.valueSource || effortOpt.kind?.valueSource || '').toLowerCase()
    if (src === 'unknown' || src === 'unset') return ''
    return String(effortOpt.kind?.currentValue || '').trim()
  }

  function formatGroupLabel(val) {
    const raw = String(val || '')
    const slash = raw.indexOf('/')
    if (slash <= 0) return ''
    const low = raw.slice(0, slash).toLowerCase()
    if (low === 'auto') return 'Auto'
    if (low === 'sub2api') return 'Sub2API'
    if (low === 'devin') return 'Devin'
    if (low === 'codex') return 'ChatGPT'
    if (low === 'kiro') return 'Kiro'
    return raw.slice(0, slash)
  }

  function formatChoiceLabel(choice, curVal) {
    const raw = cleanCopy(choice?.label || choice?.value || curVal || '选择模型')
    return raw.replace(/\s*(?:\/|-)\s*(?:Sub2API|Devin|ChatGPT|Kiro|routing group)$/i, '').trim() || raw
  }

  // 无官方描述时按名称给出中性的系列说明，只说明大致定位，不冒充官方介绍。
  function describeModel(choice, label) {
    const desc = cleanCopy(choice?.description)
    if (desc && desc !== label && !/^(?:auto|sub2api|devin|codex|kiro)/i.test(desc)) return desc
    const s = `${choice?.value || ''} ${label}`.toLowerCase()
    if (/\bopus\b/.test(s)) return 'Opus 系列，常用于复杂任务'
    if (/\bsonnet\b/.test(s)) return 'Sonnet 系列，常用于日常编码'
    if (/\b(?:haiku|flash|lite|mini)\b/.test(s)) return '轻量型号，响应较快'
    if (/\borchestrator\b/.test(s)) return '编排模式，规划与执行分阶段进行'
    if (/\bgpt-5|\bcodex\b/.test(s)) return 'GPT 系列，常用于代码分析与审查'
    if (/\bgemini\b/.test(s)) return 'Gemini 系列，支持多模态'
    return ''
  }

  function parsePinnedSet(cfg) {
    return new Set(String(cfg?.pinnedComposerModels || '').split(/[\r\n,]+/).map((s) => s.trim()).filter(Boolean))
  }

  function getDistinctEfforts(effortOpt) {
    const raw = Array.isArray(effortOpt?.kind?.choices) ? effortOpt.kind.choices : []
    const seen = new Set()
    const out = []
    for (const c of raw) {
      const val = String(c?.value || '').trim()
      if (!val || seen.has(val)) continue
      seen.add(val)
      const full = EFFORT_LABELS[val.toLowerCase()] || cleanCopy(c?.label || val)
      const short = EFFORT_SHORT[val.toLowerCase()] || full
      out.push({ value: val, label: full, short })
    }
    return out
  }

  // 常用区 = 当前模型 + 全部置顶模型（最多 PIN_LIMIT 个）；没有置顶时补足到 4 个。
  function pickCurated(allChoices, curVal, pinnedSet) {
    const out = [], seen = new Set()
    const push = (c) => { if (!c || seen.has(c.value)) return; seen.add(c.value); out.push(c) }
    push(allChoices.find((c) => c.value === curVal))
    for (const c of allChoices) if (out.length < PIN_LIMIT + 1 && pinnedSet.has(c.value)) push(c)
    for (const c of allChoices) if (out.length < 4) push(c)
    return out
  }

  function isEditableEl(n) {
    if (!n || typeof n !== 'object') return false
    const tag = String(n.tagName || '').toUpperCase()
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true
    return Boolean(n.isContentEditable || (typeof n.getAttribute === 'function' && n.getAttribute('contenteditable') === 'true'))
  }

  function computeFlyoutLayout(input) {
    const vw = typeof input?.vw === 'number' && input.vw > 0 ? input.vw : 1280
    const vh = typeof input?.vh === 'number' && input.vh > 0 ? input.vh : 800
    const margin = 9
    const gap = 7
    const popW = Math.min(typeof input?.popWidth === 'number' && input.popWidth > 0 ? input.popWidth : 311, Math.max(201, vw - margin * 2))
    const flyW = Math.min(typeof input?.flyW === 'number' && input.flyW > 0 ? input.flyW : 301, Math.max(201, vw - margin * 2))
    const popLeft = typeof input?.popLeft === 'number' ? input.popLeft : 200
    const popRight = typeof input?.popRight === 'number' && input.popRight > 0 ? input.popRight : popLeft + popW
    const bottom = Math.max(margin, Math.round(typeof input?.bottomPx === 'number' && Number.isFinite(input.bottomPx) ? input.bottomPx : 55))
    const maxHeight = Math.max(181, vh - bottom - margin)
    if (popRight + gap + flyW <= vw - margin) {
      return { mode: 'right', left: Math.round(popRight + gap), width: flyW, bottom, maxHeight }
    }
    if (popLeft - gap - flyW >= margin) {
      return { mode: 'left', left: Math.round(popLeft - gap - flyW), width: flyW, bottom, maxHeight }
    }
    const dockedLeft = Math.max(margin, Math.min(Math.round(popLeft), Math.max(margin, vw - popW - margin)))
    return { mode: 'docked', left: dockedLeft, width: popW, bottom, maxHeight }
  }

  globalThis.__orcaPtModelHelpers = {
    EFFORT_LABELS, EFFORT_SHORT, PROBE_EFFORTS, PIN_LIMIT, cleanCopy, readTabContext, activeTabId, extractDirectFiber, extractComposerSurface,
    isWritableOpt, readSurfaceOptions, getEffortValue, formatGroupLabel, formatChoiceLabel,
    describeModel, parsePinnedSet, getDistinctEfforts, pickCurated, isEditableEl, computeFlyoutLayout
  }
})()
