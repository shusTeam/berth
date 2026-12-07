import { createHash } from 'node:crypto'
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  hasAuthoritativeReviewVerdict,
  normalizeReviewSeverity,
  parseReviewOutput,
  sanitizeUiCopy
} from './review-verdict.ts'

export { hasAuthoritativeReviewVerdict, normalizeReviewSeverity, parseReviewOutput, sanitizeUiCopy }

export function hashMessageText(raw: string): string {
  return createHash('sha256').update(String(raw || '').trim()).digest('hex').slice(0, 16)
}

export function resolveOrcaCliPath(options?: { execPath?: string; env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform; fileExists?: (p: string) => boolean }): string {
  const env = options?.env ?? process.env
  const platform = options?.platform ?? process.platform
  const execPath = options?.execPath ?? process.execPath
  const checkExists = options?.fileExists ?? existsSync
  const cliName = platform === 'win32' ? 'orca.exe' : 'orca'

  if (env.ORCA_CLI_BIN && checkExists(env.ORCA_CLI_BIN)) return env.ORCA_CLI_BIN
  if (env.ORCA_CLI_COMMAND && checkExists(env.ORCA_CLI_COMMAND)) return env.ORCA_CLI_COMMAND

  const execDir = path.dirname(execPath)
  const candidates = [
    path.resolve(execDir, 'resources', 'bin', cliName),
    path.resolve(execDir, '..', 'resources', 'bin', cliName),
    path.resolve(execDir, '..', '..', 'resources', 'bin', cliName)
  ]
  if (platform === 'win32' && env.LOCALAPPDATA) candidates.push(path.join(env.LOCALAPPDATA, 'Programs', 'orca', 'resources', 'bin', 'orca.exe'))
  if (/[/\\]resources[/\\]bin$/i.test(execDir)) candidates.push(path.resolve(execDir, cliName))
  for (const candidate of candidates) if (checkExists(candidate)) return candidate
  return cliName
}

export function buildWorktreeSelector(ws: { workspaceId?: string; workspaceKind?: string; workspacePath?: string }): string {
  const id = String(ws.workspaceId || '').trim()
  if (ws.workspaceKind === 'worktree' && id.startsWith('identity:')) return id
  if (ws.workspaceKind === 'worktree' && id.includes('::')) return `id:${id}`
  if (ws.workspaceKind === 'folder' && id) return `folder:${id}`
  const p = String(ws.workspacePath || '').trim()
  if (p) return `path:${p}`
  return 'active'
}

export function isPlainRecord(val: unknown): val is Record<string, unknown> {
  return Boolean(val && typeof val === 'object' && !Array.isArray(val))
}

export function asObjectList(val: unknown): Array<Record<string, unknown>> {
  return Array.isArray(val) ? val.filter(isPlainRecord) : []
}

export function asSafeString(val: unknown): string {
  if (typeof val === 'string') return val
  if (typeof val === 'number' || typeof val === 'boolean') return String(val)
  return ''
}

export function asSafeTimestamp(val: unknown): number {
  if (typeof val === 'number') return Number.isFinite(val) ? val : 0
  if (typeof val === 'string' && val.trim()) {
    const n = Number(val)
    return Number.isFinite(n) ? n : 0
  }
  return 0
}

