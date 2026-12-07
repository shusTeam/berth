import { toStrictJson } from './json-safe.ts'
import type { AgentLiveRow, ReviewRunRecord, ReviewScope } from './protocol.ts'
import { REVIEW_SCOPE_LABELS } from './review-agents.ts'
import { matchesWorkspaceFilter } from './review-cli.ts'
import { asObjectList, hasAuthoritativeReviewVerdict, parseReviewOutput, readSafeTempReport, sanitizeUiCopy } from './review-parser.ts'

export interface ExternalDiscoverDeps {
  workspaceId?: string
  workspaceKind?: 'worktree' | 'folder'
  workspacePath?: string
  branch?: string
  agents: AgentLiveRow[]
  existingRuns: ReviewRunRecord[]
  runOrcaCliJson: (args: string[]) => Promise<Record<string, unknown>>
  maxCandidates?: number
  budgetMs?: number
}

interface InboxReportEntry {
  text: string
  seq: number
}

interface InboxCacheState {
  at: number
  watermark: string
  byDispatch: Map<string, InboxReportEntry>
}

interface DiscoverCacheEntry {
  updatedAt: number
  cachedAt: number
  inboxWatermark: string
  run: ReviewRunRecord | null
}

const NEGATIVE_CACHE_TTL_MS = 15_000
const INBOX_CACHE_TTL_MS = 1_500
const DEFAULT_DISCOVER_BUDGET_MS = 12_000

function inferScope(title: string): ReviewScope {
  if (/性能|perf/i.test(title)) return 'audit-perf'
  if (/安全|security/i.test(title)) return 'audit-security'
  if (/架构|arch/i.test(title)) return 'audit-arch'
  if (/方案|plan/i.test(title)) return 'plan'
  return 'diff'
}

function readMessageSeq(m: Record<string, unknown>): number {
  if (typeof m.sequence === 'number' && Number.isFinite(m.sequence)) return m.sequence
  if (typeof m.timestamp === 'number' && Number.isFinite(m.timestamp)) return m.timestamp
  if (typeof m.createdAt === 'number' && Number.isFinite(m.createdAt)) return m.createdAt
  return -1
}

function withBudget<T>(promise: Promise<T>, remainingMs: number): Promise<T | null> {
  if (remainingMs <= 50) return Promise.resolve(null)
  return new Promise((resolve) => {
    let settled = false
    const tid = setTimeout(() => {
      if (!settled) { settled = true; resolve(null) }
    }, remainingMs)
    promise.then((val) => {
      if (!settled) { settled = true; clearTimeout(tid); resolve(val) }
    }).catch(() => {
      if (!settled) { settled = true; clearTimeout(tid); resolve(null) }
    })
  })
}

