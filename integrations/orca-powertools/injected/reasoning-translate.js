;(function initOrcaPowertoolsReasoningTranslate() {
  if (typeof globalThis === 'undefined') return

  const MAX_CACHE = 500
  const MAX_FALLBACK_KEYS = 200
  const COOLDOWN_MS = 5000
  const MAX_AUTO_RETRY = 3
  const MAX_IN_FLIGHT = 4
  const HINT_STORAGE_KEY = 'orca-pt-reasoning-consent-hint'
  const paraCache = new Map()
  const inFlight = new Set()
  // 失败段落：冷却到期时间与累计失败次数；冷却到期由 retryTimer 主动重扫，不再依赖下一次 DOM 变化。
  const failedUntil = new Map()
  const failCount = new Map()
  const debounceTimers = new Map()
  const forceTailSet = new WeakSet()
  const manualScrollers = new WeakSet()
  const scrollerKeys = new WeakMap()
  // 流式兜底译文按「行 key + 第几个思考块」稳定索引，React 替换思考节点后仍能沿用上一版译文。
  const fallbackByKey = new Map()
  const fallbackByNode = new WeakMap()
  const REASONING_LABEL_RE = /^(?:思考中|已思考|思考了|思考|推理中|推理|Thinking|Thought|Reasoning)(?:\s|$|[(（:：.…])/i
  const REASONING_BTN_SEL = 'button[class*="group/reasoning"], div[class*="group/reasoning"] button, button[data-slot="collapsible-trigger"]'
  const OWNED_BAR = ':scope > .orca-pt-reasoning-bar[data-orca-pt-owned="1"]'
  const OWNED_ZH = ':scope > .orca-pt-reasoning-zh[data-orca-pt-owned="1"]'
  let lastCtx = null
  let latestCfg = null
  let configSig = ''
  let configEpoch = 0
  let queuedOverflow = false
  let retryTimer = 0
  let retryAt = 0
  let hintDismissed = null
  let consentError = ''

  function isEnglishReasoning(text) {
    if (!text || !/[A-Za-z]{4,}/.test(text)) return false
    const compact = text.replace(/\s+/g, '')
    if (compact.length < 24) return false
    const cjk = (compact.match(/[一-鿿]/g) || []).length
    return cjk / compact.length < 0.15
  }

  function isHintDismissed() {
    if (hintDismissed === null) {
      try { hintDismissed = globalThis.localStorage?.getItem(HINT_STORAGE_KEY) === 'dismissed' } catch { hintDismissed = false }
    }
    return hintDismissed
  }

  function dismissHint() {
    hintDismissed = true
    try { globalThis.localStorage?.setItem(HINT_STORAGE_KEY, 'dismissed') } catch {}
  }

  const autoEnabled = (cfg) => Boolean(cfg?.translateConsent) && cfg?.autoTranslateReasoning !== false

  function rememberPara(key, val) {
    if (paraCache.has(key)) paraCache.delete(key)
    paraCache.set(key, val)
    while (paraCache.size > MAX_CACHE) {
      const oldest = paraCache.keys().next().value
      if (oldest === undefined) break
      paraCache.delete(oldest)
    }
  }

  function extractParagraphs(origWrap) {
    if (!origWrap) return []
    const pEls = Array.from(origWrap.querySelectorAll('p, li')).filter((n) => !n.closest('[data-orca-pt-owned="1"]'))
    if (pEls.length > 0) {
      return pEls.map((p) => (p.textContent || '').replace(/\s+/g, ' ').trim()).filter(Boolean)
    }
    const cloneParts = []
    for (const child of Array.from(origWrap.childNodes || [])) {
      if (child instanceof Element && child.getAttribute('data-orca-pt-owned') === '1') continue
      cloneParts.push(child.textContent || '')
    }
    const raw = cloneParts.length > 0 ? cloneParts.join('\n') : (origWrap.textContent || '')
    return raw.split(/\n{2,}|\r?\n/).map((s) => s.replace(/\s+/g, ' ').trim()).filter(Boolean)
  }

  function findCollapsibleContent(btn) {
    const hdr = btn.closest('div[class*="group/reasoning"], [data-native-chat-turn-activity="true"]')
    if (hdr && hdr !== btn && hdr.nextElementSibling) return hdr.nextElementSibling
    if (btn.nextElementSibling) return btn.nextElementSibling
    const root = btn.closest('[data-slot="collapsible"]')
    if (root) {
      const content = root.querySelector(':scope > [data-slot="collapsible-content"]')
      if (content && !content.contains(btn)) return content
    }
    return btn.parentElement?.nextElementSibling || null
  }

  function findReasoningScroller(btn) {
    const sib = findCollapsibleContent(btn)
    if (!sib) return null
    if (sib.matches?.('.scrollbar-sleek')) return sib
    const sleek = sib.querySelector?.('.scrollbar-sleek')
    if (sleek) return sleek
    const faint = sib.querySelector?.('[data-native-chat-message-tone="faint"]')
    if (faint) return faint
    const md = sib.querySelector?.('.native-chat-markdown:not([data-orca-pt-owned="1"])')
    if (md?.parentElement && md.parentElement !== sib) return md.parentElement
    return sib
  }

  function readButtonLabel(btn) {
    const raw = (btn.textContent || '').replace(/\s+/g, ' ').trim()
    if (raw) return raw
    const lblId = btn.getAttribute('aria-labelledby')
    if (lblId && typeof document.getElementById === 'function') {
      const target = document.getElementById(lblId)
      if (target) return (target.textContent || '').replace(/\s+/g, ' ').trim()
    }
    return ''
  }

  function isReasoningButton(btn) {
    if (!(btn instanceof HTMLElement)) return false
    const cls = String(btn.className || '')
    if (cls.includes('group/reasoning') || Boolean(btn.closest?.('div[class*="group/reasoning"], [data-native-chat-turn-activity="true"]'))) return true
    const txt = readButtonLabel(btn)
    return txt.length > 0 && txt.length <= 28 && REASONING_LABEL_RE.test(txt)
  }

  function isReasoningExpanded(btn) {
    const aria = btn.getAttribute('aria-expanded')
    const state = btn.getAttribute('data-state')
    const hdrState = btn.closest?.('div[class*="group/reasoning"], [data-native-chat-turn-activity="true"]')?.getAttribute('data-state')
    if (aria === 'true' || state === 'open' || hdrState === 'open') return true
    if (aria === 'false' || state === 'closed' || hdrState === 'closed') return false
    const sib = findCollapsibleContent(btn)
    if (!sib || sib.hasAttribute?.('hidden')) return false
    return (sib.textContent || '').trim().length >= 24
  }

  function collectOpenReasoningButtons() {
    const seen = new Set()
    const out = []
    for (const btn of document.querySelectorAll(REASONING_BTN_SEL)) {
      if (seen.has(btn) || !isReasoningButton(btn) || !isReasoningExpanded(btn)) continue
      seen.add(btn)
      out.push(btn)
    }
    return out
  }

  function fallbackKey(btn, scroller) {
    const row = btn.closest?.('[data-native-chat-row-key]')
    const base = row?.getAttribute?.('data-native-chat-row-key')
    if (!base) return scroller
    const idx = Array.from(row.querySelectorAll(REASONING_BTN_SEL)).indexOf(btn)
    return `${base}#${Math.max(0, idx)}`
  }

  function getFallback(key) {
    return typeof key === 'string' ? fallbackByKey.get(key) : fallbackByNode.get(key)
  }

  function recordFallback(key, idx, lang, src, zh) {
    if (!key || idx < 0) return
    let m = getFallback(key)
    if (!m) {
      m = new Map()
      if (typeof key === 'string') {
        fallbackByKey.set(key, m)
        while (fallbackByKey.size > MAX_FALLBACK_KEYS) fallbackByKey.delete(fallbackByKey.keys().next().value)
      } else fallbackByNode.set(key, m)
    }
    m.set(idx, { lang, src, zh })
  }

  function cancelAllTimers() {
    for (const tid of debounceTimers.values()) window.clearTimeout(tid)
    debounceTimers.clear()
    if (retryTimer) { window.clearTimeout(retryTimer); retryTimer = 0; retryAt = 0 }
  }

  function clearScrollerUi(scroller) {
    if (!scroller) return
    for (const attr of ['data-orca-pt-zh-active', 'data-orca-pt-bilingual-open', 'data-orca-pt-orig-override', 'data-orca-pt-last-mode']) scroller.removeAttribute(attr)
    scroller.querySelector(OWNED_BAR)?.remove()
    scroller.querySelector(OWNED_ZH)?.remove()
    const timer = debounceTimers.get(scroller)
    if (timer) { window.clearTimeout(timer); debounceTimers.delete(scroller) }
  }

  function hideTranslation(scroller) {
    scroller.querySelector(OWNED_ZH)?.remove()
    scroller.removeAttribute('data-orca-pt-zh-active')
    scroller.removeAttribute('data-orca-pt-bilingual-open')
  }

  function bumpConfigIfChanged(cfg) {
    latestCfg = cfg
    const sig = `${Boolean(cfg?.enabled)}|${Boolean(cfg?.translateConsent)}|${cfg?.autoTranslateReasoning !== false}|${cfg?.targetLang || 'zh-CN'}|${cfg?.translateMode || 'replace'}`
    if (sig !== configSig) {
      configSig = sig
      configEpoch += 1
      queuedOverflow = false
      cancelAllTimers()
    }
    return configEpoch
  }

  function rescanLatest(ctx) {
    if (!ctx || ctx.isDisposed() || !latestCfg?.enabled) return
    scanReasoningBlocks(latestCfg, ctx)
  }

  function scheduleRetry(at, ctx) {
    if (!Number.isFinite(at)) return
    if (retryTimer && retryAt <= at) return
    if (retryTimer) window.clearTimeout(retryTimer)
    retryAt = at
    retryTimer = window.setTimeout(() => {
      retryTimer = 0
      retryAt = 0
      rescanLatest(ctx)
    }, Math.max(0, at - Date.now()) + 31)
  }

  function requestParaTranslation(cacheKey, text, targetLang, epoch, ctx, fbKey, paraIdx) {
    if (paraCache.has(cacheKey) || inFlight.has(cacheKey) || ctx.isDisposed()) return
    if ((failedUntil.get(cacheKey) || 0) > Date.now()) return
    if (inFlight.size >= MAX_IN_FLIGHT) {
      queuedOverflow = true
      return
    }
    inFlight.add(cacheKey)
    const settle = (res) => {
      inFlight.delete(cacheKey)
      if (ctx.isDisposed()) return
      if (res?.ok && typeof res.translatedText === 'string' && res.translatedText.trim()) {
        const zh = res.translatedText.trim()
        failedUntil.delete(cacheKey)
        failCount.delete(cacheKey)
        rememberPara(cacheKey, zh)
        recordFallback(fbKey, paraIdx, targetLang, text, zh)
      } else {
        const n = (failCount.get(cacheKey) || 0) + 1
        failCount.set(cacheKey, n)
        failedUntil.set(cacheKey, n >= MAX_AUTO_RETRY ? Number.POSITIVE_INFINITY : Date.now() + COOLDOWN_MS * n)
      }
      // 不论成功失败都重扫一次：成功则渲染译文并补发溢出排队的段落，失败则切换失败态并登记冷却重试。
      queuedOverflow = false
      if (epoch === configEpoch) rescanLatest(ctx)
    }
    void Promise.resolve(ctx.callHost('translate', {
      text,
      targetLang,
      mode: 'replace',
      ephemeral: false,
      autoFromPage: true
    })).then(settle, () => settle(null))
  }

  function retryScroller(scroller, ctx) {
    for (const key of scrollerKeys.get(scroller) || []) {
      failedUntil.delete(key)
      failCount.delete(key)
    }
    manualScrollers.add(scroller)
    forceTailSet.add(scroller)
    rescanLatest(ctx)
  }

  function ensureBar(scroller, ctx) {
    let bar = scroller.querySelector(OWNED_BAR)
    if (!bar) {
      bar = ctx.makeEl('div', 'orca-pt-reasoning-bar')
      bar.setAttribute('data-orca-pt-owned', '1')
      scroller.prepend(bar)
    } else if (scroller.firstElementChild !== bar) {
      scroller.prepend(bar)
    }
    return bar
  }

  function barButton(ctx, label, onClick) {
    const btn = ctx.makeEl('button', 'orca-pt-reasoning-btn', label)
    btn.addEventListener('click', (ev) => { ev.stopPropagation(); onClick() })
    return btn
  }

  function renderConsentBar(scroller, ctx) {
    const bar = ensureBar(scroller, ctx)
    const modeSig = `consent:${consentError}`
    if (bar.getAttribute('data-orca-pt-mode') === modeSig) return
    bar.setAttribute('data-orca-pt-mode', modeSig)
    bar.removeAttribute('data-tone')
    const grant = barButton(ctx, '授权并翻译', async () => {
      consentError = ''
      if (latestCfg) latestCfg.translateConsent = true
      manualScrollers.add(scroller)
      const res = await Promise.resolve(ctx.callHost('updateSettings', { translateConsent: true })).catch(() => null)
      if (!res || res.ok === false) {
        if (latestCfg) latestCfg.translateConsent = false
        consentError = '授权保存失败，请重试'
      }
      rescanLatest(ctx)
    })
    const later = barButton(ctx, '不再提示', () => { dismissHint(); clearScrollerUi(scroller); rescanLatest(ctx) })
    const label = ctx.makeEl('span', 'orca-pt-reasoning-label', consentError || '英文思考可翻译为中文，需要把原文发送到 Google 翻译 / 微软翻译')
    if (consentError) bar.setAttribute('data-tone', 'danger')
    bar.replaceChildren(label, grant, later)
  }

  function renderManualBar(scroller, ctx) {
    const bar = ensureBar(scroller, ctx)
    if (bar.getAttribute('data-orca-pt-mode') === 'manual') return
    bar.setAttribute('data-orca-pt-mode', 'manual')
    bar.removeAttribute('data-tone')
    const go = barButton(ctx, '翻译为中文', () => { manualScrollers.add(scroller); forceTailSet.add(scroller); rescanLatest(ctx) })
    bar.replaceChildren(ctx.makeEl('span', 'orca-pt-reasoning-label', '英文思考'), go)
  }

  function renderStatusBar(scroller, cfg, ctx, state, showOrig, hasZh) {
    const bar = ensureBar(scroller, ctx)
    const modeSig = `${state}:${showOrig ? 'orig' : 'zh'}:${hasZh ? 1 : 0}`
    if (bar.getAttribute('data-orca-pt-mode') === modeSig) return bar
    bar.setAttribute('data-orca-pt-mode', modeSig)
    const failed = state === 'failed' || state === 'failed-auto'
    if (failed) bar.setAttribute('data-tone', 'danger')
    else bar.removeAttribute('data-tone')
    const labelText = state === 'busy' ? '正在翻译思考…'
      : state === 'failed-auto' ? '思考翻译失败，稍后自动重试'
        : state === 'failed' ? '思考翻译失败'
          : (showOrig ? '思考译文与原文对照' : '思考译文')
    const children = [ctx.makeEl('span', 'orca-pt-reasoning-label', labelText)]
    const toggleBtn = barButton(ctx, showOrig ? '隐藏原文' : '显示原文', () => {
      const activeCfg = latestCfg || cfg
      const ov = scroller.getAttribute('data-orca-pt-orig-override')
      const curShow = ov === 'show' ? true : ov === 'hide' ? false : (activeCfg.translateMode || 'replace') === 'bilingual'
      scroller.setAttribute('data-orca-pt-orig-override', curShow ? 'hide' : 'show')
      scanReasoningBlocks(activeCfg, ctx)
    })
    if (hasZh || !failed) children.push(toggleBtn)
    if (failed) children.push(barButton(ctx, '重试', () => retryScroller(scroller, ctx)))
    bar.replaceChildren(...children)
    return bar
  }

  function isLiveRow(btn) {
    const row = btn.closest('[data-native-chat-row-key]')
    return Boolean(
      btn.closest('[data-native-chat-turn-activity="true"]') ||
      row?.querySelector('[data-native-chat-turn-status="active"], [data-native-chat-tool-run-state="live"]')
    )
  }

  function readScroller(btn) {
    const scroller = findReasoningScroller(btn)
    if (!scroller) return null
    const origWrap = scroller.querySelector(':scope > .native-chat-markdown:not([data-orca-pt-owned="1"]), :scope > div:not([data-orca-pt-owned="1"])') || scroller
    const paras = extractParagraphs(origWrap)
    return { btn, scroller, paras, english: isEnglishReasoning(paras.join('\n\n')) }
  }

  function translateBlock(block, cfg, ctx, epoch) {
    const { btn, scroller, paras } = block
    const lang = cfg.targetLang || 'zh-CN'
    const isLiveTurn = isLiveRow(btn)
    const fbKey = fallbackKey(btn, scroller)
    const allowTailNow = forceTailSet.has(scroller)
    if (allowTailNow) forceTailSet.delete(scroller)
    const now = Date.now()
    let pending = 0, failed = 0, autoRetryLeft = false, translated = 0, nextRetry = Number.POSITIVE_INFINITY
    const rendered = [], keys = []

    for (let i = 0; i < paras.length; i += 1) {
      const pText = paras[i]
      const key = `${lang}::${pText}`
      const cached = paraCache.get(key)
      if (cached) {
        translated += 1
        rendered.push(cached)
        recordFallback(fbKey, i, lang, pText, cached)
        continue
      }
      const prev = getFallback(fbKey)?.get(i)
      const prevPrefix = prev ? prev.src.replace(/[.。,，;:!?…\s]+$/, '') : ''
      if (prev && prev.lang === lang && prevPrefix.length >= 16 && pText.startsWith(prevPrefix)) {
        translated += 1
        rendered.push(prev.zh)
      } else rendered.push(pText)
      if (!isEnglishReasoning(pText)) continue
      pending += 1
      keys.push(key)
      const until = failedUntil.get(key) || 0
      if (!inFlight.has(key) && failCount.has(key) && until > now) {
        failed += 1
        if (Number.isFinite(until)) { autoRetryLeft = true; nextRetry = Math.min(nextRetry, until) }
        continue
      }
      const isStreamingTail = isLiveTurn && i === paras.length - 1
      if (isStreamingTail && !allowTailNow) {
        if (!debounceTimers.has(scroller)) {
          const delayMs = translated === 0 ? 351 : 751
          debounceTimers.set(scroller, window.setTimeout(() => {
            debounceTimers.delete(scroller)
            if (ctx.isDisposed() || epoch !== configEpoch || !latestCfg?.enabled) return
            forceTailSet.add(scroller)
            scanReasoningBlocks(latestCfg, ctx)
          }, delayMs))
        }
      } else {
        requestParaTranslation(key, pText, lang, epoch, ctx, fbKey, i)
      }
    }
    scrollerKeys.set(scroller, keys)
    if (Number.isFinite(nextRetry)) scheduleRetry(nextRetry, ctx)

    const curMode = cfg.translateMode || 'replace'
    if (scroller.getAttribute('data-orca-pt-last-mode') !== curMode) {
      scroller.setAttribute('data-orca-pt-last-mode', curMode)
      scroller.removeAttribute('data-orca-pt-orig-override')
    }
    const ov = scroller.getAttribute('data-orca-pt-orig-override')
    const showOrig = ov === 'show' ? true : ov === 'hide' ? false : curMode === 'bilingual'
    const state = pending === 0 ? 'ready' : failed === pending ? (autoRetryLeft ? 'failed-auto' : 'failed') : 'busy'
    const bar = renderStatusBar(scroller, cfg, ctx, state, showOrig, translated > 0)
    let zhBox = scroller.querySelector(OWNED_ZH)
    if (!zhBox) {
      zhBox = ctx.makeEl('div', 'orca-pt-reasoning-zh')
      zhBox.setAttribute('data-orca-pt-owned', '1')
      bar.after(zhBox)
    }
    if (translated === 0) {
      scroller.removeAttribute('data-orca-pt-zh-active')
      scroller.removeAttribute('data-orca-pt-bilingual-open')
      if (zhBox.getAttribute('data-orca-pt-sig') !== 'hidden') {
        zhBox.replaceChildren()
        zhBox.setAttribute('data-orca-pt-sig', 'hidden')
      }
      return
    }
    if (!showOrig) {
      scroller.setAttribute('data-orca-pt-zh-active', '1')
      scroller.removeAttribute('data-orca-pt-bilingual-open')
      if (bar.nextElementSibling !== zhBox) bar.after(zhBox)
    } else {
      scroller.removeAttribute('data-orca-pt-zh-active')
      scroller.setAttribute('data-orca-pt-bilingual-open', '1')
      if (scroller.lastElementChild !== zhBox) scroller.appendChild(zhBox)
    }
    const sig = `${showOrig ? 'bi' : 'rep'}::${rendered.join('\n\n')}`
    if (zhBox.getAttribute('data-orca-pt-sig') !== sig) {
      zhBox.setAttribute('data-orca-pt-sig', sig)
      zhBox.replaceChildren(...rendered.map((txt) => ctx.makeEl('p', '', txt)))
    }
  }

  function scanReasoningBlocks(cfg, ctx) {
    if (!ctx || ctx.isDisposed()) return
    lastCtx = ctx
    const epoch = bumpConfigIfChanged(cfg)
    const buttons = collectOpenReasoningButtons()

    if (!cfg?.enabled) {
      for (const btn of buttons) clearScrollerUi(findReasoningScroller(btn))
      for (const el of document.querySelectorAll('[data-orca-pt-zh-active], [data-orca-pt-bilingual-open]')) clearScrollerUi(el)
      return
    }

    // 先一次性读完所有思考块的文本，再统一写 DOM，避免读写交替触发强制布局。
    const blocks = []
    for (const btn of buttons) {
      const block = readScroller(btn)
      if (!block) continue
      if (!block.english) { clearScrollerUi(block.scroller); continue }
      blocks.push(block)
    }

    if (!cfg.translateConsent) {
      // 授权提示全局只出现一处（最新的英文思考块）；用户点过「不再提示」后只在手动触发的块上出现。
      const hintTarget = isHintDismissed() ? null : blocks.at(-1)?.scroller
      for (const { scroller } of blocks) {
        hideTranslation(scroller)
        if (scroller === hintTarget || manualScrollers.has(scroller)) renderConsentBar(scroller, ctx)
        else scroller.querySelector(OWNED_BAR)?.remove()
      }
      return
    }

    const auto = autoEnabled(cfg)
    for (const block of blocks) {
      if (!auto && !manualScrollers.has(block.scroller)) {
        hideTranslation(block.scroller)
        renderManualBar(block.scroller, ctx)
        continue
      }
      translateBlock(block, cfg, ctx, epoch)
    }
  }

  function translateOpenReasoningNow(cfg, ctx) {
    const btn = collectOpenReasoningButtons().at(-1)
    if (!btn) return false
    const block = readScroller(btn)
    if (!block?.english) return false
    const { scroller } = block
    manualScrollers.add(scroller)
    if (!cfg.translateConsent) {
      scanReasoningBlocks(cfg, ctx || lastCtx)
      scroller.querySelector('.orca-pt-reasoning-bar button')?.focus?.()
      return true
    }
    for (const key of scrollerKeys.get(scroller) || []) { failedUntil.delete(key); failCount.delete(key) }
    scroller.removeAttribute('data-orca-pt-orig-override')
    forceTailSet.add(scroller)
    scanReasoningBlocks(cfg, ctx || lastCtx)
    return true
  }

  function dispose() {
    configEpoch += 1
    configSig = ''
    latestCfg = null
    queuedOverflow = false
    consentError = ''
    cancelAllTimers()
    inFlight.clear()
    failedUntil.clear()
    failCount.clear()
    fallbackByKey.clear()
    document.querySelectorAll('.orca-pt-reasoning-bar[data-orca-pt-owned="1"], .orca-pt-reasoning-zh[data-orca-pt-owned="1"]').forEach((el) => el.remove())
    for (const attr of ['data-orca-pt-zh-active', 'data-orca-pt-bilingual-open', 'data-orca-pt-orig-override', 'data-orca-pt-last-mode', 'data-orca-pt-show-orig']) {
      document.querySelectorAll(`[${attr}]`).forEach((el) => el.removeAttribute(attr))
    }
  }

  function syncConfig(cfg) {
    if (!cfg || typeof cfg !== 'object') return
    bumpConfigIfChanged(cfg)
  }

  globalThis.__orcaPtReasoningTranslate = { scanReasoningBlocks, translateOpenReasoningNow, syncConfig, dispose }
})()
