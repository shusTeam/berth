;(function initWorkspaceCollabTab() {
  const VIEWS = [['all', '全部'], ['dispatch', '派发与任务'], ['review', '跨模型审查']]
  let subView = 'all'

  function renderCollabTab(root, ctx) {
    const { ui, rerender } = ctx
    const { el, segmented } = ui
    if (ctx.collabSection === 'adopt' && subView === 'review') subView = 'all'

    const topBar = el('div', 'pt-ws-collab-split')
    const subSeg = segmented('协作视图', VIEWS, subView, (val) => {
      subView = val
      rerender()
    })
    topBar.append(subSeg)
    if (ctx.snap?.workspace?.displayName) {
      topBar.append(el('span', 'pt-ws-desc', `当前工作区：${ctx.snap.workspace.displayName}`))
    }
    root.append(topBar)

    const reviewWrap = el('div', 'pt-ws-stack')
    globalThis.__orcaPtWsCollabTree?.renderAdoptCard?.(root, ctx)

    if (subView !== 'review') {
      globalThis.__orcaPtWsCollabDispatch?.renderDispatchCard?.(root, ctx)
      globalThis.__orcaPtWsCollabTree?.renderTasksCard?.(root, ctx)
    }
    if (subView !== 'dispatch') {
      globalThis.__orcaPtWsReviews?.renderReviewsTab?.(reviewWrap, ctx)
      root.append(reviewWrap)
    }

    root.__ptSyncReviewTargets = (snapshot) => reviewWrap.__ptSyncReviewTargets?.(snapshot)
  }

  globalThis.__orcaPtWsCollab = { renderCollabTab }
})()
