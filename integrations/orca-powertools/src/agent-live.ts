import { sessionAddress } from './orca-db.ts'
import { withSpecFile } from './subagent-launch.ts'
import { randomUUID } from 'node:crypto'
import { mkdir, unlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { buildSegmentsFromAgentRead, buildSegmentsFromWorkerMessages, derivePhaseLabel, extractPreambleMeta, mapWorkerDetailState } from './agent-live-parser.ts'
import { toStrictJson } from './json-safe.ts'
import { loadOrchestrationFacts } from './orchestration-facts.ts'
import type { AgentFeedSegment, AgentLiveDetail, AgentReadDetailInput, AgentSendChannel, AgentSendMessageInput, AgentSendMessageResult, FocusAgentResult } from './protocol.ts'
import { splitAgentAndModel, type SessionWorkerHint } from './review-agents.ts'
import { createOrcaCliRunner, makeClientRetryRequestId, SEND_OUTCOME_UNKNOWN_CODES, verifyAgentSendReceipt, verifyOrchestrationSendReceipt, verifyTerminalSendReceipt, type CliErrorWithCode } from './review-cli.ts'
import { asObjectList, isPlainRecord, sanitizeUiCopy } from './review-parser.ts'

export { extractPreambleMeta } from './agent-live-parser.ts'

const MAX_CACHED_WORKERS = 32
const MAX_WORKER_MESSAGES = 200
const MAX_WORKER_PAGES_PER_POLL = 4

interface CachedWorkerStream {
  cursor?: string
  messages: Array<Record<string, unknown>>
  lastResult?: Record<string, unknown>
}

export interface AgentLiveServiceDeps {
  runCliJson?: (args: string[]) => Promise<Record<string, unknown>>
  focusTerminalHost: (terminalId: string) => Promise<boolean>
  openWorkspaceHost: (workspaceId: string) => Promise<boolean>
  focusSessionTabHost?: (opts: { sessionId?: string; title?: string }) => Promise<boolean>
  orchestrationDbPath?: string
  mockMode: boolean
  log: (msg: string) => void
}

const PROBED_WORKER_TTL_MS = 5 * 60_000
const MAX_PROBED_WORKERS = 200

export function createAgentLiveService(deps: AgentLiveServiceDeps) {
  const runOrcaCliJson = createOrcaCliRunner(deps.runCliJson)
  const workerStreams = new Map<string, CachedWorkerStream>()
  const probedWorkers = new Map<string, number>()
  const sessionWorkerHints = new Map<string, SessionWorkerHint>()

  function rememberHint(sessionId: string, patch: SessionWorkerHint & { preferExisting?: boolean }): void {
    const existing = sessionWorkerHints.get(sessionId)
    const allDispatchIds = Array.from(new Set([...(existing?.allDispatchIds ?? (existing ? [existing.dispatchId] : [])), ...(patch.allDispatchIds ?? [patch.dispatchId])]))
    const keepPrimary = existing && patch.preferExisting ? existing.dispatchId : patch.dispatchId
    sessionWorkerHints.set(sessionId, {
      dispatchId: keepPrimary,
      allDispatchIds,
      ...(patch.model || existing?.model ? { model: patch.model || existing?.model } : {}),
      ...(patch.taskId || existing?.taskId ? { taskId: patch.taskId || existing?.taskId } : {}),
      ...(patch.runId || existing?.runId ? { runId: patch.runId || existing?.runId } : {}),
      ...(patch.parentSessionId || existing?.parentSessionId ? { parentSessionId: patch.parentSessionId || existing?.parentSessionId } : {}),
      ...(patch.liveness || existing?.liveness ? { liveness: patch.liveness || existing?.liveness } : {}),
      ...(patch.terminalHandle || existing?.terminalHandle ? { terminalHandle: patch.terminalHandle || existing?.terminalHandle } : {})
    })
  }

  function touchWorkerCache(dispatchId: string, entry: CachedWorkerStream): void {
    workerStreams.delete(dispatchId)
    workerStreams.set(dispatchId, entry)
    if (workerStreams.size > MAX_CACHED_WORKERS) {
      const oldest = workerStreams.keys().next().value
      if (oldest) workerStreams.delete(oldest)
    }
  }

  function recordHintsFromMessages(dispatchId: string, messages: Array<Record<string, unknown>>, meta?: Record<string, unknown>): void {
    const first = messages[0]
    if (!first) return
    const text = asObjectList(first.blocks).map((b) => (typeof b.text === 'string' ? b.text : '')).join('\n')
    const parsed = extractPreambleMeta(text)
    if (!parsed.sessionId) return
    const { model } = splitAgentAndModel(typeof meta?.agent === 'string' ? meta.agent : typeof meta?.provider === 'string' ? meta.provider : '')
    rememberHint(parsed.sessionId, {
      dispatchId,
      preferExisting: Boolean(meta?.preferExisting),
      ...(model ? { model } : {}),
      ...(parsed.taskId ? { taskId: parsed.taskId } : typeof meta?.taskId === 'string' ? { taskId: meta.taskId } : {}),
      ...(typeof meta?.runId === 'string' ? { runId: meta.runId } : {}),
      ...(parsed.parentSessionId ? { parentSessionId: parsed.parentSessionId } : {}),
      ...(typeof meta?.liveness === 'string' ? { liveness: meta.liveness } : {}),
      ...(typeof meta?.terminal === 'string' ? { terminalHandle: meta.terminal } : {})
    })
  }

  async function warmWorkerHints(cliWorkers: Array<Record<string, unknown>>): Promise<void> {
    if (deps.mockMode && !deps.runCliJson) return
    const now = Date.now()
    const allowHostOrchDb = Boolean(deps.orchestrationDbPath) || (!deps.mockMode && !deps.runCliJson)
    const facts = allowHostOrchDb ? loadOrchestrationFacts(deps.orchestrationDbPath) : null
    if (facts?.available) {
      for (const f of facts.byDispatchId.values()) {
        if (!f.sessionId) continue
        rememberHint(f.sessionId, {
          dispatchId: f.dispatchId,
          preferExisting: true,
          ...(f.taskId ? { taskId: f.taskId } : {}),
          ...(f.runId ? { runId: f.runId } : {}),
          ...(f.parentSessionId ? { parentSessionId: f.parentSessionId } : {}),
          ...(f.terminalHandle ? { terminalHandle: f.terminalHandle } : {})
        })
      }
    }
    const candidates = asObjectList(cliWorkers)
      .filter((w) => {
        const disp = typeof w.dispatchId === 'string' ? w.dispatchId.trim() : ''
        if (!disp) return false
        if (facts?.byDispatchId.get(disp)?.sessionId) return false
        const prevAt = probedWorkers.get(disp)
        if (prevAt && now - prevAt < PROBED_WORKER_TTL_MS) return false
        const termState = String(w.terminalState || '').toLowerCase()
        const state = String(w.state || '').toLowerCase()
        return termState !== 'released' && (state === 'ready' || state === 'working' || state === 'starting')
      })
      .slice(0, 5)
    const settled = await Promise.all(
      candidates.map(async (w) => {
        const disp = String(w.dispatchId || '').trim()
        probedWorkers.set(disp, now)
        if (probedWorkers.size > MAX_PROBED_WORKERS) {
          const oldest = probedWorkers.keys().next().value
          if (oldest) probedWorkers.delete(oldest)
        }
        try {
          const res = await runOrcaCliJson(['orchestration', 'worker-read', '--environment', 'local', '--dispatch', disp, '--limit', '1', '--json'])
          const result = isPlainRecord(res.result) ? res.result : res
          const tr = isPlainRecord(result.transcript) ? result.transcript : {}
          return { disp, w, msgs: asObjectList(tr.messages), provider: typeof result.provider === 'string' ? result.provider : undefined }
        } catch {
          return null
        }
      })
    )
    for (const item of settled) {
      if (!item) continue
      recordHintsFromMessages(item.disp, item.msgs, {
        ...item.w,
        ...(item.provider ? { provider: item.provider } : {}),
        preferExisting: true
      })
    }
  }

  function upsertMessages(existing: Array<Record<string, unknown>>, incoming: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
    const out = [...existing]
    const indexById = new Map<string, number>()
    for (let i = 0; i < out.length; i += 1) {
      const mid = typeof out[i].id === 'string' ? (out[i].id as string) : ''
      if (mid) indexById.set(mid, i)
    }
    for (const msg of incoming) {
      const mid = typeof msg.id === 'string' ? msg.id : ''
      if (mid && indexById.has(mid)) out[indexById.get(mid)!] = msg
      else {
        if (mid) indexById.set(mid, out.length)
        out.push(msg)
      }
    }
    return out.length > MAX_WORKER_MESSAGES ? out.slice(-MAX_WORKER_MESSAGES) : out
  }

  async function readWorkerDetail(input: AgentReadDetailInput, dispatchId: string): Promise<AgentLiveDetail> {
    if (input.forceReset) workerStreams.delete(dispatchId)
    let cache = workerStreams.get(dispatchId) ?? { messages: [] }

    const fetchFromCursor = async (startCursor?: string): Promise<Record<string, unknown>> => {
      let cur = startCursor
      let lastRes: Record<string, unknown> = {}
      let msgs = startCursor ? [...cache.messages] : []
      const seenCursors = new Set<string>(startCursor ? [startCursor] : [])

      for (let page = 0; page < MAX_WORKER_PAGES_PER_POLL; page += 1) {
        const args = ['orchestration', 'worker-read', '--environment', 'local', '--dispatch', dispatchId, '--limit', '100']
        if (cur) args.push('--cursor', cur)
        args.push('--json')
        const raw = await runOrcaCliJson(args)
        const result = isPlainRecord(raw.result) ? raw.result : raw
        lastRes = result

        if (String(result.source || '').toLowerCase() === 'terminal') {
          touchWorkerCache(dispatchId, { cursor: undefined, messages: [], lastResult: result })
          return result
        }
        const tr = isPlainRecord(result.transcript) ? result.transcript : {}
        msgs = upsertMessages(msgs, asObjectList(tr.messages))
        const nextCur = (typeof tr.nextCursor === 'string' && tr.nextCursor) || (typeof result.cursor === 'string' && result.cursor) || undefined
        if (!tr.limited || !nextCur || seenCursors.has(nextCur)) {
          if (nextCur) cur = nextCur
          break
        }
        seenCursors.add(nextCur)
        cur = nextCur
      }
      cache = { cursor: cur, messages: msgs, lastResult: lastRes }
      touchWorkerCache(dispatchId, cache)
      recordHintsFromMessages(dispatchId, msgs, { provider: lastRes.provider })
      return lastRes
    }

    let lastResult: Record<string, unknown>
    try {
      lastResult = await fetchFromCursor(cache.cursor)
    } catch (err) {
      const code = (err as CliErrorWithCode | undefined)?.code || ''
      if (cache.cursor && (code === 'source_changed' || code === 'invalid_cursor' || code === 'invalid_argument' || /source_changed|cursor/i.test(String((err as Error)?.message || '')))) {
        workerStreams.delete(dispatchId)
        cache = { messages: [] }
        lastResult = await fetchFromCursor(undefined)
      } else throw err
    }

    if (String(lastResult.source || '').toLowerCase() === 'terminal') {
      const termObj = isPlainRecord(lastResult.terminal) ? lastResult.terminal : {}
      const rawLines = Array.isArray(termObj.tail) ? termObj.tail : Array.isArray(lastResult.lines) ? lastResult.lines : []
      const lines = rawLines.map((x) => sanitizeUiCopy(String(x ?? ''))).slice(-160)
      const state = mapWorkerDetailState(lastResult)
      const segments: AgentFeedSegment[] = lines.length ? [{ kind: 'terminal', id: `wterm-${dispatchId}`, lines, truncated: Boolean(termObj.truncated) }] : []
      return toStrictJson({
        ok: true, id: input.id, source: 'terminal-screen', state, phaseLabel: derivePhaseLabel(state, segments),
        canSend: true, sendChannel: input.sessionId ? 'chat' : 'worker', canSteer: true, dispatchId,
        ...(input.sessionId ? { sessionId: input.sessionId } : {}), segments, totalToolCount: 0, totalMessageCount: lines.length, updatedAt: Date.now()
      })
    }

    const built = buildSegmentsFromWorkerMessages(cache.messages)
    const state = mapWorkerDetailState(lastResult)
    const provider = typeof lastResult.provider === 'string' ? lastResult.provider : undefined
    const resolvedSid = input.sessionId || built.sessionId
    const hint = resolvedSid ? sessionWorkerHints.get(resolvedSid) : undefined
    return toStrictJson({
      ok: true, id: input.id, source: 'worker-transcript', state, phaseLabel: derivePhaseLabel(state, built.segments),
      ...(hint?.model ? { model: hint.model } : provider ? { model: provider } : {}),
      canSend: true, sendChannel: resolvedSid ? 'chat' : 'worker', canSteer: true,
      ...(built.parentSessionId ? { parentSessionId: built.parentSessionId } : {}),
      dispatchId, ...(resolvedSid ? { sessionId: resolvedSid } : {}),
      segments: built.segments, totalToolCount: built.totalToolCount, totalMessageCount: cache.messages.length, updatedAt: Date.now()
    })
  }

  async function readDetail(input: AgentReadDetailInput): Promise<AgentLiveDetail> {
    const resolvedDispatchId = input.dispatchId || (input.sessionId ? sessionWorkerHints.get(input.sessionId)?.dispatchId : undefined)
    const fallbackCh: AgentSendChannel = resolvedDispatchId ? (input.sessionId ? 'chat' : 'worker') : input.sessionId && input.kind !== 'terminal' ? 'chat' : input.terminalHandle ? 'terminal' : 'none'
    if (deps.mockMode && !deps.runCliJson) {
      return toStrictJson({
        ok: true, id: input.id, source: 'empty', state: 'done', phaseLabel: '模拟模式：未连接 Orca 实时通道',
        canSend: fallbackCh !== 'none', sendChannel: fallbackCh, canSteer: fallbackCh !== 'none',
        ...(resolvedDispatchId ? { dispatchId: resolvedDispatchId } : {}), ...(input.sessionId ? { sessionId: input.sessionId } : {}),
        ...(input.terminalHandle ? { terminalHandle: input.terminalHandle } : {}), segments: [], totalToolCount: 0, totalMessageCount: 0, updatedAt: Date.now()
      })
    }

    try {
      if (resolvedDispatchId) return await readWorkerDetail(input, resolvedDispatchId)
      if (input.sessionId) {
        const res = await runOrcaCliJson(['agent', 'read', input.sessionId, '--environment', 'local', '--limit', '80', '--json'])
        const result = isPlainRecord(res.result) ? res.result : {}
        const entries = asObjectList(result.entries)
        const rawState = String(result.state || 'unknown').toLowerCase()
        const state: AgentLiveDetail['state'] = rawState === 'working' || rawState === 'blocked' || rawState === 'waiting' || rawState === 'done' ? rawState : 'unknown'
        const built = buildSegmentsFromAgentRead(entries)
        const ch: AgentSendChannel = input.kind === 'terminal' ? (input.terminalHandle ? 'terminal' : 'none') : 'chat'
        return toStrictJson({
          ok: true, id: input.id, source: 'agent-read', state, phaseLabel: derivePhaseLabel(state, built.segments),
          canSend: ch !== 'none', sendChannel: ch, canSteer: ch !== 'none', sessionId: input.sessionId,
          ...(input.terminalHandle ? { terminalHandle: input.terminalHandle } : {}), segments: built.segments,
          totalToolCount: built.totalToolCount, totalMessageCount: entries.length,
          ...(typeof result.limited === 'boolean' ? { limited: result.limited } : {}), updatedAt: Date.now()
        })
      }
      if (input.terminalHandle) {
        const res = await runOrcaCliJson(['terminal', 'read', '--environment', 'local', '--terminal', input.terminalHandle, '--screen', '--json'])
        const term = isPlainRecord((res.result as { terminal?: unknown } | undefined)?.terminal) ? (res.result as { terminal: Record<string, unknown> }).terminal : {}
        const tail = Array.isArray(term.tail) ? term.tail.map((line) => sanitizeUiCopy(String(line ?? ''))).slice(-160) : []
        const st = String(term.status || '').toLowerCase()
        const state: AgentLiveDetail['state'] = st === 'running' ? 'working' : st === 'exited' ? 'done' : 'unknown'
        const segments: AgentFeedSegment[] = tail.length ? [{ kind: 'terminal', id: `term-${input.terminalHandle}`, lines: tail, truncated: Boolean(term.truncated) }] : []
        return toStrictJson({
          ok: true, id: input.id, source: 'terminal-screen', state, phaseLabel: derivePhaseLabel(state, segments),
          canSend: true, sendChannel: 'terminal', canSteer: true, terminalHandle: input.terminalHandle,
          segments, totalToolCount: 0, totalMessageCount: tail.length, updatedAt: Date.now()
        })
      }
      return toStrictJson({ ok: true, id: input.id, source: 'empty', state: 'unknown', phaseLabel: '无可用会话或终端句柄', canSend: false, sendChannel: 'none', canSteer: false, segments: [], totalToolCount: 0, totalMessageCount: 0, updatedAt: Date.now() })
    } catch (err) {
      const msg = sanitizeUiCopy(err instanceof Error ? err.message : String(err))
      deps.log(`读取代理实时流失败: ${msg}`)
      return toStrictJson({
        ok: false, id: input.id, source: 'empty', state: 'unknown', phaseLabel: '读取实时状态失败',
        canSend: fallbackCh !== 'none', sendChannel: fallbackCh, canSteer: fallbackCh !== 'none',
        ...(resolvedDispatchId ? { dispatchId: resolvedDispatchId } : {}), ...(input.sessionId ? { sessionId: input.sessionId } : {}),
        ...(input.terminalHandle ? { terminalHandle: input.terminalHandle } : {}), segments: [], totalToolCount: 0, totalMessageCount: 0, updatedAt: Date.now(), error: msg
      })
    }
  }

  async function sendViaWorker(dispatchId: string, cleanText: string, steer: boolean, reqId: string): Promise<AgentSendMessageResult> {
    const dir = path.join(os.tmpdir(), 'orca-powertools-msgs')
    await mkdir(dir, { recursive: true })
    const tmpFile = path.join(dir, `msg-${randomUUID()}.md`)
    try {
      await writeFile(tmpFile, cleanText, 'utf8')
      const args = ['orchestration', 'send', '--environment', 'local', '--from', 'powertools_panel', '--to', `dispatch:${dispatchId}`, '--subject', steer ? '面板实时纠偏指令' : '面板追问指令', '--body-file', tmpFile]
      if (steer) args.push('--interrupt')
      args.push('--retry-request', reqId, '--json')
      const verified = verifyOrchestrationSendReceipt(await runOrcaCliJson(args))
      return toStrictJson({ ok: true, channel: 'worker', requestId: verified.requestId || reqId, ...(verified.dispatchId ? { followUpDispatchId: verified.dispatchId } : {}), message: steer ? '已发送实时纠偏指令给子代理' : '消息已送达编排子代理' })
    } finally {
      await unlink(tmpFile).catch(() => undefined)
    }
  }

  async function sendMessage(input: AgentSendMessageInput): Promise<AgentSendMessageResult> {
    const cleanText = sanitizeUiCopy(input.text || '').trim()
    if (!cleanText) return toStrictJson({ ok: false, error: '消息内容不能为空' })
    const steer = Boolean(input.steer)
    const reqId = (input.retryRequestId || '').trim() || makeClientRetryRequestId()
    const resolvedDispatchId = input.dispatchId || (input.sessionId ? sessionWorkerHints.get(input.sessionId)?.dispatchId : undefined)

    if (deps.mockMode && !deps.runCliJson) {
      const ch: Exclude<AgentSendChannel, 'none'> = input.sessionId && input.kind !== 'terminal' ? 'chat' : resolvedDispatchId ? 'worker' : 'terminal'
      return toStrictJson({ ok: true, channel: ch, requestId: reqId, message: '模拟模式：消息已投递' })
    }

    if (input.sessionId && input.kind !== 'terminal') {
      try {
        const args = ['agent', 'send', '--environment', 'local', input.sessionId, cleanText]
        if (steer) args.push('--now')
        args.push('--retry-request', reqId, '--json')
        const verified = verifyAgentSendReceipt(await runOrcaCliJson(args))
        return toStrictJson({ ok: true, channel: 'chat', requestId: verified.requestId || reqId, message: steer ? '已插队发送给正在运行的模型' : '消息已排队发送给对话代理' })
      } catch (err) {
        const code = (err as CliErrorWithCode | undefined)?.code || ''
        if (!resolvedDispatchId || SEND_OUTCOME_UNKNOWN_CODES.has(code) || (code !== 'agent_unknown' && code !== 'session_not_found')) {
          return toStrictJson({ ok: false, channel: 'chat', requestId: reqId, ...(code ? { code } : {}), error: sanitizeUiCopy(err instanceof Error ? err.message : String(err)) })
        }
        try { return await sendViaWorker(resolvedDispatchId, cleanText, steer, makeClientRetryRequestId()) } catch (wErr) {
          return toStrictJson({ ok: false, channel: 'worker', error: sanitizeUiCopy(wErr instanceof Error ? wErr.message : String(wErr)) })
        }
      }
    }

    if (resolvedDispatchId) {
      try { return await sendViaWorker(resolvedDispatchId, cleanText, steer, reqId) } catch (err) {
        return toStrictJson({ ok: false, channel: 'worker', requestId: reqId, error: sanitizeUiCopy(err instanceof Error ? err.message : String(err)) })
      }
    }

    if (input.terminalHandle) {
      try {
        const args = ['terminal', 'send', '--environment', 'local', '--terminal', input.terminalHandle, '--text', cleanText, '--enter']
        if (steer) args.push('--interrupt')
        args.push('--retry-request', reqId, '--json')
        verifyTerminalSendReceipt(await runOrcaCliJson(args))
        return toStrictJson({ ok: true, channel: 'terminal', requestId: reqId, message: '已投递指令到目标终端' })
      } catch (err) {
        return toStrictJson({ ok: false, channel: 'terminal', requestId: reqId, error: sanitizeUiCopy(err instanceof Error ? err.message : String(err)) })
      }
    }
    return toStrictJson({ ok: false, code: 'channel_unavailable', error: '当前会话不支持直接投递消息' })
  }

  async function focusAgent(input: { terminalId?: string; terminalHandle?: string; sessionId?: string; dispatchId?: string; workspaceId?: string; title?: string }): Promise<FocusAgentResult> {
    const cleanTermId = String(input.terminalId || '').trim(), cleanHandle = String(input.terminalHandle || '').trim(), cleanWsId = String(input.workspaceId || '').trim()
    let resolvedSid = String(input.sessionId || '').trim()
    const cleanDisp = String(input.dispatchId || '').trim(), cleanTitle = String(input.title || '').trim()
    if (!cleanTermId && !cleanHandle && !cleanWsId && !resolvedSid && !cleanDisp && !cleanTitle) return toStrictJson({ ok: false, focused: false, error: '该后台代理没有关联可聚焦标签页、终端或工作区句柄' })

    if (!resolvedSid && cleanDisp) {
      for (const [sid, hint] of sessionWorkerHints.entries()) { if (hint.dispatchId === cleanDisp) { resolvedSid = sid; break } }
      if (!resolvedSid && (Boolean(deps.orchestrationDbPath) || (!deps.mockMode && !deps.runCliJson))) {
        const fact = loadOrchestrationFacts(deps.orchestrationDbPath).byDispatchId.get(cleanDisp)
        if (fact?.sessionId) {
          resolvedSid = fact.sessionId
          rememberHint(resolvedSid, { dispatchId: cleanDisp, ...(fact.parentSessionId ? { parentSessionId: fact.parentSessionId } : {}), ...(fact.taskId ? { taskId: fact.taskId } : {}) })
        }
      }
      if (!resolvedSid && (!deps.mockMode || deps.runCliJson)) {
        try {
          const res = await runOrcaCliJson(['orchestration', 'worker-read', '--environment', 'local', '--dispatch', cleanDisp, '--max-pages', '1', '--json'])
          const resObj = isPlainRecord(res.result) ? res.result : res
          const trObj = isPlainRecord(resObj.transcript) ? resObj.transcript : {}
          for (const msg of asObjectList(trObj.messages)) {
            for (const b of asObjectList(msg.blocks)) {
              const meta = typeof b.text === 'string' ? extractPreambleMeta(b.text) : null
              if (meta?.sessionId) { resolvedSid = meta.sessionId; rememberHint(resolvedSid, { dispatchId: cleanDisp, ...(meta.parentSessionId ? { parentSessionId: meta.parentSessionId } : {}), ...(meta.taskId ? { taskId: meta.taskId } : {}) }); break }
            }
            if (resolvedSid) break
          }
        } catch {}
      }
    }

    let workspaceAttempted = false
    let workspaceOpened = false
    if ((resolvedSid || cleanTitle) && deps.focusSessionTabHost) {
      const tabOpts = { ...(resolvedSid ? { sessionId: resolvedSid } : {}), ...(cleanTitle ? { title: cleanTitle } : {}) }
      if (await deps.focusSessionTabHost(tabOpts).catch(() => false)) return toStrictJson({ ok: true, focused: true })
      if (cleanWsId) {
        workspaceAttempted = true
        workspaceOpened = await deps.openWorkspaceHost(cleanWsId).catch(() => false)
        if (workspaceOpened) {
          if (await deps.focusSessionTabHost(tabOpts).catch(() => false)) return toStrictJson({ ok: true, focused: true })
          await new Promise((r) => setTimeout(r, 135))
          if (await deps.focusSessionTabHost(tabOpts).catch(() => false)) return toStrictJson({ ok: true, focused: true })
        }
      }
    }

    if (cleanTermId) {
      const focused = await deps.focusTerminalHost(cleanTermId).catch(() => false)
      if (focused || (deps.mockMode && !deps.runCliJson)) return toStrictJson({ ok: true, focused })
    }
    if (cleanHandle && (!deps.mockMode || deps.runCliJson)) {
      try { await runOrcaCliJson(['terminal', 'switch', '--environment', 'local', '--terminal', cleanHandle, '--json']); return toStrictJson({ ok: true, focused: true }) } catch {}
    }
    if (cleanWsId) {
      const opened = workspaceAttempted ? workspaceOpened : await deps.openWorkspaceHost(cleanWsId).catch(() => false)
      if (resolvedSid || cleanDisp || cleanTitle) {
        return toStrictJson({
          ok: false,
          focused: false,
          closedTab: true,
          ...(opened ? { workspaceOpened: true } : {}),
          error: opened
            ? (resolvedSid || cleanDisp ? '该对话标签页已关闭，已切至对应工作区，请查看实时流' : '未找到对应原生对话标签页，已切至对应工作区，请查看实时流')
            : '该对话标签页已关闭或未打开'
        })
      }
      if (opened || (deps.mockMode && !deps.runCliJson)) return toStrictJson({ ok: true, focused: opened })
    }
    if (resolvedSid || cleanDisp || cleanTitle) {
      return toStrictJson({ ok: false, focused: false, closedTab: true, error: '该对话标签页已关闭或未打开' })
    }
    return toStrictJson({ ok: false, focused: false, error: '未能聚焦该原生标签页、终端或工作区窗口' })
  }

  async function answerQuestion(dispatchId: string, messageId: string, body: string, callerSessionId?: string) {
    try {
      await withSpecFile('answer.md', body, async file => {
        const args = ['orchestration', 'reply', '--environment', 'local', '--id', messageId, '--body-file', file]
        if (callerSessionId) args.push('--from', sessionAddress(callerSessionId))
        verifyOrchestrationSendReceipt(await runOrcaCliJson([...args, '--json']))
      })
      return { ok: true, message: '已回复派发 ' + dispatchId + ' 的提问' }
    } catch (error) { return { ok: false, error: String(error) } }
  }
  async function workerAction(verb: 'worker-stop' | 'worker-release', dispatchId: string) {
    try {
      const receipt = await runOrcaCliJson(['orchestration', verb, '--environment', 'local', '--dispatch', dispatchId, '--json'])
      const result = isPlainRecord(receipt.result) ? receipt.result : {}
      if (receipt.ok !== true || !Object.keys(result).length || (result.dispatchId && result.dispatchId !== dispatchId)) throw new Error('Orca 未确认派发动作')
      const status = String(result.state ?? result.outcome ?? result.terminalState ?? '')
      if (/unknown|reject|pending|retained/.test(status)) throw new Error('Orca 尚未确认操作完成：' + status)
      return { ok: true }
    } catch (error) { return { ok: false, error: String(error) } }
  }
  const stopWorker = (id: string) => workerAction('worker-stop', id)
  const releaseWorker = (id: string) => workerAction('worker-release', id)
  return { answerQuestion, stopWorker, releaseWorker, getSessionWorkerHints: (): ReadonlyMap<string, SessionWorkerHint> => sessionWorkerHints, warmWorkerHints, readDetail, sendMessage, focusAgent }
}
