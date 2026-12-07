;(function initOrcaPowertoolsTranslationCard() {
  if (typeof globalThis === 'undefined') return

  const ENGINE_LABELS = { google: 'Google 翻译', edge: '微软翻译' }
  let cardGen = 0

  function titleFor(res) {
    const engine = ENGINE_LABELS[res?.engineUsed] || ''
    if (!engine) return '译文'
    return `译文（${engine}${res.fromCache ? '，来自缓存' : ''}）`
  }

  function makeButton(ctx, cls, label, onClick) {
    const btn = ctx.makeEl('button', cls, label)
    btn.addEventListener('click', onClick)
    return btn
  }

  // 选中文本译文卡：需授权时在卡片内「授权并翻译」一步完成，选中文本保存在闭包里不会丢。
  function open(sourceText, rect, ctx) {
    const rootShadow = ctx.ensureShadow()
    if (!rootShadow) return
    ctx.closePopover(true)
    const myGen = ++cardGen
    let translatedText = ''
    const card = ctx.makeEl('div', 'pt-popover pt-translate-card')
    const pos = ctx.clampCoords(rect.left, rect.bottom + 9, 391, 241)
    card.style.left = `${pos.left}px`
    card.style.top = `${pos.top}px`
    const head = ctx.makeEl('div', 'pt-pop-head')
    const title = ctx.makeEl('span', 'pt-pop-title', '译文')
    const actions = ctx.makeEl('div', 'pt-pop-actions')

    const pinned = ctx.isPinnedCard()
    const pinIcon = ctx.makeSvg(ctx.pinPair[pinned ? 1 : 0])
    const pinCtrl = ctx.createLocalMorphController(pinIcon.path, 'pin', pinned)
    const pinLabel = document.createTextNode(pinned ? '已固定' : '固定')
    const pinBtn = makeButton(ctx, 'pt-btn', undefined, () => {
      const next = !ctx.isPinnedCard()
      ctx.setPinnedCard(next)
      pinCtrl.setState(next)
      pinLabel.textContent = next ? '已固定' : '固定'
    })
    pinBtn.append(pinIcon.svg, pinLabel)

    const copyIcon = ctx.makeSvg(ctx.copyPair[0])
    const copyCtrl = ctx.createLocalMorphController(copyIcon.path, 'copyCheck', false)
    const copyLabel = document.createTextNode('复制')
    const copyBtn = makeButton(ctx, 'pt-btn', undefined, () => {
      if (!translatedText) return
      void navigator.clipboard?.writeText(translatedText)
      copyCtrl.setState(true)
      copyLabel.textContent = '已复制'
      ctx.scheduleOwnedTimeout(() => { copyCtrl.setState(false); copyLabel.textContent = '复制' }, 1301)
    })
    copyBtn.append(copyIcon.svg, copyLabel)
    const closeBtn = makeButton(ctx, 'pt-btn', '关闭', () => { ctx.setPinnedCard(false); ctx.closePopover(true) })
    actions.append(pinBtn, copyBtn, closeBtn)
    head.append(title, actions)
    card.appendChild(head)
    if (ctx.getConfig().translateMode === 'bilingual') card.appendChild(ctx.makeEl('div', 'pt-source-quote', sourceText.slice(0, 600)))
    const body = ctx.makeEl('div', 'pt-translated-body', '正在翻译…')
    const foot = ctx.makeEl('div', 'pt-pop-foot')
    card.append(body, foot)
    rootShadow.appendChild(card)
    ctx.setCurrentCard(card)

    const alive = () => !ctx.isDisposed() && myGen === cardGen && card.isConnected

    async function grantAndTranslate(btn) {
      btn.disabled = true
      body.textContent = '正在保存授权…'
      const res = await Promise.resolve(ctx.callHost('updateSettings', { translateConsent: true })).catch(() => null)
      if (!alive()) return
      if (!res || res.ok === false) {
        body.textContent = '授权保存失败，请重试'
        btn.disabled = false
        return
      }
      ctx.applyConfigLocal?.({ translateConsent: true })
      void run()
    }

    async function run() {
      foot.replaceChildren()
      body.textContent = '正在翻译…'
      const cfg = ctx.getConfig()
      const res = await ctx.callHost('translate', { text: sourceText, targetLang: cfg.targetLang, mode: cfg.translateMode, ephemeral: true, autoFromPage: true })
      if (!alive()) return
      if (!res || !res.ok) {
        if (res?.consentRequired) {
          body.textContent = '翻译需要把选中的文字发送到 Google 翻译 / 微软翻译。授权后立即翻译这段文字。'
          const grant = makeButton(ctx, 'pt-btn pt-btn-primary', '授权并翻译', () => void grantAndTranslate(grant))
          foot.replaceChildren(grant)
          return
        }
        body.textContent = res?.error || '翻译失败'
        foot.replaceChildren(makeButton(ctx, 'pt-btn', '重试', () => void run()))
        return
      }
      translatedText = res.translatedText || ''
      title.textContent = titleFor(res)
      body.textContent = translatedText
    }
    void run()
  }

  globalThis.__orcaPtTranslationCard = { open }
})()
