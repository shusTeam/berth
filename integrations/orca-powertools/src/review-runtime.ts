import { toStrictJson } from './json-safe.ts'
import type { ReviewActionResult, ReviewFinding, ReviewRunRecord, ReviewScope, WorkspaceSnapshot } from './protocol.ts'
import { readAllWorkerPages } from './review-agents.ts'
import { applyExtractedFieldsToRun } from './review-cli.ts'
import { extractFromAgentRead, extractFromWorkerReadPages } from './review-parser.ts'
import { applyReadonlyViolationIfDirty, hasCompleteGitBaselineFingerprints, type SnapshotCaptureResult } from './review-readonly-guard.ts'

export const REVIEWS_STORAGE_KEY = 'reviewsHistoryV1'
export const MAX_STORED_REVIEWS = 25
export const DEFAULT_MAX_ROUNDS = 2

const VALID_SCOPES = new Set<ReviewScope>(['diff', 'plan', 'audit-perf', 'audit-security', 'audit-arch'])
const VALID_STATUSES = new Set(['running', 'completed', 'failed'])
const VALID_VERDICTS = new Set(['PENDING', 'PASS', 'NEEDS_CHANGES', 'ERROR'])
const VALID_SEV = new Set(['P0', 'P1', 'P2'])

export function safeErrText(err: unknown): string {
  if (err instanceof Error) return err.message.trim()
  try {
    return String(err ?? '').trim()
  } catch {
    return '未知异常'
  }
}

export function sanitizeStoredFinding(raw: unknown): ReviewFinding | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  if (typeof r.id !== 'string' || !r.id.trim()) return null
  if (typeof r.severity !== 'string' || !VALID_SEV.has(r.severity)) return null
  if (typeof r.title !== 'string' || typeof r.impact !== 'string' || typeof r.evidence !== 'string') return null
  return {
    id: r.id,
    severity: r.severity as ReviewFinding['severity'],
    title: r.title,
    impact: r.impact,
    evidence: r.evidence,
    suggestion: typeof r.suggestion === 'string' ? r.suggestion : '',
    ...(typeof r.file === 'string' && r.file ? { file: r.file } : {}),
    ...(typeof r.line === 'number' && Number.isFinite(r.line) ? { line: r.line } : {}),
    ...(typeof r.resolved === 'boolean' ? { resolved: r.resolved } : {})
  }
}

