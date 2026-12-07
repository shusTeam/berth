;(function initWorkspaceCollabTree() {
  const STATE_LABELS = { working: '工作中', waiting: '待回答', done: '已交付', failed: '异常', unknown: '未知' }
  const FILTER_MODES = [['all', '全部'], ['active', '进行中'], ['waiting', '待回答'], ['done', '已交付'], ['failed', '异常']]
  const BLOCKER_COPY = {
    orchestration_unavailable: '编排数据库不可用',
    main_worktree: '主工作树受保护，不可移除',
    pinned: '工作树已固定，请先取消固定',
    active: '当前正位于此工作树，请先切回其他工作树',
    live_terminals: '仍有活跃或状态未知的终端',
    child_worktrees: '名下仍有子工作树，请先清理或归拢',
    unsettled_dispatch: '仍有未结束的子代理派发',
    head_unavailable: '无法核实 Git HEAD 提交',
    dirty_worktree: '存在未提交或未跟踪改动，已拦截清理',
    ahead_of_upstream: '分支领先上游远程提交',
    unmerged_commits: '尚有未合并到基线分支的提交',
    base_branch_unavailable: '无法校验基线分支合并状态'
  }
  const timeFmt = new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })
  let taskFilter = 'all'
  const cleanupPlans = new Map()
  const questionDrafts = new Map()
  const premiumReviewNeeded = new Set()

  function stateTone(state, hasQuestion) {
    if (hasQuestion || state === 'waiting') return 'warn'
    if (state === 'failed') return 'danger'
    if (state === 'done') return 'ok'
    return 'muted'
  }

  function matchTask(task) {
    if (taskFilter === 'all') return true
    if (taskFilter === 'active') return task.state === 'working'
    if (taskFilter === 'waiting') return Boolean(task.hasOpenQuestion || task.state === 'waiting')
    if (taskFilter === 'done') return task.state === 'done'
    if (taskFilter === 'failed') return task.state === 'failed'
    return true
  }

  function renderAdoptCard(root, { ui, snap, callRpc, notify, collabSection, clearCollabSection, rerender }) {
    const { el, button } = ui
    const cands = Array.isArray(snap?.orchestration?.adoptCandidates) ? snap.orchestration.adoptCandidates : []
    if (!cands.length) return

    const card = el('section', 'pt-card pt-ws-stack')
    if (collabSection === 'adopt') card.setAttribute('data-highlight', '1')
    const head = el('div', 'pt-ws-card-head')
    head.append(el('h2', '', `可归拢的孤立工作树 (${cands.length})`))
    const allBtn = button('一键归拢全部', () => ui.runBusy(allBtn, async () => {
      const pairs = cands.map((c) => ({ childWorktreeId: c.childWorktreeId, parentWorktreeId: c.parentWorktreeId }))
      const res = await callRpc('worktree.adopt', { pairs })
      if (res?.ok) {
        clearCollabSection?.()
        notify(`已归拢 ${res.applied} 棵子工作树`)
        rerender()
      }
    }), { primary: true })
    head.append(allBtn)

    const list = el('div', 'pt-ws-collab-adopt-list')
    for (const c of cands) {
      const row = el('div', 'pt-ws-collab-adopt-row')
      const copy = el('div', 'pt-ws-stack')
      copy.append(el('strong', '', `${c.childName} → ${c.parentName}`),
        el('span', 'pt-ws-desc', `分支 ${c.childBranch || '未知'}`))
      const oneBtn = button('归拢', () => ui.runBusy(oneBtn, async () => {
        const res = await callRpc('worktree.adopt', { pairs: [{ childWorktreeId: c.childWorktreeId, parentWorktreeId: c.parentWorktreeId }] })
        if (res?.ok) { clearCollabSection?.(); notify(`已归拢 ${c.childName}`); rerender() }
      }), { ghost: true })
      row.append(copy, oneBtn)
      list.append(row)
    }

    card.append(head, el('span', 'pt-ws-desc', '检测到由当前主工作树发起但挂在顶层的子工作树，归拢后只调整父子关系，不修改代码。'), list)
    root.append(card)
  }

  function renderTasksCard(root, { ui, snap, callRpc, notify, rerender, getOpenGen }) {
    const { el, button, field, segmented, tip, copy } = ui
    const tasks = Array.isArray(snap?.orchestration?.tasks) ? [...snap.orchestration.tasks] : []
    tasks.sort((a, b) => Number(b.updatedAt || 0) - Number(a.updatedAt || 0))
    const card = el('section', 'pt-card pt-ws-stack')
    const head = el('div', 'pt-ws-card-head')
    head.append(el('h2', '', '工作树编排任务板'))
    head.append(segmented('任务筛选', FILTER_MODES, taskFilter, (val) => { taskFilter = val; rerender() }))
    card.append(head)

    if (snap?.orchestration?.error) {
      const errBanner = el('div', 'pt-ws-collab-banner')
      errBanner.setAttribute('data-tone', 'danger')
      errBanner.append(el('span', '', `编排数据库读取失败：${snap.orchestration.error}`))
      card.append(errBanner)
    }

    const filtered = tasks.filter(matchTask)
    if (!filtered.length) {
      card.append(ui.emptyState({ icon: 'search', title: '暂无匹配的编排任务', text: tasks.length ? '换个状态筛选试试看' : '在上方发起子代理任务后，工作树进展与产物会显示在这里。' }))
      root.append(card)
      return
    }

    const diffRole = snap?.roles?.roles?.['diff-review']
    const premAgents = snap?.roles?.costGuard?.premiumAgents || ['claude']
    const list = el('div', 'pt-ws-collab-task-list')

    async function doAction(btn, payload, okMsg) {
      const gen = getOpenGen()
      const exec = async () => {
        const res = await callRpc('subagent.action', payload)
        if (getOpenGen() !== gen) return
        if (res?.code === 'premium_agent_blocked') {
          premiumReviewNeeded.add(payload.dispatchId)
          rerender()
          return
        }
        if (res?.ok) {
          if (payload.action === 'answer') questionDrafts.delete(payload.dispatchId)
          if (payload.action === 'review') premiumReviewNeeded.delete(payload.dispatchId)
          notify(res.message || okMsg)
          rerender()
        }
      }
      if (btn) await ui.runBusy(btn, exec)
      else await exec()
    }

    for (const task of filtered) {
      const row = el('article', 'pt-ws-collab-task')
      const top = el('div', 'pt-ws-card-head')
      const titleWrap = el('div', 'pt-ws-actions')
      titleWrap.append(el('span', 'pt-ws-collab-role-tag', task.roleShort || '子'), el('strong', '', task.title || task.taskId))
      const badges = el('div', 'pt-ws-actions')
      const stBadge = el('span', 'pt-ws-badge', STATE_LABELS[task.state] || copy.unknown)
      stBadge.setAttribute('data-tone', stateTone(task.state, task.hasOpenQuestion))
      badges.append(stBadge)
      if (task.latestReviewVerdict) {
        const rv = copy.verdict(task.latestReviewVerdict)
        const rvChip = el('span', 'pt-ws-badge', '审查：' + rv.label)
        rvChip.setAttribute('data-tone', rv.tone)
        badges.append(rvChip)
      }
      if (task.suspectedSubcontract) {
        const warn = el('span', 'pt-ws-badge', '疑似转包')
        warn.setAttribute('data-tone', 'danger')
        badges.append(warn)
      }
      if (task.unauthorizedNested) {
        const warn = el('span', 'pt-ws-badge', '越权孙代理')
        warn.setAttribute('data-tone', 'danger')
        badges.append(warn)
      }
      top.append(titleWrap, badges)

      const metaParts = [
        task.roleLabel || task.roleId,
        [task.agent, task.model].filter(Boolean).join(' / '),
        task.branch ? `分支 ${task.branch}` : (task.worktreeLabel || ''),
        Array.isArray(task.filesModified) && task.filesModified.length ? `改动 ${task.filesModified.length} 文件` : '',
        Number.isFinite(task.updatedAt) ? timeFmt.format(task.updatedAt) : ''
      ].filter(Boolean)
      const metaLine = el('div', 'pt-ws-desc', metaParts.join(' / '))
      if (task.dispatchId) tip(metaLine, `派发 ID: ${task.dispatchId}`)
      row.append(top, metaLine)

      const noteText = task.lastError || task.finalReport || task.progressNote
      if (noteText) {
        const noteEl = el('p', 'pt-ws-desc pt-ws-prose', noteText)
        if (task.lastError) noteEl.setAttribute('data-tone', 'danger')
        row.append(noteEl)
      }

      if (task.hasOpenQuestion && task.openQuestion) {
        const qBox = el('div', 'pt-ws-collab-question')
        qBox.append(el('strong', '', '等待回复：' + (task.openQuestion.subject || '子代理提问')),
          el('span', 'pt-ws-desc', task.openQuestion.body || ''))
        const replyRow = el('div', 'pt-ws-inline-field')
        const replyIn = field('input', '回复内容', questionDrafts.get(task.dispatchId) || '')
        replyIn.placeholder = '输入回答并直接发回该子代理…'
        replyIn.addEventListener('input', () => { questionDrafts.set(task.dispatchId, replyIn.value); ui.fieldError(replyIn, '') })
        const sendReply = button('回复', () => {
          const text = replyIn.value.trim()
          if (!text) { ui.fieldError(replyIn, '请填写回复内容'); return }
          return doAction(sendReply, { dispatchId: task.dispatchId, action: 'answer', text, questionMessageId: task.openQuestion.messageId }, '已回复子代理')
        }, { primary: true })
        replyRow.append(replyIn, sendReply)
        qBox.append(replyRow)
        row.append(qBox)
      }

      const actBar = el('div', 'pt-ws-card-actions')
      const leftActs = el('div', 'pt-ws-actions')
      const rightActs = el('div', 'pt-ws-actions')

      if (task.worktreeId) {
        const openBtn = button('打开工作树', () => doAction(openBtn, { dispatchId: task.dispatchId, action: 'open' }, '已切换至关联工作树'), { ghost: true })
        leftActs.append(openBtn)
      }
      if (task.worktreeId && task.roleMode === 'implement') {
        const askPrem = premiumReviewNeeded.has(task.dispatchId) || Boolean(diffRole && premAgents.includes(diffRole.agent) && !diffRole.premiumAck)
        if (askPrem) {
          leftActs.append(ui.confirmButton('审查目标', () => doAction(null, { dispatchId: task.dispatchId, action: 'review', reviewScope: 'diff', allowPremium: true }, '已发起目标审查'),
            { confirmLabel: '高额度代理，确认审查目标', ghost: true }))
        } else {
          const revBtn = button('审查目标', () => doAction(revBtn, { dispatchId: task.dispatchId, action: 'review', reviewScope: 'diff' }, '已发起目标改动审查'), { ghost: true })
          leftActs.append(revBtn)
        }
      }
      if (task.state === 'done' && task.finalReport) {
        const handoffBtn = button('发回主对话', () => doAction(handoffBtn, { dispatchId: task.dispatchId, action: 'handoff' }, '已将工作树交付发回主对话'), { ghost: true })
        leftActs.append(handoffBtn)
      }
      if (task.state === 'working' || task.state === 'waiting') {
        rightActs.append(ui.confirmButton('停止', () => doAction(null, { dispatchId: task.dispatchId, action: 'stop' }, '已停止子代理'), { confirmLabel: '确认停止', ghost: true }))
      } else if (task.state === 'done' && task.terminalHandle) {
        const relBtn = button('释放终端', () => doAction(relBtn, { dispatchId: task.dispatchId, action: 'release' }, '已释放终端'), { ghost: true })
        rightActs.append(relBtn)
      }
      if (task.worktreeId) {
        const cleanBtn = button('安全清理', () => ui.runBusy(cleanBtn, async () => {
          const res = await callRpc('subagent.cleanupPlan', { worktreeId: task.worktreeId }, { local: true })
          if (!res?.ok || !res.plan) { notify(res?.error || '无法生成清理检查单', 'danger'); return }
          cleanupPlans.set(task.worktreeId, { plan: res.plan, deleteMergedBranch: false })
          rerender()
        }), { ghost: true })
        rightActs.append(cleanBtn)
      }
      actBar.append(leftActs, rightActs)
      row.append(actBar)

      const savedPlan = task.worktreeId ? cleanupPlans.get(task.worktreeId) : null
      if (savedPlan?.plan) {
        const plan = savedPlan.plan
        const expired = Date.now() > Number(plan.expiresAt || 0)
        const cBox = el('div', 'pt-ws-collab-cleanup')
        cBox.append(el('strong', '', `清理检查：${plan.branch || plan.worktreeId}（改动 ${plan.modifiedCount} / 领先 ${plan.aheadCount}）`))
        for (const b of plan.blockers || []) {
          const line = el('span', 'pt-ws-desc', '阻断：' + (BLOCKER_COPY[b] || b))
          line.setAttribute('data-tone', 'danger')
          cBox.append(line)
        }
        for (const w of plan.warnings || []) {
          const line = el('span', 'pt-ws-desc', '警示：' + (BLOCKER_COPY[w] || w))
          line.setAttribute('data-tone', 'warn')
          cBox.append(line)
        }
        if (Array.isArray(plan.unmergedCommits) && plan.unmergedCommits.length) {
          cBox.append(el('pre', 'pt-ws-collab-code', plan.unmergedCommits.join('\n')))
        }
        if (plan.canDeleteMergedBranch) {
          const delLbl = el('label', 'pt-ws-collab-check')
          const delChk = field('input', '同时删除已合并分支')
          delChk.type = 'checkbox'
          delChk.checked = Boolean(savedPlan.deleteMergedBranch)
          delChk.addEventListener('change', () => { savedPlan.deleteMergedBranch = delChk.checked })
          delLbl.append(delChk, el('span', '', '同时删除已完全合并的本地分支'))
          cBox.append(delLbl)
        }
        if (expired) {
          const expEl = el('span', 'pt-ws-desc', '检查快照已超过 90 秒有效期，请重新检查')
          expEl.setAttribute('data-tone', 'warn')
          cBox.append(expEl)
        }
        const cActs = el('div', 'pt-ws-actions')
        const recheck = button('重新检查', () => ui.runBusy(recheck, async () => {
          const res = await callRpc('subagent.cleanupPlan', { worktreeId: plan.worktreeId }, { local: true })
          if (res?.ok && res.plan) cleanupPlans.set(plan.worktreeId, { plan: res.plan, deleteMergedBranch: false })
          else notify(res?.error || '检查失败', 'danger')
          rerender()
        }), { ghost: true })
        const cancel = button('取消', () => { cleanupPlans.delete(plan.worktreeId); rerender() }, { ghost: true })
        cActs.append(recheck, cancel)
        if (plan.canClean && !expired) {
          const execWrap = ui.confirmButton('确认移除工作树', async () => {
            const res = await callRpc('subagent.cleanupExecute', {
              worktreeId: plan.worktreeId, planDigest: plan.digest, deleteMergedBranch: Boolean(savedPlan.deleteMergedBranch)
            })
            if (res?.ok) { cleanupPlans.delete(plan.worktreeId); notify('已安全移除工作树'); rerender() }
            else if (res && (res.code === 'plan_expired' || res.code === 'plan_mismatch' || /已过期|状态已变化|请重新检查/.test(String(res.error || '')))) {
              cleanupPlans.delete(plan.worktreeId)
              rerender()
            }
          }, { confirmLabel: '执行永久清理', ghost: false })
          cActs.append(execWrap)
        }
        cBox.append(cActs)
        row.append(cBox)
      }

      list.append(row)
    }

    card.append(list)
    root.append(card)
  }

  globalThis.__orcaPtWsCollabTree = { renderAdoptCard, renderTasksCard }
})()
