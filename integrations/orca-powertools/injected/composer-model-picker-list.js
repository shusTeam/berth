;(function initOrcaComposerModelPickerList() {
  if (typeof globalThis === 'undefined') return
  const H = globalThis.__orcaPtModelHelpers
  if (!H) return

  const PIN_UNPINNED = 'M 14 4 L 20 10 L 16 14 L 17 18 L 6 7 L 10 8 L 14 4 M 10 14 L 4 20'
  const PIN_PINNED = 'M 8 5 L 16 5 L 15 11 L 18 14 L 6 14 L 9 11 L 8 5 M 12 14 L 12 21'
  const CHECK_PATH = 'M 5 12.5 L 9.5 17 L 19 7'
  const PIN_ADD = '加入常用'
  const PIN_REMOVE = '从常用移除'

  function makeEl(tag, cls, text) {
    const node = document.createElement(tag)
    if (tag === 'button') node.type = 'button'
    if (cls) node.className = cls
    if (text !== undefined) node.textContent = text
    return node
  }

  function makeSvg(d, cls, strokeW) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
    for (const [k, v] of [['viewBox', '0 0 24 24'], ['class', cls || ''], ['aria-hidden', 'true']]) if (v) svg.setAttribute(k, v)
    const p = document.createElementNS('http://www.w3.org/2000/svg', 'path')
    for (const [k, v] of [['fill', 'none'], ['stroke', 'currentColor'], ['stroke-width', strokeW || '1.8'], ['stroke-linecap', 'round'], ['stroke-linejoin', 'round'], ['d', d]]) p.setAttribute(k, v)
    svg.appendChild(p)
    return svg
  }

  function paintStar(starBtn, pinCtrl, pinPath, pinned) {
    const tip = pinned ? PIN_REMOVE : PIN_ADD
    starBtn.setAttribute('data-pinned', pinned ? '1' : '0')
    starBtn.setAttribute('aria-pressed', pinned ? 'true' : 'false')
    starBtn.setAttribute('aria-label', tip)
    starBtn.setAttribute('data-pt-tip', tip)
    if (pinCtrl) pinCtrl.setState(pinned)
    else pinPath?.setAttribute('d', pinned ? PIN_PINNED : PIN_UNPINNED)
  }

  // 置顶写入设置：超过常用上限给出提示不写入；保存失败回滚图标与内存状态并给出可见反馈。
  async function togglePin({ value, pinnedSet, cfg, domCtx, starBtn, pinCtrl, pinPath, notify }) {
    const nextPin = !pinnedSet.has(value)
    if (nextPin && pinnedSet.size >= H.PIN_LIMIT) {
      notify(`常用最多 ${H.PIN_LIMIT} 个，请先移除一个再加入`)
      return
    }
    const prevCsv = String(cfg.pinnedComposerModels || '')
    if (nextPin) pinnedSet.add(value)
    else pinnedSet.delete(value)
    const csv = Array.from(pinnedSet).join(',')
    cfg.pinnedComposerModels = csv
    paintStar(starBtn, pinCtrl, pinPath, nextPin)
    notify('')
    const res = await Promise.resolve(domCtx.callHost('updateSettings', { pinnedComposerModels: csv })).catch(() => null)
    if (res && res.ok !== false) return
    if (nextPin) pinnedSet.delete(value)
    else pinnedSet.add(value)
    cfg.pinnedComposerModels = prevCsv
    paintStar(starBtn, pinCtrl, pinPath, !nextPin)
    notify('常用模型保存失败，请重试')
  }

  function buildGroupNodes({ choices, curVal, canPickModel, cfg, domCtx, needle, morphDisposers, onPick, notify }) {
    const pinnedSet = H.parsePinnedSet(cfg)
    const groups = new Map()
    for (const c of choices) {
      const lbl = H.formatChoiceLabel(c, c.value)
      const g = H.formatGroupLabel(c.value) || '内置模型'
      if (needle && !lbl.toLowerCase().includes(needle) && !c.value.toLowerCase().includes(needle) && !g.toLowerCase().includes(needle)) continue
      if (!groups.has(g)) groups.set(g, [])
      groups.get(g).push(c)
    }
    const multi = groups.size > 1, nodes = []
    for (const [gName, items] of groups.entries()) {
      if (multi) nodes.push(makeEl('div', 'pt-model-grp-hdr', `${gName} (${items.length})`))
      for (const c of items) {
        const isAct = c.value === curVal
        const rowWrap = makeEl('div', 'pt-model-grp-item')
        if (isAct) rowWrap.setAttribute('data-selected', '1')
        const pickBtn = makeEl('button', 'pt-model-row')
        pickBtn.setAttribute('aria-selected', isAct ? 'true' : 'false')
        if (!canPickModel) pickBtn.disabled = true
        const lbl = H.formatChoiceLabel(c, c.value)
        const left = makeEl('div', 'pt-model-row-main')
        left.appendChild(makeEl('span', 'pt-model-row-name', lbl))
        const desc = H.describeModel(c, lbl)
        if (desc) left.appendChild(makeEl('span', 'pt-model-row-sub', desc))
        const chk = makeEl('span', 'pt-model-check')
        if (isAct) chk.appendChild(makeSvg(CHECK_PATH, '', '2.1'))
        pickBtn.append(left, chk)
        pickBtn.addEventListener('click', () => { if (canPickModel) onPick(c.value) })

        const isPinned = pinnedSet.has(c.value)
        const starBtn = makeEl('button', 'pt-model-star')
        const pinSvg = makeSvg(isPinned ? PIN_PINNED : PIN_UNPINNED, '', '1.7')
        const pinPath = pinSvg.firstChild
        const pinCtrl = domCtx.createLocalMorphController && pinPath ? domCtx.createLocalMorphController(pinPath, 'pin', isPinned) : null
        if (pinCtrl?.dispose) morphDisposers.push(pinCtrl.dispose)
        starBtn.appendChild(pinSvg)
        paintStar(starBtn, null, null, isPinned)
        starBtn.addEventListener('click', (ev) => {
          ev.stopPropagation()
          void togglePin({ value: c.value, pinnedSet, cfg, domCtx, starBtn, pinCtrl, pinPath, notify })
        })
        rowWrap.append(pickBtn, starBtn)
        nodes.push(rowWrap)
      }
    }
    return nodes.length ? nodes : [makeEl('div', 'pt-model-caption', '没有匹配的模型')]
  }

  // 方向键在一组按钮间移动焦点（跳过禁用项，首尾循环）；返回新焦点元素。
  function moveFocus(items, current, delta) {
    const list = Array.from(items || []).filter((node) => node && !node.disabled)
    if (!list.length) return null
    const idx = list.indexOf(current)
    const next = idx < 0 ? (delta > 0 ? list[0] : list[list.length - 1]) : list[(idx + delta + list.length) % list.length]
    try { next.focus?.() } catch {}
    return next
  }

  // 浮层内的键盘与输入事件不再冒泡到 Orca 页面，避免宿主的全局快捷键把焦点抢回输入框后浮层被关闭。
  function isolateKeys(node) {
    for (const type of ['keydown', 'keyup', 'keypress', 'input', 'beforeinput']) {
      node.addEventListener(type, (ev) => { ev.stopPropagation?.() })
    }
  }

  function getFlyoutLayout(popEl) {
    if (!popEl?.isConnected) return null
    const pr = popEl.getBoundingClientRect()
    const vw = typeof window.innerWidth === 'number' && window.innerWidth > 0 ? window.innerWidth : 1280
    const vh = typeof window.innerHeight === 'number' && window.innerHeight > 0 ? window.innerHeight : 800
    const popLeft = typeof pr.left === 'number' ? pr.left : parseInt(popEl.style.left || '200', 10)
    const popWidth = typeof pr.width === 'number' && pr.width > 0 ? pr.width : 311
    const popRight = typeof pr.right === 'number' && pr.right > 0 ? pr.right : popLeft + popWidth
    return H.computeFlyoutLayout({ popLeft, popRight, popWidth, vw, vh, flyW: 301, bottomPx: parseInt(popEl.style.bottom || '55', 10) })
  }

  function applyFlyoutLayout(popEl, flyoutEl) {
    const layout = getFlyoutLayout(popEl)
    if (!flyoutEl?.isConnected || !layout) return
    if (layout.mode === 'docked') { flyoutEl.setAttribute('data-docked', '1'); popEl.setAttribute('data-subview-hidden', '1') }
    else { flyoutEl.removeAttribute('data-docked'); popEl.removeAttribute('data-subview-hidden') }
    flyoutEl.style.left = `${layout.left}px`; flyoutEl.style.width = `${layout.width}px`
    flyoutEl.style.top = 'auto'; flyoutEl.style.bottom = `${layout.bottom}px`; flyoutEl.style.maxHeight = `${layout.maxHeight}px`
  }

  function applyPopoverLayout(popEl, triggerBtn, flyoutEl) {
    if (!popEl?.isConnected || !triggerBtn) return
    const tr = triggerBtn.getBoundingClientRect()
    if (!(tr.width > 0 || tr.height > 0) && popEl.style.bottom) return
    const vw = typeof window.innerWidth === 'number' && window.innerWidth > 0 ? window.innerWidth : 1280
    const vh = typeof window.innerHeight === 'number' && window.innerHeight > 0 ? window.innerHeight : 800
    popEl.style.left = `${Math.min(Math.max(9, Math.round(tr.left)), Math.max(9, vw - 311 - 11))}px`
    popEl.style.top = 'auto'
    popEl.style.bottom = `${Math.max(9, Math.round(vh - tr.top + 7))}px`
    popEl.style.maxHeight = `${Math.max(181, Math.round(tr.top - 17))}px`
    if (flyoutEl?.isConnected) applyFlyoutLayout(popEl, flyoutEl)
  }

  globalThis.__orcaPtModelPickerList = { makeEl, makeSvg, buildGroupNodes, moveFocus, isolateKeys, getFlyoutLayout, applyFlyoutLayout, applyPopoverLayout, CHECK_PATH }
})()