export function createExternalReviewDiscoverer() {
  const cache = new Map<string, DiscoverCacheEntry>()
  let inboxCache: InboxCacheState = { at: 0, watermark: '', byDispatch: new Map() }

  async function loadInboxReports(
    runOrcaCliJson: ExternalDiscoverDeps['runOrcaCliJson'],
    remainingMs: number,
    forceFresh = false
  ): Promise<InboxCacheState> {
    if (!forceFresh && Date.now() - inboxCache.at < INBOX_CACHE_TTL_MS && inboxCache.at > 0) return inboxCache
    const byDispatch = new Map<string, InboxReportEntry>()
    const res = await withBudget(
      runOrcaCliJson(['orchestration', 'inbox', '--environment', 'local', '--full', '--json']),
      Math.min(remainingMs, 6_000)
    )
    const msgs = asObjectList((res as { result?: { messages?: unknown } } | null)?.result?.messages)
    let maxSeq = -1
    for (const m of msgs) {
      if (m.type !== 'worker_done') continue
      const seq = readMessageSeq(m)
      if (seq > maxSeq) maxSeq = seq
      let p: Record<string, unknown> = {}
      if (typeof m.payload === 'string') {
        try {
          const parsed = JSON.parse(m.payload)
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) p = parsed as Record<string, unknown>
        } catch {}
      } else if (m.payload && typeof m.payload === 'object' && !Array.isArray(m.payload)) {
        p = m.payload as Record<string, unknown>
      }
      const disp = typeof p.dispatchId === 'string' ? p.dispatchId.trim() : ''
      const rp = typeof p.reportPath === 'string' ? p.reportPath.trim() : ''
      const body = typeof m.body === 'string' ? m.body.trim() : ''
      const text = (rp ? readSafeTempReport(rp) : '') || body
      if (!disp || !text || !hasAuthoritativeReviewVerdict(text)) continue
      const existing = byDispatch.get(disp)
      if (!existing || (seq > existing.seq && existing.seq >= 0)) {
        byDispatch.set(disp, { text, seq })
      }
    }
    const keysSig = Array.from(byDispatch.entries()).map(([k, v]) => `${k}:${v.seq}:${v.text.length}`).sort().join('|')
    inboxCache = { at: Date.now(), watermark: `${maxSeq}#${keysSig}`, byDispatch }
    return inboxCache
  }

  async function discover(deps: ExternalDiscoverDeps): Promise<ReviewRunRecord[]> {
    const deadline = Date.now() + Math.max(500, deps.budgetMs ?? DEFAULT_DISCOVER_BUDGET_MS)
    const ownedSids = new Set(deps.existingRuns.map((r) => r.reviewSessionId).filter((s): s is string => Boolean(s)))
    const limit = Math.max(1, Math.min(8, deps.maxCandidates ?? 4))
    const candidates = deps.agents
      .filter((a) => {
        if (!a.sessionId || ownedSids.has(a.sessionId)) return false
        if ((deps.workspaceId || deps.workspacePath) && a.workspaceId && !matchesWorkspaceFilter(a.workspaceId, deps.workspaceId, deps.workspacePath)) {
          return false
        }
        return a.roleMode === 'plan-review' || a.roleMode === 'diff-review' || (!a.roleMode && !a.dispatchId)
      })
      .sort((a, b) => Number(Boolean(b.roleMode)) - Number(Boolean(a.roleMode)) || b.updatedAt - a.updatedAt)
      .slice(0, limit)

    const hasNegativeEntry = Array.from(cache.values()).some(entry => entry.run === null)
    const emptyInbox = { at: Date.now(), watermark: '', byDispatch: new Map<string, InboxReportEntry>() }
    const inboxState = candidates.some(candidate => candidate.dispatchId) ? await loadInboxReports(deps.runOrcaCliJson, deadline - Date.now(), hasNegativeEntry).catch(() => emptyInbox) : emptyInbox
    const results = await Promise.all(candidates.map(async (cand): Promise<ReviewRunRecord | null> => {
      const sid = cand.sessionId!
      const now = Date.now()
      const hit = cache.get(sid)
      if (hit && hit.updatedAt === cand.updatedAt && cand.state === 'done' && hit.inboxWatermark === inboxState.watermark) {
        if (hit.run) return hit.run
        if (now - hit.cachedAt < NEGATIVE_CACHE_TTL_MS) return null
      }

      const remaining = deadline - Date.now()
      const readRes = remaining > 80
        ? await withBudget(deps.runOrcaCliJson(['agent', 'read', sid, '--environment', 'local', '--limit', '40', '--json']), remaining)
        : null
      const resultObj = (readRes && readRes.ok === true && readRes.result && typeof readRes.result === 'object' ? readRes.result : readRes) as Record<string, unknown> | null
      const entries = resultObj ? asObjectList(resultObj.entries) : []
      const assistantTexts = entries
        .filter((e) => e.role === 'assistant' || e.kind === 'assistant')
        .map((e) => {
          if (typeof e.text === 'string' && e.text.trim()) return e.text.trim()
          return asObjectList(e.blocks).map((b) => (typeof b.text === 'string' ? b.text.trim() : '')).filter(Boolean).join('\n')
        })
        .filter(Boolean)
      const verdictMsgs = assistantTexts.filter((t) => hasAuthoritativeReviewVerdict(t))
      const reportFromInbox = cand.dispatchId ? inboxState.byDispatch.get(cand.dispatchId)?.text : undefined
      const typed = cand.roleMode === 'diff-review' || cand.roleMode === 'plan-review'
      const assistantLast = assistantTexts.at(-1)
      const latestVerdictText = typed ? reportFromInbox || verdictMsgs.at(-1) : assistantLast && /<!--\s*ORCA_REVIEW_JSON\b/.test(assistantLast) && hasAuthoritativeReviewVerdict(assistantLast) ? assistantLast : undefined
      const isActive = cand.state === 'working' || cand.state === 'waiting' || cand.state === 'blocked'
      if (!latestVerdictText && !isActive) {
        if (cand.state === 'done' && readRes !== null) {
          cache.set(sid, { updatedAt: cand.updatedAt, cachedAt: Date.now(), inboxWatermark: inboxState.watermark, run: null })
        }
        return null
      }
      if (!latestVerdictText && !typed) {
        return null
      }

      const parsed = latestVerdictText ? parseReviewOutput(latestVerdictText) : null
      const scope = cand.roleMode === 'plan-review' ? 'plan' : inferScope(cand.title)
      const originMatch = cand.parentSessionId
        ? deps.agents.find((a) => a.sessionId === cand.parentSessionId && a.canSendMain)
        : undefined
      const record: ReviewRunRecord = toStrictJson({
        id: `ext-${sid}`,
        createdAt: cand.startedAt || cand.updatedAt || Date.now(),
        updatedAt: cand.updatedAt || Date.now(),
        ...(cand.workspaceId || deps.workspaceId ? { workspaceId: cand.workspaceId || deps.workspaceId } : {}),
        ...(deps.workspaceKind ? { workspaceKind: deps.workspaceKind } : {}),
        workspacePath: deps.workspacePath || '',
        branch: deps.branch || '当前分支',
        scope,
        scopeLabel: `${REVIEW_SCOPE_LABELS[scope]} (外部会话)`,
        focusNote: sanitizeUiCopy(cand.title).slice(0, 120),
        round: Math.max(1, Math.min(2, verdictMsgs.length || 1)),
        maxRounds: 2,
        status: isActive ? 'running' : 'completed',
        verdict: parsed ? parsed.verdict : 'PENDING',
        summary: parsed ? parsed.summary : sanitizeUiCopy(cand.latestStepText || '外部会话进行中'),
        agent: cand.agent || '未知',
        model: cand.model || '未知',
        effort: '',
        externalDiscovered: true,
        reviewSessionId: sid,
        ...(cand.dispatchId ? { dispatchId: cand.dispatchId } : {}),
        ...(originMatch?.sessionId ? { originSessionId: originMatch.sessionId, originSessionKind: originMatch.kind === 'terminal' ? 'terminal' : 'chat' } : {}),
        findings: parsed ? parsed.findings : [],
        source: 'auto'
      })
      cache.set(sid, { updatedAt: cand.updatedAt, cachedAt: Date.now(), inboxWatermark: inboxState.watermark, run: record })
      return record
    }))

    return results.filter((r): r is ReviewRunRecord => Boolean(r))
  }

  return { discover }
}
