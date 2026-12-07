;(function initWorkspaceUiKit() {
  // 工作台公共原语：浮动反馈、二次确认、忙碌态、空态、字段级错误与共享文案读取。
  // 页面只通过 ctx.ui 使用这些原语，不各自手写一套。
  const COPY = globalThis.__orcaPtCopy || {}
  const SUCCESS_MS = Number(COPY.feedback?.successMs) || 3500
  const CONFIRM_MS = Number(COPY.feedback?.confirmResetMs) || 5000
  const later = (fn, ms) => (typeof setTimeout === 'function' ? setTimeout(fn, ms) : 0)
  const cancelLater = (id) => { if (id && typeof clearTimeout === 'function') clearTimeout(id) }

  const KIT_CSS = `
    .pt-ws-toasts {
      position: absolute;
      right: 19px;
      bottom: 19px;
      z-index: 11;
      display: grid;
      justify-items: end;
      gap: 7px;
      max-width: min(421px, calc(100% - 39px));
      pointer-events: none;
    }
    .pt-ws-toast {
      display: flex;
      align-items: flex-start;
      gap: 9px;
      min-width: 0;
      padding: 7px 7px 7px 11px;
      border: 1px solid var(--pt-border);
      border-radius: 9px;
      corner-shape: squircle;
      background: var(--pt-surface);
      color: var(--pt-fg);
      box-shadow: 0 7px 23px color-mix(in srgb, var(--pt-fg) 17%, transparent);
      pointer-events: auto;
      overflow-wrap: anywhere;
      line-height: 1.5;
      animation: pt-toast-in 170ms cubic-bezier(.22, 1, .36, 1);
    }
    .pt-ws-toast::before {
      content: "";
      flex: none;
      width: 7px;
      height: 7px;
      margin-top: 7px;
      border-radius: 999px;
      background: currentColor;
    }
    .pt-ws-toast[data-tone="ok"] { color: var(--pt-ok); }
    .pt-ws-toast[data-tone="warn"] { color: var(--pt-warn); }
    .pt-ws-toast[data-tone="danger"] { color: var(--pt-danger); }
    .pt-ws-toast-text { flex: 1; min-width: 0; padding-top: 1px; color: var(--pt-fg); }
    .pt-ws-page .pt-ws-toast .pt-ws-icon-btn { width: 23px; height: 23px; color: var(--pt-muted); }
    @keyframes pt-toast-in { from { opacity: 0; transform: translateY(5px); } to { opacity: 1; transform: none; } }
    .pt-ws-confirm { display: inline-flex; align-items: center; gap: 5px; }
    .pt-ws-page .pt-btn[data-tone="danger"] { color: var(--pt-danger); border-color: color-mix(in srgb, var(--pt-danger) 41%, var(--pt-border)); }
    .pt-ws-page button[aria-busy="true"] { cursor: progress; }
    .pt-ws-page .pt-ws-icon-btn[aria-busy="true"] svg { animation: pt-busy-spin 900ms linear infinite; }
    .pt-ws-page .pt-btn:not(.pt-ws-icon-btn)[aria-busy="true"]::after {
      content: "";
      width: 9px;
      height: 9px;
      flex: none;
      border: 1px solid currentColor;
      border-right-color: transparent;
      border-radius: 999px;
      animation: pt-busy-spin 700ms linear infinite;
    }
    @keyframes pt-busy-spin { to { transform: rotate(360deg); } }
    .pt-ws-empty-state {
      display: grid;
      justify-items: center;
      gap: 9px;
      padding: 29px 15px;
      text-align: center;
      color: var(--pt-muted);
    }
    .pt-ws-empty-state .pt-ws-brand-icon { color: var(--pt-muted); background: var(--pt-subtle); }
    .pt-ws-empty-title { color: var(--pt-fg); font-weight: 600; }
    .pt-ws-field-error { color: var(--pt-danger); font-size: 11px; line-height: 1.45; overflow-wrap: anywhere; }
    .pt-ws-page [aria-invalid="true"] { border-color: var(--pt-danger); }
    @media (prefers-reduced-motion: reduce) {
      .pt-ws-toast { animation: none; }
      .pt-ws-page [aria-busy="true"] svg, .pt-ws-page [aria-busy="true"]::after { animation: none; }
    }
  `

  if (globalThis.__orcaPtStyles && typeof globalThis.__orcaPtStyles.SHADOW_CSS === 'string') {
    globalThis.__orcaPtStyles.SHADOW_CSS = `${globalThis.__orcaPtStyles.SHADOW_CSS}\n${KIT_CSS}`
  }

  /** 浮动反馈：成功类自动消失，错误类常驻并可关闭；不占正文布局。 */
  function createToaster(ui, getHost) {
    let stack = null
    const timers = new Map()
    function ensureStack() {
      const host = getHost()
      if (!host) return null
      if (!stack || stack.parentNode !== host) {
        stack = ui.el('div', 'pt-ws-toasts')
        stack.setAttribute('aria-live', 'polite')
        host.append(stack)
      }
      return stack
    }
    function drop(node) {
      cancelLater(timers.get(node))
      timers.delete(node)
      node.remove()
    }
    function show(text, tone = 'ok') {
      const message = String(text || '').trim()
      if (!message) { clear((node) => node.getAttribute('data-tone') !== 'danger'); return }
      const root = ensureStack()
      if (!root) return
      for (const node of [...root.children]) if (node.getAttribute('data-text') === message) drop(node)
      const node = ui.el('div', 'pt-ws-toast')
      node.setAttribute('data-tone', tone)
      node.setAttribute('data-text', message)
      node.setAttribute('role', tone === 'danger' ? 'alert' : 'status')
      node.append(ui.el('span', 'pt-ws-toast-text', message), ui.button('关闭提示', () => drop(node), { glyph: 'close' }))
      root.append(node)
      while (root.children.length > 3) drop(root.firstElementChild)
      if (tone !== 'danger') timers.set(node, later(() => drop(node), tone === 'warn' ? SUCCESS_MS * 2 : SUCCESS_MS))
    }
    function clear(filter = () => true) {
      if (!stack) return
      for (const node of [...stack.children]) if (filter(node)) drop(node)
    }
    function dispose() {
      clear()
      stack?.remove()
      stack = null
    }
    return { show, clear, dispose }
  }

  /** 忙碌态：同一按钮执行期间忽略重复点击，结束后无条件复位，不依赖页面代数。 */
  async function runBusy(trigger, task) {
    if (!trigger || trigger.getAttribute('aria-busy') === 'true') return undefined
    trigger.setAttribute('aria-busy', 'true')
    trigger.disabled = true
    try { return await task() }
    finally {
      trigger.removeAttribute('aria-busy')
      trigger.disabled = false
    }
  }

  /** 二次确认：首次点击变为「确认…」并出现「取消」，5 秒无操作自动复位。 */
  function confirmButton(ui, label, onConfirm, { confirmLabel, ghost = true } = {}) {
    const wrap = ui.el('span', 'pt-ws-confirm')
    let timer = 0
    const reset = () => {
      cancelLater(timer)
      timer = 0
      trigger.removeAttribute('data-confirm')
      trigger.removeAttribute('data-tone')
      trigger.textContent = label
      cancel.hidden = true
    }
    const trigger = ui.button(label, async () => {
      if (trigger.getAttribute('data-confirm') !== '1') {
        trigger.setAttribute('data-confirm', '1')
        trigger.setAttribute('data-tone', 'danger')
        trigger.textContent = confirmLabel || '确认' + label
        cancel.hidden = false
        timer = later(reset, CONFIRM_MS)
        return
      }
      cancelLater(timer)
      await runBusy(trigger, async () => { await onConfirm() })
      if (trigger.isConnected) reset()
    }, { ghost })
    const cancel = ui.button('取消', reset, { ghost: true })
    cancel.hidden = true
    wrap.append(trigger, cancel)
    return wrap
  }

  /** 空态：说明原因并给出下一步操作。 */
  function emptyState(ui, { icon = 'search', title, text, action } = {}) {
    const box = ui.el('div', 'pt-ws-empty-state')
    const mark = ui.el('span', 'pt-ws-brand-icon')
    mark.append(ui.icon(icon, 17))
    box.append(mark)
    if (title) box.append(ui.el('span', 'pt-ws-empty-title', title))
    if (text) box.append(ui.el('span', 'pt-ws-desc', text))
    if (action) box.append(ui.button(action[0], action[1], { primary: Boolean(action[2]) }))
    return box
  }

  /** 字段级错误：错误显示在控件所在表单项内，传空字符串清除。 */
  function fieldError(ui, control, message) {
    const field = control?.closest?.('.pt-ws-form-field') || control?.parentElement
    if (!field) return
    let slot = field.querySelector(':scope > .pt-ws-field-error')
    if (!message) {
      slot?.remove()
      control.removeAttribute?.('aria-invalid')
      return
    }
    if (!slot) {
      slot = ui.el('span', 'pt-ws-field-error')
      slot.setAttribute('role', 'alert')
      field.append(slot)
    }
    slot.textContent = message
    control.setAttribute?.('aria-invalid', 'true')
  }

  const pick = (table, key) => (table && Object.hasOwn(table, key) ? table[key] : undefined)
  const copy = {
    raw: COPY,
    unknown: COPY.unknown || '未知',
    defaultLabel: (actual) => {
      const v = String(actual ?? '').trim()
      return v ? `${COPY.defaultOf || '默认'}（${v}）` : COPY.defaultOf || '默认'
    },
    effort: (value) => pick(COPY.effort, String(value ?? '').trim()) || String(value ?? '').trim() || COPY.unknown || '未知',
    pace: (status) => pick(COPY.pace, status) || { label: COPY.unknown || '未知', tone: 'muted' },
    routeRole: (role) => pick(COPY.routeRole, role) || '',
    scope: (scope) => pick(COPY.reviewScope, scope) || scope,
    verdict: (verdict) => pick(COPY.reviewVerdict, verdict) || { label: verdict || COPY.unknown || '未知', tone: 'muted' },
    reviewStatus: (status) => pick(COPY.reviewStatus, status) || status,
    agentSource: (source) => pick(COPY.agentSource, source) || source,
    telemetrySource: (source) => pick(COPY.telemetrySource, source) || source,
    protocol: (protocol) => pick(COPY.protocol, protocol) || protocol
  }

  globalThis.__orcaPtWsKit = { createToaster, runBusy, confirmButton, emptyState, fieldError, copy }
})()
