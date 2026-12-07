import { toStrictJson } from './json-safe.ts'
import type { AgentLiveRow, RolesSnapshot, ReviewActionResult, AgentEffort, ReviewRunRecord, ReviewScope, WorkspaceSnapshot } from './protocol.ts'
import { createReviewActions } from './review-actions.ts'
import { captureWorkspaceSnapshotDetailed, checkRereviewEligibility, type SnapshotCaptureResult } from './review-readonly-guard.ts'
import {
  buildInitialReviewRecord, buildRereviewSpec, buildReviewSpec, fetchAndMergeLiveAgents, readAllWorkerPages, type HostAgentLike, type SessionWorkerHint
} from './review-agents.ts'
import {
  buildRound2TransitionRecord, canonicalFsPath, capturePreRereviewBaseline, createOrcaCliRunner,
  dispatchRereviewCli, isDefinitiveFirstSendNonDelivery, isValidPairedWorkspace, launchReviewSessionCli,
  makeClientRetryRequestId, makeRoundToken, reconcilePendingRereviewOnHost, restoreRunEntryInList, type CliErrorWithCode
} from './review-cli.ts'
import { formatReviewAgentLabel, reviewRoleId } from './review-selection.ts'
import { allowedAgentModel, buildRoleMarker } from './agent-roles.ts'
import { createRolesStore, defaultRolesSnapshot } from './agent-roles-store.ts'
import { evaluateDispatchPolicy, readOrchContext, type OrchContextDeps } from './orch-context.ts'
import { dispatchPolicyText } from './ui-copy.ts'
import { findWorktree, loadWorktreePs } from './worktree-lineage.ts'
import type { OrchestrationFacts } from './orchestration-facts.ts'
import { buildWorktreeSelector, hashMessageText, sanitizeUiCopy } from './review-parser.ts'
import { createExternalReviewDiscoverer } from './review-discover.ts'
import {
  DEFAULT_MAX_ROUNDS, MAX_STORED_REVIEWS, pollRunningReviewRun, REVIEWS_STORAGE_KEY, safeErrText, sanitizeStoredReviewRecord
} from './review-runtime.ts'