export function extractFromAgentRead(
  showPayload: Record<string, unknown> | null, readPayload: Record<string, unknown> | null, opts: { roundToken?: string; prevAssistantHash?: string } = {}
): { done: boolean; failed: boolean; reportText: string; lastAssistantHash?: string; error?: string } {
  const showResult = isPlainRecord(showPayload?.result) ? showPayload.result : showPayload
  const places = asObjectList(showResult?.places)
  const readResult = isPlainRecord(readPayload?.result) ? readPayload.result : readPayload
  const entries = asObjectList(readResult?.entries)

  const placeState = (asSafeString(places[0]?.state) || asSafeString(readResult?.state)).toLowerCase()
  const failed = placeState === 'failed' || placeState === 'error' || placeState === 'cancelled'
  const done = placeState === 'done'
  if (failed) {
    return { done: true, failed: true, reportText: '', error: `审查会话处于终止异常状态 (${placeState})` }
  }

  const allAssistants: string[] = []
  for (const e of entries) {
    if (e.kind === 'message' && e.role === 'assistant' && typeof e.text === 'string' && e.text.trim()) {
      allAssistants.push(e.text.trim())
    }
  }
  const latestAll = allAssistants.at(-1)
  const latestHash = latestAll ? hashMessageText(latestAll) : undefined

  if (opts.roundToken) {
    let markerIdx = -1
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      const e = entries[i]
      if (e.kind === 'message' && e.role === 'user' && typeof e.text === 'string' && e.text.includes(opts.roundToken)) {
        markerIdx = i
        break
      }
    }

    if (markerIdx >= 0) {
      const sliceTexts: string[] = []
      for (const e of entries.slice(markerIdx + 1)) {
        if (e.kind === 'message' && e.role === 'assistant' && typeof e.text === 'string' && e.text.trim()) {
          sliceTexts.push(e.text.trim())
        }
      }
      if (sliceTexts.length === 0) {
        return done
          ? { done: true, failed: true, reportText: '', lastAssistantHash: latestHash, error: '审查会话已结束但未生成本轮结论' }
          : { done: false, failed: false, reportText: '', lastAssistantHash: latestHash }
      }
      for (let i = sliceTexts.length - 1; i >= 0; i -= 1) {
        if (hasAuthoritativeReviewVerdict(sliceTexts[i])) {
          return { done, failed: false, reportText: sliceTexts[i], lastAssistantHash: latestHash }
        }
      }
      return done
        ? { done: true, failed: false, reportText: sliceTexts[sliceTexts.length - 1], lastAssistantHash: latestHash }
        : { done: false, failed: false, reportText: '', lastAssistantHash: latestHash }
    }

    const isTruncated = Boolean(readResult?.limited || readResult?.truncated || readResult?.hasMore)
    if (isTruncated) {
      const tokenCandidates = allAssistants.filter(
        (txt) => txt.includes(opts.roundToken!) && (!opts.prevAssistantHash || hashMessageText(txt) !== opts.prevAssistantHash)
      )
      for (let i = tokenCandidates.length - 1; i >= 0; i -= 1) {
        if (hasAuthoritativeReviewVerdict(tokenCandidates[i])) {
          return { done, failed: false, reportText: tokenCandidates[i], lastAssistantHash: latestHash }
        }
      }
      if (done && tokenCandidates.length > 0) {
        return { done: true, failed: false, reportText: tokenCandidates[tokenCandidates.length - 1], lastAssistantHash: latestHash }
      }
    }
    if (done) {
      return {
        done: true,
        failed: true,
        reportText: '',
        lastAssistantHash: latestHash,
        error: isTruncated
          ? '审查历史超出读取窗口或未产出新轮次报告，拒绝复用基线结论'
          : '审查会话未找到本轮提示词标记，拒绝误收旧轮次报告'
      }
    }
    return { done: false, failed: false, reportText: '', lastAssistantHash: latestHash }
  }

  for (let i = allAssistants.length - 1; i >= 0; i -= 1) {
    if (hasAuthoritativeReviewVerdict(allAssistants[i])) {
      return { done, failed: false, reportText: allAssistants[i], lastAssistantHash: latestHash }
    }
  }
  return {
    done,
    failed: false,
    reportText: done && latestAll ? latestAll : '',
    lastAssistantHash: latestHash
  }
}

export function readSafeTempReport(filePath: string): string {
  if (!filePath || !path.isAbsolute(filePath)) return ''
  const resolvedInput = path.resolve(filePath)
  const resolvedTmp = path.resolve(os.tmpdir())
  const preRel = path.relative(resolvedTmp.toLowerCase(), resolvedInput.toLowerCase())
  if (!preRel || preRel.startsWith('..') || path.isAbsolute(preRel) || !resolvedInput.toLowerCase().endsWith('.md')) return ''
  if (!existsSync(resolvedInput)) return ''
  try {
    const st = lstatSync(resolvedInput)
    if (st.isSymbolicLink() || !st.isFile() || st.size > 2 * 1024 * 1024) return ''
    const realTmp = realpathSync(os.tmpdir())
    const realFile = realpathSync(resolvedInput)
    const rel = path.relative(realTmp.toLowerCase(), realFile.toLowerCase())
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel) || !realFile.toLowerCase().endsWith('.md')) return ''
    return readFileSync(realFile, 'utf8')
  } catch {
    return ''
  }
}

