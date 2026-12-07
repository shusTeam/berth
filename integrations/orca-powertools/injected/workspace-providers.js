;(function initWorkspaceProviders() {
  // 供应商列表：卡片显示名称、协议、地址、额度结论、密钥状态与模型数，行内启用、测试、编辑、复制、删除与拖拽排序。
  // 写操作立即返回最新列表；快照推送可能稍晚到，期间以写操作返回的列表为准。
  const local = { list: null, at: 0 }
  const view = { root: null, rerender: null }
  const testResults = new Map()
  let flashId = ''
  let dragId = ''

  const LIST_CSS = `
    .pt-ws-prov-list { display: grid; gap: 9px; }
    .pt-ws-prov-card { display: grid; gap: 7px; transition: border-color var(--pt-motion), box-shadow var(--pt-motion); }
    .pt-ws-page .pt-ws-prov-card[data-flash="1"] { border-color: var(--pt-accent); box-shadow: 0 0 0 1px color-mix(in srgb, var(--pt-accent) 41%, transparent); }
    .pt-ws-page .pt-ws-prov-card[data-drop="1"] { border-style: dashed; border-color: var(--pt-accent); }
    .pt-ws-prov-card[data-enabled="0"] .pt-ws-prov-name { color: var(--pt-muted); }
    .pt-ws-prov-row { display: flex; align-items: center; gap: 7px 9px; min-width: 0; flex-wrap: wrap; }
    .pt-ws-prov-row > .pt-ws-prov-ident { flex: 1 1 221px; }
    .pt-ws-prov-ident { display: flex; align-items: center; flex-wrap: wrap; gap: 5px 7px; min-width: 0; }
    .pt-ws-prov-name { overflow-wrap: anywhere; }
    .pt-ws-page .pt-ws-prov-grip { cursor: grab; color: var(--pt-muted); }
    .pt-ws-prov-meta { display: flex; align-items: center; flex-wrap: wrap; gap: 3px 13px; min-width: 0; padding-left: 37px; }
    .pt-ws-prov-url { display: inline-flex; align-items: center; gap: 3px; min-width: 0; }
    .pt-ws-page .pt-ws-prov-url .pt-ws-icon-btn { width: 23px; height: 23px; color: var(--pt-muted); }
    .pt-ws-prov-card .pt-ws-toggle { width: auto; }
  `
  if (globalThis.__orcaPtStyles && typeof globalThis.__orcaPtStyles.SHADOW_CSS === 'string') {
    globalThis.__orcaPtStyles.SHADOW_CSS = `${globalThis.__orcaPtStyles.SHADOW_CSS}\n${LIST_CSS}`
  }

  const fingerprint = (list) => list.map((item) => item.id + ':' + item.updatedAt + ':' + item.enabled).join('|')

  /** 快照带上与写操作一致的列表（或已明显更新）后才回到快照为准。 */
  function currentProviders(snap) {
    const fromSnap = Array.isArray(snap?.providers) ? snap.providers : []
    if (!local.list) return fromSnap
    const stamp = Number(snap?.updatedAt) || 0
    if (stamp > local.at && (fingerprint(fromSnap) === fingerprint(local.list) || stamp - local.at > 20000)) {
      local.list = null
      return fromSnap
    }
    return local.list
  }

  function acceptList(providers) {
    if (!Array.isArray(providers)) return
    local.list = providers
    local.at = Date.now()
  }

  function refreshView() {
    if (view.root?.isConnected) view.rerender?.()
  }

  function quotaLine(snap, provider) {
    const card = snap?.telemetry?.quotas?.find?.((item) => item.id === 'custom:' + provider.id)
    if (!card) return null
    if (card.error) return [card.error, 'danger']
    if (card.balanceText) return ['余额 ' + card.balanceText, 'ok']
    const remaining = (card.windows || []).map((win) => win.remainingPercent).filter(Number.isFinite)
    if (remaining.length) return ['剩余 ' + Math.min(...remaining) + '%', 'ok']
    return card.usageSummaryText ? [card.usageSummaryText, 'muted'] : null
  }

  function keyStatus(provider) {
    if (provider.hasApiKey) return ['已存密钥', 'ok']
    if (provider.apiKeyMissing) return ['密钥丢失，请重新填写', 'danger']
    return ['无密钥', 'muted']
  }

  function renderProvidersTab(root, ctx) {
    const { ui, snap, providerDraft: draft, callRpc, notify, rerender, resetDraft, editProvider } = ctx
    const { el, button } = ui
    view.root = root
    view.rerender = rerender
    const providers = currentProviders(snap)
    const helpers = {
      ...ctx, providers, refreshView,
      onSaved(res, editRev, inputRev) {
        acceptList(res.providers)
        flashId = res.provider?.id || ''
        const sameDraft = draft.editRev === editRev
        const hasChanges = sameDraft && draft.inputRev !== inputRev
        if (hasChanges && !draft.id && flashId) {
          draft.id = flashId
          draft.clientRequestId = ''
        }
        if (sameDraft && !hasChanges) resetDraft()
        notify(hasChanges ? ui.copy.raw.provider.savedWithDraft : ui.copy.raw.provider.saved)
        refreshView()
      },
      async removeProvider(provider) {
        const res = await callRpc('providers.delete', { id: provider.id }, { local: true })
        if (!res?.ok) { notify(res?.error || '删除失败', 'danger'); return }
        acceptList(res.providers)
        testResults.delete(provider.id)
        if (draft.open && draft.id === provider.id) resetDraft()
        notify('已删除供应商')
        refreshView()
      },
      async clearKey(provider) {
        const res = await callRpc('providers.upsert', { id: provider.id, name: provider.name, protocol: provider.protocol,
          baseUrl: provider.baseUrl, clearApiKey: true }, { local: true })
        if (res?.ok !== true || res.provider?.id !== provider.id || res.provider.hasApiKey !== false) {
          notify(res?.error || ui.copy.raw.provider.clearKeyFailed, 'danger')
          return
        }
        acceptList(res.providers)
        notify(ui.copy.raw.provider.keyCleared)
        refreshView()
      }
    }

    const known = Boolean(local.list) || Array.isArray(snap?.providers)
    if (known && draft.open && draft.id && !providers.some((item) => item.id === draft.id)) {
      resetDraft()
      notify('正在编辑的供应商已被删除', 'warn')
    }
    if (draft.open) {
      globalThis.__orcaPtWsProviderForm.renderEditor(root, helpers)
      return
    }

    const header = el('div', 'pt-ws-card-head')
    const actions = el('div', 'pt-ws-actions')
    const importBtn = button('导入 Agy', () => ui.runBusy(importBtn, async () => {
      const res = await callRpc('providers.importAgy', {}, { local: true })
      if (!res?.ok) { notify(res?.error || '导入失败', 'danger'); return }
      acceptList(res.providers)
      const skipped = Array.isArray(res.skipped) ? res.skipped : []
      if (res.reason && !res.importedCount && !skipped.length) notify(res.reason, 'warn')
      else {
        const reasons = skipped.slice(0, 3).map((item) => item.name + '（' + item.reason + '）').join('、')
        notify('已导入 ' + res.importedCount + ' 个' + (skipped.length ? '，跳过 ' + skipped.length + ' 个：' + reasons + (skipped.length > 3 ? ' 等' : '') : ''),
          skipped.length ? 'warn' : 'ok')
      }
      refreshView()
    }))
    actions.append(importBtn)
    if (providers.length) actions.append(button('添加供应商', () => { editProvider(); rerender() }, { primary: true }))
    const heading = el('div', 'pt-ws-copy')
    heading.append(el('h2', '', '自定义供应商'), el('span', 'pt-ws-desc', '接入 API 密钥后，在额度页补齐余额与用量'))
    header.append(heading, actions)
    root.append(header)

    if (!providers.length) {
      const empty = el('section', 'pt-card')
      empty.append(ui.emptyState({ icon: 'plug', title: '还没有自定义供应商', text: '从中转平台或模型厂商预设添加，测试连接和获取模型都可以稍后再做',
        action: ['添加供应商', () => { editProvider(); rerender() }, true] }))
      root.append(empty)
      return
    }
    const list = el('div', 'pt-ws-prov-list')
    for (const provider of providers) list.append(providerCard(provider))
    root.append(list)
    if (flashId) {
      const id = flashId
      flashId = ''
      if (typeof setTimeout === 'function') {
        setTimeout(() => { for (const node of list.children) if (node.getAttribute('data-provider') === id) node.removeAttribute('data-flash') }, 2500)
      }
      for (const node of list.children) if (node.getAttribute('data-provider') === id) node.setAttribute('data-flash', '1')
    }

    async function reorder(ids) {
      const byId = new Map(providers.map((item) => [item.id, item]))
      const previous = providers
      acceptList(ids.map((id) => byId.get(id)).filter(Boolean))
      refreshView()
      const res = await callRpc('providers.reorder', { ids }, { local: true })
      if (res?.ok) acceptList(res.providers)
      else { acceptList(previous); notify(res?.error || '排序保存失败', 'danger') }
      refreshView()
    }
    function moveTo(id, targetId) {
      const ids = providers.map((item) => item.id).filter((item) => item !== id)
      const at = ids.indexOf(targetId)
      if (at < 0 || id === targetId) return
      const from = providers.findIndex((item) => item.id === id)
      const to = providers.findIndex((item) => item.id === targetId)
      ids.splice(from < to ? at + 1 : at, 0, id)
      void reorder(ids)
    }
    function moveBy(id, delta) {
      const ids = providers.map((item) => item.id)
      const from = ids.indexOf(id)
      const to = from + delta
      if (from < 0 || to < 0 || to >= ids.length) return
      ids.splice(from, 1)
      ids.splice(to, 0, id)
      void reorder(ids)
    }

    function providerCard(provider) {
      const card = el('section', 'pt-card pt-ws-prov-card')
      card.setAttribute('data-provider', provider.id)
      card.setAttribute('data-enabled', provider.enabled ? '1' : '0')
      const row = el('div', 'pt-ws-prov-row')
      const grip = button('拖动排序，或用上下方向键移动', () => undefined, { glyph: 'grip' })
      grip.className += ' pt-ws-prov-grip'
      grip.draggable = true
      grip.setAttribute('draggable', 'true')
      grip.addEventListener('dragstart', (event) => {
        dragId = provider.id
        event.dataTransfer?.setData?.('text/plain', provider.id)
        if (event.dataTransfer) event.dataTransfer.effectAllowed = 'move'
      })
      grip.addEventListener('dragend', () => { dragId = '' })
      grip.addEventListener('keydown', (event) => {
        const delta = { ArrowUp: -1, ArrowDown: 1 }[event.key]
        if (!delta) return
        event.preventDefault?.()
        moveBy(provider.id, delta)
      })
      card.addEventListener('dragover', (event) => {
        if (!dragId || dragId === provider.id) return
        event.preventDefault?.()
        card.setAttribute('data-drop', '1')
      })
      card.addEventListener('dragleave', () => card.removeAttribute('data-drop'))
      card.addEventListener('drop', (event) => {
        event.preventDefault?.()
        card.removeAttribute('data-drop')
        const source = dragId || event.dataTransfer?.getData?.('text/plain') || ''
        dragId = ''
        if (source) moveTo(source, provider.id)
      })

      const ident = el('div', 'pt-ws-prov-ident')
      const protocolBadge = el('span', 'pt-ws-badge', ui.copy.protocol(provider.protocol))
      protocolBadge.setAttribute('data-tone', 'muted')
      const [keyText, keyTone] = keyStatus(provider)
      const keyBadge = el('span', 'pt-ws-badge pt-ws-status', keyText)
      keyBadge.setAttribute('data-tone', keyTone)
      ident.append(el('h3', 'pt-ws-prov-name', provider.name), protocolBadge, keyBadge)
      const tested = testResults.get(provider.id)
      if (tested) {
        const badge = el('span', 'pt-ws-badge', tested.text)
        badge.setAttribute('data-tone', tested.ok ? 'ok' : 'danger')
        ident.append(badge)
      }

      const toggle = ui.switchControl('启用 ' + provider.name, provider.enabled, (on) => ui.runBusy(toggle, async () => {
        toggle.setAttribute('aria-checked', String(on))
        const res = await callRpc('providers.upsert', { id: provider.id, name: provider.name, protocol: provider.protocol,
          baseUrl: provider.baseUrl, enabled: on }, { local: true })
        if (!res?.ok) { toggle.setAttribute('aria-checked', String(!on)); notify(res?.error || '切换失败', 'danger'); return }
        acceptList(res.providers)
        refreshView()
      }), true)
      const test = button('测试连接', () => ui.runBusy(test, async () => {
        const res = await callRpc('providers.test', { id: provider.id, protocol: provider.protocol, baseUrl: provider.baseUrl }, { local: true })
        testResults.set(provider.id, res?.ok
          ? { ok: true, text: res.latencyMs + ' ms' }
          : { ok: false, text: res?.error || '连接失败' })
        refreshView()
      }), { glyph: 'plug' })
      const edit = button('编辑', () => { editProvider(provider); rerender() }, { ghost: true })
      const copy = button('复制为新供应商', () => {
        editProvider({ ...provider, id: '', name: provider.name + ' 副本' })
        rerender()
      }, { glyph: 'copy' })
      const remove = ui.confirmButton('删除', () => helpers.removeProvider(provider), { confirmLabel: '确认删除' })
      row.append(grip, ident, toggle, test, edit, copy, remove)

      const meta = el('div', 'pt-ws-prov-meta pt-ws-desc')
      const urlBox = el('span', 'pt-ws-prov-url')
      urlBox.append(el('span', 'pt-ws-provider-url pt-ws-num', provider.baseUrl), button('复制地址', async () => {
        const clipboard = globalThis.navigator?.clipboard
        try {
          if (typeof clipboard?.writeText !== 'function') throw new Error('clipboard unavailable')
          await clipboard.writeText(provider.baseUrl)
          notify('已复制地址')
        } catch { notify('复制失败，请手动选择地址', 'warn') }
      }, { glyph: 'copy' }))
      const modelCount = provider.models?.length || 0
      meta.append(urlBox, el('span', '', modelCount ? modelCount + ' 个模型' : '未指定模型'))
      const quota = quotaLine(snap, provider)
      if (quota) {
        const node = el('span', '', quota[0])
        node.setAttribute('data-tone', quota[1])
        meta.append(node)
      }
      card.append(row, meta)
      return card
    }
  }

  globalThis.__orcaPtWsProviders = { renderProvidersTab }
})()