export { parseReviewOutput, resolveOrcaCliPath, sanitizeUiCopy } from './review-parser.ts'
export interface ReviewManagerDeps {
  getRoles?: () => RolesSnapshot
  orchDeps?: OrchContextDeps
  getFacts?: () => OrchestrationFacts
  storage: { get(key: string): Promise<unknown>; set(key: string, value: unknown): Promise<void> }
  getHostAgents: (workspaceId?: string) => Promise<HostAgentLike[]>
  getWorkspaceContext: () => Promise<{ workspaceId?: string; workspaceKind?: 'worktree' | 'folder'; displayName: string; branch: string; path: string; terminals?: Array<{ id: string; title?: string }> }>
  focusTerminalHost: (terminalId: string) => Promise<boolean>
  openFileHost: (workspaceId: string, filePath: string) => Promise<boolean>
  resolveWorkspaceById?: (workspaceId: string) => Promise<{ workspaceId: string; workspaceKind: 'worktree' | 'folder'; path: string } | null>
  onRunUpdated: (run: ReviewRunRecord) => void
  log: (msg: string) => void
  mockMode: boolean
  runCliJson?: (args: string[]) => Promise<Record<string, unknown>>
  getSessionWorkerHints?: () => ReadonlyMap<string, SessionWorkerHint>
  onCliWorkersObserved?: (cliWorkers: Array<Record<string, unknown>>) => Promise<void>
  getActiveChatSessionId?: () => string
  captureSnapshot?: (workspacePath: string) => Promise<WorkspaceSnapshot | null>
}
export function createReviewManager(deps: ReviewManagerDeps) {
  let runs: ReviewRunRecord[] = []
  const discoveredRuns = new Map<string, ReviewRunRecord>()
  const baselineCaptureMeta = new Map<string, { status: 'ok' | 'not_applicable' | 'unavailable'; reason?: string }>()
  let hasLoadedFromStorage = false
  let loadPromise: Promise<void> | null = null
  let persistRevision = 0
  let lastDiskRevision = 0
  let activePersists = 0
  let activeStrictWrites = 0
  const inFlightPolls = new Set<string>()
  const inFlightRereviews = new Set<string>()
  const runEpochs = new Map<string, number>()

  function findRunById(id: string): ReviewRunRecord | undefined {
    return runs.find((r) => r.id === id) ?? discoveredRuns.get(id)
  }

  function bumpEpoch(reviewId: string): number {
    const next = (runEpochs.get(reviewId) ?? 0) + 1
    runEpochs.set(reviewId, next)
    return next
  }
  const rolesStore = createRolesStore()
  const getRoles = deps.getRoles ?? (() => deps.mockMode || deps.orchDeps ? defaultRolesSnapshot() : rolesStore.read())
  const runOrcaCliJson = createOrcaCliRunner(deps.runCliJson)
  const externalDiscoverer = createExternalReviewDiscoverer()
  async function takeSnapshotDetailed(wsPath: string): Promise<SnapshotCaptureResult> {
    if (deps.captureSnapshot) {
      try {
        const snap = await deps.captureSnapshot(wsPath)
        return snap ? { status: 'ok', snapshot: snap } : { status: 'unavailable', reason: '无法取得工作区前后快照，只读合规尚未确认' }
      } catch {
        return { status: 'unavailable', reason: '工作区快照采样失败，只读合规尚未确认' }
      }
    }
    if (deps.mockMode && !deps.runCliJson) return { status: 'not_applicable', reason: '模拟模式未连接工作区 Git 核验' }
    return captureWorkspaceSnapshotDetailed(wsPath).catch(() => ({ status: 'unavailable' as const, reason: '工作区快照采样失败，只读合规尚未确认' }))
  }

  async function ensureLoaded(strict = false): Promise<void> {
    if (hasLoadedFromStorage) return
    if (!loadPromise) {
      loadPromise = (async () => {
        const stored = (await deps.storage.get(REVIEWS_STORAGE_KEY)) as unknown
        let needsPersist = false
        if (Array.isArray(stored) && stored.length > 0) {
          const existingIds = new Set(runs.map((r) => r.id))
          const validLoaded: ReviewRunRecord[] = []
          for (const item of stored) {
            const { record, repairedInterrupted } = sanitizeStoredReviewRecord(item)
            if (!record) {
              deps.log('隔离并跳过了一条损坏的历史审查记录')
              needsPersist = true
              continue
            }
            if (existingIds.has(record.id)) continue
            existingIds.add(record.id)
            if (repairedInterrupted) needsPersist = true
            validLoaded.push(record)
          }
          runs = [...runs, ...validLoaded].slice(0, MAX_STORED_REVIEWS)
        } else if (stored !== null && stored !== undefined && !Array.isArray(stored)) {
          deps.log('历史审查记录存储格式异常，已忽略损坏数据')
        }
        hasLoadedFromStorage = true
        if (needsPersist) persistRevision += 1
      })()
    }
    const pendingLoad = loadPromise
    try {
      await pendingLoad
    } catch (err) {
      if (loadPromise === pendingLoad) loadPromise = null
      deps.log(`加载历史审查记录失败: ${safeErrText(err)}`)
      if (strict) throw err
    }
  }

  async function persist(strict = false): Promise<void> {
    if (!hasLoadedFromStorage) {
      try {
        await ensureLoaded(true)
      } catch (err) {
        if (strict) throw err
        return
      }
    }
    let snapRev = ++persistRevision
    activePersists += 1
    try {
      while (true) {
        try {
          const snapshot = toStrictJson(runs.slice(0, MAX_STORED_REVIEWS), (m) => deps.log(`[reviews.persist] ${m}`))
          await deps.storage.set(REVIEWS_STORAGE_KEY, snapshot)
        } catch (err) {
          deps.log(`保存审查记录失败: ${safeErrText(err)}`)
          if (strict) throw err
          return
        }
        lastDiskRevision = snapRev
        if (lastDiskRevision === persistRevision) return
        snapRev = persistRevision
      }
    } finally {
      activePersists -= 1
    }
  }

  async function upsertRun(record: ReviewRunRecord, expectedEpoch?: number, strict = false): Promise<boolean> {
    const writeEpoch = expectedEpoch ?? (runEpochs.get(record.id) ?? 0)
    if (expectedEpoch !== undefined && (runEpochs.get(record.id) ?? 0) !== expectedEpoch) {
      return false
    }
    const clean = toStrictJson(record)
    const idx = runs.findIndex((r) => r.id === clean.id)
    const prevEntry = idx >= 0 ? toStrictJson(runs[idx]) : undefined
    if (idx >= 0) runs[idx] = clean
    else runs.unshift(clean)
    if (!strict && activeStrictWrites === 0 && runs.length > MAX_STORED_REVIEWS) {
      runs = runs.slice(0, MAX_STORED_REVIEWS)
    }
    const revBefore = persistRevision
    if (strict) activeStrictWrites += 1
    try {
      await persist(strict)
    } catch (err) {
      if (strict) {
        restoreRunEntryInList(runs, clean.id, prevEntry)
        if (persistRevision > revBefore + 1) await persist(false)
        else if (lastDiskRevision === revBefore) persistRevision = revBefore
        throw err
      }
    } finally {
      if (strict) {
        activeStrictWrites -= 1
        if (activeStrictWrites === 0 && runs.length > MAX_STORED_REVIEWS) runs = runs.slice(0, MAX_STORED_REVIEWS)
      }
    }
    if ((runEpochs.get(clean.id) ?? 0) !== writeEpoch) {
      return false
    }
    deps.onRunUpdated(clean)
    return true
  }

  async function listLiveAgents(filterWorkspaceId?: string, filterWorkspacePath?: string): Promise<AgentLiveRow[]> {
    const activeReviewSids = new Set(runs.map((r) => r.reviewSessionId).filter((x): x is string => Boolean(x)))
    return fetchAndMergeLiveAgents({
      filterWorkspaceId, filterWorkspacePath,
      getHostAgents: deps.getHostAgents,
      getWorkspaceContext: deps.getWorkspaceContext,
      runOrcaCliJson,
      activeReviewSids,
      activeSessionId: deps.getActiveChatSessionId?.(), getFacts: deps.getFacts,
      useCli: !deps.mockMode || Boolean(deps.runCliJson),
      sessionWorkerHints: deps.getSessionWorkerHints?.(),
      onCliWorkersObserved: deps.onCliWorkersObserved
    })
  }

  async function startReview(input: {
    scope: ReviewScope
    focusNote?: string
    targetWorktreeId?: string
    allowPremium?: boolean
    targetAgent?: string
    targetModel?: string
    agent?: string
    model?: string
    effort?: AgentEffort | string
    effortMode?: 'inherit' | 'agent-default' | 'explicit'
    originSessionId?: string
  }): Promise<ReviewActionResult> {
    try { await ensureLoaded(true) } catch (err) {
      return toStrictJson({ ok: false, error: `无法读取历史审查记录，已取消启动：${safeErrText(err)}` })
    }
    const originWs = await deps.getWorkspaceContext()
    let ws = originWs
    if (input.targetWorktreeId) {
      try {
        const row = findWorktree(await loadWorktreePs(runOrcaCliJson), input.targetWorktreeId)
        if (!row || (row.hostId && row.hostId !== 'local')) return { ok: false, error: '本机审查目标工作树不存在' }
        ws = { workspaceId: row.worktreeId, workspaceKind: row.workspaceKind === 'git' ? 'worktree' : 'folder', displayName: row.displayName, path: row.path, branch: row.branch }
      } catch (error) { return { ok: false, error: safeErrText(error) } }
    }
    const roles = getRoles()
    if (roles.error) return toStrictJson({ ok: false, code: roles.code, error: roles.error })
    const preset = roles.roles[reviewRoleId(input.scope)]
    const wsId = String(ws.workspaceId || '').trim()
    const wsPath = String(ws.path || '').trim()

    if (!deps.mockMode || deps.runCliJson) {
      if (!isValidPairedWorkspace(ws)) return toStrictJson({ ok: false, error: '当前工作区缺少成对可核实的工作区标识、类型与真实路径，拒绝启动审查' })
    }
    const targetPath = wsPath || process.cwd()
    const focusNote = sanitizeUiCopy(input.focusNote || '')
    const runId = `rev-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
    const roundToken = makeRoundToken(1)
    const r1Epoch = bumpEpoch(runId)

    const agentsNow = await listLiveAgents(originWs.workspaceId, originWs.path)
    const wantedSid = input.originSessionId?.trim() || deps.getActiveChatSessionId?.() || ''
    const originMain = wantedSid ? agentsNow.find((a) => a.canSendMain && a.sessionId === wantedSid) : agentsNow.find((a) => a.canSendMain && (a.sessionId || a.terminalId))

    const record = buildInitialReviewRecord({
      runId, roundToken, scope: input.scope, focusNote, targetPath, branch: ws.branch,
      workspaceId: wsId || undefined, workspaceKind: ws.workspaceKind, preset,
      agent: input.agent, model: input.model, effort: input.effort, effortMode: input.effortMode,
      originMain, maxRounds: DEFAULT_MAX_ROUNDS
    })
    if (!allowedAgentModel(record.agent || preset.agent, record.model)) return { ok: false, code: 'invalid', error: 'Antigravity 只允许原生模型标识' }
    const orchDeps = deps.orchDeps ?? (deps.mockMode ? { env: {}, sessionDbPath: '', orchestrationDbPath: '' } : undefined)
    const orch = readOrchContext({ callerSessionId: (orchDeps?.env ?? process.env).ORCA_AGENT_SESSION_ID || wantedSid, workspaceId: originWs.workspaceId, workspacePath: originWs.path }, orchDeps)
    const policy = evaluateDispatchPolicy(preset, record.agent || preset.agent, record.model, orch, { allowPremium: input.allowPremium, costGuard: roles.costGuard, targetAgent: input.targetAgent, targetModel: input.targetModel })
    if (!policy.ok) return { ok: false, code: policy.code, error: dispatchPolicyText(policy.code) }
    const baselineRes = await takeSnapshotDetailed(targetPath)
    record.readonlyBaselineStatus = baselineRes.status
    if (baselineRes.status === 'ok') {
      record.readonlyBaseline = baselineRes.snapshot
      baselineCaptureMeta.set(runId, { status: 'ok' })
    } else {
      record.readonlyBaselineReason = baselineRes.reason
      record.readonlyCheckStatus = baselineRes.status
      record.readonlyCheckReason = baselineRes.reason
      baselineCaptureMeta.set(runId, { status: baselineRes.status, reason: baselineRes.reason })
    }
    try { await upsertRun(record, r1Epoch, true) } catch (err) {
      return toStrictJson({ ok: false, error: `无法持久化审查记录，已取消启动：${safeErrText(err)}` })
    }

    if (deps.mockMode && !deps.runCliJson) {
      record.status = 'completed'; record.launchState = 'started'; record.verdict = 'PASS'; record.updatedAt = Date.now()
      record.summary = '模拟模式：未连接真实 Orca 运行时（未拉起外部审查进程）'
      try { await upsertRun(record, r1Epoch, true) } catch (err) {
        return toStrictJson({ ok: false, error: `无法持久化审查记录，已取消启动：${safeErrText(err)}` })
      }
      return toStrictJson({ ok: true, run: record, ...(policy.warnings.length ? { warnings: policy.warnings } : {}) })
    }

    const agentLabel = formatReviewAgentLabel(record.agent)
    try {
      const selector = buildWorktreeSelector({ workspaceId: ws.workspaceId, workspaceKind: ws.workspaceKind, workspacePath: targetPath })
      const spec = buildRoleMarker(preset.id, preset.mode) + '\n' + buildReviewSpec({ scope: input.scope, workspacePath: targetPath, branch: ws.branch, focusNote, roundToken })
      const { sessionId: sid } = await launchReviewSessionCli(runOrcaCliJson, {
        selector,
        spec,
        agent: record.agent,
        model: record.model,
        effort: record.effort,
        expectedWorkspaceId: wsId,
        expectedWorkspacePath: targetPath
      })
      record.reviewSessionId = sid
      record.launchState = 'started'
      record.summary = `${agentLabel} 正在执行第 1 轮审查（会话 ${sid.slice(0, 8)}）`
      record.updatedAt = Date.now()
    } catch (err) {
      const msg = safeErrText(err) || '未知异常'
      record.status = 'failed'; record.verdict = 'ERROR'; record.errorMessage = msg; record.summary = `启动 ${agentLabel} 审查失败：${msg}`; record.updatedAt = Date.now()
      await upsertRun(record, r1Epoch, false)
      return toStrictJson({ ok: false, run: record, error: msg })
    }

    try { await upsertRun(record, r1Epoch, true); return toStrictJson({ ok: true, run: record, ...(policy.warnings.length ? { warnings: policy.warnings } : {}) }) } catch (err) {
      const msg = `${agentLabel} 审查会话已启动（${record.reviewSessionId?.slice(0, 8)}），但会话回执持久化失败：${safeErrText(err)}`
      const retained = toStrictJson({ ...record, summary: msg, errorMessage: msg })
      restoreRunEntryInList(runs, retained.id, retained); persistRevision += 1
      return toStrictJson({ ok: false, run: retained, error: msg })
    }
  }

  async function pollReview(reviewId: string): Promise<ReviewActionResult> {
    await ensureLoaded()
    if (activePersists === 0 && lastDiskRevision !== persistRevision) await persist(false)
    const initial = findRunById(reviewId)
    if (!initial) return toStrictJson({ ok: false, error: '未找到指定审查记录' })
    return pollRunningReviewRun({
      reviewId,
      initial,
      mockMode: deps.mockMode,
      hasCustomCliRunner: Boolean(deps.runCliJson),
      inFlightPolls,
      inFlightRereviews,
      runEpochs,
      baselineCaptureMeta,
      getRun: (id) => runs.find((r) => r.id === id),
      takeSnapshotDetailed,
      upsertRun,
      runOrcaCliJson
    })
  }

  async function rereview(reviewId: string, extraNote = '', opts?: { explicit?: boolean }): Promise<ReviewActionResult> {
    try {
      await ensureLoaded(true)
    } catch (err) {
      return toStrictJson({ ok: false, error: `无法读取历史审查记录，已取消复审：${safeErrText(err)}` })
    }
    if (inFlightRereviews.has(reviewId)) {
      const existing = runs.find((r) => r.id === reviewId)
      return toStrictJson({ ok: false, ...(existing ? { run: existing } : {}), error: '复审请求正在提交，请勿重复点击' })
    }

    inFlightRereviews.add(reviewId)
    try {
      const ownedRun = runs.find((r) => r.id === reviewId)
      const extRun = ownedRun ? undefined : discoveredRuns.get(reviewId)
      const run = ownedRun ?? (extRun ? toStrictJson({ ...extRun, externalDiscovered: false }) : undefined)
      if (!run) return toStrictJson({ ok: false, error: '未找到原审查记录' })
      if (run.status === 'running') {
        if (lastDiskRevision !== persistRevision && run.errorMessage?.includes('状态持久化失败')) {
          const cleanRetry = toStrictJson({ ...run, updatedAt: Date.now() })
          delete cleanRetry.errorMessage
          try {
            await upsertRun(cleanRetry, undefined, true)
            return toStrictJson({ ok: true, run: cleanRetry })
          } catch (err) {
            return toStrictJson({ ok: false, run, error: `复审请求已发送但状态持久化失败：${safeErrText(err)}` })
          }
        }
        return toStrictJson({ ok: false, run, error: '当前审查仍在进行中，请等待本轮结束后再复审' })
      }
      const gateError = checkRereviewEligibility(run, opts)
      if (gateError) return toStrictJson({ ok: false, run, error: gateError })
      if (!run.reviewSessionId && !run.dispatchId && !deps.mockMode) {
        return toStrictJson({ ok: false, run, error: '当前记录缺少关联的会话或派单 ID' })
      }

      const prepEpoch = bumpEpoch(reviewId)
      const nextRound = run.round + 1
      const loadedFromCheckpoint = Boolean(run.pendingRereview && run.pendingRereview.round === nextRound)
      let pending = loadedFromCheckpoint && run.pendingRereview ? { ...run.pendingRereview } : null
      if (!pending) {
        const base =
          !deps.mockMode || deps.runCliJson
            ? await capturePreRereviewBaseline(runOrcaCliJson, readAllWorkerPages, hashMessageText, run)
            : { basePrevHash: run.lastSeenAssistantHash ?? run.prevAssistantHash, baseMessageCount: run.roundBaselineCount ?? 0, baseSeenInboxIds: [...(run.seenInboxIds ?? [])] }
        const r2SnapRes = await takeSnapshotDetailed(run.workspacePath)
        const r2Snap = r2SnapRes.status === 'ok' ? r2SnapRes.snapshot : undefined
        baselineCaptureMeta.set(reviewId, r2SnapRes.status === 'ok' ? { status: 'ok' } : { status: r2SnapRes.status, reason: r2SnapRes.reason })
        const roundToken = makeRoundToken(nextRound)
        pending = {
          round: nextRound,
          roundToken,
          bodyText: buildRereviewSpec(nextRound, roundToken, extraNote),
          ...(run.dispatchId ? { requestId: makeClientRetryRequestId() } : {}),
          ...(base.basePrevHash ? { basePrevHash: base.basePrevHash } : {}),
          baseMessageCount: base.baseMessageCount,
          baseSeenInboxIds: base.baseSeenInboxIds,
          readonlyBaselineStatus: r2SnapRes.status,
          ...(r2SnapRes.status === 'ok' ? { readonlyBaseline: r2SnapRes.snapshot } : { readonlyBaselineReason: r2SnapRes.reason })
        }
        const prevEntry = ownedRun ? toStrictJson(run) : undefined
        const checkpoint = toStrictJson({ ...run, pendingRereview: { ...pending } })
        const cpIdx = runs.findIndex((r) => r.id === checkpoint.id)
        if (cpIdx >= 0) runs[cpIdx] = checkpoint
        else runs.unshift(checkpoint)
        const revBefore = persistRevision
        activeStrictWrites += 1
        try {
          await persist(true)
        } catch (err) {
          restoreRunEntryInList(runs, checkpoint.id, prevEntry)
          if (persistRevision > revBefore + 1) await persist(false)
          else if (lastDiskRevision === revBefore) persistRevision = revBefore
          return toStrictJson({ ok: false, run, error: `无法持久化复审重放检查点，已取消发送：${safeErrText(err)}` })
        } finally {
          activeStrictWrites -= 1
          if (activeStrictWrites === 0 && runs.length > MAX_STORED_REVIEWS) {
            runs = runs.slice(0, MAX_STORED_REVIEWS)
          }
        }
      }

      if (loadedFromCheckpoint && pending && !pending.acceptedByHost && (!deps.mockMode || deps.runCliJson)) {
        const cleanRequestId = typeof pending.requestId === 'string' ? pending.requestId.trim() : ''
        if (cleanRequestId) pending.requestId = cleanRequestId
        else delete pending.requestId
        const reconciled = await reconcilePendingRereviewOnHost(runOrcaCliJson, readAllWorkerPages, run, pending.roundToken)
        if (reconciled.acceptedByHost) {
          pending = {
            ...pending,
            acceptedByHost: true,
            ...(reconciled.followUpDispatchId ? { followUpDispatchId: reconciled.followUpDispatchId } : {})
          }
        } else if (!cleanRequestId) {
          const msg = '上次复审投递结果未明（宿主尚未可见本轮标记且缺少可重放请求凭证），已阻止重复发送'
          const blockedRun: ReviewRunRecord = {
            ...(runs.find((r) => r.id === reviewId) ?? run),
            updatedAt: Date.now(),
            pendingRereview: { ...pending, hadUnknownAttempt: true }
          }
          await upsertRun(blockedRun, prepEpoch, false)
          return toStrictJson({ ok: false, run: blockedRun, error: msg })
        }
      }

      if (!pending.acceptedByHost && (!deps.mockMode || deps.runCliJson)) {
        try {
          const verified = await dispatchRereviewCli(runOrcaCliJson, run, pending)
          pending = {
            ...pending,
            acceptedByHost: true,
            ...(verified.requestId ? { requestId: verified.requestId } : {}),
            ...(verified.dispatchId ? { followUpDispatchId: verified.dispatchId } : {})
          }
        } catch (err) {
          const typedErr = err as CliErrorWithCode
          const msg = safeErrText(err) || '未知异常'
          const latestRun: ReviewRunRecord = { ...(runs.find((r) => r.id === reviewId) ?? run), updatedAt: Date.now() }
          if (isDefinitiveFirstSendNonDelivery(typedErr, loadedFromCheckpoint || pending.hadUnknownAttempt)) {
            delete latestRun.pendingRereview
          } else {
            latestRun.pendingRereview = {
              ...pending,
              hadUnknownAttempt: true,
              ...(pending.requestId
                ? { requestId: pending.requestId }
                : typedErr.orchestrationRequestId
                  ? { requestId: typedErr.orchestrationRequestId }
                  : {})
            }
          }
          await upsertRun(latestRun, prepEpoch, false)
          return toStrictJson({ ok: false, run: latestRun, error: `发送第 ${nextRound} 轮复审失败：${msg}` })
        }
      }

      const activeEpoch = bumpEpoch(reviewId)
      const latestRun = buildRound2TransitionRecord(runs.find((r) => r.id === reviewId) ?? run, pending)
      try {
        await upsertRun(latestRun, activeEpoch, true)
      } catch (err) {
        const msg = `复审请求已发送但状态持久化失败：${safeErrText(err)}`
        const retained = toStrictJson({ ...latestRun, errorMessage: msg, updatedAt: Date.now() })
        restoreRunEntryInList(runs, retained.id, retained)
        persistRevision += 1
        return toStrictJson({ ok: false, run: retained, error: msg })
      }
      return toStrictJson({ ok: true, run: latestRun })
    } finally {
      inFlightRereviews.delete(reviewId)
    }
  }

  const actions = createReviewActions({
    ensureLoaded, getRuns: () => runs, findRun: findRunById, upsertRun, listLiveAgents, getRoles,
    getWorkspaceContext: deps.getWorkspaceContext, openFileHost: deps.openFileHost,
    resolveWorkspaceById: deps.resolveWorkspaceById, runOrcaCliJson,
    hasCustomCliRunner: Boolean(deps.runCliJson), getActiveChatSessionId: deps.getActiveChatSessionId,
    mockMode: deps.mockMode, defaultMaxRounds: DEFAULT_MAX_ROUNDS
  })

  async function pollRunningRuns(): Promise<void> {
    await ensureLoaded()
    if (activePersists === 0 && lastDiskRevision !== persistRevision) await persist(false)
    const staleStarting = runs.filter((r) => r.status === 'running' && !r.reviewSessionId && !r.dispatchId && r.launchState === 'starting' && Date.now() - r.updatedAt > 45_000)
    for (const r of staleStarting) await pollReview(r.id)
    const running = runs.filter((r) => r.status === 'running' && (r.reviewSessionId || r.dispatchId))
    for (const r of running) await pollReview(r.id)
  }

  return {
    async listReviews(opts?: {
      agents?: AgentLiveRow[]
      workspace?: { workspaceId?: string; workspaceKind?: 'worktree' | 'folder'; path?: string; branch?: string }
    }): Promise<ReviewRunRecord[]> {
      await ensureLoaded()
      const manual = runs.slice(0, MAX_STORED_REVIEWS)
      if ((!deps.mockMode || deps.runCliJson) && opts?.agents && opts.agents.length > 0) {
        const discovered = await externalDiscoverer.discover({
          workspaceId: opts.workspace?.workspaceId,
          workspaceKind: opts.workspace?.workspaceKind,
          workspacePath: opts.workspace?.path,
          branch: opts.workspace?.branch,
          agents: opts.agents,
          existingRuns: manual,
          runOrcaCliJson
        }).catch(() => [])
        if (discovered.length > 0) {
          for (const d of discovered) {
            discoveredRuns.set(d.id, d)
            if (discoveredRuns.size > 50) {
              const oldest = discoveredRuns.keys().next().value
              if (oldest) discoveredRuns.delete(oldest)
            }
          }
          const activeManual = manual.filter((r) => r.status === 'running')
          const doneManual = manual.filter((r) => r.status !== 'running')
          return toStrictJson([...activeManual, ...[...doneManual, ...discovered].sort((a, b) => b.updatedAt - a.updatedAt)].slice(0, MAX_STORED_REVIEWS))
        }
      }
      return toStrictJson(manual)
    },
    hasRunningReviews(): boolean {
      return runs.some((r) => r.status === 'running' && Boolean(r.reviewSessionId || r.dispatchId))
    },
    hasPendingPersist(): boolean {
      return lastDiskRevision !== persistRevision
    },
    listLiveAgents,
    startReview,
    pollReview,
    pollRunningRuns,
    rereview,
    importReport: async (input: Parameters<typeof actions.importReport>[0]) => {
      const res = await actions.importReport(input)
      if (res.ok && res.run) bumpEpoch(res.run.id)
      return res
    },
    sendToMain: actions.sendToMain,
    openLocation: actions.openLocation
  }
}
