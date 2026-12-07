import { record } from './agent-roles.ts'
import { execFile } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { existsSync, realpathSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { asObjectList, asSafeString, parseReviewOutput, readSafeTempReport, resolveOrcaCliPath } from './review-parser.ts'
import { formatReviewAgentLabel } from './review-selection.ts'
import type { ReviewRunRecord } from './protocol.ts'

const execFileAsync = promisify(execFile)

export const SEND_OUTCOME_UNKNOWN_CODES = new Set([
  'runtime_timeout',
  'runtime_unavailable',
  'operation_unknown',
  'timeout',
  'ipc_timeout',
  'unavailable',
  'connection_lost'
])

export const DEFINITIVE_NON_DELIVERY_CODES = new Set([
  'not_permitted',
  'invalid_argument',
  'invalid_params',
  'method_not_found',
  'incompatible_runtime',
  'refused',
  'session_not_found',
  'agent_not_found',
  'agent_unknown',
  'dispatch_not_found'
])

export type CliErrorWithCode = Error & { code?: string; orchestrationRequestId?: string }

function makeCliError(message: string, code?: string, orchestrationRequestId?: string): CliErrorWithCode {
  const err = new Error(message) as CliErrorWithCode
  if (code) err.code = code
  if (orchestrationRequestId) err.orchestrationRequestId = orchestrationRequestId
  return err
}

export function makeRoundToken(round: number): string {
  return `[ORCA_PT_R${round}_${randomBytes(4).toString('hex').toUpperCase()}]`
}

export function makeClientRetryRequestId(): string {
  return randomUUID()
}

export function canonicalFsPath(p: string): string {
  const abs = path.resolve(p)
  try {
    return (existsSync(abs) ? realpathSync(abs) : abs).toLowerCase()
  } catch {
    return abs.toLowerCase()
  }
}

export function isValidWorkspaceKind(kind: unknown): kind is 'worktree' | 'folder' {
  return kind === 'worktree' || kind === 'folder'
}

export function extractWorkspaceFsPath(wsId: string | undefined): string {
  const raw = String(wsId || '').trim()
  const idx = raw.indexOf('::')
  return idx >= 0 ? raw.slice(idx + 2).trim() : ''
}

export function matchesWorkspaceFilter(
  candidateWsId: string | undefined,
  filterWsId?: string,
  filterWsPath?: string
): boolean {
  const fId = String(filterWsId || '').trim()
  const fPath = String(filterWsPath || '').trim() || extractWorkspaceFsPath(fId)
  if (!fId && !fPath) return true
  const cId = String(candidateWsId || '').trim()
  if (!cId) return false
  if (fId && cId === fId) return true
  const cPath = extractWorkspaceFsPath(cId)
  return Boolean(cPath && fPath && canonicalFsPath(cPath) === canonicalFsPath(fPath))
}

export function isValidPairedWorkspace(ws: {
  workspaceId?: unknown
  workspaceKind?: unknown
  path?: unknown
}): boolean {
  const wsId = typeof ws.workspaceId === 'string' ? ws.workspaceId.trim() : ''
  const wsPath = typeof ws.path === 'string' ? ws.path.trim() : ''
  if (!wsId || !wsPath || !isValidWorkspaceKind(ws.workspaceKind)) return false
  if (ws.workspaceKind === 'worktree' && !wsId.includes('::') && !wsId.startsWith('identity:')) return false
  return true
}

export function isDefinitiveFirstSendNonDelivery(
  typedErr: CliErrorWithCode,
  hadPriorUnknownAttempt?: boolean
): boolean {
  if (hadPriorUnknownAttempt || typedErr.orchestrationRequestId) return false
  if (typedErr.code && SEND_OUTCOME_UNKNOWN_CODES.has(typedErr.code)) return false
  if (typedErr.code && DEFINITIVE_NON_DELIVERY_CODES.has(typedErr.code)) return true
  if (!typedErr.code && /Nothing was sent/i.test(typedErr.message || '')) return true
  return false
}

function parseCliRecord(text: string): Record<string, unknown> | undefined {
  return record(JSON.parse(text))
}

export function createOrcaCliRunner(customRunner?: (args: string[]) => Promise<Record<string, unknown>>) {
  return async function runOrcaCliJson(args: string[]): Promise<Record<string, unknown>> {
    let parsed: Record<string, unknown> | undefined
    if (customRunner) {
      parsed = await customRunner(args)
    } else {
      const bin = resolveOrcaCliPath()
      try {
        const { stdout } = await execFileAsync(bin, args, {
          timeout: 30000,
          windowsHide: true,
          maxBuffer: 4 * 1024 * 1024
        })
        parsed = parseCliRecord(stdout)
      } catch (err) {
        const execErr = err as { stdout?: string; stderr?: string }
        const rawOut = String(execErr.stdout || execErr.stderr || '').trim()
        let recovered: Record<string, unknown> | null = null
        try {
          const obj = parseCliRecord(rawOut)
          if (obj && typeof obj === 'object') recovered = obj
        } catch {}
        if (!recovered) throw err
        parsed = recovered
      }
    }

    if (!parsed || typeof parsed !== 'object' || parsed.ok !== true) {
      const errObj = (parsed?.error ?? {}) as { code?: unknown; message?: unknown; data?: Record<string, unknown> }
      const msg =
        (typeof errObj.message === 'string' && errObj.message) ||
        (typeof parsed?.message === 'string' && parsed.message) ||
        'Orca CLI 未返回成功回执 (ok !== true)'
      const code = typeof errObj.code === 'string' ? errObj.code : 'cli_failed'
      const reqId =
        typeof errObj.data?.orchestrationRequestId === 'string' && errObj.data.orchestrationRequestId.trim()
          ? errObj.data.orchestrationRequestId.trim()
          : undefined
      throw makeCliError(msg, code, reqId)
    }
    return parsed
  }
}

export function verifyAgentSendReceipt(res: Record<string, unknown>): { requestId: string } {
  if (res.ok !== true || !res.result || typeof res.result !== 'object') {
    throw makeCliError('Orca agent send 未返回有效结果对象', 'unconfirmed_receipt')
  }
  const r = res.result as Record<string, unknown>
  if (r.status === 'refused') {
    throw makeCliError(
      typeof r.message === 'string' && r.message ? r.message : '目标聊天代理拒绝接收消息',
      typeof r.code === 'string' ? r.code : 'refused'
    )
  }
  const receipt = r.receipt as { requestId?: unknown } | undefined
  const reqId = typeof receipt?.requestId === 'string' ? receipt.requestId.trim() : ''
  if (r.status !== 'accepted' || !reqId) {
    throw makeCliError('Orca agent send 缺少正向投递凭证 (accepted + receipt.requestId)', 'unconfirmed_receipt')
  }
  return { requestId: reqId }
}

export function verifyTerminalSendReceipt(res: Record<string, unknown>): void {
  if (res.ok !== true || !res.result || typeof res.result !== 'object') {
    throw makeCliError('Orca terminal send 未返回有效结果对象', 'unconfirmed_receipt')
  }
  const r = res.result as Record<string, unknown>
  const sendObj = r.send as Record<string, unknown> | undefined
  if (!sendObj || sendObj.accepted !== true) {
    throw makeCliError('Orca terminal send 缺少终端已接收凭证 (send.accepted === true)', 'unconfirmed_receipt')
  }
}

export function verifyOrchestrationSendReceipt(
  res: Record<string, unknown>
): { dispatchId?: string; requestId?: string } {
  if (res.ok !== true || !res.result || typeof res.result !== 'object') {
    throw makeCliError('Orca orchestration send 未返回有效结果对象', 'unconfirmed_receipt')
  }
  const r = res.result as Record<string, unknown>
  const lifecycle = r.lifecycle as { action?: unknown; reason?: unknown; code?: unknown } | string | undefined
  if (lifecycle === 'rejected' || (lifecycle && typeof lifecycle === 'object' && lifecycle.action === 'rejected')) {
    const reason =
      typeof lifecycle === 'object' && typeof lifecycle.reason === 'string'
        ? lifecycle.reason
        : '编排系统拒绝投递消息'
    const code = typeof lifecycle === 'object' && typeof lifecycle.code === 'string' ? lifecycle.code : 'refused'
    throw makeCliError(reason, code)
  }

  const followDispatch = typeof r.dispatchId === 'string' ? r.dispatchId.trim() : ''
  const isFollowUp = typeof r.delivery === 'string' && r.state === 'ready' && followDispatch.length > 0
  const directMsgId =
    (typeof r.messageId === 'string' && r.messageId.trim()) ||
    (typeof (r.message as { id?: unknown } | undefined)?.id === 'string' &&
      String((r.message as { id: string }).id).trim()) ||
    ''
  const relayMsgId =
    typeof (r.relay as { messageId?: unknown } | undefined)?.messageId === 'string'
      ? String((r.relay as { messageId: string }).messageId).trim()
      : ''
  const reqId =
    typeof (r.receipt as { requestId?: unknown } | undefined)?.requestId === 'string'
      ? String((r.receipt as { requestId: string }).requestId).trim()
      : ''

  if (!isFollowUp && !directMsgId && !relayMsgId) {
    throw makeCliError('Orca orchestration send 缺少正向投递凭证 (follow-up/messageId/relay)', 'unconfirmed_receipt')
  }
  return {
    ...(isFollowUp ? { dispatchId: followDispatch } : {}),
    ...(reqId ? { requestId: reqId } : {})
  }
}

const ACCEPTED_PROMPT_OUTCOMES = new Set(['submitted', 'queued', 'accepted', 'carried', 'delivered'])

export async function launchReviewSessionCli(
  runOrcaCliJson: (args: string[]) => Promise<Record<string, unknown>>,
  params: {
    selector: string
    spec: string
    agent?: string
    model: string
    effort: string
    expectedWorkspaceId: string
    expectedWorkspacePath?: string
  }
): Promise<{ sessionId: string }> {
  const cleanAgent = (params.agent || 'codex').trim().toLowerCase() || 'codex'
  const agentLabel = formatReviewAgentLabel(cleanAgent)
  const cleanModel = params.model.trim()
  const cleanEffort = params.effort.trim()
  const launchArgs = [
    'agent', 'launch', '--environment', 'local', '--agent', cleanAgent,
    '--worktree', params.selector
  ]
  if (cleanModel) launchArgs.push('--model', cleanModel)
  if (cleanModel && cleanEffort) launchArgs.push('--effort', cleanEffort)
  launchArgs.push('--surface', 'chat', '--prompt', params.spec, '--json')
  const res = await runOrcaCliJson(launchArgs)
  const result = (res.result ?? res) as Record<string, unknown>
  const outcome = (result.outcome ?? {}) as Record<string, unknown>
  const receipt = (result.receipt ?? {}) as Record<string, unknown>
  const promptInfo = (result.prompt ?? {}) as Record<string, unknown>

  const outcomeKind = typeof outcome.kind === 'string' ? outcome.kind.trim() : ''
  const sid = outcomeKind === 'structured' && typeof outcome.sessionId === 'string' ? outcome.sessionId.trim() : ''
  const promptOutcome = typeof promptInfo.outcome === 'string' ? promptInfo.outcome.trim().toLowerCase() : ''
  const returnedWorktree =
    (typeof result.worktreeId === 'string' && result.worktreeId.trim()) ||
    (typeof result.workspaceId === 'string' && result.workspaceId.trim()) ||
    ''

  if (outcomeKind !== 'structured' || !sid) {
    const detail = typeof receipt.detail === 'string' ? receipt.detail : '未返回结构化会话 ID，可能已回退到终端或缺失会话'
    throw new Error(`无法创建可跟踪的 ${agentLabel} 聊天审查会话：${detail}`)
  }
  if (!promptOutcome || !ACCEPTED_PROMPT_OUTCOMES.has(promptOutcome)) {
    throw new Error(`${agentLabel} 启动提示词未能确认投递 (${promptOutcome || '缺失状态'})`)
  }
  if (!returnedWorktree || !matchesWorkspaceFilter(returnedWorktree, params.expectedWorkspaceId, params.expectedWorkspacePath)) {
    throw new Error(`启动的工作区与目标不一致 (${returnedWorktree || '未知'} !== ${params.expectedWorkspaceId})`)
  }
  return { sessionId: sid }
}

export async function capturePreRereviewBaseline(
  runOrcaCliJson: (args: string[]) => Promise<Record<string, unknown>>,
  readAllPages: (
    runner: (args: string[]) => Promise<Record<string, unknown>>,
    dispatchId: string
  ) => Promise<{ totalMessages: number; cursorError?: string }>,
  hashText: (s: string) => string,
  run: {
    reviewSessionId?: string
    dispatchId?: string
    runId?: string
    lastSeenAssistantHash?: string
    prevAssistantHash?: string
    roundBaselineCount?: number
    seenInboxIds?: string[]
  }
): Promise<{ basePrevHash?: string; baseMessageCount: number; baseSeenInboxIds: string[] }> {
  let basePrevHash = run.lastSeenAssistantHash ?? run.prevAssistantHash
  let baseMessageCount = run.roundBaselineCount ?? 0
  const baseSeenSet = new Set(run.seenInboxIds ?? [])

  if (run.dispatchId) {
    const baselinePaged = await readAllPages(runOrcaCliJson, run.dispatchId)
    if (baselinePaged.cursorError) throw new Error(baselinePaged.cursorError)
    baseMessageCount = baselinePaged.totalMessages

    const inboxArgs = ['orchestration', 'inbox', '--environment', 'local', '--full', '--json']
    if (run.runId) inboxArgs.splice(2, 0, '--run', run.runId)
    const baseInboxRes = await runOrcaCliJson(inboxArgs).catch(() => ({}))
    const baseInboxMsgs = asObjectList((baseInboxRes as { result?: { messages?: unknown } }).result?.messages)
    for (const m of baseInboxMsgs) {
      if (m.id !== undefined && m.id !== null && typeof m.id !== 'string' && typeof m.id !== 'number') continue
      const mid = asSafeString(m.id)
      if (mid && m.type === 'worker_done') baseSeenSet.add(mid)
    }
  } else if (run.reviewSessionId) {
    const readNow = await runOrcaCliJson([
      'agent', 'read', run.reviewSessionId, '--environment', 'local', '--limit', '100', '--json'
    ]).catch(() => null)
    const entriesNow = asObjectList((readNow?.result as { entries?: unknown } | undefined)?.entries)
    for (let i = entriesNow.length - 1; i >= 0; i -= 1) {
      const e = entriesNow[i]
      if (e.kind === 'message' && e.role === 'assistant' && typeof e.text === 'string' && e.text.trim()) {
        basePrevHash = hashText(e.text.trim())
        break
      }
    }
  }

  return {
    ...(basePrevHash ? { basePrevHash } : {}),
    baseMessageCount,
    baseSeenInboxIds: Array.from(baseSeenSet)
  }
}

export async function dispatchRereviewCli(
  runOrcaCliJson: (args: string[]) => Promise<Record<string, unknown>>,
  run: { id: string; reviewSessionId?: string; dispatchId?: string },
  pending: { round: number; bodyText: string; requestId?: string }
): Promise<{ dispatchId?: string; requestId?: string }> {
  const retryReqId = typeof pending.requestId === 'string' ? pending.requestId.trim() : ''
  if (run.dispatchId) {
    const specDir = path.join(os.tmpdir(), 'orca-powertools-specs')
    await mkdir(specDir, { recursive: true })
    const bodyPath = path.join(specDir, `${run.id}-r${pending.round}.md`)
    await writeFile(bodyPath, pending.bodyText, 'utf8')
    const sendArgs = [
      'orchestration', 'send', '--environment', 'local',
      '--from', 'powertools_panel',
      '--to', `dispatch:${run.dispatchId}`,
      '--subject', `第 ${pending.round} 轮复审核验`,
      '--body-file', bodyPath
    ]
    if (retryReqId) sendArgs.push('--retry-request', retryReqId)
    sendArgs.push('--json')
    return verifyOrchestrationSendReceipt(await runOrcaCliJson(sendArgs))
  }
  if (run.reviewSessionId) {
    const sendArgs = ['agent', 'send', '--environment', 'local', run.reviewSessionId, pending.bodyText]
    if (retryReqId) sendArgs.push('--retry-request', retryReqId)
    sendArgs.push('--json')
    return verifyAgentSendReceipt(await runOrcaCliJson(sendArgs))
  }
  return {}
}

export function restoreRunEntryInList(
  runs: ReviewRunRecord[],
  id: string,
  prevEntry: ReviewRunRecord | undefined
): void {
  const idx = runs.findIndex((r) => r.id === id)
  if (prevEntry !== undefined) {
    if (idx >= 0) runs[idx] = prevEntry
    else runs.unshift(prevEntry)
    return
  }
  if (idx >= 0) runs.splice(idx, 1)
}

function pageHasRoundToken(pages: Array<Record<string, unknown>>, roundToken: string): boolean {
  for (const page of asObjectList(pages)) {
    const res = ((page.result && typeof page.result === 'object' && !Array.isArray(page.result) ? page.result : page)) as Record<string, unknown>
    const tr = res.transcript as { messages?: unknown } | undefined
    for (const m of asObjectList(tr?.messages)) {
      if (typeof m.text === 'string' && m.text.includes(roundToken)) return true
      for (const b of asObjectList(m.blocks)) {
        if (typeof b.text === 'string' && b.text.includes(roundToken)) return true
      }
    }
  }
  return false
}

export async function reconcilePendingRereviewOnHost(
  runOrcaCliJson: (args: string[]) => Promise<Record<string, unknown>>,
  readAllPages: (
    runner: (args: string[]) => Promise<Record<string, unknown>>,
    dispatchId: string
  ) => Promise<{ pages: Array<Record<string, unknown>> }>,
  run: { id: string; reviewSessionId?: string; dispatchId?: string; taskId?: string; runId?: string },
  roundToken: string
): Promise<{ acceptedByHost: boolean; followUpDispatchId?: string }> {
  if (!roundToken) return { acceptedByHost: false }
  if (run.dispatchId) {
    const inboxArgs = ['orchestration', 'inbox', '--environment', 'local', '--full', '--json']
    if (run.runId) inboxArgs.splice(2, 0, '--run', run.runId)
    const inboxRes = await runOrcaCliJson(inboxArgs).catch(() => null)
    const inboxMsgs = asObjectList((inboxRes?.result as { messages?: unknown } | undefined)?.messages)
    for (const m of inboxMsgs) {
      let parsedPayload: Record<string, unknown> = {}
      if (typeof m.payload === 'string') {
        try {
          const raw = JSON.parse(m.payload) as unknown
          if (raw && typeof raw === 'object' && !Array.isArray(raw)) parsedPayload = raw as Record<string, unknown>
        } catch {}
      } else if (m.payload && typeof m.payload === 'object' && !Array.isArray(m.payload)) {
        parsedPayload = m.payload as Record<string, unknown>
      }
      const msgBody = typeof m.body === 'string' ? m.body : ''
      const candPath = typeof parsedPayload.reportPath === 'string' ? parsedPayload.reportPath : ''
      const reportText = candPath ? readSafeTempReport(candPath) : ''
      if ((msgBody && msgBody.includes(roundToken)) || (reportText && reportText.includes(roundToken))) {
        const candDisp = typeof parsedPayload.dispatchId === 'string' ? parsedPayload.dispatchId.trim() : ''
        return {
          acceptedByHost: true,
          ...(candDisp && candDisp !== run.dispatchId ? { followUpDispatchId: candDisp } : {})
        }
      }
    }
    const wlArgs = ['orchestration', 'worker-list', '--environment', 'local', '--json']
    if (run.runId) wlArgs.splice(2, 0, '--run', run.runId)
    const wlRes = await runOrcaCliJson(wlArgs).catch(() => null)
    const workers = asObjectList((wlRes?.result as { workers?: unknown } | undefined)?.workers)
    const candidates = new Set<string>([run.dispatchId])
    for (const w of workers) {
      const candId = typeof w.dispatchId === 'string' ? w.dispatchId.trim() : ''
      if (!candId || candId === run.dispatchId) continue
      const linkedTask = Boolean(run.taskId && w.taskId === run.taskId)
      const linkedParent = w.followUpOf === run.dispatchId || w.parent === run.dispatchId
      if (linkedTask || linkedParent || !run.taskId) candidates.add(candId)
    }
    for (const candId of Array.from(candidates).slice(0, 12)) {
      const paged = await readAllPages(runOrcaCliJson, candId).catch(() => null)
      if (paged && pageHasRoundToken(paged.pages, roundToken)) {
        return {
          acceptedByHost: true,
          ...(candId !== run.dispatchId ? { followUpDispatchId: candId } : {})
        }
      }
    }
  }
  if (run.reviewSessionId) {
    const readRes = await runOrcaCliJson([
      'agent', 'read', run.reviewSessionId, '--environment', 'local', '--limit', '100', '--json'
    ]).catch(() => null)
    const entries = asObjectList((readRes?.result as { entries?: unknown } | undefined)?.entries)
    for (const e of entries) {
      if (typeof e.text === 'string' && e.text.includes(roundToken)) return { acceptedByHost: true }
      for (const b of asObjectList(e.blocks)) {
        if (typeof b.text === 'string' && b.text.includes(roundToken)) return { acceptedByHost: true }
      }
    }
  }
  return { acceptedByHost: false }
}

export function buildRound2TransitionRecord(
  baseRun: ReviewRunRecord,
  pending: NonNullable<ReviewRunRecord['pendingRereview']>
): ReviewRunRecord {
  const nextPrevHash = pending.basePrevHash ?? baseRun.lastSeenAssistantHash ?? baseRun.prevAssistantHash
  let nextDispatchId = baseRun.dispatchId
  let nextBaselineCount = pending.baseMessageCount ?? baseRun.roundBaselineCount ?? 0
  if (pending.followUpDispatchId && pending.followUpDispatchId !== baseRun.dispatchId) {
    nextDispatchId = pending.followUpDispatchId
    nextBaselineCount = 0
  }
  const latestRun: ReviewRunRecord = { ...baseRun }
  delete latestRun.pendingRereview
  delete latestRun.lastSeenAssistantHash
  delete latestRun.rawReportPath
  delete latestRun.errorMessage
  delete latestRun.readonlyViolatedFiles
  delete latestRun.readonlyBaseline
  delete latestRun.readonlyBaselineStatus
  delete latestRun.readonlyBaselineReason
  delete latestRun.readonlyCheckStatus
  delete latestRun.readonlyCheckReason
  latestRun.round = pending.round
  latestRun.roundToken = pending.roundToken
  if (nextPrevHash) latestRun.prevAssistantHash = nextPrevHash
  if (nextDispatchId) latestRun.dispatchId = nextDispatchId
  if (pending.readonlyBaseline && pending.readonlyBaselineStatus !== 'unavailable' && pending.readonlyBaselineStatus !== 'not_applicable') {
    latestRun.readonlyBaseline = pending.readonlyBaseline
    latestRun.readonlyBaselineStatus = 'ok'
  } else {
    const missingStatus = pending.readonlyBaselineStatus === 'not_applicable' ? 'not_applicable' : 'unavailable'
    const missingReason = pending.readonlyBaselineReason || '复审启动前未能获取本轮工作区快照，只读核验未确认'
    latestRun.readonlyBaselineStatus = missingStatus
    latestRun.readonlyBaselineReason = missingReason
    latestRun.readonlyCheckStatus = missingStatus
    latestRun.readonlyCheckReason = missingReason
  }
  const seen = pending.baseSeenInboxIds ?? baseRun.seenInboxIds ?? []
  if (seen.length > 0) latestRun.seenInboxIds = Array.from(new Set(seen))
  latestRun.roundBaselineCount = nextBaselineCount
  latestRun.status = 'running'
  latestRun.verdict = 'PENDING'
  latestRun.updatedAt = Date.now()
  latestRun.summary = `已请求第 ${latestRun.round} 轮同线程复审，等待 ${formatReviewAgentLabel(baseRun.agent)} 核验修复结果`
  return latestRun
}

export function applyExtractedFieldsToRun(
  nextRun: ReviewRunRecord,
  extracted: { failed: boolean; done: boolean; reportText: string; error?: string; lastAssistantHash?: string },
  fallbackError: string
): boolean {
  if (extracted.failed || (extracted.done && !extracted.reportText.trim())) {
    nextRun.status = 'failed'
    nextRun.verdict = 'ERROR'
    nextRun.errorMessage = extracted.error || fallbackError
    nextRun.summary = nextRun.errorMessage
    nextRun.updatedAt = Date.now()
    return true
  }
  if (extracted.reportText) {
    const parsed = parseReviewOutput(extracted.reportText)
    delete nextRun.errorMessage
    nextRun.verdict = parsed.verdict
    nextRun.summary = parsed.summary
    nextRun.findings = parsed.findings
    if (parsed.reviewScope) nextRun.reviewScope = parsed.reviewScope
    else delete nextRun.reviewScope
    if (extracted.lastAssistantHash) nextRun.lastSeenAssistantHash = extracted.lastAssistantHash
    if (extracted.done) nextRun.status = 'completed'
    nextRun.updatedAt = Date.now()
    return true
  }
  return false
}
