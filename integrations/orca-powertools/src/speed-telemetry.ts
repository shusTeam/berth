import { closeSync, existsSync, fstatSync, openSync, readdirSync, statSync } from 'node:fs'
import path from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import type { ActiveContextSummary, ModelSpeedItem, OrchestratorModelContext, TelemetryRequestPoint, TelemetrySummary, TelemetryTotals } from './protocol.ts'
import { estimateCostUsd } from './model-pricing.ts'
import { pbFields, pbFirstNum, pbMs, pbNested, pbStepIndices, pbStr, pbTimestampMs } from './protobuf-fields.ts'
import { buildUsageDashboard, cleanDisplayModelName, extractSessionUuid, failureRecord, isMagpieNonLlmEntry, mergeCliWithMagpie, pricedUsage, readWindowText, recordMagpieDedupe, scanCodexPrefixContext, scanHeadSessionId, usageRecord, type CliCollectedBatch, type MagpieDedupeMeta, type UsageRecord } from './usage-ledger.ts'

export interface ActiveContextTarget {
  sessionId?: string
  provider?: string
  conversationId?: string
}

export interface SpeedSample {
  model: string
  provider: string
  source?: TelemetryRequestPoint['source']
  outputTokens: number
  ttftMs?: number
  streamingMs?: number
  durationMs?: number
  cacheReadTokens: number
  /** 缓存写入 Token（已计入 newInputTokens），用于费用估算。 */
  cacheWriteTokens: number
  newInputTokens: number
  tps: number
  wholeTps?: number
  tpsMode: 'stream' | 'whole'
  tpsDurationMs: number
  t?: number
}

const readTailText = (filePath: string, maxBytes = 65_536, offset = -1) => readWindowText(filePath, offset, maxBytes)
const HARNESS_TAIL_BYTES = 4_194_304

const DIR_LIST_TTL_MS = 12_000
const dirListCache = new Map<string, { at: number; files: Array<{ path: string; mtimeMs: number; size: number }> }>()

function findRecentFiles(dir: string, ext: string, maxFiles: number, maxDepth = 3): Array<{ path: string; mtimeMs: number; size: number }> {
  if (!existsSync(dir)) return []
  const cacheKey = `${dir}::${ext}::${maxFiles}::${maxDepth}`
  const nowMs = Date.now()
  const cached = dirListCache.get(cacheKey)
  if (maxDepth > 0 && cached && nowMs - cached.at < DIR_LIST_TTL_MS) {
    return cached.files.flatMap((file) => {
      try {
        const { mtimeMs, size } = statSync(file.path)
        return size > 0 ? [{ path: file.path, mtimeMs, size }] : []
      } catch { return [] }
    }).sort((first, second) => second.mtimeMs - first.mtimeMs)
  }

  const out: Array<{ path: string; mtimeMs: number; size: number }> = []
  const walk = (cur: string, depth: number): void => {
    if (depth > maxDepth) return
    let entries
    try { entries = readdirSync(cur, { withFileTypes: true }) } catch { return }
    for (const ent of entries) {
      const full = path.join(cur, ent.name)
      if (ent.isDirectory()) walk(full, depth + 1)
      else if (ent.name.endsWith(ext)) {
        try {
          const st = statSync(full)
          if (st.size > 0) out.push({ path: full, mtimeMs: st.mtimeMs, size: st.size })
        } catch {}
      }
    }
  }
  walk(dir, 0)
  const sorted = out.sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, maxFiles)
  dirListCache.set(cacheKey, { at: nowMs, files: sorted })
  return sorted
}