export function sanitizeStoredReviewRecord(raw: unknown): { record: ReviewRunRecord | null; repairedInterrupted: boolean } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { record: null, repairedInterrupted: false }
  const r = raw as Record<string, unknown>
  if (typeof r.id !== 'string' || !r.id.trim()) return { record: null, repairedInterrupted: false }
  if (typeof r.status !== 'string' || !VALID_STATUSES.has(r.status)) return { record: null, repairedInterrupted: false }
  if (typeof r.verdict !== 'string' || !VALID_VERDICTS.has(r.verdict)) return { record: null, repairedInterrupted: false }
  if (!Array.isArray(r.findings)) return { record: null, repairedInterrupted: false }
  if (typeof r.summary !== 'string' || typeof r.model !== 'string' || typeof r.effort !== 'string') return { record: null, repairedInterrupted: false }
  if (typeof r.round !== 'number' || !Number.isFinite(r.round) || typeof r.maxRounds !== 'number' || !Number.isFinite(r.maxRounds)) {
    return { record: null, repairedInterrupted: false }
  }
  const findings = r.findings.map(sanitizeStoredFinding).filter((f): f is ReviewFinding => Boolean(f))
  const scope = (typeof r.scope === 'string' && VALID_SCOPES.has(r.scope as ReviewScope) ? r.scope : 'diff') as ReviewScope
  const copy: ReviewRunRecord = {
    id: r.id,
    createdAt: typeof r.createdAt === 'number' && Number.isFinite(r.createdAt) ? r.createdAt : Date.now(),
    updatedAt: typeof r.updatedAt === 'number' && Number.isFinite(r.updatedAt) ? r.updatedAt : Date.now(),
    workspacePath: typeof r.workspacePath === 'string' ? r.workspacePath : '',
    branch: typeof r.branch === 'string' ? r.branch : '当前分支',
    scope,
    scopeLabel: typeof r.scopeLabel === 'string' && r.scopeLabel ? r.scopeLabel : '双轨只读审查',
    focusNote: typeof r.focusNote === 'string' ? r.focusNote : '',
    round: r.round,
    maxRounds: r.maxRounds,
    status: r.status as ReviewRunRecord['status'],
    verdict: r.verdict as ReviewRunRecord['verdict'],
    summary: r.summary,
    agent: typeof r.agent === 'string' && r.agent.trim() ? r.agent.trim() : 'codex',
    model: r.model,
    effort: r.effort,
    findings,
    source: r.source === 'auto' ? 'auto' : 'manual',
    ...(typeof r.workspaceId === 'string' ? { workspaceId: r.workspaceId } : {}),
    ...(r.workspaceKind === 'worktree' || r.workspaceKind === 'folder' ? { workspaceKind: r.workspaceKind } : {}),
    ...(typeof r.roundToken === 'string' ? { roundToken: r.roundToken } : {}),
    ...(r.launchState === 'starting' || r.launchState === 'started' ? { launchState: r.launchState } : {}),
    ...(typeof r.errorMessage === 'string' ? { errorMessage: r.errorMessage } : {}),
    ...(typeof r.originSessionId === 'string' ? { originSessionId: r.originSessionId } : {}),
    ...(r.originSessionKind === 'chat' || r.originSessionKind === 'terminal' ? { originSessionKind: r.originSessionKind } : {}),
    ...(typeof r.originTerminalHandle === 'string' ? { originTerminalHandle: r.originTerminalHandle } : {}),
    ...(typeof r.originTitle === 'string' ? { originTitle: r.originTitle } : {}),
    ...(typeof r.reviewSessionId === 'string' ? { reviewSessionId: r.reviewSessionId } : {}),
    ...(typeof r.taskId === 'string' ? { taskId: r.taskId } : {}),
    ...(typeof r.dispatchId === 'string' ? { dispatchId: r.dispatchId } : {}),
    ...(typeof r.runId === 'string' ? { runId: r.runId } : {}),
    ...(typeof r.rawReportPath === 'string' ? { rawReportPath: r.rawReportPath } : {}),
    ...(r.pendingRereview && typeof r.pendingRereview === 'object' && !Array.isArray(r.pendingRereview)
      ? { pendingRereview: r.pendingRereview as ReviewRunRecord['pendingRereview'] } : {}),
    ...(r.reviewScope && typeof r.reviewScope === 'object' && !Array.isArray(r.reviewScope)
      ? { reviewScope: r.reviewScope as ReviewRunRecord['reviewScope'] } : {}),
    ...(r.readonlyBaseline && typeof r.readonlyBaseline === 'object' && !Array.isArray(r.readonlyBaseline)
      ? { readonlyBaseline: r.readonlyBaseline as ReviewRunRecord['readonlyBaseline'] } : {}),
    ...(r.readonlyBaselineStatus === 'ok' || r.readonlyBaselineStatus === 'not_applicable' || r.readonlyBaselineStatus === 'unavailable'
      ? { readonlyBaselineStatus: r.readonlyBaselineStatus } : {}),
    ...(typeof r.readonlyBaselineReason === 'string' ? { readonlyBaselineReason: r.readonlyBaselineReason } : {}),
    ...(Array.isArray(r.readonlyViolatedFiles) ? { readonlyViolatedFiles: r.readonlyViolatedFiles.filter((x): x is string => typeof x === 'string') } : {}),
    ...(r.readonlyCheckStatus === 'verified' || r.readonlyCheckStatus === 'violated' || r.readonlyCheckStatus === 'not_applicable' || r.readonlyCheckStatus === 'unavailable'
      ? { readonlyCheckStatus: r.readonlyCheckStatus } : {}),
    ...(typeof r.readonlyCheckReason === 'string' ? { readonlyCheckReason: r.readonlyCheckReason } : {}),
    ...(typeof r.externalDiscovered === 'boolean' ? { externalDiscovered: r.externalDiscovered } : {}),
    ...(typeof r.prevAssistantHash === 'string' ? { prevAssistantHash: r.prevAssistantHash } : {}),
    ...(typeof r.lastSeenAssistantHash === 'string' ? { lastSeenAssistantHash: r.lastSeenAssistantHash } : {}),
    ...(typeof r.roundBaselineCount === 'number' && Number.isFinite(r.roundBaselineCount) ? { roundBaselineCount: r.roundBaselineCount } : {}),
    ...(Array.isArray(r.seenInboxIds) ? { seenInboxIds: r.seenInboxIds.filter((x): x is string => typeof x === 'string') } : {})
  }
  if (copy.readonlyBaseline && !hasCompleteGitBaselineFingerprints(copy.readonlyBaseline) && copy.readonlyBaselineStatus !== 'not_applicable') {
    copy.readonlyBaselineStatus = 'unavailable'
    copy.readonlyBaselineReason = copy.readonlyBaselineReason || '历史基线快照缺少 Git 引用与索引指纹，只读核验不可用'
    if (copy.readonlyCheckStatus === 'verified' || !copy.readonlyCheckStatus) {
      copy.readonlyCheckStatus = 'unavailable'
      copy.readonlyCheckReason = copy.readonlyBaselineReason
    }
  }
  let repairedInterrupted = false
  if (copy.status === 'running' && !copy.reviewSessionId && !copy.dispatchId) {
    copy.status = 'failed'
    copy.verdict = 'ERROR'
    copy.launchState = 'starting'
    copy.errorMessage = '首轮审查启动中断，未收到会话回执，请重新发起'
    copy.summary = copy.errorMessage
    repairedInterrupted = true
  }
  return { record: toStrictJson(copy), repairedInterrupted }
}

