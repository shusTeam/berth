import path from 'node:path'
import type { AgentFeedSegment, AgentLiveDetail, AgentToolStep } from './protocol.ts'
import { asObjectList, isPlainRecord, sanitizeUiCopy } from './review-parser.ts'

const MAX_TOOL_OUTPUT_CHARS = 1200

export function extractPreambleMeta(rawText: string): { isPreamble: boolean; sessionId?: string; parentSessionId?: string; taskId?: string } {
  const txt = String(rawText || '')
  const isPreamble = /^\s*You are working inside Orca,\s*a multi-agent IDE\./i.test(txt)
  const sid = txt.match(/Your Orca session ID is:\s*orca_session_id:([0-9a-f-]+)/i)?.[1]
  const parent = txt.match(/Your coordinator's Orca session ID is:\s*orca_session_id:([0-9a-f-]+)/i)?.[1]
  const taskId = txt.match(/Your task ID is:\s*([a-zA-Z0-9_-]+)/i)?.[1]
  return { isPreamble, ...(sid ? { sessionId: sid } : {}), ...(parent ? { parentSessionId: parent } : {}), ...(taskId ? { taskId } : {}) }
}

export function stripReviewJsonMarker(rawText: string): string {
  return sanitizeUiCopy(
    String(rawText || '').replace(/<!--\s*ORCA_REVIEW_JSON[\s\S]*?(?:-->|$)/gi, '').replace(/\n{3,}/g, '\n\n').trim()
  )
}

function summarizeToolInput(name: string, input: unknown): string {
  if (typeof input === 'string') return sanitizeUiCopy(input).replace(/\s+/g, ' ').trim().slice(0, 96)
  if (!isPlainRecord(input)) return sanitizeUiCopy(name || '工具调用')
  const cmd = input.command ?? input.cmd ?? input.CommandLine
  if (typeof cmd === 'string' && cmd.trim()) {
    const s = sanitizeUiCopy(cmd).replace(/\s+/g, ' ').trim()
    const pwsh = /^"?[^"]*?pwsh(?:\.exe)?"?\s+-Command\s+"([\s\S]+)"$/i.exec(s)
    return (pwsh ? pwsh[1].replace(/\\"/g, '"') : s).trim().slice(0, 96)
  }
  const target = input.Path ?? input.path ?? input.file ?? input.filePath ?? input.TargetFile
  if (typeof target === 'string' && target.trim()) {
    const start = typeof input.StartLine === 'number' ? input.StartLine : undefined
    const end = typeof input.EndLine === 'number' ? input.EndLine : undefined
    const range = start ? `:${start}${end && end !== start ? `-${end}` : ''}` : ''
    return sanitizeUiCopy(`${path.basename(target.trim()) || target.trim()}${range}`).slice(0, 96)
  }
  const query = input.query ?? input.pattern ?? input.Pattern
  if (typeof query === 'string' && query.trim()) return sanitizeUiCopy(query.trim()).slice(0, 96)
  try { return sanitizeUiCopy(JSON.stringify(input)).slice(0, 96) } catch { return sanitizeUiCopy(name || '工具调用') }
}

function formatToolOutputPreview(output: unknown): string | undefined {
  if (output === undefined || output === null) return undefined
  let raw = ''
  if (typeof output === 'string') raw = output
  else { try { raw = JSON.stringify(output, null, 2) } catch { raw = String(output) } }
  const clean = sanitizeUiCopy(raw).trim()
  if (!clean) return undefined
  return clean.length > MAX_TOOL_OUTPUT_CHARS ? `${clean.slice(0, MAX_TOOL_OUTPUT_CHARS)}\n... (已截断)` : clean
}

export function mapWorkerDetailState(result: Record<string, unknown>): AgentLiveDetail['state'] {
  const statusObj = isPlainRecord(result.status) ? result.status : {}
  const projObj = isPlainRecord(result.projection) ? result.projection : {}
  const stageObj = isPlainRecord(projObj.stage) ? projObj.stage : {}
  const raw = String(statusObj.worker || stageObj.worker || '').toLowerCase()
  const outcome = String(projObj.outcome || '').toLowerCase()
  const liveness = String(statusObj.liveness || '').toLowerCase()
  if (raw === 'waiting' || raw === 'blocked' || raw === 'question') return 'waiting'
  if (raw === 'running' || raw === 'working' || outcome === 'in_progress' || liveness === 'live') return 'working'
  if (raw === 'succeeded' || raw === 'failed' || raw === 'done' || raw === 'exited' || raw === 'released') return 'done'
  return liveness === 'exited' ? 'done' : 'unknown'
}

export function derivePhaseLabel(state: AgentLiveDetail['state'], segments: AgentFeedSegment[]): string {
  if (state === 'waiting' || state === 'blocked') return '等待主人确认或回复'
  if (state === 'done') return '本轮执行已完成'
  if (state !== 'working') return '待命中'
  const last = segments.at(-1)
  if (last?.kind === 'tools' && last.runningCount > 0) {
    const active = [...last.tools].reverse().find((t) => t.state === 'running')
    return active ? `正在执行 ${sanitizeUiCopy(active.name)}` : '正在执行工具调用'
  }
  return last?.kind === 'thinking' ? '正在深入推理分析' : '正在执行当前任务'
}

function mergeToolStepsIntoSegments(segments: AgentFeedSegment[], steps: AgentToolStep[], keyPrefix: string): void {
  if (steps.length === 0) return
  const prev = segments.at(-1)
  if (prev && prev.kind === 'tools') {
    prev.tools.push(...steps)
    prev.runningCount = prev.tools.filter((t) => t.state === 'running').length
    prev.failedCount = prev.tools.filter((t) => t.state === 'failed').length
    const dur = prev.tools.reduce((acc, t) => acc + (t.durationMs ?? 0), 0)
    prev.totalDurationMs = dur > 0 ? dur : undefined
    return
  }
  const dur = steps.reduce((acc, t) => acc + (t.durationMs ?? 0), 0)
  segments.push({
    kind: 'tools',
    id: `${keyPrefix}-${segments.length}`,
    tools: steps,
    runningCount: steps.filter((t) => t.state === 'running').length,
    failedCount: steps.filter((t) => t.state === 'failed').length,
    ...(dur > 0 ? { totalDurationMs: dur } : {})
  })
}

export function buildSegmentsFromWorkerMessages(messages: Array<Record<string, unknown>>): {
  segments: AgentFeedSegment[]; totalToolCount: number; parentSessionId?: string; sessionId?: string
} {
  const resultByCallId = new Map<string, { output?: string; isError: boolean }>()
  for (const m of messages) {
    for (const b of asObjectList(m.blocks)) {
      if (b.type === 'tool-result' && typeof b.callId === 'string' && b.callId) {
        resultByCallId.set(b.callId, { output: formatToolOutputPreview(b.output), isError: Boolean(b.isError) })
      }
    }
  }
  const segments: AgentFeedSegment[] = []
  let totalToolCount = 0
  let parentSessionId: string | undefined
  let sessionId: string | undefined

  for (let mi = 0; mi < messages.length; mi += 1) {
    const m = messages[mi]
    const msgId = typeof m.id === 'string' && m.id ? m.id : `msg-${mi}`
    const ts = typeof m.timestamp === 'number' ? m.timestamp : undefined
    const blocks = asObjectList(m.blocks)

    if (String(m.role || '').toLowerCase() === 'user') {
      const joined = blocks.map((b) => (typeof b.text === 'string' ? b.text : '')).filter(Boolean).join('\n')
      const meta = extractPreambleMeta(joined)
      if (!sessionId && meta.sessionId) sessionId = meta.sessionId
      if (!parentSessionId && meta.parentSessionId) parentSessionId = meta.parentSessionId
      const clean = sanitizeUiCopy(joined).trim()
      if (clean) segments.push({ kind: 'user', id: `u-${msgId}`, text: clean, ...(ts ? { timestamp: ts } : {}), ...(meta.isPreamble ? { isPreamble: true } : {}) })
      continue
    }

    const pendingTools: AgentToolStep[] = []
    for (let bi = 0; bi < blocks.length; bi += 1) {
      const b = blocks[bi]
      const bType = String(b.type || '').toLowerCase()
      if (bType === 'tool-call') {
        const callId = typeof b.callId === 'string' ? b.callId : `${msgId}-${bi}`
        const res = resultByCallId.get(callId)
        const rawState = String(b.state || '').toLowerCase()
        const exitCode = typeof b.exitCode === 'number' ? b.exitCode : undefined
        const failed = rawState === 'failed' || Boolean(res?.isError) || (exitCode !== undefined && exitCode !== 0)
        const name = sanitizeUiCopy(String(b.name || 'tool'))
        totalToolCount += 1
        pendingTools.push({
          id: callId, name, state: rawState === 'running' && !res ? 'running' : failed ? 'failed' : 'completed',
          summary: summarizeToolInput(name, b.input),
          ...(typeof b.durationMs === 'number' ? { durationMs: b.durationMs } : {}),
          ...(exitCode !== undefined ? { exitCode } : {}),
          ...(res?.output ? { outputPreview: res.output } : {})
        })
      } else if (bType === 'thinking' || bType === 'reasoning') {
        mergeToolStepsIntoSegments(segments, pendingTools.splice(0), `tools-${msgId}-${bi}`)
        const cleanThink = sanitizeUiCopy(typeof b.text === 'string' ? b.text : typeof b.thinking === 'string' ? b.thinking : '').trim()
        if (cleanThink) segments.push({ kind: 'thinking', id: `th-${msgId}-${bi}`, text: cleanThink, ...(ts ? { timestamp: ts } : {}) })
      } else if (bType === 'text' && typeof b.text === 'string') {
        mergeToolStepsIntoSegments(segments, pendingTools.splice(0), `tools-${msgId}-${bi}`)
        const cleanText = stripReviewJsonMarker(b.text)
        if (cleanText) segments.push({ kind: 'assistant', id: `as-${msgId}-${bi}`, text: cleanText, ...(ts ? { timestamp: ts } : {}) })
      }
    }
    mergeToolStepsIntoSegments(segments, pendingTools, `tools-${msgId}`)
  }
  return { segments, totalToolCount, parentSessionId, sessionId }
}

export function buildSegmentsFromAgentRead(entries: Array<Record<string, unknown>>): { segments: AgentFeedSegment[]; totalToolCount: number } {
  const segments: AgentFeedSegment[] = []
  let totalToolCount = 0
  const pendingTools: AgentToolStep[] = []

  for (let i = 0; i < entries.length; i += 1) {
    const e = entries[i]
    const kind = String(e.kind || '').toLowerCase()
    if (kind === 'tool' || kind === 'tool-call') {
      totalToolCount += 1
      const name = sanitizeUiCopy(String(e.name || 'tool'))
      const rawSt = String(e.state || 'completed').toLowerCase()
      const outputPreview = e.output ? formatToolOutputPreview(e.output) : undefined
      pendingTools.push({
        id: `ag-t-${i}`, name, state: rawSt === 'running' ? 'running' : rawSt === 'failed' || rawSt === 'error' ? 'failed' : 'completed',
        summary: e.input ? summarizeToolInput(name, e.input) : e.shortened ? `${name} (摘要记录)` : name,
        ...(typeof e.durationMs === 'number' ? { durationMs: e.durationMs } : {}),
        ...(typeof e.exitCode === 'number' ? { exitCode: e.exitCode } : {}),
        ...(outputPreview ? { outputPreview } : {})
      })
      continue
    }
    mergeToolStepsIntoSegments(segments, pendingTools.splice(0), `ag-tools-${i}`)
    if (kind === 'reasoning' || kind === 'thinking') {
      const thinkTxt = sanitizeUiCopy(String(e.text || e.thinking || '')).trim()
      if (thinkTxt) segments.push({ kind: 'thinking', id: `ag-th-${i}`, text: thinkTxt })
    } else if (kind === 'message') {
      const rawMsg = String(e.text || '')
      if (String(e.role || 'assistant').toLowerCase() === 'user') {
        const meta = extractPreambleMeta(rawMsg)
        const clean = sanitizeUiCopy(rawMsg).trim()
        if (clean) segments.push({ kind: 'user', id: `ag-u-${i}`, text: clean, ...(meta.isPreamble ? { isPreamble: true } : {}) })
      } else {
        const clean = stripReviewJsonMarker(rawMsg)
        if (clean) segments.push({ kind: 'assistant', id: `ag-a-${i}`, text: clean })
      }
    }
  }
  mergeToolStepsIntoSegments(segments, pendingTools, `ag-tools-${entries.length}`)
  return { segments, totalToolCount }
}
