// 看板用量账目：把各来源解析出的每次请求记账，并按「本地日 × 来源 × 模型」聚合成 53 周数据。
import { closeSync, fstatSync, openSync, readSync } from 'node:fs'
import type { UsageDashboard, UsageDayRow, UsageHealthItem } from './protocol.ts'
import { estimateCostUsd } from './model-pricing.ts'

export const USAGE_DAYS = 371
export const HEALTH_POINTS = 32
const HEALTH_MODELS = 12
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i
const KNOWN_CHANNEL_PREFIXES = new Set(['auto', 'sub2api', 'devin', 'magpie', 'kiro'])
const BARE_HOST_TLDS = new Set([
  'com', 'net', 'org', 'io', 'ai', 'dev', 'app', 'fun', 'space', 'cn', 'co', 'me', 'xyz', 'top',
  'cc', 'gg', 'cloud', 'tech', 'site', 'online', 'shop', 'info', 'biz', 'edu', 'gov', 'local',
  'internal', 'invalid', 'test', 'example', 'localhost', 'lan', 'home', 'arpa'
])

function isBareHost(value: string): boolean {
  const s = value.trim()
  if (!s || s.includes('/') || s.includes(' ')) return false
  if (/^localhost(?::\d+)?$/i.test(s) || /^\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?$/.test(s)) return true
  if (/^\[[0-9a-f:.]+\](?::\d+)?$/i.test(s) || /^(?=[0-9a-f:.]*:[0-9a-f:.]*:)[0-9a-f:.]+$/i.test(s)) return true
  const m = /^([a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+)(?::(\d+))?$/i.exec(s)
  if (!m) return false
  const parts = m[1].toLowerCase().split('.')
  const last = parts.at(-1) || ''
  if (!/^[a-z]{2,24}$/.test(last)) return false
  return last.length === 2 || m[2] !== undefined || parts.length >= 3 || BARE_HOST_TLDS.has(last)
}

/** 清洗用于图表和账目展示的模型名：仅剥离单层已知渠道前缀并过滤裸 URL/主机名，保留模型命名空间。 */
export function cleanDisplayModelName(raw: string, provider?: string): string {
  const trimmed = String(raw || '').trim()
  if (!trimmed || /^https?:\/\//i.test(trimmed) || /^https?-[a-z0-9-]+$/i.test(trimmed) || isBareHost(trimmed)) return ''
  const slash = trimmed.indexOf('/')
  if (slash > 0) {
    const head = trimmed.slice(0, slash)
    const rest = trimmed.slice(slash + 1).replace(/^\/+/, '')
    const provNorm = String(provider || '').trim().toLowerCase()
    const isChannelHead = (provNorm !== '' && head.toLowerCase() === provNorm)
      || /^https?-[a-z0-9-]+$/i.test(head)
      || isBareHost(head)
      || KNOWN_CHANNEL_PREFIXES.has(head.toLowerCase())
    if (isChannelHead) {
      if (!rest || /^https?:\/\//i.test(rest) || /^https?-[a-z0-9-]+$/i.test(rest) || isBareHost(rest)) return ''
      return rest
    }
  }
  return trimmed
}

/** 识别并过滤 Magpie 日志里非模型请求或主动取消的噪音记录。 */
export function isMagpieNonLlmEntry(o: Record<string, unknown>): boolean {
  const ep = typeof o.ep === 'string' ? o.ep.trim() : ''
  const op = typeof o.operation === 'string' ? o.operation.trim() : ''
  if (o.kind === 'mcp' || o.source === 'mcp' || ep.startsWith('/mcp/') || op !== '') return true
  const status = typeof o.status === 'number' && Number.isFinite(o.status) ? o.status : undefined
  const inp = typeof o.in === 'number' && Number.isFinite(o.in) ? o.in : 0
  const out = typeof o.out === 'number' && Number.isFinite(o.out) ? o.out : 0
  const hasErr = Boolean((typeof o.err === 'string' && o.err.trim()) || (typeof o.err_type === 'string' && o.err_type.trim()))
  if ((status === 499 || status === 0) && o.err_type === 'agent_canceled') return true
  if (status === 0 && inp === 0 && out === 0 && !hasErr) return true
  const isLlmEndpoint = /^(?:\/v\d+(?:beta\d*)?)?\/(?:messages|responses|chat\/completions|completions)\b/i.test(ep)
    || /generateContent/i.test(ep)
  const served = typeof o.served === 'string' ? o.served.trim() : ''
  const model = typeof o.model === 'string' ? o.model.trim() : ''
  const provider = typeof o.provider === 'string' ? o.provider.trim() : ''
  const req = typeof o.req === 'string' ? o.req.trim() : ''
  if (ep !== '' && !isLlmEndpoint && !served && !model && inp === 0 && out === 0) return true
  if (!isLlmEndpoint && !served && !model && !provider && !req) return true
  return false
}

/** 从文件路径或字段文本提取规范小写 UUID，无则返回空串。 */
export function extractSessionUuid(textOrPath: string): string {
  const hit = UUID_RE.exec(String(textOrPath || ''))
  return hit ? hit[0].toLowerCase() : ''
}

const CODEX_PREFIX_CHUNK = 262_144
const CODEX_MAX_LINE_BYTES = 8_388_608

function extractCodexHeadSessionId(fd: number, size: number): string {
  const chunks: Buffer[] = []
  let total = 0
  const limit = Math.min(size, CODEX_MAX_LINE_BYTES)
  while (total < limit) {
    const len = Math.min(65_536, limit - total)
    const buf = Buffer.alloc(len)
    const read = readSync(fd, buf, 0, len, total)
    if (read <= 0) break
    const slice = buf.subarray(0, read)
    const nl = slice.indexOf(0x0a)
    if (nl >= 0) {
      chunks.push(slice.subarray(0, nl))
      total += nl
      break
    }
    chunks.push(slice)
    total += read
  }
  const firstLine = Buffer.concat(chunks).toString('utf8')
  if (firstLine.trimStart().startsWith('{')) {
    try {
      const o = JSON.parse(firstLine) as { type?: unknown; payload?: { id?: unknown } }
      if (o.type === 'session_meta' && typeof o.payload?.id === 'string') {
        const sid = extractSessionUuid(o.payload.id)
        if (sid) return sid
      }
    } catch {}
  }
  const headText = firstLine.slice(0, 65_536)
  const hit = /"id"\s*:\s*"([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})"/i.exec(headText)
  return hit ? hit[1].toLowerCase() : ''
}

function alignTailStartForward(fd: number, size: number, tailStart: number): number {
  if (tailStart <= 0) return 0
  if (tailStart >= size) return size
  const prev = Buffer.alloc(1)
  if (readSync(fd, prev, 0, 1, tailStart - 1) === 1 && prev[0] === 0x0a) return tailStart
  let pos = tailStart
  const buf = Buffer.alloc(65_536)
  while (pos < size) {
    const len = Math.min(buf.length, size - pos)
    const read = readSync(fd, buf, 0, len, pos)
    if (read <= 0) break
    const nl = buf.subarray(0, read).indexOf(0x0a)
    if (nl >= 0) return pos + nl + 1
    pos += read
  }
  return size
}

/** 扫描尾窗起点之前的前缀区间，提取超大首行 session_meta 与紧邻尾窗之前最近的有效 turn_context 模型。 */
export function scanCodexPrefixContext(
  filePath: string,
  tailStart: number,
  needSessionId: boolean
): { sessionId: string; model: string; nextOffset: number } {
  const fd = openSync(filePath, 'r')
  try {
    const size = fstatSync(fd).size
    if (tailStart <= 0) return { sessionId: '', model: '', nextOffset: 0 }
    const nextOffset = alignTailStartForward(fd, size, tailStart)
    const sessionId = needSessionId ? extractCodexHeadSessionId(fd, size) : ''
    let model = ''
    let cursor = Math.min(nextOffset, size)
    let carry = Buffer.alloc(0)
    while (cursor > 0 && !model) {
      const nextCursor = Math.max(0, cursor - CODEX_PREFIX_CHUNK)
      const len = cursor - nextCursor
      const rawChunk = Buffer.alloc(len)
      const read = readSync(fd, rawChunk, 0, len, nextCursor)
      if (read <= 0) break
      const chunk = rawChunk.subarray(0, read)
      const oversizedCarry = chunk.length + carry.length > CODEX_MAX_LINE_BYTES
      const combined = oversizedCarry ? chunk : (carry.length ? Buffer.concat([chunk, carry]) : chunk)
      let completeBuf: Buffer
      if (nextCursor > 0) {
        const firstNl = combined.indexOf(0x0a)
        if (firstNl < 0) {
          carry = combined.length <= CODEX_MAX_LINE_BYTES ? Buffer.from(combined) : Buffer.alloc(0)
          cursor = nextCursor
          continue
        }
        carry = firstNl <= CODEX_MAX_LINE_BYTES ? Buffer.from(combined.subarray(0, firstNl)) : Buffer.alloc(0)
        completeBuf = combined.subarray(firstNl + 1)
      } else {
        carry = Buffer.alloc(0)
        completeBuf = combined
      }
      const lines = completeBuf.toString('utf8').split(/\r?\n/)
      for (let i = lines.length - 1; i >= 0; i -= 1) {
        const line = lines[i]
        if (!line.includes('"turn_context"') || !line.trimStart().startsWith('{')) continue
        try {
          const o = JSON.parse(line) as { type?: unknown; payload?: { model?: unknown } }
          if (o.type === 'turn_context' && typeof o.payload?.model === 'string') {
            const cleaned = cleanDisplayModelName(o.payload.model)
            if (cleaned) { model = cleaned; break }
          }
        } catch {}
      }
      cursor = nextCursor
    }
    return { sessionId, model, nextOffset }
  } finally {
    closeSync(fd)
  }
}

/** 从文件头读取首个记录携带的会话 UUID（用于文件名不含 UUID 的 CLI 会话，如 Claude 子代理）。 */
export function scanHeadSessionId(filePath: string, maxBytes = 65_536): string {
  for (const line of readWindowText(filePath, 0, maxBytes).split(/\r?\n/)) {
    if (!line.trimStart().startsWith('{')) continue
    try {
      const o = JSON.parse(line) as { sessionId?: unknown }
      const sid = extractSessionUuid(typeof o.sessionId === 'string' ? o.sessionId : '')
      if (sid) return sid
    } catch {}
  }
  return ''
}

export function readWindowText(filePath: string, offset: number, maxBytes: number): string {
  const fd = openSync(filePath, 'r')
  try {
    const size = fstatSync(fd).size
    const pos = offset < 0 ? Math.max(0, size - maxBytes) : Math.min(offset, size)
    const len = Math.min(maxBytes, Math.max(0, size - pos))
    if (len <= 0) return ''
    const buf = Buffer.alloc(len)
    const read = readSync(fd, buf, 0, len, pos)
    return buf.toString('utf8', 0, read)
  } finally {
    closeSync(fd)
  }
}

export type MagpieDedupeEvent = {
  sid: string
  agent: 'claude' | 'codex' | ''
  provider: string
  model: string
  t: number
  ok: boolean
  outputTokens: number
}
export type MagpieDedupeMeta = { events: MagpieDedupeEvent[] }

export function recordMagpieDedupe(
  meta: MagpieDedupeMeta,
  o: Record<string, unknown>,
  provider: string,
  model: string,
  ts: number | undefined,
  ok: boolean,
  outputTokens = 0
): void {
  if (ts === undefined || !model) return
  const sid = extractSessionUuid(String(o.native_session || '')) || extractSessionUuid(String(o.session || ''))
  const agRaw = typeof o.agent === 'string' ? o.agent.toLowerCase() : ''
  const agent = agRaw.includes('claude') ? 'claude' : agRaw.includes('codex') ? 'codex' : ''
  meta.events.push({ sid, agent, provider, model, t: ts, ok, outputTokens })
}

export type CliCollectedBatch<S> = {
  agent: 'claude' | 'codex'
  samples: S[]
  usage: UsageRecord[]
  sessionId?: string
  sampleUsageIdx?: number[]
  usageSids?: string[]
}

/** 按全局最优候选对（精确会话 → 最小时间差 → 输出 Token 差）执行 CLI 与 Magpie 1 对 1 去重并合入总账目。 */
export function mergeCliWithMagpie<S>(
  out: { samples: S[]; usage: UsageRecord[] },
  cliResults: readonly CliCollectedBatch<S>[],
  magpieMeta: MagpieDedupeMeta | undefined
): void {
  const events = magpieMeta?.events ?? []
  const cliItems: Array<{ batchIdx: number; usageIdx: number; agent: 'claude' | 'codex'; sid: string; u: UsageRecord }> = []
  for (let b = 0; b < cliResults.length; b += 1) {
    const batch = cliResults[b]
    for (let i = 0; i < batch.usage.length; i += 1) {
      cliItems.push({ batchIdx: b, usageIdx: i, agent: batch.agent, sid: batch.usageSids?.[i] || batch.sessionId || '', u: batch.usage[i] })
    }
  }
  const skippedByBatch = cliResults.map(() => new Set<number>())
  if (events.length > 0 && cliItems.length > 0) {
    const pairs: Array<{ cliIdx: number; evIdx: number; sidExact: boolean; dt: number; outDiff: number }> = []
    for (let c = 0; c < cliItems.length; c += 1) {
      const { agent, sid, u } = cliItems[c]
      for (let e = 0; e < events.length; e += 1) {
        const ev = events[e]
        if (ev.ok !== u.ok) continue
        const dt = Math.abs(ev.t - u.t)
        if (dt > 15_000) continue
        if (sid && ev.sid && sid !== ev.sid) continue
        if (ev.agent && ev.agent !== agent) continue
        const sidExact = Boolean(sid && ev.sid === sid)
        if (!ev.agent && !sidExact) continue
        const modelMatch = ev.model === u.model || (ev.provider !== '' && cleanDisplayModelName(u.model, ev.provider) === ev.model)
        if (!modelMatch) continue
        pairs.push({ cliIdx: c, evIdx: e, sidExact, dt, outDiff: u.ok ? Math.abs(ev.outputTokens - u.outputTokens) : 0 })
      }
    }
    pairs.sort((a, b) => Number(b.sidExact) - Number(a.sidExact) || a.dt - b.dt || a.outDiff - b.outDiff || a.cliIdx - b.cliIdx || a.evIdx - b.evIdx)
    const usedCli = new Uint8Array(cliItems.length)
    const usedEv = new Uint8Array(events.length)
    for (const pair of pairs) {
      if (usedCli[pair.cliIdx] || usedEv[pair.evIdx]) continue
      usedCli[pair.cliIdx] = 1
      usedEv[pair.evIdx] = 1
      const item = cliItems[pair.cliIdx]
      skippedByBatch[item.batchIdx].add(item.usageIdx)
    }
  }
  for (let b = 0; b < cliResults.length; b += 1) {
    const batch = cliResults[b]
    const skipped = skippedByBatch[b]
    for (let i = 0; i < batch.usage.length; i += 1) {
      if (!skipped.has(i)) out.usage.push(batch.usage[i])
    }
    for (let j = 0; j < batch.samples.length; j += 1) {
      const uIdx = batch.sampleUsageIdx?.[j] ?? -1
      if (!(uIdx >= 0 && skipped.has(uIdx))) out.samples.push(batch.samples[j])
    }
  }
}

/** 一次请求的用量账目（含无法测速的请求与失败请求）。 */
export interface UsageRecord {
  t: number
  model: string
  provider: string
  ok: boolean
  /** 来源是否会记录失败请求。 */
  errorTracked: boolean
  /** 未命中缓存的输入，不含缓存写入。 */
  inputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  outputTokens: number
  cacheKnown: boolean
  costUsd: number | null
}

/** 可测速样本中看板需要的最小字段。 */
export interface SpeedPoint {
  t: number
  provider: string
  model: string
  outputTokens: number
  tpsDurationMs: number
}

const count = (value: unknown): number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0

/** newInputTokens 含缓存写入；拆成计价口径的四项。 */
export const pricedUsage = (newInputTokens: number, cacheReadTokens: number, cacheWriteTokens: number, outputTokens: number) =>
  ({ inputTokens: Math.max(0, newInputTokens - cacheWriteTokens), cacheReadTokens, cacheWriteTokens, outputTokens })

export function localYmd(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
}

/** 成功请求记账；无时间戳或零 Token 时不记。 */
export function usageRecord(opts: {
  t?: number; model: string; provider: string; newInputTokens?: number; cacheReadTokens?: number; cacheWriteTokens?: number
  outputTokens: number; errorTracked?: boolean; cacheKnown?: boolean
}): UsageRecord | undefined {
  const t = opts.t
  if (t === undefined || !Number.isFinite(t) || t <= 0) return undefined
  const usage = pricedUsage(count(opts.newInputTokens), count(opts.cacheReadTokens), count(opts.cacheWriteTokens), count(opts.outputTokens))
  if (!usage.inputTokens && !usage.cacheReadTokens && !usage.cacheWriteTokens && !usage.outputTokens) return undefined
  const model = opts.model || '未知模型'
  return { t, model, provider: opts.provider || 'local', ok: true, errorTracked: opts.errorTracked ?? false, ...usage,
    cacheKnown: opts.cacheKnown ?? true, costUsd: estimateCostUsd(model, usage) }
}

/** 失败请求记账（无 Token、无费用）。 */
export function failureRecord(opts: { t?: number; model: string; provider: string }): UsageRecord | undefined {
  const t = opts.t
  if (t === undefined || !Number.isFinite(t) || t <= 0) return undefined
  return { t, model: opts.model || '未知模型', provider: opts.provider || 'local', ok: false, errorTracked: true,
    inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0, cacheKnown: true, costUsd: null }
}

/** 371 天（53 周）按日聚合，外加每模型最近 32 次请求成败；峰值速度由调用方的稳健算法给出。 */
export function buildUsageDashboard<S extends SpeedPoint>(records: UsageRecord[], samples: S[], nowMs: number,
  peakOf: (list: S[]) => number | null): UsageDashboard {
  const today = new Date(nowMs)
  const first = new Date(today.getFullYear(), today.getMonth(), today.getDate() - (USAGE_DAYS - 1))
  const inWindow = (t: number) => t >= first.getTime() && t <= nowMs
  const rows = new Map<string, UsageDayRow>()
  const rowSpeed = new Map<string, S[]>()
  const keyOf = (t: number, provider: string, model: string) => JSON.stringify([localYmd(new Date(t)), provider, model])
  const rowOf = (key: string): UsageDayRow => {
    let row = rows.get(key)
    if (!row) {
      const [ymd, provider, model] = JSON.parse(key) as [string, string, string]
      row = { ymd, provider, model, requests: 0, success: 0, errors: 0, errorTracked: 0, inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0,
        outputTokens: 0, cacheUnknown: 0, costUsd: null, pricedRequests: 0, speedOutputTokens: 0, speedMs: 0, peakTps: null }
      rows.set(key, row)
    }
    return row
  }
  const health = new Map<string, { provider: string; model: string; points: UsageRecord[] }>()
  for (const record of records) {
    if (!inWindow(record.t)) continue
    const row = rowOf(keyOf(record.t, record.provider, record.model))
    row.requests += 1
    if (record.ok) row.success += 1
    else row.errors += 1
    if (record.errorTracked) row.errorTracked += 1
    row.inputTokens += record.inputTokens
    row.cacheReadTokens += record.cacheReadTokens
    row.cacheWriteTokens += record.cacheWriteTokens
    row.outputTokens += record.outputTokens
    if (!record.cacheKnown) row.cacheUnknown += 1
    if (record.costUsd !== null) {
      row.costUsd = (row.costUsd ?? 0) + record.costUsd
      row.pricedRequests += 1
    }
    const healthKey = JSON.stringify([record.provider, record.model])
    const entry = health.get(healthKey) ?? { provider: record.provider, model: record.model, points: [] }
    entry.points.push(record)
    health.set(healthKey, entry)
  }
  for (const sample of samples) {
    if (!inWindow(sample.t)) continue
    const key = keyOf(sample.t, sample.provider, sample.model)
    const row = rowOf(key)
    row.speedOutputTokens += sample.outputTokens
    row.speedMs += sample.tpsDurationMs
    rowSpeed.set(key, [...(rowSpeed.get(key) ?? []), sample])
  }
  for (const [key, list] of rowSpeed) {
    const peak = peakOf(list)
    const row = rows.get(key)
    if (row && peak !== null && Number.isFinite(peak)) row.peakTps = Number(peak.toFixed(1))
  }
  for (const row of rows.values()) {
    if (row.costUsd !== null) row.costUsd = Number(row.costUsd.toFixed(6))
    row.speedMs = Math.round(row.speedMs)
  }
  const healthItems: UsageHealthItem[] = [...health.values()].map(({ provider, model, points }) => {
    const recent = points.sort((a, b) => a.t - b.t).slice(-HEALTH_POINTS)
    return { provider, model, recent: recent.map(({ t, ok }) => ({ t, ok })), errorTracked: points.some((point) => point.errorTracked) }
  }).sort((a, b) => (b.recent.at(-1)?.t ?? 0) - (a.recent.at(-1)?.t ?? 0)).slice(0, HEALTH_MODELS)
  return {
    startYmd: localYmd(first), endYmd: localYmd(today), days: USAGE_DAYS,
    rows: [...rows.values()].sort((a, b) => a.ymd.localeCompare(b.ymd) || a.provider.localeCompare(b.provider) || a.model.localeCompare(b.model)),
    health: healthItems
  }
}
