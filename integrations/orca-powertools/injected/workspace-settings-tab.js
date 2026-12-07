;(function initWorkspaceSettings() {
  const ITEMS = globalThis.__orcaPtWsSettingsItems
  // 瞬时状态（确认中的方案、待确认的导入、撤销入口）：关闭工作台时复位
  let presetPending = '', presetUndo = null, importPending = null
  // 用户输入（搜索词、代理草稿、试译文本）：关闭工作台不清空
  let query = '', manualOpen = false, manualText = '', translation = '', translationFailed = false
  let proxySecret = '', proxyHost, proxyBaseline, authOpen = false

  function onClose() {
    presetPending = ''
    presetUndo = importPending = null
  }

  function renderSettingsTab(root, ctx) {
    const { ui, snap, callRpc, notify, settingsCat, setSettingsCat } = ctx
    const { el, button, field, icon, segmented, select, slidingTabs, switchControl, modelPicker, tip, copy } = ui
    const live = () => ctx.getConfig()
    const nav = el('div', 'pt-ws-settings-nav pt-ws-card-head')
    const results = el('div', 'pt-ws-stack')
    results.setAttribute('aria-live', 'polite')
    const searchWrap = el('div', 'pt-ws-search-wrap')
    const search = field('input', '搜索设置', query)
    search.type = 'search'
    search.placeholder = '搜索设置'
    const clear = button('清除搜索', clearSearch, { glyph: 'close' })
    const tabs = slidingTabs('设置分类', ITEMS.categories, (value) => {
      setSettingsCat(value)
      query = search.value = ''
      paint(value)
    })
    searchWrap.append(icon('search'), search, clear)
    nav.append(tabs.list, searchWrap)
    root.append(nav, results)
    search.addEventListener('input', () => {
      query = search.value
      paint(activeCategory)
    })
    search.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape' || event.isComposing || !query) return
      event.preventDefault()
      event.stopPropagation()
      clearSearch()
    })
    let activeCategory = ITEMS.categories.some(([id]) => id === settingsCat) ? settingsCat : 'appearance'
    function clearSearch() {
      query = search.value = ''
      paint(activeCategory)
      search.focus()
    }

    // 开关与分段选择一律就地保存，不整页重绘，搜索框与滚动位置保持不动
    function patch(key, value) {
      const done = callRpc('updateSettings', { [key]: value }, { inPlace: true })
      syncDeps()
      return done.then((result) => { syncDeps(); return result })
    }

    function actionRow(...children) {
      const wrap = el('div', 'pt-ws-actions')
      wrap.append(...children)
      return wrap
    }

    function textBlock(entry) {
      const text = el('span', 'pt-ws-setting-text')
      text.append(el('span', 'pt-ws-label', entry.label))
      if (entry.desc) text.append(el('span', 'pt-ws-desc', entry.desc))
      if (entry.parent) {
        const hint = el('span', 'pt-ws-desc pt-ws-setting-hint', '需先开启「' + ITEMS.labelOf(entry.parent) + '」')
        hint.hidden = true
        text.append(hint)
      }
      return text
    }

    function switchRow(entry) {
      const control = switchControl(entry.label, Boolean(live()[entry.key]), (value) => void patch(entry.key, value))
      const track = control.children[control.children.length - 1]
      control.replaceChildren(textBlock(entry), track)
      control.setAttribute('aria-label', entry.label)
      control.setAttribute('data-setting-key', entry.key)
      return control
    }

    function choiceRow(entry) {
      return customRow(entry, segmented(entry.label, entry.options, live()[entry.key] ?? entry.fallback, (value) => void patch(entry.key, value)))
    }

    function customRow(entry, control) {
      const row = el('div', 'pt-ws-card-head pt-ws-setting-item')
      row.append(textBlock(entry), control)
      return row
    }

    // 父项关闭时子项禁用，并就地说明原因
    function syncDeps() {
      const cfg = live()
      for (const row of results.querySelectorAll('[data-pt-parent]')) {
        const off = !cfg[row.getAttribute('data-pt-parent')]
        if (off) row.setAttribute('data-disabled', '1')
        else row.removeAttribute('data-disabled')
        for (const control of row.querySelectorAll('button')) control.disabled = off
        const hint = row.querySelector('.pt-ws-setting-hint')
        if (hint) hint.hidden = !off
      }
    }

    function changeList(changes) {
      const list = el('div', 'pt-ws-change-list')
      for (const change of changes) {
        const row = el('div', 'pt-ws-change-row')
        row.append(el('span', 'pt-ws-label', ITEMS.labelOf(change.key)),
          el('span', 'pt-ws-desc', ITEMS.valueText(change.key, change.from, copy) + ' → ' + ITEMS.valueText(change.key, change.to, copy)))
        list.append(row)
      }
      return list
    }

    function rolesManagerRow(entry) {
      const box = el('div', 'pt-ws-stack')
      globalThis.__orcaPtWsSettingsRoles?.renderRolesManager?.(box, ctx, entry)
      return box
    }

    function rolesFileRow(entry) {
      const info = snap?.roles
      const ok = Boolean(info && !info.error && info.filePath)
      const badge = el('span', 'pt-ws-status pt-ws-badge', info?.error ? '配置异常' : ok ? '已就绪' : '待加载')
      badge.setAttribute('data-tone', info?.error ? 'danger' : ok ? 'ok' : 'muted')
      tip(badge, info?.error ? '读取异常：' + info.error : ok ? '单真源版本 ' + (info.revision || 0) : '未找到 agent-roles.json')
      const reset = ui.confirmButton('重置为内置角色', async () => {
        const result = await callRpc('roles.reset', {})
        if (result && result.ok !== false) notify('已重置为内置角色配置')
      }, { confirmLabel: '确认重置角色配置' })
      const wrap = el('div', 'pt-ws-stack')
      wrap.append(customRow(entry, actionRow(badge, reset)), el('code', 'pt-ws-desc', info?.filePath || '~/.config/orca-powertools/agent-roles.json'))
      return wrap
    }

    function presetEditor(entry) {
      const wrap = el('div', 'pt-ws-stack')
      const choices = actionRow(...Object.entries(ITEMS.presets).map(([id, preset]) =>
        button(preset.label, () => { presetPending = presetPending === id ? '' : id; paintPending() }, { primary: id === 'recommended' })))
      const box = el('div', 'pt-ws-stack')
      wrap.append(customRow(entry, choices), box)
      function paintPending() {
        box.replaceChildren()
        const preset = ITEMS.presets[presetPending]
        if (preset) {
          const changes = ITEMS.diff(live(), preset.values)
          const cancel = button('取消', () => { presetPending = ''; paintPending() }, { ghost: true })
          const apply = button('应用', () => ui.runBusy(apply, () => applyPreset(preset, changes)), { primary: true })
          if (changes.length) box.append(el('span', 'pt-ws-label', preset.label + '将改变 ' + changes.length + ' 项：'), changeList(changes), actionRow(apply, cancel))
          else box.append(actionRow(el('span', 'pt-ws-desc', '当前设置已与' + preset.label + '一致'), cancel))
        } else if (presetUndo) {
          const undo = button('撤销', () => ui.runBusy(undo, undoPreset))
          box.append(actionRow(el('span', 'pt-ws-desc', '已应用' + presetUndo.label + '，可恢复为应用前的设置'), undo))
        }
        box.hidden = !box.children.length
      }
      paintPending()
      return wrap
    }
    async function applyPreset(preset, changes) {
      presetPending = ''
      presetUndo = { label: preset.label, values: Object.fromEntries(changes.map((c) => [c.key, c.from])) }
      const result = await callRpc('updateSettings', Object.fromEntries(changes.map((c) => [c.key, c.to])),
        { successMessage: '已应用' + preset.label + '，可在「界面方案」里撤销' })
      if (result?.ok === false) { presetUndo = null; ctx.rerender() }
    }
    async function undoPreset() {
      const values = presetUndo?.values || {}
      presetUndo = null
      await callRpc('updateSettings', values, { successMessage: '已撤销，恢复为应用前的设置' })
    }

    function connectionRow(entry) {
      const cdp = snap?.cdp
      const state = el('span', 'pt-ws-status pt-ws-badge', cdp?.connected ? '已连接 Orca 页面 ' + (cdp.mountedCount ?? 0) + ' 个' : '未连接')
      state.setAttribute('data-tone', cdp?.connected ? 'ok' : 'muted')
      tip(state, cdp?.connected ? '调试端口 ' + (cdp.port || copy.unknown) + '，共发现 ' + (cdp.pageCount ?? 0) + ' 个页面'
        : cdp?.lastError || '还没有连接到 Orca 的调试通道，可先修补调试快捷方式')
      const reconnect = button('重新连接', () => ui.runBusy(reconnect, async () => {
        const result = await callRpc('cdp.reconnect', {})
        if (result && result.ok !== false) notify('已重新扫描 Orca 页面')
      }))
      return customRow(entry, actionRow(state, reconnect))
    }

    function shortcutRow(entry) {
      const patched = Boolean(snap?.cdp?.shortcutPatched)
      const state = el('span', 'pt-ws-status pt-ws-badge', patched ? '已修补' : '未修补')
      state.setAttribute('data-tone', patched ? 'ok' : 'muted')
      const run = (op, input, fallback) => async () => {
        const result = await callRpc(op, input)
        if (result && result.ok !== false) notify(result.message || fallback)
      }
      return customRow(entry, actionRow(state,
        ui.confirmButton('修补快捷方式', run('cdp.patchShortcut', { apply: true }, '已修补快捷方式，重启 Orca 后生效'), { confirmLabel: '确认修改快捷方式（需重启 Orca）' }),
        ui.confirmButton('恢复快捷方式', run('cdp.restoreShortcut', {}, '已恢复原始快捷方式，重启 Orca 后生效'), { confirmLabel: '确认恢复原始快捷方式' })))
    }

    function catalogRow(entry) {
      const refresh = button('刷新模型目录', () => ui.runBusy(refresh, async () => {
        const result = await callRpc('models.catalog', { force: true })
        if (result && result.ok !== false) notify('已刷新模型目录，共 ' + (Array.isArray(result.models) ? result.models.length : 0) + ' 个模型')
      }))
      return customRow(entry, refresh)
    }

    function cacheRow(entry) {
      const purge = button('清除翻译缓存', () => ui.runBusy(purge, async () => {
        const result = await callRpc('translate.clearCache', {}, { local: true })
        if (!result || result.ok === false) notify(result?.error || '清除翻译缓存失败', 'danger')
        else notify('已清除 ' + (result.clearedCount ?? 0) + ' 条翻译缓存')
      }))
      return customRow(entry, purge)
    }

    function proxyEditor(entry) {
      const wrap = el('div', 'pt-ws-stack')
      const cfg = live()
      const mode = cfg.proxyMode || 'auto'
      const hasCreds = Boolean(snap?.proxy?.hasCredentials)
      const liveHost = cfg.customProxyUrl || ''
      if (proxyBaseline !== liveHost) { proxyBaseline = liveHost; proxyHost = liveHost }
      const modeField = el('div', 'pt-ws-form-field')
      const modes = segmented('代理模式', [['auto', '自动探测'], ['custom', '自定义'], ['direct', '直连']], mode, (value) => {
        customBox.hidden = value !== 'custom'
        void patch('proxyMode', value)
      })
      modeField.append(customRow(entry, modes))
      // 只有「自定义」模式需要填写地址
      const customBox = el('div', 'pt-ws-stack')
      customBox.hidden = mode !== 'custom'
      const addrField = el('div', 'pt-ws-form-field')
      const addr = field('input', '代理地址', proxyHost)
      addr.placeholder = 'http://127.0.0.1:7890'
      addr.addEventListener('input', () => { proxyHost = addr.value; ui.fieldError(addr, '') })
      const secret = field('input', '含账号密码的完整代理地址', proxySecret)
      secret.type = 'password'
      secret.autocomplete = 'off'
      secret.placeholder = hasCreds ? '已保存，留空则保留原密钥' : 'http://用户名:密码@主机:端口'
      secret.addEventListener('input', () => { proxySecret = secret.value })
      const save = button('保存代理', () => ui.runBusy(save, async () => {
        const customProxyUrl = secret.value.trim() || addr.value.trim()
        if (!customProxyUrl) { ui.fieldError(addr, '请输入代理地址'); addr.focus(); return }
        ui.fieldError(addr, '')
        // 保存只写地址，不改代理模式
        const result = await callRpc('updateSettings', { customProxyUrl }, { inPlace: true, successMessage: '已保存代理' })
        if (result?.settings) {
          proxySecret = secret.value = ''
          proxyHost = proxyBaseline = addr.value = result.settings.customProxyUrl || ''
          ctx.rerender()
        }
      }), { primary: true })
      const addrRow = el('div', 'pt-ws-inline-field')
      addrRow.append(addr, save)
      addrField.append(el('span', 'pt-ws-desc', '代理地址'), addrRow)
      const authToggle = el('button', 'pt-ws-summary')
      authToggle.append(icon('arrow', 13), el('span', 'pt-ws-desc', hasCreds ? '认证信息（已保存）' : '认证信息（可选）'))
      const authBox = el('div', 'pt-ws-stack')
      authBox.append(el('span', 'pt-ws-desc', '代理需要账号密码时，在这里填写完整地址后点「保存代理」；密钥只保存在本机'), secret)
      if (hasCreds) {
        authBox.append(actionRow(ui.confirmButton('清除密钥', async () => {
          const result = await callRpc('updateSettings', { clearProxyAuth: true }, { inPlace: true, successMessage: '已清除代理密钥' })
          if (result?.settings) { proxySecret = ''; ctx.rerender() }
        }, { confirmLabel: '确认清除密钥' })))
      }
      const setAuth = (open) => { authOpen = open; authToggle.setAttribute('aria-expanded', String(open)); authBox.hidden = !open }
      authToggle.addEventListener('click', () => setAuth(!authOpen))
      setAuth(authOpen)
      customBox.append(addrField, authToggle, authBox)
      wrap.append(modeField, customBox)
      if (snap?.proxy?.lastError) ui.fieldError(mode === 'custom' ? addr : modes, snap.proxy.lastError)
      return wrap
    }

    function manualTranslation(entry) {
      const wrap = el('div', 'pt-ws-stack')
      const toggle = el('button', 'pt-ws-summary')
      const form = el('div', 'pt-ws-stack')
      const input = field('textarea', '手动粘贴试译', manualText)
      input.setAttribute('data-pt-manual-translate', '1')
      input.placeholder = '粘贴待翻译文本'
      const output = el('p', 'pt-ws-prose')
      const doTranslate = button('立即试译', () => ui.runBusy(doTranslate, async () => {
        const text = input.value.trim()
        if (!text) { input.focus(); return }
        output.textContent = '正在翻译…'
        output.setAttribute('data-tone', 'muted')
        const cfg = live()
        const result = await callRpc('translate.manual', { text, targetLang: cfg.targetLang || 'zh-CN', mode: cfg.translateMode || 'replace' }, { local: true })
        translationFailed = !result?.ok
        translation = result?.ok ? result.translatedText || '无需翻译' : result?.consentRequired ? '请先开启翻译授权' : result?.error || '翻译失败'
        paintOutput()
      }), { primary: true })
      function paintOutput() {
        output.textContent = translation
        output.setAttribute('data-tone', translationFailed ? 'danger' : '')
        output.setAttribute('role', translationFailed ? 'alert' : 'status')
      }
      function setOpen(open) {
        manualOpen = open
        toggle.setAttribute('aria-expanded', String(open))
        form.hidden = !open
      }
      input.addEventListener('input', () => { manualText = input.value })
      const caption = el('span', 'pt-ws-setting-text')
      caption.append(el('span', 'pt-ws-label', entry.label), el('span', 'pt-ws-desc', entry.desc))
      toggle.append(icon('arrow', 13), caption)
      toggle.addEventListener('click', () => setOpen(!manualOpen))
      input.addEventListener('pt-open-manual', () => { setOpen(true); input.focus() })
      paintOutput()
      setOpen(manualOpen)
      form.append(input, actionRow(doTranslate), output)
      wrap.append(toggle, form)
      return wrap
    }

    function migration(entry) {
      const wrap = el('div', 'pt-ws-stack')
      const file = field('input', '导入配置 JSON')
      file.type = 'file'
      file.accept = 'application/json,.json'
      file.hidden = true
      const exportButton = button('导出配置 JSON', () => ui.runBusy(exportButton, async () => {
        const res = await callRpc('settings.export', {}, { local: true })
        if (!res || res.ok === false || typeof res.json !== 'string') { notify(res?.error || '导出的配置格式无效', 'danger'); return }
        const url = URL.createObjectURL(new Blob([res.json], { type: 'application/json' }))
        const anchor = el('a')
        anchor.href = url
        anchor.download = 'orca-powertools-settings.json'
        wrap.append(anchor)
        try { anchor.click() }
        finally { anchor.remove(); window.setTimeout(() => URL.revokeObjectURL(url), 1000) }
        notify('已导出配置文件，代理密钥未包含在内')
      }))
      const importButton = button('导入配置 JSON', () => file.click())
      const pending = el('div', 'pt-ws-stack')
      file.addEventListener('change', () => {
        const selected = file.files?.[0]
        file.value = ''
        if (!selected) return
        return ui.runBusy(importButton, async () => {
          if (selected.size > 128 * 1024) { notify('配置文件不能超过 128 KB', 'danger'); return }
          let json = ''
          try { json = await selected.text() } catch { notify('无法读取配置文件', 'danger'); return }
          let parsed
          try { parsed = JSON.parse(json) } catch { notify('配置文件不是有效的 JSON', 'danger'); return }
          const source = parsed && typeof parsed === 'object' && Object.hasOwn(parsed, 'settings') ? parsed.settings : parsed
          if (!source || typeof source !== 'object' || Array.isArray(source)) { notify('配置文件里没有可识别的设置', 'danger'); return }
          const changes = ITEMS.diff(live(), source)
          if (!changes.length) { importPending = null; paintImport(); notify('导入文件与当前设置一致，无需导入'); return }
          importPending = { json, changes }
          paintImport()
        })
      })
      // 导入前先列出差异，确认后才写入
      function paintImport() {
        pending.replaceChildren()
        pending.hidden = !importPending
        if (!importPending) return
        const apply = button('应用导入', () => ui.runBusy(apply, async () => {
          const json = importPending?.json
          importPending = null
          if (json) await callRpc('settings.import', { json }, { successMessage: (r) => '已导入 ' + r.appliedCount + ' 项设置' })
        }), { primary: true })
        const cancel = button('取消', () => { importPending = null; paintImport() }, { ghost: true })
        pending.append(el('span', 'pt-ws-label', '导入将改变 ' + importPending.changes.length + ' 项：'), changeList(importPending.changes), actionRow(apply, cancel))
      }
      const reset = ui.confirmButton('恢复默认设置', async () => {
        const res = await callRpc('settings.reset', {}, { successMessage: '已恢复默认设置' })
        if (res?.ok) { proxyHost = proxyBaseline = undefined; proxySecret = ''; ctx.rerender() }
      }, { confirmLabel: '确认恢复默认设置' })
      paintImport()
      wrap.append(customRow(entry, actionRow(exportButton, importButton, reset)), pending, file)
      return wrap
    }

    const renderers = {
      preset: presetEditor, proxy: proxyEditor, cache: cacheRow, manual: manualTranslation, catalog: catalogRow,
      'roles-manager': rolesManagerRow, 'roles-file': rolesFileRow,
      connection: connectionRow, shortcut: shortcutRow, migration
    }
    function renderEntry(entry) {
      return entry.kind === 'switch' ? switchRow(entry) : entry.kind === 'choice' ? choiceRow(entry) : renderers[entry.id](entry)
    }
    function haystack(label, keywords, entry) {
      return [label, keywords, entry.label, entry.desc, entry.keywords, entry.key || '', ...(entry.options || []).flat()].join(' ').toLowerCase()
    }

    function paint(cat) {
      activeCategory = cat
      tabs.update(cat)
      clear.hidden = !query
      const terms = query.toLowerCase().trim().split(/\s+/).filter(Boolean)
      const sections = []
      for (const [id, label, keywords] of ITEMS.categories) {
        if (!terms.length && id !== cat) continue
        const matches = ITEMS.entries[id].filter((entry) => terms.every((term) => haystack(label, keywords, entry).includes(term)))
        if (!matches.length) continue
        const group = el('section', 'pt-card pt-ws-settings-group')
        const subgroups = new Map()
        group.append(el('h2', '', label))
        for (const entry of matches) {
          const row = el('div', entry.parent ? 'pt-ws-settings-subrow' : 'pt-ws-settings-row')
          row.append(renderEntry(entry))
          if (!entry.parent) { group.append(row); continue }
          // 子项紧跟父项缩进显示
          row.setAttribute('data-pt-parent', entry.parent)
          let sub = subgroups.get(entry.parent)
          if (!sub) { sub = el('div', 'pt-ws-settings-subgroup'); group.append(sub); subgroups.set(entry.parent, sub) }
          sub.append(row)
        }
        sections.push(group)
      }
      if (!sections.length) {
        const empty = el('section', 'pt-card pt-ws-empty-search')
        empty.append(ui.emptyState({ icon: 'search', title: '未找到匹配的设置项', text: '换个关键词试试，或清除搜索查看全部设置', action: ['清除搜索', clearSearch] }))
        sections.push(empty)
      }
      results.replaceChildren(...sections)
      syncDeps()
    }

    paint(activeCategory)
  }

  globalThis.__orcaPtWsSettings = { renderSettingsTab, onClose }
})()
