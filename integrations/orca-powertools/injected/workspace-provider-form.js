;(function initWorkspaceProviderForm() {
  // 供应商二级视图：第 1 步选预设，第 2 步填表。保存只看表单是否完整，测试连接与获取模型都是可选动作。
  const GROUPS = [
    ['relay', '中转平台', '一个密钥接入多家模型，余额由平台统一结算'],
    ['vendor', '模型厂商', '直接使用厂商官方接口'],
    ['custom', '自定义', '任何兼容 OpenAI、Anthropic 或 Gemini 协议的接口']
  ]
  const PRESETS = [
    { group: 'relay', name: 'Sub2API', protocol: 'openai-responses', baseUrl: '', desc: '自建中转，填写自己的部署地址' },
    { group: 'relay', name: 'OpenRouter', protocol: 'openai', baseUrl: 'https://openrouter.ai/api/v1', desc: '可自动读取账户余额' },
    { group: 'relay', name: 'SiliconFlow', protocol: 'openai', baseUrl: 'https://api.siliconflow.cn/v1', desc: '硅基流动' },
    { group: 'relay', name: 'AiHubMix', protocol: 'openai', baseUrl: 'https://aihubmix.com/v1', desc: '多模型聚合' },
    { group: 'vendor', name: 'DeepSeek', protocol: 'openai', baseUrl: 'https://api.deepseek.com/v1', desc: '可自动读取账户余额' },
    { group: 'vendor', name: 'Anthropic', protocol: 'anthropic', baseUrl: 'https://api.anthropic.com', desc: 'Claude 官方接口' },
    { group: 'vendor', name: 'Gemini', protocol: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com', desc: 'Google AI Studio' },
    { group: 'vendor', name: 'OpenAI', protocol: 'openai', baseUrl: 'https://api.openai.com/v1', desc: 'OpenAI 官方接口' },
    { group: 'vendor', name: 'Moonshot', protocol: 'openai', baseUrl: 'https://api.moonshot.cn/v1', desc: '月之暗面 Kimi' },
    { group: 'vendor', name: '智谱 GLM', protocol: 'openai', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', desc: '智谱开放平台' },
    { group: 'vendor', name: '通义千问', protocol: 'openai', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', desc: '阿里云百炼兼容接口' },
    { group: 'custom', name: '', protocol: '', baseUrl: '', label: '自定义供应商', desc: '自己填写名称、地址和协议' }
  ]
  const PROTOCOLS = ['openai', 'openai-responses', 'anthropic', 'gemini']
  const PICK_LIMIT = 200
  const FIELD_KEYS = ['name', 'baseUrl', 'apiKey', 'billingEndpoint']

  const FORM_CSS = `
    .pt-ws-prov-head { display: flex; align-items: center; gap: 9px; min-width: 0; }
    .pt-ws-prov-head h2 { flex: 1; min-width: 0; overflow-wrap: anywhere; }
    .pt-ws-preset-group { display: grid; gap: 7px; }
    .pt-ws-preset-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(191px, 1fr)); gap: 9px; }
    .pt-ws-page .pt-ws-preset {
      display: grid;
      gap: 3px;
      min-width: 0;
      padding: 11px 13px;
      border: 1px solid var(--pt-border);
      border-radius: 9px;
      corner-shape: squircle;
      background: var(--pt-card-bg);
      color: var(--pt-fg);
      font: inherit;
      text-align: start;
      cursor: pointer;
      transition: border-color var(--pt-motion), background-color var(--pt-motion);
    }
    .pt-ws-page .pt-ws-preset:hover { border-color: color-mix(in srgb, var(--pt-accent) 41%, var(--pt-border)); background: var(--pt-subtle); }
    .pt-ws-preset-name { font-weight: 600; overflow-wrap: anywhere; }
    .pt-ws-preset-url { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .pt-ws-prov-form { display: grid; gap: 13px; }
    .pt-ws-prov-key { display: flex; align-items: center; gap: 5px; min-width: 0; }
    .pt-ws-prov-key .pt-ws-input { flex: 1; }
    .pt-ws-chip-list { display: flex; flex-wrap: wrap; gap: 5px; min-width: 0; }
    .pt-ws-chip {
      display: inline-flex;
      align-items: center;
      gap: 3px;
      max-width: 100%;
      padding: 1px 3px 1px 9px;
      border: 1px solid var(--pt-border);
      border-radius: 999px;
      color: var(--pt-fg);
      font-size: 11px;
      overflow-wrap: anywhere;
    }
    .pt-ws-page .pt-ws-chip .pt-ws-icon-btn { width: 21px; height: 21px; color: var(--pt-muted); }
    .pt-ws-prov-adv { display: grid; gap: 13px; padding-top: 11px; border-top: 1px solid var(--pt-border); }
    .pt-ws-prov-foot { display: flex; align-items: center; justify-content: flex-end; flex-wrap: wrap; gap: 7px 9px; }
    .pt-ws-prov-foot > .pt-ws-desc { flex: 1 1 181px; }
  `
  if (globalThis.__orcaPtStyles && typeof globalThis.__orcaPtStyles.SHADOW_CSS === 'string') {
    globalThis.__orcaPtStyles.SHADOW_CSS = `${globalThis.__orcaPtStyles.SHADOW_CSS}\n${FORM_CSS}`
  }

  /** 与后端 joinModelsPath 一致：地址末尾已有版本段直接接 /models，否则补 /v1（Gemini 补 /v1beta）。 */
  function modelsUrlPreview(protocol, rawUrl) {
    const trimmed = String(rawUrl || '').trim().replace(/\/+$/, '')
    let parsed
    try { parsed = new URL(trimmed) } catch { return '' }
    if (!['http:', 'https:'].includes(parsed.protocol)) return ''
    const base = parsed.origin + parsed.pathname.replace(/\/+$/, '')
    if (/\/v\d+(?:beta)?$/i.test(base)) return base + '/models'
    return base + (protocol === 'gemini' ? '/v1beta/models' : '/v1/models')
  }

  function inferProtocol(rawUrl) {
    const lower = String(rawUrl || '').toLowerCase()
    if (lower.includes('anthropic')) return 'anthropic'
    if (lower.includes('generativelanguage')) return 'gemini'
    return 'openai'
  }

  /** 预设只填空字段，不覆盖用户已填的值；协议只在用户没手动选过时跟随预设。 */
  function applyPreset(draft, preset) {
    draft.inputRev += 1
    if (!draft.name.trim() && preset.name) draft.name = preset.name
    if (!draft.baseUrl.trim() && preset.baseUrl) draft.baseUrl = preset.baseUrl
    if (draft.protocolSource !== 'user') {
      draft.protocol = preset.protocol || inferProtocol(draft.baseUrl)
      draft.protocolSource = preset.protocol ? 'preset' : 'auto'
    }
    draft.step = 'form'
  }

  function renderEditor(root, ctx) {
    const { ui, providerDraft: draft, resetDraft, rerender, providers } = ctx
    const { el, button } = ui
    const existing = draft.id ? providers.find((item) => item.id === draft.id) : null
    const head = el('div', 'pt-ws-prov-head')
    const inPreset = !draft.id && draft.step === 'preset'
    const back = button(inPreset || draft.id ? '返回列表' : '返回预设', () => {
      if (inPreset || draft.id) resetDraft()
      else draft.step = 'preset'
      rerender()
    }, { glyph: 'back' })
    head.append(back, el('h2', '', draft.id ? '编辑供应商' : inPreset ? '选择供应商类型' : '添加供应商'))
    if (existing) head.append(ui.confirmButton('删除', () => ctx.removeProvider(existing), { confirmLabel: '确认删除' }))
    root.append(head)
    root.append(inPreset ? presetPicker(ctx) : form(ctx, existing))
  }

  function presetPicker(ctx) {
    const { ui, providerDraft: draft, rerender } = ctx
    const { el, field } = ui
    const box = el('div', 'pt-ws-stack')
    const search = field('input', '搜索预设', draft.presetQuery)
    search.type = 'search'
    search.placeholder = '搜索预设，例如 OpenRouter'
    const groups = el('div', 'pt-ws-stack')
    function paint() {
      const query = draft.presetQuery.trim().toLowerCase()
      const nodes = []
      for (const [key, label, desc] of GROUPS) {
        const hits = PRESETS.filter((preset) => preset.group === key &&
          (!query || [preset.name, preset.label, preset.desc, preset.baseUrl, label].join(' ').toLowerCase().includes(query)))
        if (!hits.length) continue
        const group = el('section', 'pt-ws-preset-group')
        const grid = el('div', 'pt-ws-preset-grid')
        for (const preset of hits) {
          const card = el('button', 'pt-ws-preset')
          card.append(el('span', 'pt-ws-preset-name', preset.label || preset.name),
            el('span', 'pt-ws-desc', preset.desc), ...(preset.baseUrl ? [ui.tip(el('span', 'pt-ws-desc pt-ws-num pt-ws-preset-url', preset.baseUrl), preset.baseUrl)] : []))
          card.addEventListener('click', () => { applyPreset(draft, preset); rerender() })
          grid.append(card)
        }
        group.append(el('h3', '', label), el('span', 'pt-ws-desc', desc), grid)
        nodes.push(group)
      }
      groups.replaceChildren(...(nodes.length ? nodes : [ui.emptyState({ icon: 'search', title: '没有匹配的预设',
        text: '可以直接选择自定义，自己填写地址', action: ['自定义供应商', () => { applyPreset(draft, PRESETS.at(-1)); rerender() }] })]))
    }
    search.addEventListener('input', () => { draft.presetQuery = search.value; paint() })
    paint()
    box.append(search, groups)
    return box
  }

  function labeled(ui, label, control, ...extra) {
    const wrap = ui.el('div', 'pt-ws-form-field')
    wrap.append(ui.el('span', '', label), control, ...extra)
    return wrap
  }

  function form(ctx, existing) {
    const { ui, providerDraft: draft, callRpc, notify } = ctx
    const { el, button, field } = ui
    const box = el('div', 'pt-card pt-ws-prov-form')
    const controls = {}
    const bind = (key, label, type = 'text') => {
      const input = field('input', label, draft[key])
      input.type = type
      input.autocomplete = 'off'
      input.addEventListener('input', () => {
        draft[key] = input.value
        draft.inputRev += 1
        if (draft.errors[key]) { delete draft.errors[key]; ui.fieldError(input, '') }
        onChange(key)
      })
      controls[key] = input
      return input
    }
    const name = bind('name', '名称')
    name.placeholder = '例如 我的中转'
    const url = bind('baseUrl', '接口地址', 'url')
    url.placeholder = 'https://example.com/v1'
    const preview = el('span', 'pt-ws-desc pt-ws-num')
    const key = bind('apiKey', 'API 密钥', 'password')
    key.placeholder = existing?.hasApiKey ? '留空保留现有密钥' : existing?.apiKeyMissing ? '密钥丢失，请重新填写' : '可留空，保存后存入系统密钥库'
    const keyRow = el('div', 'pt-ws-prov-key')
    const eye = button('显示密钥', () => {
      const show = key.type === 'password'
      key.type = show ? 'text' : 'password'
      ui.tip(eye, show ? '隐藏密钥' : '显示密钥')
      eye.replaceChildren(ui.icon(show ? 'eyeOff' : 'eye'))
    }, { glyph: 'eye' })
    keyRow.append(key, eye)
    const protocol = ui.select('协议', PROTOCOLS.map((value) => [value, ui.copy.protocol(value)]), draft.protocol, (value) => {
      draft.inputRev += 1
      draft.protocol = value
      draft.protocolSource = 'user'
      paintPreview()
    })
    box.append(labeled(ui, '名称', name), labeled(ui, '接口地址', url, preview), labeled(ui, 'API 密钥', keyRow), labeled(ui, '协议', protocol))

    const advToggle = el('button', 'pt-ws-summary')
    advToggle.append(ui.icon('arrow', 13), el('span', '', '高级'), el('span', 'pt-ws-desc', '模型、账单地址'))
    const adv = el('div', 'pt-ws-prov-adv')
    const syncAdv = () => { advToggle.setAttribute('aria-expanded', String(draft.advancedOpen)); adv.hidden = !draft.advancedOpen }
    advToggle.addEventListener('click', () => { draft.advancedOpen = !draft.advancedOpen; syncAdv() })
    const billing = bind('billingEndpoint', '账单地址', 'url')
    billing.placeholder = '留空时自动探测常见余额接口'
    adv.append(modelsSection(ctx), labeled(ui, '账单地址（可选）', billing))
    if (existing && (existing.hasApiKey || existing.apiKeyMissing)) {
      adv.append(labeled(ui, '已存密钥', ui.confirmButton('清除已存密钥', () => ctx.clearKey(existing), { confirmLabel: '确认清除密钥' })))
    }
    syncAdv()
    box.append(advToggle, adv)

    const foot = el('div', 'pt-ws-prov-foot')
    const hint = el('span', 'pt-ws-desc')
    const testBadge = el('span', 'pt-ws-badge')
    const paintTest = () => {
      const result = draft.testResult
      testBadge.hidden = !result
      if (!result) return
      testBadge.textContent = result.text
      testBadge.setAttribute('data-tone', result.ok ? 'ok' : 'danger')
    }
    const endpoint = () => ({ protocol: draft.protocol, baseUrl: draft.baseUrl.trim(),
      ...(draft.apiKey.trim() ? { apiKey: draft.apiKey } : {}), ...(draft.id ? { id: draft.id } : {}) })
    const test = button('测试连接', () => ui.runBusy(test, async () => {
      const { editRev, inputRev } = draft
      const res = await callRpc('providers.test', endpoint(), { local: true })
      if (draft.editRev !== editRev || draft.inputRev !== inputRev) return
      draft.testResult = { ok: Boolean(res?.ok), text: res?.ok
        ? '连接正常 ' + res.latencyMs + ' ms' + (Number.isFinite(res.modelCount) ? '，' + res.modelCount + ' 个模型' : '')
        : res?.error || '连接失败' }
      if (testBadge.isConnected) paintTest()
      else ctx.refreshView()
    }).then(syncFoot))
    const save = button('保存', () => ui.runBusy(save, submit).then(syncFoot), { primary: true })
    foot.append(hint, testBadge, button('取消', () => { ctx.resetDraft(); ctx.rerender() }, { ghost: true }), test, save)
    box.append(foot)

    for (const fieldKey of FIELD_KEYS) if (draft.errors[fieldKey] && controls[fieldKey]) ui.fieldError(controls[fieldKey], draft.errors[fieldKey])
    function paintPreview() {
      const target = modelsUrlPreview(draft.protocol, draft.baseUrl)
      preview.textContent = target ? '获取模型时请求 ' + target : ''
    }
    function syncFoot() {
      const missing = [!draft.name.trim() && '名称', !draft.baseUrl.trim() && '接口地址'].filter(Boolean)
      hint.textContent = missing.length ? '还需填写' + missing.join('、') : ''
      if (save.getAttribute('aria-busy') !== 'true') save.disabled = missing.length > 0
      if (test.getAttribute('aria-busy') !== 'true') test.disabled = !draft.baseUrl.trim()
    }
    function onChange(changed) {
      if (changed === 'baseUrl' && draft.protocolSource === 'auto') {
        draft.protocol = inferProtocol(draft.baseUrl)
        protocol.value = draft.protocol
      }
      if (changed === 'baseUrl') paintPreview()
      syncFoot()
    }
    async function submit() {
      const payload = { ...(draft.id ? { id: draft.id } : { clientRequestId: draft.clientRequestId }), name: draft.name.trim(),
        protocol: draft.protocol, baseUrl: draft.baseUrl.trim(), ...(draft.apiKey.trim() ? { apiKey: draft.apiKey.trim() } : {}),
        models: [...draft.models], ...(draft.discoveredModels.length ? { discoveredModels: [...draft.discoveredModels] } : {}),
        billingEndpoint: draft.billingEndpoint.trim() }
      const { editRev, inputRev } = draft
      const res = await callRpc('providers.upsert', payload, { local: true })
      if (!res?.ok) {
        const message = res?.error || '保存失败'
        if (draft.editRev !== editRev || draft.inputRev !== inputRev) { notify(message, 'danger'); return }
        if (FIELD_KEYS.includes(res?.field)) {
          draft.errors = { ...draft.errors, [res.field]: message }
          if (res.field === 'billingEndpoint' && !draft.advancedOpen) { draft.advancedOpen = true; syncAdv() }
          if (controls[res.field]?.isConnected) ui.fieldError(controls[res.field], message)
          else ctx.refreshView()
        } else notify(message, 'danger')
        return
      }
      ctx.onSaved(res, editRev, inputRev)
    }
    paintPreview()
    paintTest()
    syncFoot()
    return box
  }

  function modelsSection(ctx) {
    const { ui, providerDraft: draft, callRpc, notify } = ctx
    const { el, button, field } = ui
    const box = el('div', 'pt-ws-form-field')
    const chips = el('div', 'pt-ws-chip-list')
    const manualRow = el('div', 'pt-ws-inline pt-ws-provider-manual')
    const manual = field('input', '手动添加模型', draft.manualModelInput)
    manual.placeholder = '输入模型 ID 后回车添加'
    const picker = el('div', 'pt-ws-stack')
    const filter = field('input', '搜索模型', draft.catalogQuery)
    filter.type = 'search'
    filter.placeholder = '搜索获取到的模型'
    const count = el('span', 'pt-ws-desc')
    const list = el('div', 'pt-ws-cat-list')
    picker.append(filter, count, list)
    const fetchBtn = button('获取模型', () => ui.runBusy(fetchBtn, async () => {
      const { editRev, inputRev } = draft
      const res = await callRpc('providers.fetchModels', { protocol: draft.protocol, baseUrl: draft.baseUrl.trim(),
        ...(draft.apiKey.trim() ? { apiKey: draft.apiKey } : {}), ...(draft.id ? { id: draft.id } : {}) }, { local: true })
      if (draft.editRev !== editRev || draft.inputRev !== inputRev) return
      if (!res?.ok || !Array.isArray(res.models)) { notify(res?.error || '获取模型失败', 'danger'); return }
      draft.discoveredModels = res.models
      draft.pickerOpen = true
      if (!res.models.length) notify('接口没有返回模型，可以手动填写', 'warn')
      // 等待期间整页可能已重绘，旧节点脱离文档时改为整页刷新，避免结果画到看不见的节点上。
      if (picker.isConnected) paintPicker()
      else ctx.refreshView()
    }))
    function addModel(value) {
      const model = String(value || '').trim()
      if (!model || draft.models.includes(model)) return
      draft.models = [...draft.models, model]
      draft.inputRev += 1
    }
    function removeModel(model) {
      draft.models = draft.models.filter((item) => item !== model)
      draft.inputRev += 1
    }
    function paintChips() {
      chips.replaceChildren(...(draft.models.length ? draft.models.map((model) => {
        const chip = el('span', 'pt-ws-chip pt-ws-num', model)
        chip.append(button('移除模型 ' + model, () => { removeModel(model); paintChips(); paintPicker() }, { glyph: 'close' }))
        return chip
      }) : [el('span', 'pt-ws-desc', '未指定模型，可不填')]))
    }
    function paintPicker() {
      picker.hidden = !draft.pickerOpen || !draft.discoveredModels.length
      if (picker.hidden) return
      const query = filter.value.trim().toLowerCase()
      const matched = draft.discoveredModels.filter((model) => model.toLowerCase().includes(query))
      const shown = matched.slice(0, PICK_LIMIT)
      count.textContent = '已选 ' + draft.models.length + ' 个，获取到 ' + draft.discoveredModels.length + ' 个' +
        (matched.length > shown.length ? '；仅显示前 ' + PICK_LIMIT + ' 个，请搜索缩小范围' : '')
      list.replaceChildren(...(shown.length ? shown.map((model) => {
        const row = el('button', 'pt-ws-pick-row pt-ws-num', model)
        row.setAttribute('aria-pressed', String(draft.models.includes(model)))
        row.addEventListener('click', () => {
          if (draft.models.includes(model)) removeModel(model)
          else addModel(model)
          paintChips()
          paintPicker()
        })
        return row
      }) : [el('p', 'pt-ws-desc', '没有匹配的模型')]))
    }
    manual.addEventListener('input', () => {
      draft.manualModelInput = manual.value
      draft.inputRev += 1
    })
    manual.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter' || event.isComposing) return
      event.preventDefault?.()
      addModel(manual.value)
      if (draft.manualModelInput) draft.inputRev += 1
      draft.manualModelInput = ''
      manual.value = ''
      paintChips()
      paintPicker()
    })
    filter.addEventListener('input', () => { draft.catalogQuery = filter.value; paintPicker() })
    manualRow.append(manual, fetchBtn)
    box.append(el('span', '', '模型（可选）'), chips, manualRow, picker)
    paintChips()
    paintPicker()
    return box
  }

  globalThis.__orcaPtWsProviderForm = { renderEditor, modelsUrlPreview, inferProtocol, PRESETS }
})()
