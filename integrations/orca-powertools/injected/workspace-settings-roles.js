;(function initWorkspaceSettingsRoles() {
  const BUILTIN_IDS = new Set(['frontend', 'backend', 'plan-review', 'diff-review'])
  const ROLE_ID_RE = /^[a-z][a-z0-9-]{1,31}$/
  const ALIAS_ID_RE = /^[a-z0-9][a-z0-9./-]{0,47}$/
  const EFFORTS = ['', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']
  const FALLBACK_AGENTS = ['claude', 'codex', 'antigravity', 'copilot', 'cursor', 'opencode', 'dsh', 'pi', 'grok', 'devin']
  const IMPLEMENT_FIELDS = ['worktree', 'baseBranch', 'setup', 'keepOpen', 'namePrefix', 'whenOrch', 'nested']
  const WORKTREE_OPTS = [['new-child', '新建子工作树'], ['current', '当前工作树'], ['new-top-level', '新建顶层工作树']]
  const WHEN_ORCH_OPTS = [['inline-preferred', '建议内联执行'], ['inline-only', '仅限内联执行'], ['dispatch', '正常并行派发']]
  const MODE_LABEL = { implement: '执行角色', 'plan-review': '方案审查', 'diff-review': '改动审查' }

  const draft = {
    revision: 0, latestServerRevision: 0, overrideRevision: null, filePath: '', latestServerRoles: null,
    roles: null, aliases: null, dirty: false, staleConflict: false,
    pendingPremiumIds: [], newRoleId: '', newRoleLabel: '',
    newAliasId: '', newAliasAgent: 'codex', newAliasModel: '', newAliasEffort: 'high'
  }

  function sanitizeRoleForSave(id, role) {
    if (!role || typeof role !== 'object') return null
    const clean = {
      id,
      mode: role.mode || 'implement',
      label: String(role.label || id).trim().slice(0, 11),
      short: String(role.short || Array.from(String(role.label || id).trim())[0] || '子').trim().slice(0, 3),
      agent: String(role.agent || 'codex').trim().toLowerCase(),
      model: String(role.model || '').trim(),
      effort: typeof role.effort === 'string' ? role.effort.trim() : ''
    }
    if (!clean.model) clean.effort = ''
    if (Array.isArray(role.brief) && role.brief.length) clean.brief = role.brief.filter((s) => typeof s === 'string' && s.trim())
    if (Array.isArray(role.inlineBrief) && role.inlineBrief.length) clean.inlineBrief = role.inlineBrief.filter((s) => typeof s === 'string' && s.trim())
    if (role.premiumAck === true) clean.premiumAck = true
    if (clean.mode === 'implement') {
      if (['new-child', 'new-top-level', 'current'].includes(role.worktree)) clean.worktree = role.worktree
      if (typeof role.baseBranch === 'string' && role.baseBranch.trim()) clean.baseBranch = role.baseBranch.trim()
      if (['run', 'skip', 'inherit'].includes(role.setup)) clean.setup = role.setup
      if (typeof role.keepOpen === 'boolean') clean.keepOpen = role.keepOpen
      if (typeof role.namePrefix === 'string' && role.namePrefix.trim()) clean.namePrefix = role.namePrefix.trim()
      if (['inline-only', 'inline-preferred', 'dispatch'].includes(role.whenOrch)) clean.whenOrch = role.whenOrch
      if (role.nested && typeof role.nested === 'object') {
        if (role.nested.allow === true && clean.whenOrch !== 'inline-only') {
          clean.nested = { allow: true, maxDepth: role.nested.maxDepth === 2 ? 2 : 1 }
        } else {
          clean.nested = { allow: false }
        }
      }
    } else {
      for (const k of IMPLEMENT_FIELDS) delete clean[k]
    }
    return clean
  }

  function sanitizeAliasesForSave(aliases) {
    const out = {}
    for (const [k, v] of Object.entries(aliases || {})) {
      if (!ALIAS_ID_RE.test(k) || !v || typeof v !== 'object') continue
      const agent = String(v.agent || '').trim().toLowerCase()
      const model = String(v.model || '').trim()
      if (!agent || !model) continue
      const item = { agent, model }
      if (typeof v.effort === 'string') item.effort = v.effort.trim()
      out[k] = item
    }
    return out
  }

  function cloneSnapIntoDraft(snapRoles) {
    draft.revision = Number(snapRoles?.revision || 0)
    draft.latestServerRevision = draft.revision
    draft.overrideRevision = null
    draft.filePath = String(snapRoles?.filePath || draft.filePath || '')
    draft.latestServerRoles = null
    draft.roles = JSON.parse(JSON.stringify(snapRoles?.roles || {}))
    draft.aliases = JSON.parse(JSON.stringify(snapRoles?.aliases || {}))
    draft.dirty = false
    draft.staleConflict = false
    draft.pendingPremiumIds = []
  }

  function renderRolesManager(root, { ui, snap, callRpc, notify, rerender }, entry) {
    const { el, button, field, select, modelPicker, copy } = ui
    const snapRoles = snap?.roles
    const wrap = el('div', 'pt-ws-stack')
    const snapRev = Number(snapRoles?.revision || 0)
    const head = el('div', 'pt-ws-card-head')
    head.append(el('div', 'pt-ws-setting-text', ''), el('span', 'pt-ws-badge pt-ws-num', `版本 ${Math.max(snapRev, draft.revision, Number(draft.latestServerRevision || 0))}`))
    head.firstElementChild.append(el('span', 'pt-ws-label', entry.label), el('span', 'pt-ws-desc', entry.desc))
    wrap.append(head)
    if (!snapRoles) {
      wrap.append(el('div', 'pt-ws-desc', '正在加载角色配置…'))
      root.append(wrap)
      return
    }
    const fileChanged = Boolean(snapRoles.filePath && draft.filePath && snapRoles.filePath !== draft.filePath)
    if (!draft.roles || fileChanged || (!draft.dirty && snapRev > draft.revision)) {
      cloneSnapIntoDraft(snapRoles)
    } else if (draft.dirty && snapRev !== draft.revision) {
      draft.staleConflict = true
      draft.latestServerRevision = Math.max(Number(draft.latestServerRevision || 0), snapRev)
      if (snapRev >= Number(draft.latestServerRoles?.revision || 0)) draft.latestServerRoles = null
    }

    const costGuard = snapRoles.costGuard || { premiumAgents: ['claude'], premiumFreeModes: ['plan-review'] }
    const premAgents = costGuard.premiumAgents || ['claude']
    const freeModes = costGuard.premiumFreeModes || ['plan-review']
    const agentGroups = Array.isArray(snap?.modelCatalog?.agents) ? snap.modelCatalog.agents : []
    const agentMap = new Map()
    for (const g of agentGroups) if (g?.agent) agentMap.set(g.agent, g)
    for (const agentId of FALLBACK_AGENTS) {
      if (!agentMap.has(agentId)) {
        agentMap.set(agentId, { agent: agentId, label: copy.raw.reviewAgent?.[agentId] || agentId,
          models: agentId === 'codex' ? (snap?.modelCatalog?.models || []) : [] })
      }
    }
    const agentChoices = [...agentMap.values()].map((g) => [g.agent, g.label || g.agent])

    if (snapRoles.error) {
      const errBox = el('div', 'pt-ws-collab-banner')
      errBox.setAttribute('data-tone', 'danger')
      errBox.append(el('strong', '', '角色配置不可用：' + snapRoles.error),
        ui.confirmButton('重置为内置角色', async () => {
          const res = await callRpc('roles.reset', {})
          if (res?.ok) { cloneSnapIntoDraft(res.roles); notify('已重置为内置角色配置'); rerender() }
        }, { confirmLabel: '确认重置并覆盖配置', ghost: false }))
      wrap.append(errBox)
    }

    const latestTarget = (draft.latestServerRoles && Number(draft.latestServerRoles.revision || 0) >= snapRev)
      ? draft.latestServerRoles
      : snapRoles

    if (draft.staleConflict) {
      const latestRev = Math.max(Number(draft.latestServerRevision || 0), snapRev)
      const cBanner = el('div', 'pt-ws-collab-banner')
      cBanner.setAttribute('data-tone', 'warn')
      cBanner.append(el('strong', '', `后台配置已更新至版本 ${latestRev}（你的未保存修改已保留）`))
      const cActs = el('div', 'pt-ws-actions')
      const reloadBtn = button('加载最新配置（放弃修改）', () => { cloneSnapIntoDraft(latestTarget); notify('已加载最新角色配置'); rerender() }, { ghost: true })
      const forceBtn = button('以当前编辑覆盖保存', () => doSave(forceBtn, latestRev), { primary: true })
      cActs.append(reloadBtn, forceBtn)
      cBanner.append(cActs)
      wrap.append(cBanner)
    }

    let revertBtn = null
    const markDirty = () => { draft.dirty = true; if (revertBtn) revertBtn.disabled = false }
    const list = el('div', 'pt-ws-roles-list')
    for (const [roleId, role] of Object.entries(draft.roles)) {
      const card = el('div', 'pt-ws-role-card')
      const rHead = el('div', 'pt-ws-card-head')
      const titleGroup = el('div', 'pt-ws-actions')
      const isPrem = premAgents.includes(role.agent) && !freeModes.includes(role.mode)
      titleGroup.append(
        el('span', 'pt-ws-collab-role-tag', role.short || Array.from(role.label || roleId)[0] || '子'),
        el('strong', '', role.label || roleId),
        el('span', 'pt-ws-badge', MODE_LABEL[role.mode] || role.mode),
        el('code', 'pt-ws-desc', roleId)
      )
      if (BUILTIN_IDS.has(roleId)) titleGroup.append(el('span', 'pt-ws-badge', '内置'))
      if (isPrem) {
        const premTag = el('span', 'pt-ws-badge', role.premiumAck ? '高额度（已确认）' : '高额度')
        premTag.setAttribute('data-tone', 'warn')
        titleGroup.append(premTag)
      }
      rHead.append(titleGroup)
      if (!BUILTIN_IDS.has(roleId)) {
        rHead.append(button('删除', () => {
          delete draft.roles[roleId]
          draft.dirty = true
          rerender()
        }, { ghost: true }))
      }
      card.append(rHead)

      const grid = el('div', 'pt-ws-role-grid')
      const addField = (labelText, ctrl) => {
        const box = el('div', 'pt-ws-form-field')
        box.append(el('span', 'pt-ws-desc', labelText), ctrl)
        return box
      }
      const lblIn = field('input', `${roleId} 名称`, role.label || '')
      lblIn.addEventListener('input', () => { role.label = lblIn.value; markDirty() })
      const shortIn = field('input', `${roleId} 简称`, role.short || '')
      shortIn.addEventListener('input', () => { role.short = shortIn.value; markDirty() })
      const agSel = select(`${roleId} 代理`, agentChoices, role.agent, (val) => {
        role.agent = val
        role.model = ''
        role.effort = ''
        if (!premAgents.includes(val) || freeModes.includes(role.mode)) delete role.premiumAck
        else role.premiumAck = false
        draft.dirty = true
        rerender()
      })
      const models = agentMap.get(role.agent)?.models || []
      const modPicker = modelPicker(`${roleId} 模型`, models, role.model || '', (val) => {
        role.model = String(val || '').trim()
        if (!role.model) role.effort = ''
        draft.dirty = true
        rerender()
      }, '由代理决定')
      const effOpts = EFFORTS.map((e) => [e, e ? copy.effort(e) : '跟随代理'])
      const effSel = select(`${roleId} 思考等级`, effOpts, role.effort || '', (val) => { role.effort = val; markDirty() })
      if (!role.model) effSel.disabled = true
      grid.append(addField('显示名称', lblIn), addField('卡片简称', shortIn), addField('默认代理', agSel), addField('默认模型', modPicker), addField('思考等级', effSel))

      if (role.mode === 'implement') {
        grid.append(addField('默认工作树', select(`${roleId} 工作树`, WORKTREE_OPTS, role.worktree || 'new-child', (v) => { role.worktree = v; markDirty() })))
        grid.append(addField('orch 策略', select(`${roleId} orch策略`, WHEN_ORCH_OPTS, role.whenOrch || 'dispatch', (v) => {
          role.whenOrch = v
          if (v === 'inline-only') role.nested = { allow: false }
          draft.dirty = true
          rerender()
        })))
        const nestVal = role.nested?.allow ? (role.nested.maxDepth === 2 ? '2' : '1') : '0'
        const nestSel = select(`${roleId} 嵌套深度`, [['0', '禁止嵌套派发'], ['1', '允许 1 层'], ['2', '允许 2 层']], nestVal, (v) => {
          role.nested = v === '0' ? { allow: false } : { allow: true, maxDepth: Number(v) }
          markDirty()
        })
        if (role.whenOrch === 'inline-only') nestSel.disabled = true
        grid.append(addField('子代理嵌套', nestSel))
      }
      card.append(grid)
      if (role.agent === 'antigravity' && /[\/\\]/.test(String(role.model || ''))) {
        ui.fieldError(modPicker, 'Antigravity 仅支持原生模型标识（不能含 / 或 \\）')
      }
      list.append(card)
    }
    wrap.append(list)

    const addRoleRow = el('div', 'pt-ws-inline-field')
    const newIdIn = field('input', '新角色标识', draft.newRoleId)
    newIdIn.placeholder = '新执行角色 ID，如 docs-writer'
    newIdIn.addEventListener('input', () => { draft.newRoleId = newIdIn.value; ui.fieldError(newIdIn, '') })
    const newLblIn = field('input', '新角色名称', draft.newRoleLabel)
    newLblIn.placeholder = '名称，如 文档整理'
    newLblIn.addEventListener('input', () => { draft.newRoleLabel = newLblIn.value; ui.fieldError(newLblIn, '') })
    const addRoleBtn = button('添加执行角色', () => {
      const id = draft.newRoleId.trim().toLowerCase()
      const label = draft.newRoleLabel.trim()
      if (!ROLE_ID_RE.test(id) || draft.roles[id]) { ui.fieldError(newIdIn, '请输入未重复的 lowercase ID（2-32 位）'); return }
      if (!label || Array.from(label).length > 11) { ui.fieldError(newLblIn, '名称必填且不超过 11 字'); return }
      draft.roles[id] = {
        id, mode: 'implement', label, short: Array.from(label)[0],
        agent: 'codex', model: 'gpt-5.4-codex', effort: 'high',
        worktree: 'new-child', setup: 'inherit', keepOpen: true, whenOrch: 'dispatch', nested: { allow: false }
      }
      draft.newRoleId = ''; draft.newRoleLabel = ''; draft.dirty = true
      rerender()
    })
    addRoleRow.append(newIdIn, newLblIn, addRoleBtn)
    wrap.append(addRoleRow)

    // 确认高额度使用提示层
    if (draft.pendingPremiumIds.length) {
      const pBanner = el('div', 'pt-ws-collab-banner')
      pBanner.setAttribute('data-tone', 'warn')
      pBanner.append(el('strong', '', 'Claude 仅建议用于方案审查，确认用于执行或改动审查将持续消耗高额度：' + draft.pendingPremiumIds.join(', ')))
      const okBtn = button('确认高额度用途并保存', () => {
        for (const id of draft.pendingPremiumIds) if (draft.roles[id]) draft.roles[id].premiumAck = true
        draft.pendingPremiumIds = []
        void doSave(okBtn, draft.overrideRevision ?? undefined)
      }, { primary: true })
      const cancelPrem = button('取消', () => { draft.pendingPremiumIds = []; rerender() }, { ghost: true })
      const pActs = el('div', 'pt-ws-actions')
      pActs.append(okBtn, cancelPrem)
      pBanner.append(pActs)
      wrap.append(pBanner)
    }

    const aliasSec = el('div', 'pt-ws-stack')
    aliasSec.append(el('strong', '', '启动别名（--alias）'))
    for (const [aliasId, entryAlias] of Object.entries(draft.aliases || {})) {
      const aRow = el('div', 'pt-ws-alias-row')
      aRow.append(el('span', 'pt-ws-desc', `${aliasId}: ${entryAlias.agent} / ${entryAlias.model}${entryAlias.effort ? ' / ' + entryAlias.effort : ''}`),
        button('移除', () => { delete draft.aliases[aliasId]; draft.dirty = true; rerender() }, { ghost: true }))
      aliasSec.append(aRow)
    }
    const addAliasRow = el('div', 'pt-ws-role-grid')
    const alIdIn = field('input', '新别名', draft.newAliasId)
    alIdIn.placeholder = '别名，如 my-sol'
    alIdIn.addEventListener('input', () => { draft.newAliasId = alIdIn.value })
    const alAgSel = select('别名代理', agentChoices, draft.newAliasAgent, (v) => { draft.newAliasAgent = v })
    const alModIn = field('input', '别名模型', draft.newAliasModel)
    alModIn.placeholder = '完整模型 ID'
    alModIn.addEventListener('input', () => { draft.newAliasModel = alModIn.value })
    const addAlBtn = button('添加别名', () => {
      const aid = draft.newAliasId.trim().toLowerCase()
      const mod = draft.newAliasModel.trim()
      if (!ALIAS_ID_RE.test(aid) || !mod) { notify('请填写有效的别名与模型 ID', 'danger'); return }
      if (draft.newAliasAgent === 'antigravity' && /[\/\\]/.test(mod)) { notify('Antigravity 别名模型不能包含 / 或 \\', 'danger'); return }
      draft.aliases[aid] = { agent: draft.newAliasAgent, model: mod, effort: draft.newAliasAgent === 'antigravity' && mod.includes('orchestrator') ? '' : draft.newAliasEffort }
      draft.newAliasId = ''; draft.newAliasModel = ''; draft.dirty = true
      rerender()
    })
    addAliasRow.append(alIdIn, alAgSel, alModIn, addAlBtn)
    aliasSec.append(addAliasRow)
    wrap.append(aliasSec)

    async function doSave(triggerBtn, overrideRevision) {
      if (overrideRevision !== undefined) draft.overrideRevision = overrideRevision
      const unacked = Object.entries(draft.roles)
        .filter(([, r]) => premAgents.includes(r.agent) && !freeModes.includes(r.mode) && r.premiumAck !== true)
        .map(([id]) => id)
      if (unacked.length) { draft.pendingPremiumIds = unacked; rerender(); return }

      const cleanRoles = {}
      for (const [id, r] of Object.entries(draft.roles)) {
        const sanitized = sanitizeRoleForSave(id, r)
        if (!sanitized) { notify(`角色 ${id} 参数无效`, 'danger'); return }
        if (sanitized.agent === 'antigravity' && /[\/\\]/.test(sanitized.model)) {
          notify(`角色 ${id} 为 Antigravity，模型不能包含 / 或 \\`, 'danger'); return
        }
        cleanRoles[id] = sanitized
      }
      const targetRev = overrideRevision ?? draft.overrideRevision ?? draft.revision
      await ui.runBusy(triggerBtn, async () => {
        const res = await callRpc('roles.update', {
          revision: targetRev,
          roles: cleanRoles,
          aliases: sanitizeAliasesForSave(draft.aliases)
        })
        if (res?.ok) {
          cloneSnapIntoDraft(res.roles)
          notify('角色与别名配置已保存')
          rerender()
        } else if (res?.code === 'revision_conflict') {
          draft.staleConflict = true
          if (res.roles && typeof res.roles === 'object') draft.latestServerRoles = JSON.parse(JSON.stringify(res.roles))
          draft.latestServerRevision = Math.max(Number(draft.latestServerRevision || 0), Number(res.roles?.revision || snapRev || 0))
          draft.overrideRevision = null
          notify('后台版本已更新，已保留未保存草稿，请确认是否覆盖保存', 'warn')
          rerender()
        }
      })
    }

    const bar = el('div', 'pt-ws-actions')
    const saveBtn = button('保存角色配置', () => doSave(saveBtn), { primary: true })
    revertBtn = button('放弃未保存修改', () => { cloneSnapIntoDraft(latestTarget); rerender() }, { ghost: true })
    revertBtn.disabled = !draft.dirty
    bar.append(saveBtn, revertBtn)
    wrap.append(bar)
    root.append(wrap)
  }

  globalThis.__orcaPtWsSettingsRoles = { renderRolesManager, sanitizeRoleForSave }
})()