export function resolveSpeedMetrics(opts: { outputTokens: number; ttftMs?: number; streamingMs?: number; durationMs?: number }): {
  durationMs?: number
  tpsDurationMs?: number
  tps?: number
  wholeTps?: number
  tpsMode?: 'stream' | 'whole'
} {
  const outTok = Number.isFinite(opts.outputTokens) ? opts.outputTokens : 0
  if (outTok <= 0) return {}
  const fullDur =
    opts.durationMs !== undefined && opts.durationMs > 0
      ? opts.durationMs
      : opts.ttftMs !== undefined && opts.streamingMs !== undefined && opts.ttftMs + opts.streamingMs > 0
        ? opts.ttftMs + opts.streamingMs
        : undefined
  const bufferedTail = Boolean(
    fullDur &&
      opts.streamingMs !== undefined &&
      opts.streamingMs < 1500 &&
      opts.streamingMs / fullDur < 0.06 &&
      outTok >= 500
  )
  const isStreamed = Boolean(opts.streamingMs !== undefined && opts.streamingMs >= 500 && outTok >= 20 && !bufferedTail)
  const speedDur = isStreamed ? opts.streamingMs : fullDur
  if (!speedDur || speedDur <= 0) return {}
  const tps = Number(((outTok * 1000) / speedDur).toFixed(1))
  const wholeTps = fullDur && fullDur > 0 ? Number(((outTok * 1000) / fullDur).toFixed(1)) : undefined
  if (!Number.isFinite(tps) || tps <= 0 || tps > 3000) return {}
  return { durationMs: fullDur, tpsDurationMs: speedDur, tps, wholeTps, tpsMode: isStreamed ? 'stream' : 'whole' }
}

export function robustPeakTps(samples: SpeedSample[]): number | null {
  if (samples.length === 0) return null
  const sustained = samples.filter((s) => s.tpsMode === 'stream' && (s.streamingMs ?? 0) >= 2500 && s.outputTokens >= 80)
  const pool = sustained.length > 0 ? sustained : samples
  const sorted = pool.map((s) => s.tps).sort((a, b) => a - b)
  if (sorted.length < 5) return sorted.at(-1) ?? null
  const q = (p: number) => {
    const pos = (sorted.length - 1) * p
    const lo = Math.floor(pos)
    const hi = Math.ceil(pos)
    return lo === hi ? sorted[lo] : sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo)
  }
  const q1 = q(0.25)
  const q3 = q(0.75)
  const fence = Math.max(q3 + 1.5 * (q3 - q1), q3 * 1.25)
  const accepted = pool.filter((s) => s.tps <= fence || (s.wholeTps !== undefined && s.wholeTps >= s.tps * 0.5))
  return (accepted.length ? accepted : pool).reduce((best, item) => Math.max(best, item.tps), 0)
}

const tokens = (value: unknown): number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0
const cacheHit = (input: number, cached: number): number | undefined => input + cached > 0 ? Number((cached * 100 / (input + cached)).toFixed(1)) : undefined

type ContextUsage = Pick<OrchestratorModelContext, 'usedTokens' | 'inputTokens' | 'cacheReadTokens' | 'outputTokens'>

function parseGeneration(data: Uint8Array) {
  const top = pbFields(Buffer.from(data))
  const chat = pbNested(top, 1)
  const usage = pbNested(chat, 4)
  if (!usage.size) return
  const slug = pbStr(chat, 19)
  const model = pbStr(chat, 21) || slug || 'Antigravity'
  const inputTokens = tokens(pbFirstNum(usage, 2))
  const cacheReadTokens = tokens(pbFirstNum(usage, 5))
  const outputTokens = tokens(pbFirstNum(usage, 3)) || tokens(pbFirstNum(usage, 9)) + tokens(pbFirstNum(usage, 10))
  const window = pbNested(pbNested(chat, 9), 10)
  const usedTokens = tokens(pbFirstNum(window, 1, inputTokens + cacheReadTokens + outputTokens))
  const context: ContextUsage = { inputTokens, cacheReadTokens, outputTokens, usedTokens }
  if (!context.usedTokens) return
  return {
    model, slug, context, ttftMs: pbMs(chat, 11), streamingMs: pbMs(chat, 12),
    maxTokens: tokens(pbFirstNum(window, 4)) || undefined,
    modelEnum: pbFirstNum(chat, 3) || undefined,
    executionModelEnum: pbFirstNum(pbNested(pbNested(top, 3), 60), 1) || undefined,
    executionId: pbStr(top, 4) || undefined,
    stepIndices: pbStepIndices(top)
  }
}

