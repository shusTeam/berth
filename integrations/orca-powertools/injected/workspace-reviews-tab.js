;(function initWorkspaceReviews() {
  const SCOPE_KEYS = ['plan', 'diff', 'audit-perf', 'audit-security', 'audit-arch']
  const EFFORT_KEYS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']
  const COVERAGE_KEYS = ['startFiles', 'callers', 'consumers', 'siblings']
  const RO_LABELS = {
    verified: ['只读已核验', 'ok'],
    violated: ['只读违规', 'danger'],
    not_applicable: ['不适用只读检查', 'muted'],
    unavailable: ['只读核验不可用', 'warn']
  }
  const FALLBACK_ROLE = {
    'plan-review': { agent: 'claude', model: 'claude-opus-4-6', effort: 'medium' },
    'diff-review': { agent: 'codex', model: 'gpt-5.3-codex', effort: 'high' }
  }
  const wtLabels = new Map()
  const draft = { scope: 'diff', targetWorktreeId: '', agent: '', model: '', effortMode: 'inherit', allowPremium: false, focusNote: '', extraNote: '', runId: '', sessionId: '' }
  const checked = new Set()
  const timeFormat = new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })
  const effortKey = (entry) => (typeof entry === 'string' ? entry : String(entry?.value ?? '')).trim()

  function profileForScope(snap, scope) {
    const roleId = scope === 'plan' ? 'plan-review' : 'diff-review'
    const role = snap?.roles?.roles?.[roleId]
    const fb = FALLBACK_ROLE[roleId]
    return {
      agent: String(role?.agent || fb.agent).trim().toLowerCase(),
      model: typeof role?.model === 'string' ? role.model.trim() : fb.model,
      effort: typeof role?.effort === 'string' ? role.effort.trim() : fb.effort
    }
  }

  function resolveEffectiveWsSelection(snap, scope, curDraft, modelList) {
    const preset = profileForScope(snap, scope)
    const overrideAg = String(curDraft.agent || '').trim().toLowerCase()
    const agent = overrideAg || preset.agent
    const agentChanged = Boolean(overrideAg && agent !== preset.agent)
    const model = curDraft.model || (agentChanged ? '' : preset.model)
    const matchedEntry = model ? modelList.find((m) => m.slug === model) : undefined
    const modelMissing = !model
    const listed = Array.isArray(matchedEntry?.efforts) ? matchedEntry.efforts.map(effortKey).filter(Boolean) : []
    const supportedEfforts = modelMissing ? [] : listed.length ? listed : EFFORT_KEYS
    const inheritEffort = !modelMissing && !agentChanged && supportedEfforts.includes(preset.effort) ? preset.effort : ''
    if (curDraft.effortMode !== 'inherit' && !supportedEfforts.includes(curDraft.effortMode)) curDraft.effortMode = 'inherit'
    const effort = modelMissing ? '' : curDraft.effortMode === 'inherit' ? inheritEffort : curDraft.effortMode
    return { preset, agentChanged, agent, model, effort, modelMissing, matchedEntry, supportedEfforts, inheritEffort }
  }

  function flattenWorktrees(nodes, out = [], seen = new Set()) {
    for (const node of Array.isArray(nodes) ? nodes : []) {
      if (!node?.worktreeId || seen.has(node.worktreeId)) continue
      seen.add(node.worktreeId)
      out.push(node)
      flattenWorktrees(node.children, out, seen)
    }
    return out
  }

  function renderReviewsTab(root, { ui, snap, callRpc, notify, rerender, getOpenGen }) {
    const { el, button, segmented, modelPicker, field, select, tip, copy } = ui
    const runs = [...(snap?.reviews || [])].sort((a, b) => b.createdAt - a.createdAt)
    const agentGroups = Array.isArray(snap?.modelCatalog?.agents) ? snap.modelCatalog.agents : []
    const agentLabels = new Map(Object.entries(copy.raw.reviewAgent || {}))
    for (const g of agentGroups) if (g?.agent) agentLabels.set(g.agent, g.label || agentLabels.get(g.agent) || g.agent)
    const agentName = (id) => agentLabels.get(id) || id || copy.unknown
    const allModels = [...agentGroups.flatMap((g) => g?.models || []), ...(snap?.modelCatalog?.models || [])]
    const modelName = (slug) => allModels.find((m) => m.slug === slug)?.displayName || slug
    const prePreset = profileForScope(snap, draft.scope)
    const preAgent = String(draft.agent || '').trim().toLowerCase() || prePreset.agent || 'codex'
    const matchedGroup = agentGroups.find((g) => g.agent === preAgent)
    const modelList = matchedGroup?.models?.length ? matchedGroup.models : (preAgent === 'codex' ? (snap?.modelCatalog?.models || []) : [])
    const sel = resolveEffectiveWsSelection(snap, draft.scope, draft, modelList)
    const preset = sel.preset
    const decided = `由 ${agentName(sel.agent)} 决定`
    const inheritModelLabel = copy.defaultLabel(sel.agentChanged || !preset.model ? decided : modelName(preset.model))
    const effOptions = [['inherit', copy.defaultLabel(sel.inheritEffort ? copy.effort(sel.inheritEffort) : decided)],
      ...sel.supportedEfforts.map((value) => [value, copy.effort(value)])]
    const agentChoices = [['', copy.defaultLabel(agentName(preset.agent))]]
    for (const agentId of agentLabels.keys()) if (agentId) agentChoices.push([agentId, agentName(agentId)])

    const costGuard = snap?.roles?.costGuard || { premiumAgents: ['claude'], premiumFreeModes: ['plan-review'] }
    const roleId = draft.scope === 'plan' ? 'plan-review' : 'diff-review'
    const roleObj = snap?.roles?.roles?.[roleId]
    const roleMode = roleObj?.mode || roleId
    const freeModes = costGuard.premiumFreeModes || ['plan-review']
    const premAgents = costGuard.premiumAgents || ['claude']
    const needsRoleAck = !freeModes.includes(roleMode) && Boolean(roleObj && premAgents.includes(roleObj.agent) && !roleObj.premiumAck)
    const needsPremium = !needsRoleAck && !freeModes.includes(roleMode) && premAgents.includes(sel.agent) && (sel.agent !== preset.agent || sel.model !== preset.model)
    const wtNodes = flattenWorktrees(snap?.orchestration?.tree)
    for (const n of wtNodes) wtLabels.set(n.worktreeId, `${n.displayName}${n.branch ? ' (' + n.branch + ')' : ''}`)
    const wtUnavailable = Boolean(snap?.orchestration?.error || snap?.orchestration?.available === false || !wtNodes.length)
    const targetMissing = Boolean(draft.targetWorktreeId && !wtNodes.some((n) => n.worktreeId === draft.targetWorktreeId))
    const wtChoices = [['', '当前工作区'], ...wtNodes.map((n) => [n.worktreeId, wtLabels.get(n.worktreeId) || n.displayName])]
    if (targetMissing) wtChoices.push([draft.targetWorktreeId, `${wtLabels.get(draft.targetWorktreeId) || draft.targetWorktreeId}（${wtUnavailable ? '列表暂不可用' : '目标已失效'}）`])

    let active = runs.find((run) => run.id === draft.runId)
    if (!active && runs.length) { active = runs[0]; selectRun(active) }
    const launch = el('section', 'pt-card pt-ws-stack')
    const header = el('div', 'pt-ws-card-head')
    header.append(el('h2', '', '跨模型审查'))
    if (snap?.workspace?.displayName) header.append(el('span', 'pt-ws-desc', snap.workspace.displayName))
    const scopes = segmented('审查范围', SCOPE_KEYS.map((key) => [key, copy.scope(key)]), draft.scope, (value) => { draft.scope = value; draft.allowPremium = false; rerender() })
    const scopeRow = el('div', 'pt-ws-inline')
    scopeRow.append(scopes)
    if (draft.scope.startsWith('audit-')) scopeRow.append(el('span', 'pt-ws-desc', copy.raw.auditScopeNote || ''))
    const presetHint = el('div', 'pt-ws-desc', '当前有效参数：' + paramLine(sel.agent, sel.model, sel.effort))
    tip(presetHint, '原始参数：' + rawLine(sel.agent, sel.model, sel.effort))
    const fields = el('div', 'pt-ws-fields')
    const wtSelect = select('目标工作树', wtChoices, draft.targetWorktreeId, (value) => { draft.targetWorktreeId = value; rerender() })
    const agentSelect = select('审查代理', agentChoices, draft.agent, (value) => {
      draft.agent = value
      draft.model = ''
      draft.effortMode = 'inherit'
      draft.allowPremium = false
      rerender()
    })
    const model = modelPicker('审查模型', modelList, draft.model, (value) => { draft.model = value; rerender() }, inheritModelLabel)
    const effSel = select('思考等级', effOptions, draft.effortMode, (value) => { draft.effortMode = value; rerender() })
    if (sel.modelMissing) effSel.disabled = true
    const note = field('input', '关注重点', draft.focusNote)
    note.placeholder = '可选，例如：重点看并发与回滚'
    note.addEventListener('input', () => { draft.focusNote = note.value })
    fields.append(labeled('目标工作树', wtSelect), labeled('审查代理', agentSelect), labeled('审查模型', model),
      labeled('思考等级', effSel, sel.modelMissing ? '先选择具体模型，才能指定思考等级' : ''), labeled('关注重点', note))

    let premBanner = null
    const actions = el('div', 'pt-ws-card-actions')
    const launchBtn = button('发起审查', () => {
      const payload = { scope: draft.scope, focusNote: draft.focusNote }
      if (draft.targetWorktreeId) payload.targetWorktreeId = draft.targetWorktreeId
      if (draft.agent) payload.agent = draft.agent
      if (draft.model) payload.model = draft.model
      if (draft.effortMode === 'inherit') payload.effortMode = 'inherit'
      else { payload.effortMode = 'explicit'; payload.effort = draft.effortMode }
      if (needsPremium && draft.allowPremium) payload.allowPremium = true
      if (snap?.activeSession?.sessionId) payload.originSessionId = snap.activeSession.sessionId
      return perform(launchBtn, 'review.start', payload, { message: '已发起' + copy.scope(draft.scope), after: () => { draft.focusNote = ''; draft.allowPremium = false } })
    }, { primary: true })
    if (targetMissing) {
      premBanner = el('div', 'pt-ws-collab-banner')
      premBanner.setAttribute('data-tone', 'warn')
      premBanner.append(el('span', '', wtUnavailable ? '工作树列表暂不可用，已保留所选目标工作树（稍候恢复或改选当前工作区）' : '所选目标工作树已失效，请重新选择'))
      launchBtn.disabled = true
    } else if (needsRoleAck) {
      premBanner = el('div', 'pt-ws-collab-banner')
      premBanner.setAttribute('data-tone', 'warn')
      premBanner.append(el('span', '', `审查角色预设高额度代理「${agentName(preset.agent)}」尚未确认用途，请先在「设置 → 角色配置」保存确认`))
      launchBtn.disabled = true
    } else if (needsPremium) {
      premBanner = el('div', 'pt-ws-collab-banner')
      premBanner.setAttribute('data-tone', 'warn')
      const chkLbl = el('label', 'pt-ws-collab-check')
      const chk = field('input', '本次确认使用高额度代理审查')
      chk.type = 'checkbox'
      chk.checked = draft.allowPremium
      chk.addEventListener('change', () => {
        draft.allowPremium = chk.checked
        launchBtn.disabled = needsPremium && !draft.allowPremium
      })
      chkLbl.append(chk, el('span', '', `${agentName(sel.agent)} 属于高额度代理，确认本次用于改动/专项审查`))
      premBanner.append(chkLbl)
      launchBtn.disabled = !draft.allowPremium
    }
    actions.append(el('span', 'pt-ws-desc', '审查只读运行，不会修改工作区文件'), launchBtn)
    launch.append(header, scopeRow, presetHint, fields)
    if (premBanner) launch.append(premBanner)
    launch.append(actions)
    root.append(launch)

    const layout = el('div', 'pt-ws-review-layout')
    const history = el('section', 'pt-card pt-ws-review-history pt-ws-stack')
    history.append(el('h2', '', '审查记录'))
    for (const run of runs) {
      const item = el('button', 'pt-ws-pick-row')
      item.setAttribute('aria-pressed', String(active?.id === run.id))
      const text = el('span', 'pt-ws-copy')
      const date = Number.isFinite(run.createdAt) ? timeFormat.format(run.createdAt) : '未知时间'
      text.append(el('span', 'pt-ws-label', copy.scope(run.scope) || run.scopeLabel), el('small', 'pt-ws-desc pt-ws-num', date))
      item.append(text, verdict(run))
      item.addEventListener('click', () => { selectRun(run); rerender() })
      history.append(item)
    }
    if (!runs.length) history.append(ui.emptyState({ icon: 'search', title: '暂无审查记录', text: '选好审查范围后点击「发起审查」，结果会出现在这里。' }))
    layout.append(history)
    if (active) layout.append(detail(active))
    root.append(layout)

    function paramLine(agent, slug, effort) {
      return [agentName(agent), slug ? modelName(slug) : copy.defaultLabel(), effort ? copy.effort(effort) : copy.defaultLabel()].join(' / ')
    }
    function rawLine(agent, slug, effort) {
      return [agent || '由档位决定', slug || '由代理决定', effort || '由代理决定'].join(' / ')
    }
    function selectRun(run) {
      if (run.id === draft.runId) return
      draft.runId = run.id; draft.sessionId = ''; draft.extraNote = ''; checked.clear()
    }
    function labeled(label, control, hint = '') {
      const node = el('div', 'pt-ws-form-field')
      node.append(el('span', '', label), control)
      if (hint) node.append(el('span', 'pt-ws-desc', hint))
      return node
    }
    function verdict(run) {
      const view = run.verdict ? copy.verdict(run.verdict)
        : run.status === 'running' ? copy.verdict('PENDING')
          : run.status === 'failed' ? copy.verdict('ERROR') : { label: copy.reviewStatus(run.status) || copy.unknown, tone: 'muted' }
      const chip = el('span', 'pt-ws-badge', view.label)
      chip.setAttribute('data-tone', view.tone)
      return chip
    }
    async function perform(trigger, op, payload, { message = '', after } = {}) {
      const gen = getOpenGen()
      let ok = false
      await ui.runBusy(trigger, async () => {
        const result = await callRpc(op, payload)
        if (!result?.ok || getOpenGen() !== gen) return
        ok = true
        after?.(result)
        if (result.run) selectRun(result.run)
        if (message) notify(result.message || message)
      })
      if (ok && getOpenGen() === gen && op !== 'review.openLocation') rerender()
    }
    function reasonSlot() {
      const slot = el('span', 'pt-ws-desc pt-ws-disabled-reason')
      slot.setAttribute('aria-live', 'polite')
      return slot
    }
    function showReason(control, slot, reason) {
      control.disabled = Boolean(reason)
      slot.textContent = reason
    }
    function detail(run) {
      const box = el('article', 'pt-card pt-ws-stack pt-ws-review-detail')
      const top = el('div', 'pt-ws-card-head')
      const headingLeft = el('div', 'pt-ws-actions')
      headingLeft.append(el('h2', '', (copy.scope(run.scope) || run.scopeLabel) + ' / 第 ' + run.round + ' 轮'))
      if (run.externalDiscovered) {
        const extBadge = el('span', 'pt-ws-badge', '外部发起')
        extBadge.setAttribute('data-tone', 'muted')
        headingLeft.append(extBadge)
      }
      if (run.readonlyCheckStatus && RO_LABELS[run.readonlyCheckStatus]) {
        const [roText, roTone] = RO_LABELS[run.readonlyCheckStatus]
        const roBadge = el('span', 'pt-ws-badge', roText)
        roBadge.setAttribute('data-tone', roTone)
        headingLeft.append(roBadge)
      }
      top.append(headingLeft, verdict(run))
      const defaults = profileForScope(snap, run.scope)
      const runAgent = run.agent || defaults.agent, runModel = run.model || defaults.model
      const modelLine = el('div', 'pt-ws-desc', paramLine(runAgent, runModel, run.effort))
      tip(modelLine, '原始参数：' + rawLine(runAgent, runModel, run.effort))
      box.append(top, modelLine,
        el('p', 'pt-ws-review-summary', run.errorMessage || run.summary || (run.status === 'running' ? '正在整理审查结果…' : '暂无摘要')))
      if (run.readonlyCheckReason && run.readonlyCheckStatus !== 'verified') {
        box.append(el('div', 'pt-ws-desc', `只读校验说明：${run.readonlyCheckReason}`))
      }
      if (run.readonlyViolatedFiles && run.readonlyViolatedFiles.length) {
        const alert = el('p', 'pt-ws-feedback', `只读合规警报（改动 ${run.readonlyViolatedFiles.length} 个文件）：${run.readonlyViolatedFiles.join(', ')}`)
        alert.setAttribute('data-tone', 'danger')
        box.append(alert)
      }
      const coverage = run.reviewScope ? COVERAGE_KEYS.filter((key) => run.reviewScope[key]?.length) : []
      if (coverage.length) {
        const line = el('div', 'pt-ws-inline pt-ws-desc')
        line.append(el('span', '', '覆盖范围：'))
        for (const key of coverage) {
          const term = copy.raw.reviewCoverage?.[key] || { label: key, tip: key }
          const part = el('span', 'pt-ws-num', term.label + ' ' + run.reviewScope[key].length)
          tip(part, term.tip)
          line.append(part)
        }
        box.append(line)
      }
      const violated = Boolean(run.readonlyViolatedFiles && run.readonlyViolatedFiles.length)
      const findings = run.findings || []
      const valid = new Set(findings.map((item) => item.id))
      for (const id of checked) if (!valid.has(id)) checked.delete(id)
      const rules = globalThis.__orcaPtReviewTargets
      const targetSlot = el('div', 'pt-ws-stack')
      let currentRun, agents = [], targetSignature = ''
      const send = button('发回主对话', () => {
        if (send.disabled) return
        return perform(send, 'review.sendToMain', { reviewId: run.id, findingIds: [...checked], sessionId: draft.sessionId }, { message: '已发回主对话' })
          .finally(() => { if (send.isConnected) syncSend() })
      })
      const sendReason = reasonSlot()
      function syncSend() {
        const count = currentRun?.findings.filter((finding) => checked.has(finding.id)).length || 0
        const reason = currentRun ? rules.targetReason(currentRun, agents.length, draft.sessionId) || rules.findingReason(currentRun, count) : copy.raw.reviewSend.noFindings
        showReason(send, sendReason, reason)
        if (send.getAttribute('aria-busy') === 'true') send.disabled = true
      }
      function syncTargets(snapshot) {
        currentRun = snapshot?.reviews?.find((item) => item.id === run.id)
        agents = currentRun ? rules.eligible(currentRun, snapshot.agents || []) : []
        draft.sessionId = rules.select(agents, draft.sessionId, currentRun?.originSessionId, snapshot?.activeSession?.sessionId)
        const rows = agents.map((agent) => [agent.sessionId, agent.title])
        const nextSignature = JSON.stringify([draft.sessionId, rows])
        if (targetSignature !== nextSignature) {
          targetSignature = nextSignature
          targetSlot.hidden = rows.length === 0
          targetSlot.replaceChildren(...(rows.length ? [select('目标主对话', [['', '选择目标主对话'], ...rows], draft.sessionId,
            (value) => { draft.sessionId = value; targetSignature = JSON.stringify([value, rows]); syncSend() })] : []))
        }
        syncSend()
      }
      root.__ptSyncReviewTargets = syncTargets
      syncTargets(snap)
      for (const finding of findings) {
        const row = el('div', 'pt-ws-review-finding')
        const heading = el('div', 'pt-ws-card-head')
        const checkLabel = el('label', 'pt-ws-inline')
        const checkbox = field('input', '选择审查项：' + finding.title)
        checkbox.type = 'checkbox'
        checkbox.checked = checked.has(finding.id)
        checkbox.addEventListener('change', () => {
          if (checkbox.checked) checked.add(finding.id)
          else checked.delete(finding.id)
          syncSend()
        })
        const sevLabel = !/^f-\d+$/.test(String(finding.id || '')) ? `${finding.id} ${finding.severity}` : finding.severity
        const level = el('span', 'pt-ws-badge pt-ws-num', sevLabel)
        level.setAttribute('data-tone', finding.severity === 'P0' ? 'danger' : finding.severity === 'P1' ? 'warn' : 'muted')
        checkLabel.append(checkbox, level, el('span', '', finding.title))
        heading.append(checkLabel)
        if (finding.file) {
          const where = finding.file + (finding.line ? ':' + finding.line : '')
          const jump = button('定位', () => perform(jump, 'review.openLocation', {
            file: finding.file, ...(finding.line ? { line: finding.line } : {}), reviewId: run.id,
            ...(run.workspaceId ? { workspaceId: run.workspaceId } : {})
          }), { ghost: true })
          tip(jump, '在编辑器中打开 ' + where)
          heading.append(jump)
        }
        row.append(heading)
        if (finding.file) row.append(el('code', 'pt-ws-desc', finding.file + (finding.line ? ':' + finding.line : '')))
        for (const text of [finding.impact, finding.evidence, finding.suggestion]) if (text) row.append(el('p', 'pt-ws-desc pt-ws-prose', text))
        box.append(row)
      }
      if (findings.length) {
        const forward = el('div', 'pt-ws-card-actions')
        forward.append(targetSlot, sendReason, send)
        box.append(forward)
      }
      const rereview = el('div', 'pt-ws-card-actions')
      const extra = field('input', '复审补充要求', draft.extraNote)
      extra.placeholder = '复审补充要求（可选）'
      extra.addEventListener('input', () => { draft.extraNote = extra.value })
      const reachedLimit = run.round >= run.maxRounds
      const retry = button(reachedLimit ? '超出轮次上限，仍要复审' : `复审（第 ${run.round + 1} 轮）`,
        () => perform(retry, 'review.rereview', { reviewId: run.id, extraNote: draft.extraNote, explicit: true }))
      const retryReason = reasonSlot()
      const blocked = violated ? '只读违规，结果已作废' : run.status === 'running' ? '审查进行中'
        : run.status !== 'completed' ? '本轮未完成，无法复审' : (!run.reviewSessionId && !run.dispatchId) ? '找不到审查会话，无法复审' : ''
      showReason(retry, retryReason, blocked)
      extra.disabled = Boolean(blocked)
      rereview.append(extra, retryReason, retry)
      box.append(rereview)
      return box
    }
  }

  globalThis.__orcaPtWsReviews = { renderReviewsTab }
})()