export function extractFromWorkerReadPages(
  pages: Array<Record<string, unknown>>,
  inboxMessages: Array<Record<string, unknown>>,
  dispatchId: string,
  opts: { roundToken?: string; seenInboxIds?: readonly string[]; minMessageCount?: number } = {}
): { done: boolean; failed: boolean; reportText: string; reportPath?: string; totalMessages: number; consumedInboxId?: string; fromAuthoritativeInbox?: boolean; error?: string } {
  const messages: Array<Record<string, unknown>> = []
  let latestPageResult: Record<string, unknown> | null = null
  for (const page of asObjectList(pages)) {
    const result = isPlainRecord(page.result) ? page.result : page
    latestPageResult = result
    const transcript = isPlainRecord(result.transcript) ? result.transcript : undefined
    messages.push(...asObjectList(transcript?.messages))
  }

  const statusObj = isPlainRecord(latestPageResult?.status) ? latestPageResult.status : {}
  const projectionObj = isPlainRecord(latestPageResult?.projection) ? latestPageResult.projection : {}
  const stageObj = isPlainRecord(projectionObj.stage) ? projectionObj.stage : {}
  const workerStatus = (asSafeString(statusObj.worker) || asSafeString(stageObj.worker)).toLowerCase()
  const outcome = asSafeString(projectionObj.outcome).toLowerCase()
  const dispatchStage = asSafeString(stageObj.dispatch).toLowerCase()
  const failed = workerStatus === 'failed' || outcome === 'failed'
  const done = workerStatus === 'succeeded' || outcome === 'succeeded' || dispatchStage === 'completed' || failed

  const baselineStart = Math.max(0, opts.minMessageCount ?? 0)
  let tokenUserIdx = -1
  if (opts.roundToken) {
    for (let i = messages.length - 1; i >= baselineStart; i -= 1) {
      const m = messages[i]
      if (m.role !== 'user' || !Array.isArray(m.blocks)) continue
      const joined = asObjectList(m.blocks).map((b) => (typeof b.text === 'string' ? b.text : '')).join('\n')
      if (joined.includes(opts.roundToken)) { tokenUserIdx = i; break }
    }
  }

  const tokenUserTs = tokenUserIdx >= 0 ? asSafeTimestamp(messages[tokenUserIdx]?.timestamp) : 0
  const hasAssistantAfterToken = tokenUserIdx >= 0 && messages.slice(tokenUserIdx + 1).some((m) => m.role === 'assistant')
  const seenSet = new Set(opts.seenInboxIds ?? [])
  const safeInbox = asObjectList(inboxMessages)
  let reportPath: string | undefined
  let consumedInboxId: string | undefined
  let authoritativeInboxReport = ''
  let fallbackReportText = ''
  let fallbackReportPath: string | undefined
  let fallbackConsumedId: string | undefined

  for (let i = safeInbox.length - 1; i >= 0; i -= 1) {
    const msg = safeInbox[i]
    if (msg.id !== undefined && msg.id !== null && typeof msg.id !== 'string' && typeof msg.id !== 'number') continue
    if (typeof msg.type !== 'string' || msg.type !== 'worker_done') continue
    const msgId = asSafeString(msg.id)
    if (msgId && seenSet.has(msgId)) continue
    let parsedPayload: Record<string, unknown> | null = null
    if (typeof msg.payload === 'string') {
      try {
        const raw = JSON.parse(msg.payload) as unknown
        if (isPlainRecord(raw)) parsedPayload = raw
      } catch {}
    } else if (isPlainRecord(msg.payload)) {
      parsedPayload = msg.payload
    }
    if (!parsedPayload || parsedPayload.dispatchId !== dispatchId) continue

    const candPath = typeof parsedPayload.reportPath === 'string' ? parsedPayload.reportPath : undefined
    const candText = candPath ? readSafeTempReport(candPath) : ''
    const msgBody = typeof msg.body === 'string' ? msg.body : ''
    const msgTs = asSafeTimestamp(msg.timestamp ?? msg.createdAt)
    const strictlyAfterPrompt = tokenUserTs > 0 && msgTs > 0 && msgTs > tokenUserTs
    const fileHasToken = Boolean(opts.roundToken && candText && candText.includes(opts.roundToken))
    const bodyHasToken = Boolean(opts.roundToken && msgBody && msgBody.includes(opts.roundToken))
    const msgOutcome = typeof parsedPayload.outcome === 'string' ? parsedPayload.outcome.toLowerCase().trim() : ''

    if (msgOutcome === 'failed') {
      const failAttr = !opts.roundToken || fileHasToken || bodyHasToken || (tokenUserIdx >= 0 && strictlyAfterPrompt)
      if (!failAttr) continue
      return {
        done: true, failed: true, reportText: '',
        reportPath: !opts.roundToken || fileHasToken ? candPath : undefined,
        totalMessages: messages.length, consumedInboxId: msgId || undefined,
        fromAuthoritativeInbox: true,
        error: msgBody || 'Worker 任务失败'
      }
    }
    if (msgOutcome !== 'succeeded') continue

    const attr =
      !opts.roundToken || fileHasToken || bodyHasToken ||
      (!candPath && tokenUserIdx >= 0 && hasAssistantAfterToken && (strictlyAfterPrompt || (tokenUserTs === 0 && msgTs === 0 && done && !failed)))
    if (!attr) continue

    const validFileReport = (!opts.roundToken || fileHasToken) && hasAuthoritativeReviewVerdict(candText) ? candText.trim() : ''
    const validBodyReport = (!opts.roundToken || bodyHasToken) && hasAuthoritativeReviewVerdict(msgBody) ? msgBody.trim() : ''
    if (validFileReport || validBodyReport) {
      return {
        done: true,
        failed: false,
        reportText: validFileReport || validBodyReport,
        reportPath: validFileReport ? candPath : undefined,
        totalMessages: messages.length,
        consumedInboxId: msgId || undefined,
        fromAuthoritativeInbox: true
      }
    }
    if (!fallbackConsumedId && msgId) fallbackConsumedId = msgId
    if (!fallbackReportText && (!opts.roundToken || fileHasToken) && candText.trim()) {
      fallbackReportText = candText.trim()
      fallbackReportPath = candPath
    }
  }

  const effectiveDone = done || Boolean(authoritativeInboxReport)
  let reportText = authoritativeInboxReport
  if (!reportText) {
    if (opts.roundToken && tokenUserIdx < 0) {
      const tokenedAssistants: string[] = []
      for (const m of messages.slice(baselineStart)) {
        if (m.role !== 'assistant' || !Array.isArray(m.blocks)) continue
        for (const b of asObjectList(m.blocks)) {
          if (b.type === 'text' && typeof b.text === 'string' && b.text.includes(opts.roundToken)) tokenedAssistants.push(b.text.trim())
        }
      }
      for (let i = tokenedAssistants.length - 1; i >= 0; i -= 1) {
        if (hasAuthoritativeReviewVerdict(tokenedAssistants[i])) {
          reportText = tokenedAssistants[i]
          break
        }
      }
      if (!reportText && effectiveDone) {
        reportText = tokenedAssistants.at(-1) || fallbackReportText
        if (!tokenedAssistants.at(-1) && fallbackReportPath) reportPath = fallbackReportPath
      }
      if (!reportText && (effectiveDone || failed)) {
        return {
          done: effectiveDone, failed: true, reportText: '', reportPath,
          totalMessages: messages.length, consumedInboxId: fallbackConsumedId,
          fromAuthoritativeInbox: false,
          error: 'Worker 已结束但未找到本轮提示词与对应报告，拒绝误收无关消息'
        }
      }
    } else {
      const sliceStart = tokenUserIdx >= 0 ? tokenUserIdx + 1 : baselineStart
      const assistantTexts: string[] = []
      for (const m of messages.slice(sliceStart)) {
        if (m.role !== 'assistant' || !Array.isArray(m.blocks)) continue
        for (const b of asObjectList(m.blocks)) {
          if (b.type === 'text' && typeof b.text === 'string' && b.text.trim()) assistantTexts.push(b.text.trim())
        }
      }
      for (let i = assistantTexts.length - 1; i >= 0; i -= 1) {
        if (hasAuthoritativeReviewVerdict(assistantTexts[i])) {
          reportText = assistantTexts[i]
          break
        }
      }
      if (!reportText && effectiveDone) {
        reportText = assistantTexts[assistantTexts.length - 1] || fallbackReportText
        if (!assistantTexts[assistantTexts.length - 1] && fallbackReportPath) reportPath = fallbackReportPath
      }
    }
    if (effectiveDone || failed) consumedInboxId = fallbackConsumedId
  }

  const missingFinalReport = effectiveDone && !failed && !reportText.trim()
  return {
    done: effectiveDone,
    failed: failed || missingFinalReport,
    reportText,
    reportPath,
    totalMessages: messages.length,
    consumedInboxId: effectiveDone || failed ? consumedInboxId : undefined,
    fromAuthoritativeInbox: Boolean(authoritativeInboxReport),
    error: failed ? 'Codex 审查执行失败' : missingFinalReport ? 'Worker 已结束但未产出有效审查报告' : undefined
  }
}