type Generation = NonNullable<ReturnType<typeof parseGeneration>>

function contextCapacity(generation: Generation): Pick<ActiveContextSummary, 'maxTokens' | 'usedPercent'> {
  const { maxTokens, context: { usedTokens } } = generation
  return maxTokens && usedTokens <= maxTokens ? { maxTokens, usedPercent: usedTokens * 100 / maxTokens } : {}
}

function buildActiveContextFromDb(rowsNewestFirst: Generation[], sessionId?: string): ActiveContextSummary | undefined {
  const latest = rowsNewestFirst[0]
  if (!latest) return
  const summary: ActiveContextSummary = {
    ...(sessionId ? { sessionId } : {}),
    model: latest.model, ...latest.context, ...contextCapacity(latest),
    cacheHitPercent: cacheHit(latest.context.inputTokens, latest.context.cacheReadTokens)
  }
  const execEnum = latest.executionModelEnum
  if (!execEnum || !latest.modelEnum) return summary
  const rowRole = (row: Generation): 'execution' | 'planner' => row.modelEnum === execEnum ? 'execution' : 'planner'
  const isOrchestratorRow = (row: Generation) =>
    row.executionModelEnum === execEnum || (!row.executionModelEnum && /orchestrator/i.test(`${row.slug} ${row.model}`))
  const latestRole = rowRole(latest)
  const partners: Generation[] = []
  for (const row of rowsNewestFirst.slice(1)) {
    if (!row.executionModelEnum && !isOrchestratorRow(row)) break
    if (latestRole === 'planner' && row.modelEnum && row.modelEnum !== execEnum && row.modelEnum !== latest.modelEnum) break
    if (!row.modelEnum || rowRole(row) === latestRole) continue
    if (latestRole === 'planner') {
      if (row.modelEnum === execEnum && (!row.executionModelEnum || row.executionModelEnum === execEnum)) partners.push(row)
    } else if (isOrchestratorRow(row)) {
      partners.push(row)
    }
  }
  const partner = (latest.executionId && partners.find((row) => row.executionId === latest.executionId)) || partners[0]
  if (partner) summary.models = [latest, partner].map((row) => ({
    key: row.slug || row.model, shortName: row.model.replace(/\s+\(Orchestrator\)$/i, ''), fullName: row.model,
    role: rowRole(row), isCurrent: row === latest, ...row.context, ...contextCapacity(row)
  }))
  return summary
}

