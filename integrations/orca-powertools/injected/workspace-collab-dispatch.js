;(function initWorkspaceCollabDispatch() {
  const EFFORT_KEYS = ['', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']
  const FALLBACK_AGENTS = ['codex', 'antigravity', 'claude', 'copilot', 'cursor', 'opencode', 'dsh', 'pi', 'grok', 'devin']
  const WARNING_COPY = {
    parent_worktree_unconfirmed: '新建子工作树尚未确认父级归属，可在下方认领',
    target_worktree_unconfirmed: '目标工作树未能核实，请检查实际挂靠位置',
    recent_dispatch_unavailable: '未能更新近期派发记录',
    same_model_review: '审查与实现模型相同，独立性下降'
  }
  const WORKTREE_LABELS = {
    'new-child': '新建子工作树',
    current: '当前工作树',
    'new-top-level': '新建顶层工作树'
  }
  const wtLabels = new Map()
  let submitSeq = 0
  let latestView = { gen: 0, rerender: null, root: null }
  const draft = {
    roleId: '', task: '', worktree: 'new-child', name: '', baseBranch: '',
    overrideOpen: false, aliasName: '', agent: '', model: '', effort: '',
    allowPremium: false, forceParallel: false, reason: '', submitting: false, lastResult: null
  }

  function flattenTree(nodes, out = [], seen = new Set()) {
    for (const node of Array.isArray(nodes) ? nodes : []) {
      if (!node?.worktreeId || seen.has(node.worktreeId)) continue
      seen.add(node.worktreeId)
      out.push(node)
      flattenTree(node.children, out, seen)
    }
    return out
  }

  function effectiveLaunch(role, aliases) {
    const alias = draft.aliasName && aliases?.[draft.aliasName]
    const base = alias || role
    const agent = draft.agent || base.agent
    const model = draft.model.trim() || (agent === base.agent ? base.model : '')
    const effort = draft.effort !== '' ? draft.effort : (agent === base.agent && model ? (base.effort ?? (agent === role.agent ? role.effort : '')) : '')
    return { agent, model, effort }
  }

  function renderDispatchCard(root, { ui, snap, callRpc, notify, rerender, getOpenGen }) {
    const { el, button, field, select, modelPicker, copy, tip } = ui
    latestView = { gen: getOpenGen(), rerender, root }
    const rolesMap = snap?.roles?.roles || {}
    const aliases = snap?.roles?.aliases || {}
    const costGuard = snap?.roles?.costGuard || { premiumAgents: ['claude'], premiumFreeModes: ['plan-review'] }
    const orch = snap?.orchestration?.orchContext
    const claudeToday = Number(snap?.orchestration?.todayClaudeImplementCount || 0)
    const implRoles = Object.values(rolesMap).filter((r) => r?.mode === 'implement')
    if (!implRoles.length) return

    const preferredId = orch?.isOrch && rolesMap.frontend?.whenOrch !== 'dispatch' && rolesMap.backend
      ? 'backend'
      : implRoles[0].id
    if (!draft.roleId || !implRoles.some((r) => r.id === draft.roleId)) draft.roleId = preferredId
    const role = implRoles.find((r) => r.id === draft.roleId) || implRoles[0]

    const card = el('section', 'pt-card pt-ws-stack')
    const head = el('div', 'pt-ws-card-head')
    const headLeft = el('div', 'pt-ws-actions')
    headLeft.append(el('h2', '', '发起子代理任务'))
    if (orch?.isOrch) {
      const pTag = el('span', 'pt-ws-badge', orch.phase === 'planning' ? 'orch 规划态' : orch.phase === 'executing' ? 'orch 执行态' : 'orch 模式')
      pTag.setAttribute('data-tone', orch.phase === 'executing' ? 'warn' : 'muted')
      tip(pTag, (orch.reasons || []).join('\n') || '当前会话为 Antigravity Orchestrator')
      headLeft.append(pTag)
    }
    const claudeChip = el('span', 'pt-ws-badge pt-ws-num', `今日 Claude 执行 ${claudeToday}`)
    claudeChip.setAttribute('data-tone', claudeToday > 0 ? 'warn' : 'muted')
    head.append(headLeft, claudeChip)

    const roleGroup = el('div', 'pt-ws-seg')
    roleGroup.setAttribute('role', 'group')
    roleGroup.setAttribute('aria-label', '选择执行角色')
    for (const item of implRoles) {
      const btn = el('button', 'pt-ws-seg-btn', item.label || item.id)
      btn.setAttribute('aria-pressed', String(item.id === role.id))
      btn.addEventListener('click', () => {
        draft.roleId = item.id
        draft.worktree = item.worktree || 'new-child'
        draft.agent = ''; draft.model = ''; draft.effort = ''; draft.aliasName = ''
        draft.allowPremium = false; draft.forceParallel = false; draft.lastResult = null
        rerender()
      })
      roleGroup.append(btn)
    }

    const eff = effectiveLaunch(role, aliases)
    const premiumAgents = costGuard.premiumAgents || ['claude']
    const freeModes = costGuard.premiumFreeModes || ['plan-review']
    const needsRolePremiumAck = !freeModes.includes(role.mode) && premiumAgents.includes(role.agent) && !role.premiumAck
    const needsOverridePremium = !needsRolePremiumAck && !freeModes.includes(role.mode) && premiumAgents.includes(eff.agent) && (eff.agent !== role.agent || eff.model !== role.model)
    const whenOrch = role.whenOrch || (role.id === 'frontend' ? 'inline-preferred' : 'dispatch')
    const isOrch = orch?.isOrch === true
    const orchUnknown = orch?.isOrch === null
    const inlineOnly = (isOrch || orchUnknown) && whenOrch === 'inline-only'
    const inlinePreferred = !inlineOnly && ((isOrch && (whenOrch === 'inline-preferred' || (role.id === 'frontend' && orch?.phase === 'executing'))) || (orchUnknown && (role.id === 'frontend' || whenOrch !== 'dispatch')))

    const agentGroups = Array.isArray(snap?.modelCatalog?.agents) ? snap.modelCatalog.agents : []
    const agentNames = new Map(Object.entries(copy.raw.reviewAgent || {}))
    for (const g of agentGroups) if (g?.agent) agentNames.set(g.agent, g.label || g.agent)
    for (const a of FALLBACK_AGENTS) if (!agentNames.has(a)) agentNames.set(a, a)
    const labelOfAgent = (id) => agentNames.get(id) || id || copy.unknown

    const summaryLine = el('div', 'pt-ws-desc', `当前参数：${labelOfAgent(eff.agent)} / ${eff.model || '代理默认'} / ${eff.effort ? copy.effort(eff.effort) : '代理默认'}`)

    const taskFieldWrap = el('div', 'pt-ws-form-field')
    const taskInput = field('textarea', '任务说明', draft.task)
    taskInput.rows = 3
    taskInput.placeholder = `写清楚要让「${role.label || role.id}」在目标工作树内完成的具体任务…`
    taskInput.addEventListener('input', () => { draft.task = taskInput.value; ui.fieldError(taskInput, ''); syncSubmitState() })
    taskFieldWrap.append(el('span', '', '任务说明'), taskInput)

    const nodes = flattenTree(snap?.orchestration?.tree)
    for (const n of nodes) wtLabels.set(n.worktreeId, `${n.displayName}${n.branch ? ' (' + n.branch + ')' : ''}`)
    const existingWtId = draft.worktree.startsWith('existing:') ? draft.worktree.slice(9) : ''
    const wtUnavailable = Boolean(snap?.orchestration?.error || snap?.orchestration?.available === false || !nodes.length)
    const wtMissing = Boolean(existingWtId && !nodes.some((n) => n.worktreeId === existingWtId))
    const wtOptions = [
      ['new-child', WORKTREE_LABELS['new-child']],
      ['current', WORKTREE_LABELS.current],
      ['new-top-level', WORKTREE_LABELS['new-top-level']],
      ...nodes.map((n) => [`existing:${n.worktreeId}`, `复用：${wtLabels.get(n.worktreeId) || n.displayName}`])
    ]
    if (wtMissing) {
      wtOptions.push([draft.worktree, `复用：${wtLabels.get(existingWtId) || existingWtId}（${wtUnavailable ? '列表暂不可用' : '目标已失效'}）`])
    } else if (!wtOptions.some(([k]) => k === draft.worktree)) {
      draft.worktree = role.worktree || 'new-child'
    }
    const isNewWt = draft.worktree === 'new-child' || draft.worktree === 'new-top-level'

    const fields = el('div', 'pt-ws-fields')
    const wtField = el('div', 'pt-ws-form-field')
    wtField.append(el('span', '', '工作树落点'), select('工作树落点', wtOptions, draft.worktree, (val) => { draft.worktree = val; rerender() }))
    fields.append(wtField)

    if (isNewWt) {
      const nameWrap = el('div', 'pt-ws-form-field')
      const nameIn = field('input', '工作树名称', draft.name)
      nameIn.placeholder = '可选，例如 feat-sidebar'
      nameIn.addEventListener('input', () => { draft.name = nameIn.value })
      nameWrap.append(el('span', '', '工作树名称（可选）'), nameIn)

      const baseWrap = el('div', 'pt-ws-form-field')
      const baseIn = field('input', '基线分支', draft.baseBranch)
      baseIn.placeholder = role.baseBranch || '可选，默认跟随当前分支'
      baseIn.addEventListener('input', () => { draft.baseBranch = baseIn.value })
      baseWrap.append(el('span', '', '基线分支（可选）'), baseIn)
      fields.append(nameWrap, baseWrap)
    }

    const overrideToggle = button(draft.overrideOpen ? '收起参数覆盖' : '参数覆盖（别名 / 代理 / 模型）', () => {
      draft.overrideOpen = !draft.overrideOpen
      rerender()
    }, { ghost: true })

    let overrideBox = null
    if (draft.overrideOpen) {
      overrideBox = el('div', 'pt-ws-fields')
      const aliasOpts = [['', '不使用别名'], ...Object.keys(aliases).map((k) => [k, `${k} (${aliases[k].model || aliases[k].agent})`])]
      const aliasWrap = el('div', 'pt-ws-form-field')
      aliasWrap.append(el('span', '', '启动别名'), select('启动别名', aliasOpts, draft.aliasName, (v) => { draft.aliasName = v; draft.allowPremium = false; rerender() }))

      const agOpts = [['', copy.defaultLabel(labelOfAgent(role.agent))], ...[...agentNames.entries()].map(([id, lbl]) => [id, lbl])]
      const agWrap = el('div', 'pt-ws-form-field')
      agWrap.append(el('span', '', '代理覆盖'), select('代理覆盖', agOpts, draft.agent, (v) => { draft.agent = v; draft.model = ''; draft.effort = ''; draft.allowPremium = false; rerender() }))

      const activeAg = eff.agent || role.agent
      const grp = agentGroups.find((g) => g?.agent === activeAg)
      const models = Array.isArray(grp?.models) && grp.models.length ? grp.models : (activeAg === 'codex' ? (snap?.modelCatalog?.models || []) : [])
      const modWrap = el('div', 'pt-ws-form-field')
      modWrap.append(el('span', '', '模型覆盖'), modelPicker('模型覆盖', models, draft.model, (v) => { draft.model = v; if (!v) draft.effort = ''; rerender() }, copy.defaultLabel(eff.model || '代理默认')))

      const effOpts = [['', copy.defaultLabel(eff.effort ? copy.effort(eff.effort) : '代理默认')], ...EFFORT_KEYS.filter(Boolean).map((e) => [e, copy.effort(e)])]
      const effWrap = el('div', 'pt-ws-form-field')
      const effSel = select('思考等级', effOpts, draft.effort, (v) => { draft.effort = v; rerender() })
      if (!eff.model) effSel.disabled = true
      effWrap.append(el('span', '', '思考等级'), effSel)
      overrideBox.append(aliasWrap, agWrap, modWrap, effWrap)
    }

    const guards = []
    let premBox = null, forceBox = null, reasonInput = null
    if (inlineOnly || inlinePreferred) {
      const box = el('div', 'pt-ws-collab-banner')
      box.setAttribute('data-tone', 'warn')
      box.append(el('strong', '', inlineOnly
        ? (isOrch ? '当前 orch 会话仅允许内联执行此角色' : '未确认会话模式（策略仅允许内联执行此角色）')
        : (isOrch ? '当前 orch 会话建议内联直接处理此角色' : '未能核实当前会话是否处于 orch 模式，建议优先内联处理')))
      box.append(el('span', 'pt-ws-desc', inlineOnly
        ? '请复制下方内联指令给当前对话直接执行，禁止另外派出并行子代理。'
        : '直接由当前主对话修改可复用全部上下文并避免子代理再拆分。'))
      const inlineBtn = button('生成并复制内联指令', () => runInlineBrief(inlineBtn), { ghost: true })
      const bar = el('div', 'pt-ws-actions')
      bar.append(inlineBtn)
      box.append(bar)
      if (inlinePreferred) {
        const chkWrap = el('label', 'pt-ws-collab-check')
        forceBox = field('input', '确需并行派发')
        forceBox.type = 'checkbox'
        forceBox.checked = draft.forceParallel
        forceBox.addEventListener('change', () => {
          draft.forceParallel = forceBox.checked
          if (reasonField) reasonField.hidden = !draft.forceParallel
          syncSubmitState()
        })
        chkWrap.append(forceBox, el('span', '', '确需并行拆分派发'))
        const reasonField = el('div', 'pt-ws-form-field')
        reasonField.hidden = !draft.forceParallel
        reasonInput = field('input', '并行拆分理由', draft.reason)
        reasonInput.placeholder = '至少 4 个字符，说明为何必须并行开工作树…'
        reasonInput.addEventListener('input', () => { draft.reason = reasonInput.value; ui.fieldError(reasonInput, ''); syncSubmitState() })
        reasonField.append(el('span', '', '并行理由（必填）'), reasonInput)
        box.append(chkWrap, reasonField)
      }
      guards.push(box)
    }

    if (needsRolePremiumAck) {
      const aBox = el('div', 'pt-ws-collab-banner')
      aBox.setAttribute('data-tone', 'warn')
      aBox.append(el('span', '', `角色默认高额度代理「${labelOfAgent(role.agent)}」尚未确认用途，请先在「设置 → 角色配置」保存确认`))
      guards.push(aBox)
    } else if (needsOverridePremium) {
      const pBox = el('div', 'pt-ws-collab-banner')
      pBox.setAttribute('data-tone', 'warn')
      const lbl = el('label', 'pt-ws-collab-check')
      premBox = field('input', '本次确认使用高额度代理执行')
      premBox.type = 'checkbox'
      premBox.checked = draft.allowPremium
      premBox.addEventListener('change', () => { draft.allowPremium = premBox.checked; syncSubmitState() })
      lbl.append(premBox, el('span', '', `当前将使用高额度代理「${labelOfAgent(eff.agent)}」执行，本次确认继续使用`))
      pBox.append(lbl)
      guards.push(pBox)
    }

    const actions = el('div', 'pt-ws-card-actions')
    const reasonSlot = el('span', 'pt-ws-desc pt-ws-disabled-reason')
    const submitBtn = button('发起子代理', () => submitDispatch(), { primary: true })
    actions.append(el('div', 'pt-ws-actions', ''), submitBtn)
    actions.firstElementChild.append(overrideToggle, reasonSlot)

    function syncSubmitState() {
      let reason = ''
      if (draft.submitting) reason = '正在发起子代理，请稍候…'
      else if (wtMissing) reason = wtUnavailable ? '工作树列表暂不可用，已保留原定目标（稍候恢复或重选）' : '所选目标工作树已失效，请重新选择'
      else if (inlineOnly) reason = isOrch ? '策略禁止在 orch 模式下并行派发此角色' : '当前策略仅允许内联执行此角色'
      else if (inlinePreferred && !draft.forceParallel) reason = '请先生成内联指令，或勾选并填写并行理由'
      else if (inlinePreferred && draft.forceParallel && Array.from(draft.reason.trim()).length < 4) reason = '并行理由至少需要 4 个字符'
      else if (needsRolePremiumAck) reason = '请先在设置中确认该角色使用高额度代理'
      else if (needsOverridePremium && !draft.allowPremium) reason = '需先勾选高额度执行确认'
      else if (!draft.task.trim()) reason = '请填写任务说明'
      submitBtn.disabled = Boolean(reason)
      if (draft.submitting) submitBtn.setAttribute('aria-busy', 'true')
      else submitBtn.removeAttribute('aria-busy')
      reasonSlot.textContent = reason
    }
    syncSubmitState()

    function buildPayload(dryRun = false) {
      const wt = draft.worktree.startsWith('existing:') ? { worktreeId: draft.worktree.slice(9) } : draft.worktree
      const payload = { roleId: role.id, task: draft.task.trim(), worktree: wt }
      if (isNewWt && draft.name.trim()) payload.name = draft.name.trim()
      if (isNewWt && draft.baseBranch.trim()) payload.baseBranch = draft.baseBranch.trim()
      if (draft.aliasName) payload.aliasName = draft.aliasName
      if (draft.agent) payload.agent = draft.agent
      if (draft.model.trim()) payload.model = draft.model.trim()
      if (draft.effort !== '') payload.effort = draft.effort
      if (draft.allowPremium) payload.allowPremium = true
      if (draft.forceParallel) { payload.forceParallel = true; payload.reason = draft.reason.trim() }
      if (snap?.activeSession?.sessionId) payload.callerSessionId = snap.activeSession.sessionId
      if (dryRun) payload.dryRun = true
      return payload
    }

    async function copyText(text, msg) {
      const clipboard = globalThis.navigator?.clipboard
      if (typeof clipboard?.writeText !== 'function') {
        notify('当前环境不支持自动复制，请手动复制', 'danger')
        return false
      }
      try {
        await clipboard.writeText(String(text || ''))
        notify(msg)
        return true
      } catch {
        notify('复制失败，请手动复制', 'danger')
        return false
      }
    }

    async function runInlineBrief(btn) {
      const payload = buildPayload(true)
      payload.task = payload.task || `在当前会话内完成 ${role.label || role.id} 改动`
      delete payload.forceParallel; delete payload.reason
      await ui.runBusy(btn, async () => {
        const res = await callRpc('subagent.start', payload, { local: true })
        const brief = res?.inlineBrief || [...(role.inlineBrief || []), payload.task].filter(Boolean).join('\n')
        draft.lastResult = { ok: true, code: res?.code, inlineBrief: brief, warnings: res?.warnings || [] }
        await copyText(brief, '已复制内联执行指令')
        rerender()
      })
    }

    async function submitDispatch() {
      if (draft.submitting) return
      if (!draft.task.trim()) { ui.fieldError(taskInput, '请填写任务说明'); return }
      const reqSeq = ++submitSeq
      const sentTask = draft.task
      const payload = buildPayload(false)
      draft.submitting = true
      syncSubmitState()
      try {
        const res = await callRpc('subagent.start', payload)
        if (reqSeq !== submitSeq) return
        draft.lastResult = res || { ok: false, error: '未收到派发回执' }
        if (res?.ok) {
          if (draft.task === sentTask) draft.task = ''
          draft.reason = ''; draft.allowPremium = false; draft.forceParallel = false
          if (latestView.root?.isConnected) notify('已发起子代理：' + (res.task?.title || role.label || role.id))
        }
      } finally {
        if (reqSeq === submitSeq) draft.submitting = false
        if (latestView.root?.isConnected && latestView.rerender) latestView.rerender()
      }
    }

    card.append(head, roleGroup, summaryLine, taskFieldWrap, fields)
    if (overrideBox) card.append(overrideBox)
    for (const g of guards) card.append(g)

    if (draft.lastResult) {
      const r = draft.lastResult
      const rBox = el('div', 'pt-ws-collab-banner')
      if (!r.ok) rBox.setAttribute('data-tone', r.inlineBrief ? 'warn' : 'danger')
      else if (Array.isArray(r.warnings) && r.warnings.length) rBox.setAttribute('data-tone', 'warn')
      else rBox.setAttribute('data-tone', 'ok')
      if (r.error || r.code) {
        const title = el('strong', '', [r.code ? `[${r.code}]` : '', r.error || ''].filter(Boolean).join(' '))
        rBox.append(title)
      }
      if (Array.isArray(r.warnings) && r.warnings.length) {
        for (const w of r.warnings) rBox.append(el('span', 'pt-ws-desc', '提示：' + (WARNING_COPY[w] || w)))
      }
      if (r.inlineBrief) {
        const pre = el('pre', 'pt-ws-collab-code', r.inlineBrief)
        const cp = button('复制内联指令', () => copyText(r.inlineBrief, '已复制内联执行指令'), { ghost: true })
        rBox.append(pre, cp)
      }
      if (rBox.childElementCount > 0) card.append(rBox)
    }

    card.append(actions)
    root.append(card)
  }

  globalThis.__orcaPtWsCollabDispatch = { renderDispatchCard }
})()