export async function pollRunningReviewRun(ctx: {
  reviewId: string
  initial: ReviewRunRecord
  mockMode: boolean
  hasCustomCliRunner: boolean
  inFlightPolls: Set<string>
  inFlightRereviews: Set<string>
  runEpochs: Map<string, number>
  baselineCaptureMeta: Map<string, { status: 'ok' | 'not_applicable' | 'unavailable'; reason?: string }>
  getRun: (id: string) => ReviewRunRecord | undefined
  takeSnapshotDetailed: (wsPath: string) => Promise<SnapshotCaptureResult>
  upsertRun: (record: ReviewRunRecord, expectedEpoch?: number, strict?: boolean) => Promise<boolean>
  runOrcaCliJson: (args: string[]) => Promise<Record<string, unknown>>
}): Promise<ReviewActionResult> {
  const {
    reviewId, initial, mockMode, hasCustomCliRunner, inFlightPolls, inFlightRereviews,
    runEpochs, baselineCaptureMeta, getRun, takeSnapshotDetailed, upsertRun, runOrcaCliJson
  } = ctx

  if (initial.status === 'running' && !initial.reviewSessionId && !initial.dispatchId && (!mockMode || hasCustomCliRunner)) {
    if (initial.launchState === 'starting' && Date.now() - initial.updatedAt > 45_000) {
      const failedRun: ReviewRunRecord = {
        ...initial,
        status: 'failed',
        verdict: 'ERROR',
        errorMessage: '首轮审查启动超时或中断，未收到会话回执，请重新发起',
        summary: '首轮审查启动超时或中断，未收到会话回执，请重新发起',
        updatedAt: Date.now()
      }
      await upsertRun(failedRun, runEpochs.get(reviewId), false)
      return toStrictJson({ ok: true, run: failedRun })
    }
  }
  if (initial.status !== 'running' || (mockMode && !hasCustomCliRunner) || (!initial.reviewSessionId && !initial.dispatchId)) {
    return toStrictJson({ ok: true, run: initial })
  }
  if (inFlightPolls.has(reviewId) || inFlightRereviews.has(reviewId)) {
    return toStrictJson({ ok: true, run: initial })
  }

  inFlightPolls.add(reviewId)
  const startEpoch = runEpochs.get(reviewId) ?? 0
  const expectedRound = initial.round
  const expectedToken = initial.roundToken

  const isSnapshotStale = (): ReviewRunRecord | null => {
    const current = getRun(reviewId)
    if (
      !current ||
      current.status !== 'running' ||
      inFlightRereviews.has(reviewId) ||
      (runEpochs.get(reviewId) ?? 0) !== startEpoch ||
      current.round !== expectedRound ||
      current.roundToken !== expectedToken
    ) {
      return null
    }
    return current
  }

  const verifyReadonlyOrAbortIfStale = async (nextRun: ReviewRunRecord, baseline: WorkspaceSnapshot | undefined): Promise<boolean> => {
    if (nextRun.status !== 'completed') return false
    const persistedBefore =
      nextRun.readonlyBaselineStatus === 'not_applicable'
        ? { status: 'not_applicable' as const, reason: nextRun.readonlyBaselineReason || nextRun.readonlyCheckReason }
        : nextRun.readonlyBaselineStatus === 'unavailable'
          ? { status: 'unavailable' as const, reason: nextRun.readonlyBaselineReason || nextRun.readonlyCheckReason }
          : baseline && !hasCompleteGitBaselineFingerprints(baseline)
            ? { status: 'unavailable' as const, reason: nextRun.readonlyBaselineReason || '历史基线快照缺少 Git 引用与索引指纹，只读合规尚未核验' }
            : nextRun.readonlyBaselineStatus === 'ok'
              ? baseline
                ? { status: 'ok' as const }
                : { status: 'unavailable' as const, reason: '缺少启动前工作区快照，只读核验未确认' }
              : null
    const beforeMeta = persistedBefore ?? baselineCaptureMeta.get(nextRun.id) ?? (
      nextRun.readonlyCheckStatus === 'not_applicable'
        ? { status: 'not_applicable' as const, reason: nextRun.readonlyCheckReason }
        : nextRun.readonlyCheckStatus === 'unavailable'
          ? { status: 'unavailable' as const, reason: nextRun.readonlyCheckReason }
          : baseline
            ? hasCompleteGitBaselineFingerprints(baseline)
              ? { status: 'ok' as const }
              : { status: 'unavailable' as const, reason: '历史基线快照缺少 Git 引用与索引指纹，只读合规尚未核验' }
            : { status: 'unavailable' as const, reason: '缺少启动前工作区快照，只读核验未确认' }
    )
    if (beforeMeta.status !== 'ok' || !baseline) {
      applyReadonlyViolationIfDirty(nextRun, baseline, null, { beforeStatus: beforeMeta.status, beforeReason: beforeMeta.reason })
      return false
    }
    const afterRes = await takeSnapshotDetailed(nextRun.workspacePath)
    if (!isSnapshotStale()) return true
    applyReadonlyViolationIfDirty(nextRun, baseline, afterRes.status === 'ok' ? afterRes.snapshot : null, {
      beforeStatus: 'ok',
      afterStatus: afterRes.status,
      afterReason: afterRes.status === 'ok' ? undefined : afterRes.reason
    })
    return false
  }

  try {
    if (initial.dispatchId) {
      let paged: { pages: Array<Record<string, unknown>>; totalMessages: number; cursorError?: string } = { pages: [], totalMessages: 0 }
      let hasWorkerReadError = false
      let workerReadErr: unknown = null
      try {
        paged = await readAllWorkerPages(runOrcaCliJson, initial.dispatchId)
      } catch (err) {
        hasWorkerReadError = true
        workerReadErr = err
      }
      const currentBeforeInbox = isSnapshotStale()
      if (!currentBeforeInbox) {
        const latest = getRun(reviewId)
        return toStrictJson({ ok: true, ...(latest ? { run: latest } : {}) })
      }
      const inboxArgs = ['orchestration', 'inbox', '--environment', 'local', '--full', '--json']
      if (currentBeforeInbox.runId) inboxArgs.splice(2, 0, '--run', currentBeforeInbox.runId)
      const inboxRes = await runOrcaCliJson(inboxArgs).catch(() => ({}))
      const rawMsgs = (inboxRes as { result?: { messages?: unknown } }).result?.messages
      const inboxMsgs = Array.isArray(rawMsgs)
        ? rawMsgs.filter((m): m is Record<string, unknown> => Boolean(m && typeof m === 'object' && !Array.isArray(m)))
        : []

      const current = isSnapshotStale()
      if (!current) {
        const latest = getRun(reviewId)
        return toStrictJson({ ok: true, ...(latest ? { run: latest } : {}) })
      }
      const extracted = extractFromWorkerReadPages(paged.pages, inboxMsgs, current.dispatchId!, {
        roundToken: current.roundToken,
        seenInboxIds: current.seenInboxIds,
        minMessageCount: current.roundBaselineCount
      })
      const hasReadFailure = hasWorkerReadError || Boolean(paged.cursorError)
      if (!extracted.fromAuthoritativeInbox && hasReadFailure) {
        const readFailureMsg = (hasWorkerReadError ? safeErrText(workerReadErr) : '') || paged.cursorError || '读取 Worker 审查状态失败'
        const errRun: ReviewRunRecord = {
          ...current, status: 'failed', verdict: 'ERROR', errorMessage: readFailureMsg, summary: readFailureMsg, updatedAt: Date.now()
        }
        delete errRun.rawReportPath
        await upsertRun(errRun, startEpoch)
        return toStrictJson({ ok: false, run: errRun, error: readFailureMsg })
      }
      const nextRun: ReviewRunRecord = { ...current }
      if (extracted.reportPath) nextRun.rawReportPath = extracted.reportPath
      else delete nextRun.rawReportPath
      const fieldsChanged = applyExtractedFieldsToRun(nextRun, extracted, 'Worker 已结束但未产出有效本轮审查报告')
      if (await verifyReadonlyOrAbortIfStale(nextRun, current.readonlyBaseline)) {
        const latest = getRun(reviewId)
        return toStrictJson({ ok: true, ...(latest ? { run: latest } : {}) })
      }
      if (extracted.consumedInboxId && nextRun.status !== 'running') {
        nextRun.seenInboxIds = Array.from(new Set([...(nextRun.seenInboxIds ?? []), extracted.consumedInboxId]))
      }
      const metaChanged =
        nextRun.rawReportPath !== current.rawReportPath ||
        (nextRun.seenInboxIds?.length ?? 0) !== (current.seenInboxIds?.length ?? 0)
      if (fieldsChanged || metaChanged || Boolean(nextRun.readonlyViolatedFiles?.length) || nextRun.readonlyCheckStatus !== current.readonlyCheckStatus) {
        await upsertRun(nextRun, startEpoch)
      }
      return toStrictJson({ ok: true, run: getRun(reviewId) ?? nextRun })
    }

    if (initial.reviewSessionId) {
      const [showRes, readRes] = await Promise.all([
        runOrcaCliJson(['agent', 'show', initial.reviewSessionId, '--environment', 'local', '--json']),
        runOrcaCliJson(['agent', 'read', initial.reviewSessionId, '--environment', 'local', '--limit', '100', '--json'])
      ])
      const current = isSnapshotStale()
      if (!current) {
        const latest = getRun(reviewId)
        return toStrictJson({ ok: true, ...(latest ? { run: latest } : {}) })
      }
      const extracted = extractFromAgentRead(showRes, readRes, {
        roundToken: current.roundToken,
        prevAssistantHash: current.prevAssistantHash
      })
      const nextRun: ReviewRunRecord = { ...current }
      delete nextRun.rawReportPath
      const metaChanged = nextRun.rawReportPath !== current.rawReportPath
      const fieldsChanged = applyExtractedFieldsToRun(nextRun, extracted, '审查会话已结束但未产出有效本轮结论')
      if (await verifyReadonlyOrAbortIfStale(nextRun, current.readonlyBaseline)) {
        const latest = getRun(reviewId)
        return toStrictJson({ ok: true, ...(latest ? { run: latest } : {}) })
      }
      if (fieldsChanged || metaChanged || Boolean(nextRun.readonlyViolatedFiles?.length) || nextRun.readonlyCheckStatus !== current.readonlyCheckStatus) {
        await upsertRun(nextRun, startEpoch)
      }
      return toStrictJson({ ok: true, run: getRun(reviewId) ?? current })
    }
    return toStrictJson({ ok: true, run: initial })
  } catch (err) {
    const latest = getRun(reviewId) ?? initial
    return toStrictJson({ ok: false, run: latest, error: safeErrText(err) || '轮询审查失败' })
  } finally {
    inFlightPolls.delete(reviewId)
  }
}