function* jsonlRecords(filePath: string, maxBytes = 65_536, offset = -1) {
  for (const line of readTailText(filePath, maxBytes, offset).split(/\r?\n/)) {
    if (!line.trimStart().startsWith('{')) continue
    try { const value = record(JSON.parse(line)); if (value) yield value } catch {}
  }
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

const text = (value: unknown): string => typeof value === 'string' ? value : ''
const millis = (value: unknown): number | undefined => typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined
const timestampMs = (value: unknown): number | undefined => millis(typeof value === 'string' ? Date.parse(value) : value)

type RecordOpts = {
  model: string; provider: string; source?: TelemetryRequestPoint['source']; outputTokens: number; ttftMs?: number; streamingMs?: number
  durationMs?: number; cacheReadTokens?: number; cacheWriteTokens?: number; newInputTokens?: number; t?: number
  errorTracked?: boolean; cacheKnown?: boolean
}
type Collected = { samples: SpeedSample[]; usage: UsageRecord[]; sampleUsageIdx?: number[]; usageSids?: string[] }

/** 同时记账与测速：任何带时间戳且有 Token 的请求都记账，满足测速条件的再进入速度样本；返回是否已入账。 */
function collect(out: Collected, opts: RecordOpts, sid = ''): boolean {
  const pushedSample = pushValid(out.samples, opts)
  const entry = usageRecord({ ...opts, t: millis(opts.t) })
  let uIdx = -1
  if (entry) {
    uIdx = out.usage.length
    out.usage.push(entry)
    out.usageSids?.push(sid)
  }
  if (pushedSample) out.sampleUsageIdx?.push(uIdx)
  return Boolean(entry)
}

function collectFailure(out: Collected, opts: { model: string; provider: string; t?: number }, sid = ''): boolean {
  const entry = failureRecord({ ...opts, t: millis(opts.t) })
  if (entry) {
    out.usage.push(entry)
    out.usageSids?.push(sid)
  }
  return Boolean(entry)
}

function pushValid(list: SpeedSample[], opts: RecordOpts): boolean {
  const sp = resolveSpeedMetrics(opts)
  if (!sp.tps || !sp.tpsDurationMs || !sp.tpsMode) return false
  list.push({
    model: opts.model || '未知模型',
    provider: opts.provider || 'local',
    source: opts.source ?? 'cli',
    outputTokens: opts.outputTokens,
    ttftMs: millis(opts.ttftMs),
    streamingMs: opts.streamingMs,
    durationMs: sp.durationMs,
    cacheReadTokens: tokens(opts.cacheReadTokens),
    cacheWriteTokens: tokens(opts.cacheWriteTokens),
    newInputTokens: tokens(opts.newInputTokens),
    tps: sp.tps,
    wholeTps: sp.wholeTps,
    tpsMode: sp.tpsMode,
    tpsDurationMs: sp.tpsDurationMs,
    ...(opts.t !== undefined ? { t: opts.t } : {})
  })
  return true
}

function sumSamples(samples: SpeedSample[]): TelemetryTotals {
  const totals: TelemetryTotals = { requests: samples.length, totalTokens: 0, inputTokens: 0, cacheReadTokens: 0, outputTokens: 0 }
  let duration = 0, ttftTotal = 0, ttftCount = 0
  for (const sample of samples) {
    totals.outputTokens += sample.outputTokens
    totals.inputTokens += sample.newInputTokens
    totals.cacheReadTokens += sample.cacheReadTokens
    duration += sample.tpsDurationMs
    if (sample.ttftMs !== undefined) { ttftTotal += sample.ttftMs; ttftCount += 1 }
  }
  totals.totalTokens = totals.inputTokens + totals.cacheReadTokens + totals.outputTokens
  const cacheHitPercent = cacheHit(totals.inputTokens, totals.cacheReadTokens)
  if (cacheHitPercent !== undefined) totals.cacheHitPercent = cacheHitPercent
  if (duration > 0) totals.avgTps = Number((totals.outputTokens * 1000 / duration).toFixed(1))
  const peak = robustPeakTps(samples)
  if (peak !== null) totals.peakTps = Number(peak.toFixed(1))
  if (ttftCount) totals.avgTtftMs = Math.round(ttftTotal / ttftCount)
  return totals
}

type TimestampedSample = SpeedSample & { t: number }

function requestPoint(sample: TimestampedSample): TelemetryRequestPoint {
  const cacheHitPercent = cacheHit(sample.newInputTokens, sample.cacheReadTokens)
  const costUsd = estimateCostUsd(sample.model, pricedUsage(sample.newInputTokens, sample.cacheReadTokens, sample.cacheWriteTokens, sample.outputTokens))
  return { t: sample.t, model: sample.model, provider: sample.provider, source: sample.source ?? 'cli', outputTokens: sample.outputTokens,
    inputTokens: sample.newInputTokens, cacheReadTokens: sample.cacheReadTokens, cacheWriteTokens: sample.cacheWriteTokens,
    costUsd: costUsd === null ? null : Number(costUsd.toFixed(6)), tps: sample.tps, tpsMode: sample.tpsMode,
    ...(sample.ttftMs !== undefined ? { ttftMs: sample.ttftMs } : {}), ...(cacheHitPercent !== undefined ? { cacheHitPercent } : {}) }
}

type SampleFile = { path: string; mtimeMs: number; size: number }
type CachedSamples = Collected & {
  mtimeMs: number; size: number; context?: ActiveContextSummary; sessionId?: string; magpieMeta?: MagpieDedupeMeta
}
const FILE_CACHE_LIMIT = 64
const HARNESS_FILES = 24

export function createSpeedSampler() {
  // 按文件缓存解析结果；超过上限按最久未用淘汰，避免长期运行只增不减
  const fileCache = new Map<string, CachedSamples>()
  function cached(key: string, mtimeMs: number, size: number): CachedSamples | undefined {
    const hit = fileCache.get(key)
    if (!hit || hit.mtimeMs !== mtimeMs || hit.size !== size) return undefined
    fileCache.delete(key)
    fileCache.set(key, hit)
    return hit
  }
  function remember(key: string, value: CachedSamples): CachedSamples {
    fileCache.delete(key)
    fileCache.set(key, value)
    while (fileCache.size > FILE_CACHE_LIMIT) {
      const oldest = fileCache.keys().next().value
      if (oldest === undefined) break
      fileCache.delete(oldest)
    }
    return value
  }

  function readAntigravityDb(file: SampleFile, Sqlite: typeof DatabaseSync): CachedSamples {
    const { mtimeMs, size } = file
    const prev = cached(file.path, mtimeMs, size)
    if (prev) return prev
    const out: Collected = { samples: [], usage: [] }
    const generations: Generation[] = []
    const db = new Sqlite(file.path, { readOnly: true })
    try {
      const rows = db.prepare('SELECT data FROM gen_metadata ORDER BY idx DESC LIMIT 48').all()
      const hasSteps = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='steps'").get()
      const readStep = hasSteps ? db.prepare('SELECT metadata FROM steps WHERE idx = ?') : undefined
      const timestamps = new Map<number, number | undefined>()
      function stepTimestamp(index: number): number | undefined {
        if (timestamps.has(index)) return timestamps.get(index)
        const metadata = readStep?.get(index)?.metadata
        let t: number | undefined
        if (metadata instanceof Uint8Array) {
          try {
            const fields = pbFields(Buffer.from(metadata))
            t = pbTimestampMs(fields, 1) ?? pbTimestampMs(fields, 6) ?? pbTimestampMs(fields, 7)
          } catch {}
        }
        timestamps.set(index, t)
        return t
      }
      for (const row of rows) {
        if (!(row.data instanceof Uint8Array)) continue
        try {
          const generation = parseGeneration(row.data)
          if (!generation) continue
          const { model, context, ttftMs, streamingMs, stepIndices } = generation
          generations.push(generation)
          let t: number | undefined
          for (const index of stepIndices) {
            const stamp = stepTimestamp(index)
            if (stamp !== undefined && (t === undefined || stamp < t)) t = stamp
          }
          collect(out, { model, provider: 'antigravity', outputTokens: context.outputTokens, ttftMs, streamingMs,
            cacheReadTokens: context.cacheReadTokens, newInputTokens: context.inputTokens, t })
        } catch {}
      }
    } finally {
      db.close()
    }
    return remember(file.path, { mtimeMs, size, ...out, context: buildActiveContextFromDb(generations) })
  }

  function readAntigravitySamples(homeDir: string, activeTarget?: ActiveContextTarget): Collected & { activeContext?: ActiveContextSummary } {
    const out: Collected = { samples: [], usage: [] }
    let activeContext: ActiveContextSummary | undefined
    const sqliteMod = process.getBuiltinModule?.('node:sqlite')
    const convDir = path.join(homeDir, '.gemini', 'antigravity-cli', 'conversations')
    if (sqliteMod?.DatabaseSync && existsSync(convDir)) {
      const files = findRecentFiles(convDir, '.db', 8, 0)
      for (const file of files) {
        try {
          const result = readAntigravityDb(file, sqliteMod.DatabaseSync)
          out.samples.push(...result.samples)
          out.usage.push(...result.usage)
          if (activeTarget === undefined && file === files[0]) activeContext = result.context
        } catch {}
      }
      const { conversationId: id, provider } = activeTarget ?? {}
      if (id && /^[0-9a-z_-]{6,}$/i.test(id) && (!provider || /antigravity|agy/i.test(provider))) {
        const dbPath = path.join(convDir, `${id}.db`)
        try {
          const { mtimeMs, size } = statSync(dbPath)
          activeContext = readAntigravityDb({ path: dbPath, mtimeMs, size }, sqliteMod.DatabaseSync).context
        } catch {}
      }
    }
    if (out.samples.length === 0 && out.usage.length === 0) {
      for (const f of findRecentFiles(path.join(homeDir, '.gemini', 'antigravity-cli', 'brain'), 'transcript.jsonl', 3, 3)) {
        try {
          let prevTime = 0
          for (const obj of jsonlRecords(f.path)) {
            const ts = timestampMs(obj.created_at)
            if (obj.type === 'PLANNER_RESPONSE' && ts !== undefined) {
              collect(out, { model: text(obj.model) || 'Antigravity', provider: 'antigravity', outputTokens: tokens(obj.output_tokens),
                durationMs: prevTime && ts > prevTime ? ts - prevTime : undefined, cacheReadTokens: tokens(obj.cache_read_tokens),
                newInputTokens: tokens(obj.input_tokens), t: ts })
            }
            if (ts !== undefined) prevTime = ts
          }
        } catch {}
      }
    }
    if (activeContext && activeTarget?.sessionId) activeContext = { ...activeContext, sessionId: activeTarget.sessionId }
    return { ...out, ...(activeContext ? { activeContext } : {}) }
  }

  function parseJsonl(file: SampleFile, parse: (out: CachedSamples) => void): CachedSamples {
    const prev = cached(file.path, file.mtimeMs, file.size)
    if (prev) return prev
    const out: CachedSamples = { samples: [], usage: [], sampleUsageIdx: [], usageSids: [], mtimeMs: file.mtimeMs, size: file.size }
    try { parse(out) } catch {}
    return remember(file.path, out)
  }

  function readClaude(file: SampleFile): CachedSamples {
    return parseJsonl(file, (out) => {
      let lastReqTs = 0
      let lastModel = ''
      let sid = extractSessionUuid(file.path) || scanHeadSessionId(file.path)
      const seen = new Set<string>()
      for (const o of jsonlRecords(file.path, HARNESS_TAIL_BYTES)) {
        const lineSid = extractSessionUuid(text(o.sessionId))
        sid ||= lineSid
        const recSid = lineSid || sid
        const ts = timestampMs(o.timestamp)
        const message = record(o.message)
        const model = cleanDisplayModelName(text(message?.model))
        if (model && model !== '<synthetic>') lastModel = model
        if (o.type === 'assistant' && o.isApiErrorMessage === true) {
          collectFailure(out, { model: lastModel || 'Claude Code', provider: 'claude-code', t: ts }, recSid)
          continue
        }
        const u = record(message?.usage)
        const id = text(message?.id)
        // Claude Code 会把同一条回复按内容块拆成多行，它们共享同一个 message.id 与 usage
        if (o.type === 'assistant' && u && ts !== undefined && !(id && seen.has(id))) {
          if (id) seen.add(id)
          const cacheWriteTokens = tokens(u.cache_creation_input_tokens)
          collect(out, { model: (model !== '<synthetic>' && model) || lastModel || 'Claude Code', provider: 'claude-code', outputTokens: tokens(u.output_tokens),
            durationMs: lastReqTs && ts > lastReqTs ? Math.min(600_000, ts - lastReqTs) : undefined, cacheReadTokens: tokens(u.cache_read_input_tokens),
            cacheWriteTokens, newInputTokens: tokens(u.input_tokens) + cacheWriteTokens, t: ts, errorTracked: true }, recSid)
        }
        if (ts !== undefined && (o.type === 'user' || o.type === 'api-request' || o.type === 'tools-used')) lastReqTs = ts
      }
      if (sid) out.sessionId = sid
    })
  }

  function readCodex(file: SampleFile): CachedSamples {
    return parseJsonl(file, (out) => {
      let lastTs = 0
      let turnModel = ''
      let sid = extractSessionUuid(file.path)
      let readOffset = 0
      if (file.size > HARNESS_TAIL_BYTES) {
        const prefix = scanCodexPrefixContext(file.path, file.size - HARNESS_TAIL_BYTES, !sid)
        sid ||= prefix.sessionId
        turnModel ||= prefix.model
        readOffset = prefix.nextOffset
      }
      let lastTotal: number | undefined
      for (const o of jsonlRecords(file.path, HARNESS_TAIL_BYTES, readOffset)) {
        const ts = timestampMs(o.timestamp)
        const payload = record(o.payload)
        if (!sid && o?.type === 'session_meta') sid ||= extractSessionUuid(text(payload?.id))
        if (o.type === 'turn_context') { const m = cleanDisplayModelName(text(payload?.model)); if (m) turnModel = m }
        const info = payload?.type === 'token_count' ? record(payload.info) : undefined
        const u = record(info?.last_token_usage)
        // 同一轮可能重复上报 token_count（累计值不变），只记一次
        const total = record(info?.total_token_usage)?.total_tokens
        const repeated = typeof total === 'number' && total === lastTotal
        if (typeof total === 'number') lastTotal = total
        if (u && ts !== undefined && !repeated) {
          const cacheReadTokens = tokens(u.cached_input_tokens)
          collect(out, { model: cleanDisplayModelName(text(payload?.model)) || turnModel || 'Codex', provider: 'codex', outputTokens: tokens(u.output_tokens),
            durationMs: lastTs && ts > lastTs ? Math.min(600_000, ts - lastTs) : undefined, cacheReadTokens,
            newInputTokens: Math.max(0, tokens(u.input_tokens) - cacheReadTokens), t: ts }, sid)
        }
        if (ts !== undefined) lastTs = ts
      }
      if (sid) out.sessionId = sid
    })
  }

  function readMagpie(file: SampleFile): CachedSamples {
    return parseJsonl(file, (out) => {
      const meta: MagpieDedupeMeta = { events: [] }
      for (const o of jsonlRecords(file.path, HARNESS_TAIL_BYTES)) {
        if (isMagpieNonLlmEntry(o)) continue
        const rawProvider = text(o.provider).trim()
        const provider = rawProvider || 'magpie'
        const status = typeof o.status === 'number' && Number.isFinite(o.status) ? o.status : undefined
        const isFailure = status !== undefined && (status < 200 || status >= 300)
        const model = cleanDisplayModelName(text(o.served), rawProvider)
          || cleanDisplayModelName(text(o.model), rawProvider)
          || cleanDisplayModelName(text(o.req), rawProvider)
        const ts = timestampMs(o.t)
        if (isFailure) {
          const recorded = collectFailure(out, { model: model || '未知模型', provider, t: ts })
          if (recorded && model) recordMagpieDedupe(meta, o, rawProvider, model, ts, false, 0)
          continue
        }
        if (!model) continue
        const outTokens = tokens(o.out)
        const cacheWriteTokens = tokens(o.cache_write)
        const recorded = collect(out, { model, provider, source: 'app', outputTokens: outTokens, ttftMs: millis(o.ttft_ms), streamingMs: millis(o.flow_ms),
          durationMs: millis(o.ms), cacheReadTokens: tokens(o.cache_read), cacheWriteTokens, newInputTokens: tokens(o.in) + cacheWriteTokens,
          t: ts, errorTracked: status !== undefined, cacheKnown: 'cache_read' in o || 'cache_write' in o })
        if (recorded) recordMagpieDedupe(meta, o, rawProvider, model, ts, true, outTokens)
      }
      out.magpieMeta = meta
    })
  }

  function readHarnessJsonl(homeDir: string): Collected {
    const out: Collected = { samples: [], usage: [] }
    let magpieMeta: MagpieDedupeMeta | undefined
    const magpieUsage = path.join(homeDir, '.config', 'magpie', 'usage.jsonl')
    if (existsSync(magpieUsage)) {
      try {
        const { mtimeMs, size } = statSync(magpieUsage)
        const res = readMagpie({ path: magpieUsage, mtimeMs, size })
        out.samples.push(...res.samples); out.usage.push(...res.usage)
        magpieMeta = res.magpieMeta
      } catch {}
    }
    const cliResults: CliCollectedBatch<SpeedSample>[] = []
    for (const f of findRecentFiles(path.join(homeDir, '.claude', 'projects'), '.jsonl', HARNESS_FILES, 3)) {
      cliResults.push({ agent: 'claude', ...readClaude(f) })
    }
    for (const f of findRecentFiles(path.join(homeDir, '.codex', 'sessions'), '.jsonl', HARNESS_FILES, 4)) {
      cliResults.push({ agent: 'codex', ...readCodex(f) })
    }
    mergeCliWithMagpie(out, cliResults, magpieMeta)
    return out
  }

  function summarizeSpeed(homeDir: string, nowMs = Date.now(), activeTarget?: ActiveContextTarget): Omit<TelemetrySummary, 'discoveredModels' | 'quotas' | 'updatedAt'> {
    const agy = readAntigravitySamples(homeDir, activeTarget)
    const harness = readHarnessJsonl(homeDir)
    const samples = [...agy.samples, ...harness.samples]
    const timestamped = samples.filter((sample): sample is TimestampedSample => millis(sample.t) !== undefined).sort((a, b) => a.t - b.t)
    const latest = timestamped.findLast((s) => s.tpsMode === 'stream' && s.outputTokens >= 40) ?? timestamped.at(-1)
    const byModelMap = new Map<string, SpeedSample[]>()
    for (const s of samples) {
      const k = `${s.provider}::${s.model}`
      const arr = byModelMap.get(k) ?? []
      arr.push(s)
      byModelMap.set(k, arr)
    }
    const byModel: ModelSpeedItem[] = []
    for (const arr of byModelMap.values()) {
      const totals = sumSamples(arr)
      byModel.push({
        ...totals,
        model: arr[0].model,
        provider: arr[0].provider,
        avgTps: totals.avgTps ?? 0,
        peakTps: totals.peakTps ?? 0
      })
    }
    byModel.sort((a, b) => b.outputTokens - a.outputTokens)
    const latestCacheHitPercent = latest ? cacheHit(latest.newInputTokens, latest.cacheReadTokens) : undefined
    const recent = timestamped.slice(-14)
    return {
      ...(latest ? { latestTps: latest.tps, latestModel: latest.model } : {}),
      ...(latest?.ttftMs ? { latestTtftMs: Math.round(latest.ttftMs) } : {}),
      ...(latestCacheHitPercent !== undefined ? { latestCacheHitPercent } : {}),
      recentTpsSeries: recent.map((s) => s.tps),
      recentRequests: recent.map(requestPoint),
      usage: buildUsageDashboard([...agy.usage, ...harness.usage], timestamped, nowMs, robustPeakTps),
      totals: sumSamples(samples),
      byModel: byModel.slice(0, 12),
      ...(agy.activeContext ? { activeContext: agy.activeContext } : {})
    }
  }

  return { summarizeSpeed, cachedFileCount: () => fileCache.size }
}
