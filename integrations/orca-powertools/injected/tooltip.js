;(function initOrcaPowertoolsTooltip() {
  if (typeof globalThis === 'undefined') return

  let activePop = null
  let activeHost = null
  let showTimer = 0
  let lastHideAt = 0
  const boundRoots = new Set()

  function hideNow() {
    if (showTimer) {
      clearTimeout(showTimer)
      showTimer = 0
    }
    if (activePop) {
      activePop.removeAttribute('data-open')
      activePop.remove()
      activePop = null
      lastHideAt = Date.now()
    }
    activeHost = null
  }

  function clampPosition(rect, width, height, place) {
    const pad = 9
    const gap = 7
    let left = rect.left + rect.width / 2 - width / 2
    let top = rect.bottom + gap
    if (place === 'top' || (place !== 'bottom' && top + height + pad > window.innerHeight && rect.top - height - gap > pad)) {
      top = rect.top - height - gap
    } else if (place === 'right') {
      left = rect.right + gap
      top = rect.top + rect.height / 2 - height / 2
    } else if (place === 'left') {
      left = rect.left - width - gap
      top = rect.top + rect.height / 2 - height / 2
    }
    left = Math.max(pad, Math.min(window.innerWidth - width - pad, left))
    top = Math.max(pad, Math.min(window.innerHeight - height - pad, top))
    return { left: Math.round(left), top: Math.round(top) }
  }

  function showForHost(host, getShadow) {
    if (!host || !host.isConnected) {
      hideNow()
      return
    }
    const text = (host.getAttribute('data-pt-tip') || '').trim()
    const shadow = getShadow()
    if (!text || !shadow) {
      hideNow()
      return
    }
    if (!activePop || !activePop.isConnected) {
      activePop = document.createElement('div')
      activePop.className = 'pt-tip-pop'
      activePop.setAttribute('role', 'tooltip')
      activePop.setAttribute('aria-hidden', 'true')
      shadow.appendChild(activePop)
    }
    activePop.textContent = text
    const r = host.getBoundingClientRect()
    if (r.width === 0 && r.height === 0) {
      hideNow()
      return
    }
    const measured = activePop.getBoundingClientRect()
    const w = Math.max(41, Math.min(311, Math.round(measured.width || text.length * 11 + 19)))
    const h = Math.max(21, Math.round(measured.height || 23))
    const pos = clampPosition(r, w, h, host.getAttribute('data-pt-tip-place') || 'top')
    activePop.style.left = `${pos.left}px`
    activePop.style.top = `${pos.top}px`
    activePop.setAttribute('data-open', 'true')
  }

  function install(rootNode, getShadow, isDisposed) {
    if (!rootNode || boundRoots.has(rootNode)) return
    boundRoots.add(rootNode)

    const onOver = (ev) => {
      if (isDisposed()) return
      const path = typeof ev.composedPath === 'function' ? ev.composedPath() : []
      let host = null
      for (const node of path) {
        if (node instanceof Element && node.hasAttribute('data-pt-tip')) {
          host = node
          break
        }
      }
      if (!host) {
        if (activeHost && !activeHost.contains(ev.target)) hideNow()
        return
      }
      if (host === activeHost && activePop?.isConnected) return
      if (showTimer) { clearTimeout(showTimer); showTimer = 0 }
      const wasOpen = Boolean(activePop?.isConnected)
      activeHost = host
      if (wasOpen) {
        showForHost(host, getShadow)
        return
      }
      const fastFollow = Date.now() - lastHideAt < 220
      showTimer = window.setTimeout(() => {
        showTimer = 0
        if (!isDisposed() && activeHost === host) showForHost(host, getShadow)
      }, fastFollow ? 25 : 145)
    }

    const onMove = (ev) => {
      if (!activeHost) return
      if (!activeHost.isConnected) {
        hideNow()
        return
      }
      const r = activeHost.getBoundingClientRect()
      if (ev.clientX < r.left - 3 || ev.clientX > r.right + 3 || ev.clientY < r.top - 3 || ev.clientY > r.bottom + 3) {
        hideNow()
      }
    }
    const scrollTimers = new Map()
    const markScrolling = (rawTarget) => {
      const target = rawTarget === document ? document.documentElement : rawTarget
      if (!target || typeof target.setAttribute !== 'function') return
      target.setAttribute('data-pt-scrolling', '1')
      const prev = scrollTimers.get(target)
      if (prev) clearTimeout(prev)
      scrollTimers.set(target, setTimeout(() => {
        scrollTimers.delete(target)
        target.removeAttribute?.('data-pt-scrolling')
      }, 720))
    }
    const onScroll = (ev) => {
      hideNow()
      markScrolling(ev?.target)
    }
    const onLeave = (ev) => {
      if (ev.target === rootNode || ev.target === document.documentElement || ev.target === activeHost) hideNow()
    }

    // 键盘聚焦（focus-visible）时同样显示提示，失焦即隐藏。
    const onFocusIn = (ev) => {
      if (isDisposed()) return
      const target = ev.target
      if (!(target instanceof Element) || !target.hasAttribute('data-pt-tip')) return
      let visible = false
      try { visible = target.matches(':focus-visible') } catch {}
      if (!visible) return
      activeHost = target
      showForHost(target, getShadow)
    }
    const onFocusOut = (ev) => { if (ev.target === activeHost) hideNow() }

    rootNode.addEventListener('focusin', onFocusIn, true)
    rootNode.addEventListener('focusout', onFocusOut, true)
    rootNode.addEventListener('pointerover', onOver, true)
    rootNode.addEventListener('pointermove', onMove, true)
    rootNode.addEventListener('pointerleave', onLeave, true)
    rootNode.addEventListener('mousedown', hideNow, true)
    rootNode.addEventListener('scroll', onScroll, true)
    rootNode.addEventListener('wheel', hideNow, { capture: true, passive: true })
    rootNode.addEventListener('keydown', hideNow, true)
    if (rootNode === document) window.addEventListener('blur', hideNow)

    return () => {
      boundRoots.delete(rootNode)
      for (const [node, timer] of scrollTimers) {
        clearTimeout(timer)
        node.removeAttribute?.('data-pt-scrolling')
      }
      scrollTimers.clear()
      rootNode.removeEventListener('focusin', onFocusIn, true)
      rootNode.removeEventListener('focusout', onFocusOut, true)
      rootNode.removeEventListener('pointerover', onOver, true)
      rootNode.removeEventListener('pointermove', onMove, true)
      rootNode.removeEventListener('pointerleave', onLeave, true)
      rootNode.removeEventListener('mousedown', hideNow, true)
      rootNode.removeEventListener('scroll', onScroll, true)
      rootNode.removeEventListener('wheel', hideNow, { capture: true })
      rootNode.removeEventListener('keydown', hideNow, true)
      if (rootNode === document) window.removeEventListener('blur', hideNow)
      hideNow()
    }
  }

  globalThis.__orcaPtTooltip = { install, hideNow }
})()
