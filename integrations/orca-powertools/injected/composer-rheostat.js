;(function initOrcaComposerRheostat() {
  let audio
  const KEY_COMMIT_DELAY_MS = 365

  function playDetent() {
    try {
      const Audio = globalThis.AudioContext || globalThis.webkitAudioContext
      if (!Audio) return
      audio ||= new Audio()
      if (audio.state === 'suspended') void audio.resume().catch(() => {})
      const click = audio.createOscillator(), gain = audio.createGain(), filter = audio.createBiquadFilter()
      const t = audio.currentTime
      click.type = 'triangle'
      click.frequency.setValueAtTime(420, t)
      click.frequency.exponentialRampToValueAtTime(170, t + 0.024)
      filter.type = 'lowpass'
      filter.frequency.value = 1100
      gain.gain.setValueAtTime(0.035, t)
      gain.gain.exponentialRampToValueAtTime(0.001, t + 0.028)
      click.connect(filter).connect(gain).connect(audio.destination)
      click.onended = () => { click.disconnect(); filter.disconnect(); gain.disconnect() }
      click.start(t)
      click.stop(t + 0.03)
    } catch {}
  }

  function el(tag, cls, copy) {
    const node = document.createElement(tag)
    node.className = cls
    if (tag === 'button') node.type = 'button'
    if (copy !== undefined) node.textContent = copy
    return node
  }

  function makeCoil() {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
    svg.setAttribute('class', 'pt-rheo-coil')
    svg.setAttribute('viewBox', '0 0 240 15')
    svg.setAttribute('preserveAspectRatio', 'none')
    svg.setAttribute('aria-hidden', 'true')
    const hatch = document.createElementNS('http://www.w3.org/2000/svg', 'path')
    hatch.setAttribute('d', Array.from({ length: 42 }, (_, i) => `M${i * 6 - 6} 15l7 -15`).join(' '))
    hatch.setAttribute('vector-effect', 'non-scaling-stroke')
    svg.appendChild(hatch)
    return svg
  }

  function createRheostatControl({ choices, value, config, onCommit, disabled = false, probeMode = false, note = '', error = '' }) {
    const root = el('div', 'pt-rheo')
    const singleLocked = choices.length <= 1
    const locked = disabled || singleLocked
    const style = config?.effortRheostatStyle === 'minimal' ? 'minimal' : 'rheostat'
    root.setAttribute('data-style', style)
    if (locked) root.setAttribute('data-disabled', '1')
    if (singleLocked) root.setAttribute('data-locked', '1')
    if (probeMode) root.setAttribute('data-probe', '1')
    const head = el('div', 'pt-rheo-head')
    const badge = el('span', 'pt-rheo-badge')
    head.append(el('span', '', '思考等级'), badge)
    const axis = el('div', 'pt-rheo-axis')
    const track = el('div', 'pt-rheo-track')
    const rail = el('div', 'pt-rheo-rail')
    rail.appendChild(el('div', 'pt-rheo-fill'))
    if (style === 'rheostat') rail.appendChild(makeCoil())
    track.append(rail, el('div', 'pt-rheo-wiper'))
    axis.appendChild(track)
    const labels = el('div', 'pt-rheo-labels')
    root.append(head, axis, labels)
    if (note) root.appendChild(el('div', 'pt-rheo-note', note))
    if (error) {
      const warning = el('div', 'pt-rheo-error', error)
      warning.setAttribute('role', 'status')
      root.appendChild(warning)
    }

    const max = Math.max(0, choices.length - 1)
    const baseIndex = singleLocked ? (choices.length === 1 ? 0 : -1) : choices.findIndex((choice) => choice.value === value)
    let active = baseIndex, preview = baseIndex, pointer = null, pending = false, keyTimer = 0, keyTarget = baseIndex, queued = -1
    const marks = choices.map((choice, index) => {
      const mark = el('button', 'pt-rheo-gear')
      mark.append(el('span', 'pt-rheo-tick'), el('span', '', choice.short || choice.label))
      mark.setAttribute('aria-label', choice.label)
      mark.tabIndex = -1
      mark.disabled = locked
      mark.style.setProperty('--pt-gear-position', singleLocked ? '50%' : `${max ? index / max * 100 : 0}%`)
      labels.appendChild(mark)
      return mark
    })
    track.tabIndex = locked ? -1 : 0
    track.setAttribute('role', 'slider')
    track.setAttribute('aria-label', singleLocked ? '思考等级滑动变阻器（已锁定）' : '思考等级滑动变阻器')
    track.setAttribute('aria-valuemin', '0')
    track.setAttribute('aria-valuemax', String(max))
    track.setAttribute('aria-disabled', String(locked))
    if (singleLocked) track.setAttribute('aria-readonly', 'true')

    const paint = (index, position = singleLocked ? 0.5 : (max ? Math.max(0, index) / max : 0)) => {
      const gear = choices[index]
      preview = index
      const warmth = max ? Math.max(0, index) / max : 0
      const tone = singleLocked
        ? 'var(--pt-muted)'
        : warmth <= 0.55
          ? `color-mix(in srgb, var(--pt-muted), var(--pt-warn) ${warmth / 0.55 * 100}%)`
          : `color-mix(in srgb, var(--pt-warn), var(--pt-accent) ${(warmth - 0.55) / 0.45 * 100}%)`
      // 悬停 / 方向键 / 拖动只是预览：徽标写明「预览」并换样式，和已生效的档位区分开。
      const previewing = !singleLocked && Boolean(gear) && index !== active
      const valueText = singleLocked ? (gear?.label ? `固定 ${gear.label}` : '自动') : (gear?.label || (probeMode ? '未确认' : '自动'))
      track.style.setProperty('--pt-rheo-pos', `${position * 100}%`)
      root.style.setProperty('--pt-rheo-tone', tone)
      root.setAttribute('data-indicated', String(Boolean(gear)))
      if (previewing) root.setAttribute('data-previewing', pending ? 'pending' : '1')
      else root.removeAttribute('data-previewing')
      badge.textContent = !previewing ? valueText : pending ? `切换中：${gear.label}` : `预览：${gear.label}`
      track.setAttribute('aria-valuenow', String(Math.max(0, index)))
      track.setAttribute('aria-valuetext', valueText)
      marks.forEach((mark, i) => mark.setAttribute('data-preview', String(i === index)))
    }

    const clearKeyTimer = () => { if (keyTimer) { window.clearTimeout(keyTimer); keyTimer = 0 } }
    const restingIndex = () => (keyTimer ? keyTarget : active)

    async function commit(index) {
      const gear = choices[index]
      if (locked || !gear) return
      if (pending) { queued = index; paint(index); return }
      if (index === active && !probeMode) { paint(active); return }
      pending = true
      paint(index)
      try {
        if (await onCommit(gear.value) === true) active = index
      } finally {
        pending = false
        const next = queued
        queued = -1
        if (next >= 0 && next !== active) void commit(next)
        else paint(restingIndex())
      }
    }

    // 方向键只移动预览；停顿 365ms 或按 Enter 才写入宿主，写入期间的按键排队到写入完成后提交。
    function previewByKey(index) {
      keyTarget = index
      paint(index)
      clearKeyTimer()
      if (index === active && !pending) return
      keyTimer = window.setTimeout(() => { keyTimer = 0; void commit(keyTarget) }, KEY_COMMIT_DELAY_MS)
    }

    function scrub(event) {
      const { left, width } = track.getBoundingClientRect()
      if (width <= 0) return
      const position = Math.max(0, Math.min(1, (event.clientX - left) / width))
      const index = Math.round(position * max)
      if (index !== preview && config?.effortRheostatSound === true) playDetent()
      paint(index, position)
    }

    track.addEventListener('pointerdown', (event) => {
      if (locked || pending || pointer !== null || event.button > 0) return
      clearKeyTimer()
      pointer = event.pointerId
      track.setAttribute('data-dragging', '1')
      track.focus?.()
      try { track.setPointerCapture?.(pointer) } catch {}
      scrub(event)
    })
    track.addEventListener('pointermove', (event) => { if (pointer === event.pointerId) scrub(event) })
    const endDrag = (event, shouldCommit) => {
      if (pointer === null || pointer !== event.pointerId) return
      pointer = null
      track.removeAttribute('data-dragging')
      if (shouldCommit) { scrub(event); void commit(preview) }
      else paint(active)
    }
    track.addEventListener('pointerup', (event) => endDrag(event, true))
    track.addEventListener('pointercancel', (event) => endDrag(event, false))
    track.addEventListener('lostpointercapture', (event) => endDrag(event, false))
    track.addEventListener('keydown', (event) => {
      if (locked || pointer !== null || event.altKey || event.ctrlKey || event.metaKey) return
      const from = keyTimer || pending ? Math.max(0, keyTarget) : Math.max(0, active)
      let next
      if (event.key === 'ArrowLeft') next = Math.max(0, from - 1)
      else if (event.key === 'ArrowRight') next = Math.min(max, from + 1)
      else if (event.key === 'Home') next = 0
      else if (event.key === 'End') next = max
      else if (event.key === 'Enter') {
        event.preventDefault()
        const target = keyTimer ? keyTarget : Math.max(0, preview)
        clearKeyTimer()
        void commit(target)
        return
      } else return
      event.preventDefault()
      if (next !== preview && config?.effortRheostatSound === true) playDetent()
      previewByKey(next)
    })
    marks.forEach((mark, index) => {
      mark.addEventListener('pointerenter', () => { if (!locked && !pending && pointer === null) paint(index) })
      mark.addEventListener('pointerleave', () => { if (!pending && pointer === null) paint(restingIndex()) })
      mark.addEventListener('click', () => {
        if (locked || pointer !== null) return
        clearKeyTimer()
        track.focus?.()
        if (index !== active && config?.effortRheostatSound === true) playDetent()
        void commit(index)
      })
    })
    paint(active)
    return root
  }

  function dispose() {
    if (!audio) return
    const ctx = audio
    audio = null
    try { void ctx.close?.()?.catch(() => {}) } catch {}
  }

  globalThis.__orcaPtRheostat = { createRheostatControl, dispose }
})()
