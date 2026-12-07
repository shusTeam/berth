;(function initWorkspaceUiSelect() {
  if (typeof globalThis === 'undefined') return

  function bindChevronMorph(svgNode) {
    const pathEl = svgNode?.querySelector('path')
    const A = [[6, 9], [12, 15], [18, 9]], B = [[6, 15], [12, 9], [18, 15]]
    let cur = 0, target = 0, raf = 0
    const fmt = (n) => n.toFixed(2).replace(/\.00$/, '')
    const draw = (t) => pathEl?.setAttribute('d', A.map((p, i) => `${i ? 'L' : 'M'} ${fmt(p[0] + (B[i][0] - p[0]) * t)} ${fmt(p[1] + (B[i][1] - p[1]) * t)}`).join(' '))
    draw(0)
    return (open) => {
      const next = open ? 1 : 0
      if (next === target && !raf) return
      target = next; if (raf && typeof cancelAnimationFrame === 'function') { cancelAnimationFrame(raf); raf = 0 }
      const reduce = typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches
      if (reduce || typeof performance === 'undefined' || typeof requestAnimationFrame !== 'function') { cur = target; draw(cur); return }
      const s = cur, t0 = performance.now()
      const step = (now) => {
        if (svgNode && svgNode.isConnected === false) { raf = 0; return }
        const r = Math.min(1, (now - t0) / 150)
        cur = s + (target - s) * (1 - Math.pow(1 - r, 3)); draw(cur)
        raf = r < 1 ? requestAnimationFrame(step) : 0
      }
      raf = requestAnimationFrame(step)
    }
  }

  function navMenuKey(event, items, item, owner, onEscape) {
    const idx = items.indexOf(item)
    if (event.key === 'ArrowDown' && idx >= 0 && idx + 1 < items.length) { event.preventDefault(); items[idx + 1].focus() }
    else if (event.key === 'ArrowUp') { event.preventDefault(); (idx > 0 ? items[idx - 1] : owner).focus() }
    else if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); onEscape(); owner.focus() }
  }

  function modelPicker(ui, label, models, value, onChange, inheritLabel) {
    const { el, field, icon } = ui
    let committedValue = String(value ?? ''), suppressFocusOpen = false
    const wrap = el('div', 'pt-ws-model-picker'), combo = el('div', 'pt-ws-combo-wrap')
    const input = field('input', label, committedValue), toggle = el('button', 'pt-ws-combo-toggle')
    const chevSvg = icon('chevron', 13), morphChevron = bindChevronMorph(chevSvg)
    toggle.setAttribute('aria-label', (label || '模型') + ' 选项'); toggle.setAttribute('aria-expanded', 'false')
    toggle.append(chevSvg)
    const choices = el('div', 'pt-ws-cat-list'); choices.setAttribute('role', 'listbox'); choices.hidden = true
    input.autocomplete = 'off'; input.placeholder = inheritLabel || '搜索模型或输入模型 ID'
    input.setAttribute('aria-haspopup', 'listbox'); input.setAttribute('aria-expanded', 'false')
    function syncOpenState(isOpen) {
      choices.hidden = !isOpen
      input.setAttribute('aria-expanded', isOpen ? 'true' : 'false')
      toggle.setAttribute('aria-expanded', isOpen ? 'true' : 'false')
      morphChevron(Boolean(isOpen))
      if (isOpen) wrap.setAttribute('data-open', '1')
      else wrap.removeAttribute('data-open')
    }
    const closeList = () => syncOpenState(false)
    function paint(filterByInput = false) {
      const raw = input.value.trim(), query = filterByInput ? raw.toLowerCase() : ''
      const matches = query
        ? models.filter((m) => [m.slug, m.displayName, m.group].some((w) => String(w ?? '').toLowerCase().includes(query)))
        : models
      const items = []
      if (inheritLabel) items.push(['', inheritLabel, ''])
      if (query && !models.some((m) => m.slug === raw)) items.push([raw, '使用输入的模型 ID', raw])
      for (const m of matches.slice(0, 60)) items.push([m.slug, m.displayName || m.slug, m.slug])
      const optionButtons = [], activeKey = filterByInput ? raw : committedValue
      choices.replaceChildren(...items.map(([slug, caption, detail]) => {
        const item = el('button', 'pt-ws-pick-row')
        item.setAttribute('role', 'option'); item.setAttribute('aria-selected', slug === activeKey ? 'true' : 'false')
        item.append(el('span', '', caption), el('small', 'pt-ws-desc', detail))
        item.addEventListener('click', () => { committedValue = slug; input.value = slug; closeList(); onChange(slug) })
        item.addEventListener('keydown', (e) => {
          suppressFocusOpen = true
          try { navMenuKey(e, optionButtons, item, input, () => { input.value = committedValue; closeList() }) }
          finally { suppressFocusOpen = false }
        })
        optionButtons.push(item)
        return item
      }))
      syncOpenState(items.length > 0)
    }
    choices.addEventListener('mousedown', (event) => event.preventDefault())
    toggle.addEventListener('mousedown', (event) => event.preventDefault())
    toggle.addEventListener('click', () => {
      if (!choices.hidden) closeList()
      else { paint(false); suppressFocusOpen = true; input.focus(); suppressFocusOpen = false }
    })
    input.addEventListener('focus', () => { if (!suppressFocusOpen) paint(false) })
    input.addEventListener('click', () => { if (choices.hidden) paint(false) })
    input.addEventListener('input', () => paint(true))
    input.addEventListener('keydown', (event) => {
      if (event.key === 'ArrowDown') { event.preventDefault(); if (choices.hidden) paint(false); choices.firstElementChild?.focus() }
      else if (event.key === 'Escape' && !choices.hidden) { event.preventDefault(); event.stopPropagation(); input.value = committedValue; closeList() }
      else if (event.key === 'Enter' && !event.isComposing) {
        event.preventDefault(); closeList()
        const slug = input.value.trim()
        if (slug || inheritLabel !== undefined) { committedValue = slug; onChange(slug) }
      }
    })
    wrap.addEventListener('focusout', (event) => { if (!wrap.contains(event.relatedTarget)) closeList() })
    combo.append(input, toggle); wrap.append(combo, choices)
    return wrap
  }

  function customSelect(ui, getRoot, label, options, value, onChange) {
    const { el, icon } = ui
    const entries = Array.isArray(options) ? options.map(([k, caption]) => [String(k ?? ''), String(caption ?? k ?? '')]) : []
    let currentValue = String(value ?? ''), isDisabled = false
    const wrap = el('div', 'pt-ws-select'), trigger = el('button', 'pt-ws-select-trigger')
    trigger.setAttribute('aria-label', label); trigger.setAttribute('aria-haspopup', 'listbox'); trigger.setAttribute('aria-expanded', 'false')
    const captionNode = el('span', 'pt-ws-select-label', ''), chevronWrap = el('span', 'pt-ws-select-chevron')
    const chevSvg = icon('chevron', 13), morphChevron = bindChevronMorph(chevSvg)
    chevronWrap.append(chevSvg); trigger.append(captionNode, chevronWrap)
    const list = el('div', 'pt-ws-select-list'); list.setAttribute('role', 'listbox'); list.setAttribute('aria-label', label); list.hidden = true
    const optionButtons = [], isOpen = () => !list.hidden
    function syncDisplay() {
      const matched = entries.find(([k]) => k === currentValue) || entries[0]
      captionNode.textContent = matched ? matched[1] : currentValue
      for (const btn of optionButtons) btn.setAttribute('aria-selected', btn.getAttribute('data-value') === currentValue ? 'true' : 'false')
    }
    function setOpen(next) {
      const show = !isDisabled && Boolean(next)
      list.hidden = !show; trigger.setAttribute('aria-expanded', show ? 'true' : 'false')
      morphChevron(show)
      if (show) wrap.setAttribute('data-open', '1'); else wrap.removeAttribute('data-open')
    }
    function setDisabled(next) {
      isDisabled = Boolean(next)
      if (isDisabled) { trigger.setAttribute('disabled', ''); wrap.setAttribute('data-disabled', '1'); setOpen(false) }
      else { trigger.removeAttribute('disabled'); wrap.removeAttribute('data-disabled') }
    }
    function choose(nextKey) {
      const next = String(nextKey ?? ''); setOpen(false)
      if (next !== currentValue) { currentValue = next; syncDisplay(); trigger.dispatchEvent(new Event('change', { bubbles: true })) }
      trigger.focus()
    }
    for (const [k, caption] of entries) {
      const option = el('button', 'pt-ws-select-opt'); option.setAttribute('role', 'option'); option.setAttribute('data-value', k)
      const checkWrap = el('span', 'pt-ws-select-check'); checkWrap.append(icon('check', 13))
      option.append(el('span', 'pt-ws-select-opt-text', caption), checkWrap)
      option.addEventListener('click', () => choose(k))
      option.addEventListener('keydown', (e) => navMenuKey(e, optionButtons, option, trigger, () => setOpen(false)))
      optionButtons.push(option); list.append(option)
    }
    syncDisplay(); list.addEventListener('mousedown', (event) => event.preventDefault()); trigger.addEventListener('change', () => onChange(currentValue))
    trigger.addEventListener('click', () => {
      if (isDisabled) return
      const willOpen = !isOpen()
      if (willOpen) {
        const rootNode = wrap.getRootNode?.() || getRoot?.() || document
        for (const other of rootNode.querySelectorAll?.('.pt-ws-select[data-open="1"]') || []) {
          if (other === wrap) continue
          if (typeof other.__ptClose === 'function') other.__ptClose()
          else {
            other.removeAttribute('data-open'); other.querySelector('.pt-ws-select-trigger')?.setAttribute('aria-expanded', 'false')
            const otherList = other.querySelector('.pt-ws-select-list'); if (otherList) otherList.hidden = true
          }
        }
      }
      setOpen(willOpen)
    })
    trigger.addEventListener('keydown', (event) => {
      if (isDisabled) return
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault(); if (!isOpen()) setOpen(true)
        ;(optionButtons.find((b) => b.getAttribute('aria-selected') === 'true') || optionButtons[0])?.focus()
      } else if (event.key === 'Escape' && isOpen()) { event.preventDefault(); event.stopPropagation(); setOpen(false) }
    })
    wrap.addEventListener('focusout', (event) => { if (!wrap.contains(event.relatedTarget)) setOpen(false) })
    wrap.__ptClose = () => setOpen(false)
    const bindProps = (target) => {
      Object.defineProperty(target, 'disabled', { configurable: true, get: () => isDisabled, set: setDisabled })
      Object.defineProperty(target, 'value', { configurable: true, get: () => currentValue, set: (v) => { const n = String(v ?? ''); if (n !== currentValue) { currentValue = n; syncDisplay() } } })
    }
    bindProps(wrap); bindProps(trigger)
    wrap.append(trigger, list)
    return wrap
  }

  globalThis.__orcaPtWsSelect = { bindChevronMorph, navMenuKey, modelPicker, customSelect }
})()
