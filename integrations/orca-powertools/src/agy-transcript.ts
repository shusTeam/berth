import { closeSync, existsSync, fstatSync, openSync, readSync, statSync } from 'node:fs'
import path from 'node:path'
import { sanitizeSessionText } from './session-journal.ts'
import { PHASE_THRESHOLDS } from './session-signals.ts'

export interface AgyParentBinding {
  orderIdx: number
  callId?: string
  role: string
  childId: string
  killed: boolean
}

export interface AgyParentBindingsResult {
  stamp: string
  pairsNewestFirst: AgyParentBinding[]
  unpairedCallIds: string[]
  unpairedCount: number
}

export interface AgyChildTranscriptState {
  state: 'working' | 'done' | 'failed'
  latestAction?: string
  updatedAt: number
  mtimeMs: number
  size: number
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const MAX_PARENT_TAIL = 2 * 1024 * 1024
const MAX_CHILD_TAIL = 16 * 1024

function readTailSafe(filePath: string, maxBytes: number): { text: string; truncated: boolean; size: number; mtimeMs: number } {
  const fd = openSync(filePath, 'r')
  try {
    const st = fstatSync(fd)
    const size = st.size
    const len = Math.min(size, maxBytes)
    if (len <= 0) return { text: '', truncated: false, size, mtimeMs: st.mtimeMs }
    const buf = Buffer.alloc(len)
    readSync(fd, buf, 0, len, size - len)
    let text = buf.toString('utf8')
    const truncated = size > len
    if (truncated) {
      const nl = text.indexOf('\n')
      text = nl >= 0 ? text.slice(nl + 1) : ''
    }
    return { text, truncated, size, mtimeMs: st.mtimeMs }
  } finally {
    closeSync(fd)
  }
}

function normRole(v: unknown): string {
  return sanitizeSessionText(String(v ?? '').trim().replace(/^"(.*)"$/, '$1')).slice(0, 56)
}

export function createAgyTranscriptReader() {
  const parentCache = new Map<string, AgyParentBindingsResult>()
  const childCache = new Map<string, { mtimeMs: number; size: number; settled: boolean; res: AgyChildTranscriptState }>()

  function readParentBindings(parentConvId: string, homeDir: string): AgyParentBindingsResult {
    if (!/^[0-9a-f-]{16,}$/i.test(parentConvId)) return { stamp: '0', pairsNewestFirst: [], unpairedCallIds: [], unpairedCount: 0 }
    const tp = path.join(homeDir, '.gemini', 'antigravity-cli', 'brain', parentConvId, '.system_generated', 'logs', 'transcript.jsonl')
    if (!existsSync(tp)) return { stamp: '0', pairsNewestFirst: [], unpairedCallIds: [], unpairedCount: 0 }
    try {
      const st = statSync(tp)
      const stamp = `${Math.round(st.mtimeMs)}:${st.size}`
      const prev = parentCache.get(tp)
      if (prev && prev.stamp === stamp) return prev

      const tail = readTailSafe(tp, MAX_PARENT_TAIL)
      const lines = tail.text.split(/\r?\n/)
      const pendingCalls: Array<{ orderIdx: number; callId?: string; role: string; killed: boolean }> = []
      const pairs: AgyParentBinding[] = []
      const seenChild = new Set<string>()
      const killedIds = new Set<string>()
      let callSeq = 0

      for (const line of lines) {
        if (!line || !line.startsWith('{')) continue
        let obj: Record<string, unknown> | null = null
        try { obj = JSON.parse(line) as Record<string, unknown> } catch { continue }

        const tcs = Array.isArray(obj.tool_calls) ? obj.tool_calls : []
        for (const rawTc of tcs) {
          if (!rawTc || typeof rawTc !== 'object') continue
          const tc = rawTc as { name?: string; id?: string; args?: Record<string, unknown> }
          if (tc.name === 'invoke_subagent') {
            pendingCalls.push({
              orderIdx: callSeq++,
              ...(typeof tc.id === 'string' && tc.id ? { callId: tc.id } : {}),
              role: normRole(tc.args?.Role || tc.args?.TypeName || 'invoke_subagent'),
              killed: false
            })
          } else if (tc.name === 'manage_subagents') {
            const action = String(tc.args?.Action || '').replace(/"/g, '')
            if (action === 'kill_all') {
              for (const p of pairs) p.killed = true
              for (const pending of pendingCalls) pending.killed = true
            } else if (action === 'kill' && Array.isArray(tc.args?.ConversationIds)) {
              for (const id of tc.args.ConversationIds) {
                const clean = String(id).replace(/"/g, '').trim()
                if (UUID_RE.test(clean)) {
                  killedIds.add(clean)
                  for (const p of pairs) if (p.childId === clean) p.killed = true
                }
              }
            }
          }
        }

        const content = typeof obj.content === 'string' ? obj.content : line
        if (!content.includes('conversationId')) continue
        const matches = content.matchAll(/"conversationId"\s*:\s*"([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})"/gi)
        for (const m of matches) {
          const cid = m[1]
          if (seenChild.has(cid)) continue
          seenChild.add(cid)
          const callRef = pendingCalls.shift()
          pairs.push({
            orderIdx: callRef ? callRef.orderIdx : pairs.length,
            ...(callRef?.callId ? { callId: callRef.callId } : {}),
            role: callRef?.role || '',
            childId: cid,
            killed: Boolean(callRef?.killed || killedIds.has(cid))
          })
        }
      }

      const unpairedCallIds = pendingCalls.map((p) => p.callId).filter((id): id is string => Boolean(id))
      const res: AgyParentBindingsResult = {
        stamp,
        pairsNewestFirst: [...pairs].reverse(),
        unpairedCallIds,
        unpairedCount: pendingCalls.length
      }
      parentCache.set(tp, res)
      if (parentCache.size > 24) {
        const oldest = parentCache.keys().next().value
        if (oldest) parentCache.delete(oldest)
      }
      return res
    } catch {
      return { stamp: '0', pairsNewestFirst: [], unpairedCallIds: [], unpairedCount: 0 }
    }
  }

  function inspectChildTranscript(
    childUuid: string,
    homeDir: string,
    opts: { launchedAt: number; now: number; killed?: boolean }
  ): AgyChildTranscriptState | null {
    if (!UUID_RE.test(childUuid)) return null
    if (opts.killed) {
      return { state: 'done', latestAction: '已被主会话终止', updatedAt: opts.now, mtimeMs: 0, size: 0 }
    }
    const tp = path.join(homeDir, '.gemini', 'antigravity-cli', 'brain', childUuid, '.system_generated', 'logs', 'transcript.jsonl')
    if (!existsSync(tp)) {
      const stillBooting = opts.launchedAt > 0 && opts.now - opts.launchedAt < PHASE_THRESHOLDS.missingTranscriptWaitMs
      return {
        state: stillBooting ? 'working' : 'done',
        latestAction: stillBooting ? '子代理启动中' : '未找到子代理记录',
        updatedAt: opts.launchedAt || opts.now,
        mtimeMs: 0,
        size: 0
      }
    }
    try {
      const st = statSync(tp)
      const prev = childCache.get(tp)
      const ageMs = Math.max(0, opts.now - st.mtimeMs)
      if (prev && prev.mtimeMs === st.mtimeMs && prev.size === st.size && (prev.settled || ageMs < PHASE_THRESHOLDS.settledTranscriptMs)) {
        return prev.res
      }

      const tail = readTailSafe(tp, MAX_CHILD_TAIL)
      const lines = tail.text.split(/\r?\n/).filter((l) => l.startsWith('{'))
      let latestAction = '正在处理'
      let state: AgyChildTranscriptState['state'] = 'working'
      let sawLast = false

      for (let i = lines.length - 1; i >= 0; i -= 1) {
        let obj: Record<string, unknown>
        try { obj = JSON.parse(lines[i]) as Record<string, unknown> } catch { continue }
        const statusStr = String(obj.status || '').toUpperCase()
        const typeStr = String(obj.type || '').toUpperCase()
        const toolCalls = Array.isArray(obj.tool_calls) ? obj.tool_calls : []

        if (!sawLast) {
          sawLast = true
          if (statusStr === 'ERROR' || typeStr === 'ERROR') {
            state = 'failed'
          } else if (typeStr === 'PLANNER_RESPONSE' && toolCalls.length === 0 && statusStr !== 'RUNNING') {
            state = 'done'
          } else {
            state = ageMs > PHASE_THRESHOLDS.retainedWorkerMaxAgeMs ? 'done' : 'working'
          }
        }

        if (toolCalls.length > 0) {
          const names = toolCalls.map((t) => String((t as { name?: string })?.name || 'tool'))
          latestAction = sanitizeSessionText(`调用 ${names.join(', ')}`).slice(0, 80)
          break
        }
        if (typeStr === 'PLANNER_RESPONSE' && typeof obj.content === 'string' && obj.content.trim()) {
          latestAction = sanitizeSessionText(obj.content).slice(0, 80)
          break
        }
      }

      const settled = state !== 'working'
      const res: AgyChildTranscriptState = { state, latestAction, updatedAt: Math.round(st.mtimeMs), mtimeMs: st.mtimeMs, size: st.size }
      childCache.set(tp, { mtimeMs: st.mtimeMs, size: st.size, settled, res })
      if (childCache.size > 64) {
        const oldest = childCache.keys().next().value
        if (oldest) childCache.delete(oldest)
      }
      return res
    } catch {
      return null
    }
  }

  function statChildStamps(childIds: string[], homeDir: string): string {
    if (!childIds.length) return ''
    return childIds
      .filter((id) => UUID_RE.test(id))
      .map((id) => {
        const tp = path.join(homeDir, '.gemini', 'antigravity-cli', 'brain', id, '.system_generated', 'logs', 'transcript.jsonl')
        try {
          if (!existsSync(tp)) return '0'
          const st = statSync(tp)
          return `${Math.round(st.mtimeMs)}:${st.size}`
        } catch {
          return '0'
        }
      })
      .join(',')
  }

  return { readParentBindings, inspectChildTranscript, statChildStamps }
}
