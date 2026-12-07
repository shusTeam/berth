import type { ReviewFinding, ReviewScopeCoverage, ReviewSeverity, ReviewVerdict } from './protocol.ts'

export function sanitizeUiCopy(raw: string): string {
  return String(raw || '').replace(/\u00b7/g, ' - ').trim()
}

export function normalizeReviewSeverity(val: unknown): ReviewSeverity | null {
  const s = String(val || '').toUpperCase().trim()
  if (s === 'P0' || s.includes('阻断') || s.includes('CRITICAL') || s.includes('BLOCKER')) return 'P0'
  if (s === 'P1' || s.includes('高风险') || s.includes('高') || s.includes('HIGH') || s.includes('MAJOR')) return 'P1'
  if (s === 'P2' || s.includes('建议') || s.includes('低') || s.includes('LOW') || s.includes('MINOR')) return 'P2'
  return null
}

function stripMarkdownCodeFences(raw: string): string {
  const lines = String(raw || '').split(/\r?\n/)
  const out: string[] = []
  let fenceChar: '' | '`' | '~' = ''
  let fenceLen = 0
  for (const line of lines) {
    if (!fenceChar) {
      const openCand = line.replace(/^(?:[ \t]*>[ \t]?)*(?:[ \t]*(?:[-*+\u2022]|\d+[.)、])[ \t]+)?[ \t]*/, '')
      const m = /^(`{3,}|~{3,})(.*)$/.exec(openCand)
      if (m && !(m[1][0] === '`' && m[2].includes('`'))) {
        fenceChar = m[1][0] as '`' | '~'
        fenceLen = m[1].length
        out.push('')
        continue
      }
      out.push(line)
      continue
    }
    const closeCand = line.replace(/^(?:[ \t]*>[ \t]?)*[ \t]*/, '')
    const cm = fenceChar === '`' ? /^(`{3,})[ \t]*$/.exec(closeCand) : /^(~{3,})[ \t]*$/.exec(closeCand)
    if (cm && cm[1].length >= fenceLen) {
      fenceChar = ''
      fenceLen = 0
    }
    out.push('')
  }
  return out.join('\n')
}

const INLINE_CODE_SPAN_RE = /(?<!`)(`+)(?!`)[^\r\n]*?\1(?!`)/g

function extractStructuredAndProse(withoutFences: string): {
  closedBlocks: Array<{ full: string; rawJson: string }>
  proseClean: string
  proseForFindings: string
} {
  const inlineRanges: Array<[number, number]> = []
  for (const m of withoutFences.matchAll(INLINE_CODE_SPAN_RE)) {
    if (m.index !== undefined) inlineRanges.push([m.index, m.index + m[0].length])
  }
  const isInsideInlineSpan = (start: number, end: number): boolean =>
    inlineRanges.some(([s, e]) => s < start && end <= e)

  const closedBlocks: Array<{ full: string; rawJson: string; start: number; end: number }> = []
  for (const m of withoutFences.matchAll(STRUCTURED_JSON_COMMENT_RE)) {
    if (m.index === undefined) continue
    const start = m.index
    const end = start + m[0].length
    if (!isInsideInlineSpan(start, end)) {
      closedBlocks.push({ full: m[0], rawJson: m[1], start, end })
    }
  }

  let withoutJsonBlocks = ''
  let cursor = 0
  for (const blk of closedBlocks) {
    withoutJsonBlocks += withoutFences.slice(cursor, blk.start)
    cursor = blk.end
  }
  withoutJsonBlocks += withoutFences.slice(cursor)

  const proseClean = withoutJsonBlocks
    .replace(INLINE_CODE_SPAN_RE, (m) => {
      const inner = m.replace(/^`+|`+$/g, '').trim()
      return /^(?:PASS|NEEDS_CHANGES|CHANGES_REQUESTED|NEEDS_WORK|FAIL|FAILED|REJECT|REJECTED|BLOCKED|ERROR)$/i.test(inner) ? ` ${inner} ` : ' '
    })
    .trim()
  const proseForFindings = withoutJsonBlocks
    .replace(INLINE_CODE_SPAN_RE, (m) => (/ORCA_REVIEW_JSON|VERDICT\s*:/i.test(m) ? ' ' : m))
    .trim()
  return {
    closedBlocks: closedBlocks.map(({ full, rawJson }) => ({ full, rawJson })),
    proseClean,
    proseForFindings
  }
}

const VERDICT_VALUES = String.raw`(PASS|NEEDS_CHANGES|CHANGES_REQUESTED|NEEDS_WORK|FAIL|FAILED|REJECT|REJECTED|BLOCKED|ERROR)`
const VERDICT_LINE_BODY = String.raw`(?:^|\r?\n)[ \t]*(?:\[ORCA_PT_R\d+_[A-Z0-9]+\][ \t]+)?(?:(?:[-*+>\u2022]|#{1,6}|\(?[0-9]+[.)、])[ \t]*)*[*_~]*VERDICT[*_~]*[ \t]*[:：][*_~\x60 \t]*` + VERDICT_VALUES + String.raw`[*_~\x60 \t.。!！]*(?=$|\r?\n|[，,;；。])`
const ZH_VERDICT_LINE_BODY = String.raw`(?:^|\r?\n)[ \t]*(?:\[ORCA_PT_R\d+_[A-Z0-9]+\][ \t]+)?(?:[*_~]*(?:[^\x00-\x7f\r\n]{0,18}[ \t]*)?[*_~]*(?:最终)?(?:结论|裁决|verdict)[*_~]*[ \t]*(?:[:：]|是|为)[*_~\x60 \t]*)` + VERDICT_VALUES + String.raw`[*_~\x60 \t.。!！]*(?=$|\r?\n|[，,;；。])`

const STANDALONE_VERDICT_LINE_RE = new RegExp(`(?:${VERDICT_LINE_BODY}|${ZH_VERDICT_LINE_BODY})`, 'im')

const STANDALONE_VERDICT_GLOBAL_RE = new RegExp(`(?:${VERDICT_LINE_BODY}|${ZH_VERDICT_LINE_BODY})`, 'gim')

const INLINE_NEGATIVE_VERDICT_RE =
  /(?:^|[\s*>#\-+_])[*_~]*(?:VERDICT|结论|裁决)[*_~]*\s*(?:[:：]|是|为)[*_~`\s]*(NEEDS_CHANGES|CHANGES_REQUESTED|NEEDS_WORK|FAIL|FAILED|REJECT|REJECTED|BLOCKED|ERROR)[*_~`]*(?=$|[^A-Z0-9_])/gim

const ROUND_LEAD_VERDICT_TEST_RE =
  /(?:^|\r?\n)[ \t]*\[ORCA_PT_R\d+_[A-Z0-9]+\][ \t]*[*_~` ]*(PASS|NEEDS_CHANGES|CHANGES_REQUESTED|NEEDS_WORK|FAIL|FAILED|REJECT|REJECTED|BLOCKED|ERROR)\b/im
const ROUND_LEAD_VERDICT_GLOBAL_RE = new RegExp(ROUND_LEAD_VERDICT_TEST_RE.source, 'gim')

const ZH_COND_NEG = String.raw`(?:如果|若非|若|假如|假设|只要|只有|唯有|除非|必须|等到|直到|一旦|是否|能否|希望|预期|待|当|倘若)`
const ZH_NATURAL_VERDICT_RE = new RegExp(
  String.raw`(?:^|\r?\n)[ \t>*-]*[*_~]*(?!` + ZH_COND_NEG + String.raw`)(?:(?:第[ \t]*\d+[ \t]*轮[ \t]*)?(?:(?!` + ZH_COND_NEG + String.raw`)[A-Za-z0-9+\-\s\u4e00-\u9fff]){0,18}(?:审查|复审)(?:结论|结果)?)[*_~]*[ \t]*(?:[:：]|是|为)?[*_~ \t]*(未通过|不通过|暂不签收|已通过|(?<!未|不|没|无|非)通过)(?![，, \t]*(?:才能|才可|方可|再|就|后才|之后才))[*_~.。!！]*(?=$|\r?\n|[，,;；。]|\s)`,
  'm'
)
const ZH_NATURAL_VERDICT_GLOBAL_RE = new RegExp(ZH_NATURAL_VERDICT_RE.source, 'gm')

const STRUCTURED_JSON_COMMENT_RE = /<!--\s*ORCA_REVIEW_JSON\s*([\s\S]*?)-->/gi

const VALID_ALPHA_NUM_RE = /[A-Za-z0-9\u4e00-\u9fff]/

const EXT_RE = String.raw`(?:ts|tsx|js|jsx|mjs|mts|cjs|go|py|rs|java|kt|sql|vue|svelte|json|yaml|yml|toml|conf|ini|sh|ps1|css|scss|html|md)`
const MD_LINK_LOC_RE = new RegExp('\\[[^\\]]+\\]\\((?:file:\\/\\/\\/)?([^):#\\s]+?\\.' + EXT_RE + '|[A-Za-z]:[\\\\/][^):#\\s]+)(?:[:#]L?(\\d+)(?:-\\d+)?)?\\)', 'i')
const BACKTICK_LOC_RE = new RegExp('\\x60((?:[A-Za-z]:\\\\[^\\x60:\\r\\n]+|[^\\x60:\\r\\n]+?\\.' + EXT_RE + '))(?::(\\d+)\\x60|\\x60:(\\d+))', 'i')
const PLAIN_LOC_RE = new RegExp(String.raw`([A-Za-z]:\\[^:\s)` + "'" + String.raw`"]+|[\w./-]+\.` + EXT_RE + String.raw`):(\d+)`, 'i')

function extractProseLocation(text: string): { file: string; line: number } | null {
  const md = MD_LINK_LOC_RE.exec(text)
  if (md) return { file: md[1].replace(/\\/g, '/').trim(), line: md[2] ? Number(md[2]) : 1 }
  const bm = BACKTICK_LOC_RE.exec(text)
  if (bm) return { file: bm[1].trim(), line: Number(bm[2] || bm[3]) }
  const pm = PLAIN_LOC_RE.exec(text)
  return pm ? { file: pm[1], line: Number(pm[2]) } : null
}

function stableFindingHash(file: string | undefined, title: string): string {
  const seed = `${String(file || '').replace(/\\/g, '/').toLowerCase()}::${title.toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff]/g, '').slice(0, 48)}`
  let h = 2166136261
  for (let i = 0; i < seed.length; i += 1) {
    h ^= seed.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return (h >>> 0).toString(16).padStart(8, '0')
}

function assignStableFindingIds(list: ReviewFinding[]): ReviewFinding[] {
  const seen = new Map<string, number>()
  return list.map((item) => {
    const rawId = typeof item.id === 'string' ? item.id.trim() : ''
    const hasExplicitId = Boolean(rawId) && !/^f-\d+$/.test(rawId) && /^[A-Za-z0-9_-]{2,24}$/.test(rawId)
    const base = hasExplicitId ? rawId : `r-${item.severity.toLowerCase()}-${stableFindingHash(item.file, item.title)}`
    const count = (seen.get(base) ?? 0) + 1
    seen.set(base, count)
    return { ...item, id: count === 1 ? base : `${base}-${count}` }
  })
}

const UNRESOLVED_HINT_RE =
  /(?:未修复|未解决|部分修复|仅修复|尚未|仍|还会|依然|未能|未闭环|未通过|待修复|待解决|(?:但|不过|然而|却).+|unresolved|partially|not\s+fixed|\bstill\b|\bbut\b)/i
const RESOLVED_STATUS_TAG_RE =
  /^(?:[*_~\s]*\[x\]|\((?:已修复|已解决|resolved|fixed)\))|(?:[:：\-—（(\[]\s*)(?:已修复|已解决|已闭环|已订正|已对齐|已补齐|修复完成|核验通过|复核通过|resolved|fixed)(?:并(?:补齐|补充|通过|完成)[^，,；;。!\r\n]*)?[)）\]。.\s]*$/i
const RESOLVED_HEADING_RE = /^#{1,4}\s+.*(?:已修复|已解决|已闭环|resolved|fixed)/i
const ABSENCE_BULLET_RE =
  /^(?:(?:未发现|未见|没有|并无|已无|无任何|不存在|暂无|无(?:新增|遗留|未解决|阻塞|阻断|高风险)?)(?:[^\r\n]{0,18}?(?:问题|项|缺陷|发现|阻断|高风险|建议|P[012]))?|无|none|n\/a|nil|0\s*项)[。.\s!！]*$/i

function isProseItemResolved(text: string): boolean {
  const s = text.trim()
  if (!s || UNRESOLVED_HINT_RE.test(s)) return false
  return RESOLVED_STATUS_TAG_RE.test(s)
}

function parseProseFindings(proseWithoutJson: string): ReviewFinding[] {
  const findings: ReviewFinding[] = []
  const lines = proseWithoutJson.split(/\r?\n/)
  const headingSevRe = /^#{1,4}\s+(?:\d+[.)]\s*)?.*?(?:\b(P[012])\b|(阻断)|(高风险)|(建议))/i
  const listBulletRe = /^\s*(?:>\s*)*(?:[-*+]\s+|\u2022\s*|\(?\d+[.)、]\s*)(.+)$/
  const sevLeadRe =
    /^(?:[*_`~]+\s*)?(?:\[\s*(P[012])\s*\]|\(\s*(P[012])\s*\)|(P[012])(?:\s*[:：\-—]+|[*_`~]+|(?=\s+\S)))\s*(.*)$/i

  let activeHeadingSeverity: ReviewSeverity | null = null
  let activeHeadingResolved = false
  let tableHeaderSeverity: ReviewSeverity | null = null

  const appendFinding = (sev: ReviewSeverity, rawText: string, cleanBody: string): void => {
    const body = sanitizeUiCopy(cleanBody)
    const loc = extractProseLocation(sanitizeUiCopy(rawText))
    const boldTitle = /\*\*([^*]+)\*\*/.exec(rawText)?.[1]
    const resolved = isProseItemResolved(rawText) || (activeHeadingResolved && !UNRESOLVED_HINT_RE.test(rawText))
    findings.push({
      id: `f-${findings.length + 1}`,
      severity: sev,
      title: sanitizeUiCopy((boldTitle || body).replace(/\*\*/g, '')).slice(0, 120),
      impact: body.replace(/\*\*/g, ''),
      evidence: loc ? `${loc.file}:${loc.line}` : '',
      suggestion: '请按该条定位核查实现与边界条件',
      resolved,
      ...(loc ? { file: loc.file, line: loc.line } : {})
    })
  }

  const pushLeadMatch = (rawItem: string, lead: RegExpExecArray): void => {
    const sev = normalizeReviewSeverity(lead[1] || lead[2] || lead[3]) ?? 'P2'
    const cleanRest = String(lead[4] || '').replace(/^[*_~:\-—\s]+|[*_~:\-—\s]+$/g, '').trim()
    if (!cleanRest || !VALID_ALPHA_NUM_RE.test(cleanRest)) return
    appendFinding(sev, rawItem, cleanRest)
  }

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
    const line = lines[lineIdx]
    const trimmed = line.trim()
    if (!trimmed) continue
    if (/^#{1,4}\s+/.test(trimmed)) {
      const hm = headingSevRe.exec(trimmed)
      activeHeadingSeverity = hm
        ? hm[1]
          ? (hm[1].toUpperCase() as ReviewSeverity)
          : hm[2]
            ? 'P0'
            : hm[3]
              ? 'P1'
              : 'P2'
        : null
      activeHeadingResolved = RESOLVED_HEADING_RE.test(trimmed) && !UNRESOLVED_HINT_RE.test(trimmed)
      continue
    }

    const listMatch = listBulletRe.exec(line)
    if (listMatch) {
      const rawItem = listMatch[1]
      const lead = sevLeadRe.exec(rawItem)
      if (lead) {
        pushLeadMatch(rawItem, lead)
        continue
      }
      if (activeHeadingSeverity) {
        const cleanPlain = rawItem.replace(/[*_`~]/g, '').trim()
        const stripped = rawItem.replace(/\[\s*P[012]\s*\]|\(\s*P[012]\s*\)/gi, '').replace(/[*_`~:\-—\s]/g, '')
        if (!VALID_ALPHA_NUM_RE.test(stripped) || ABSENCE_BULLET_RE.test(cleanPlain)) continue
        appendFinding(activeHeadingSeverity, rawItem, rawItem)
      }
      continue
    }

    const standalone = sevLeadRe.exec(trimmed)
    if (standalone) { pushLeadMatch(trimmed, standalone); continue }

    if (trimmed.startsWith('|') && trimmed.endsWith('|')) {
      if (/^\|(?:\s*:?-{2,}:?\s*\|)+$/.test(trimmed)) continue
      const cells = trimmed.slice(1, -1).split('|').map((c) => c.trim()).filter(Boolean)
      const nextTrimmed = (lines[lineIdx + 1] ?? '').trim()
      const nextIsSep = /^\|(?:\s*:?-{2,}:?\s*\|)+$/.test(nextTrimmed)
      const isPureSevCell = (c: string) => /^[*_`~\[\(\s]*(P[012])[*_`~\]\)\s]*$/i.test(c)
      const isKnownHdrCell = (c: string) =>
        /^(?:级别|等级|严重度|严重级别|严重|分类|编号|ID|位置|文件|行号|问题|说明|标题|内容|建议|P[012]\s*(?:阻断|需修改|建议|问题|项|清单))$/i.test(
          c.replace(/[*_`~\s]+/g, '')
        )
      if (cells.length >= 2 && !extractProseLocation(trimmed) && !isPureSevCell(cells[0]) && (nextIsSep || isKnownHdrCell(cells[0]))) {
        const hdrSev = /\b(P[012])\b/i.exec(trimmed)?.[1]?.toUpperCase() as ReviewSeverity | undefined
        tableHeaderSeverity = hdrSev ?? null
        continue
      }
      const pureCellSev = cells.map((c) => /^[*_`~\[\(\s]*(P[012])[*_`~\]\)\s]*$/i.exec(c)?.[1]).find(Boolean)
      const cSev = (pureCellSev || /\b(P[012])\b/i.exec(cells[0])?.[1] || /\b(P[012])\b/i.exec(cells[1] ?? '')?.[1])?.toUpperCase() as ReviewSeverity | undefined
      if (cells.length >= 2 && (activeHeadingSeverity || tableHeaderSeverity || Boolean(cSev))) {
        const sev = cSev || activeHeadingSeverity || tableHeaderSeverity || 'P2'
        const body = isPureSevCell(cells[0]) ? cells.slice(1).join(' | ') : `${cells[0]}: ${cells.slice(1).join(' | ')}`
        appendFinding(sev, trimmed, body)
      }
      continue
    }
    tableHeaderSeverity = null
  }
  return assignStableFindingIds(findings)
}

const SEV_RANK: Record<ReviewSeverity, number> = { P0: 0, P1: 1, P2: 2 }

function findingMergeKey(f: ReviewFinding): string {
  if (f.file) return `${f.file.replace(/\\/g, '/').toLowerCase()}:${f.line ?? 0}`
  return f.title
    .toLowerCase()
    .replace(/^p[012]\s*/i, '')
    .replace(/[^a-z0-9\u4e00-\u9fff]/g, '')
    .slice(0, 32)
}

function mergeDistinctFindings(base: ReviewFinding[], incoming: ReviewFinding[]): ReviewFinding[] {
  const merged = base.map((f) => ({ ...f }))
  const idxByKey = new Map<string, number>()
  merged.forEach((f, idx) => idxByKey.set(findingMergeKey(f), idx))
  for (const pf of incoming) {
    const key = findingMergeKey(pf)
    const hitIdx = idxByKey.get(key)
    if (hitIdx !== undefined) {
      const existing = merged[hitIdx]
      if (SEV_RANK[pf.severity] < SEV_RANK[existing.severity]) existing.severity = pf.severity
      if (pf.resolved === false || existing.resolved !== true) existing.resolved = false
    } else {
      idxByKey.set(key, merged.length)
      merged.push({ ...pf })
    }
  }
  return assignStableFindingIds(merged)
}

interface StructuredBlockCheck {
  valid: boolean
  verdict?: ReviewVerdict
  summary?: string
  findings: ReviewFinding[]
  reviewScope?: ReviewScopeCoverage
  countBlocking?: boolean
}

function parseScopeList(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const items = raw
    .filter((v): v is string => typeof v === 'string')
    .map((v) => sanitizeUiCopy(v))
    .filter(Boolean)
    .slice(0, 20)
  return items.length > 0 ? items : undefined
}

function parseReviewScopeObject(raw: unknown): ReviewScopeCoverage | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const obj = raw as Record<string, unknown>
  const startFiles = parseScopeList(obj.startFiles)
  const callers = parseScopeList(obj.callers)
  const consumers = parseScopeList(obj.consumers)
  const siblings = parseScopeList(obj.siblings)
  if (!startFiles && !callers && !consumers && !siblings) return undefined
  return {
    ...(startFiles ? { startFiles } : {}),
    ...(callers ? { callers } : {}),
    ...(consumers ? { consumers } : {}),
    ...(siblings ? { siblings } : {})
  }
}

function isNonNegInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0
}

function validateStructuredJsonBlock(rawJson: string): StructuredBlockCheck {
  try {
    const parsed = JSON.parse(rawJson) as Record<string, unknown> | null
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { valid: false, findings: [] }
    if (typeof parsed.verdict !== 'string') return { valid: false, findings: [] }
    const verdictRaw = parsed.verdict.toUpperCase().trim()
    if (
      verdictRaw !== 'PASS' &&
      verdictRaw !== 'NEEDS_CHANGES' &&
      verdictRaw !== 'CHANGES_REQUESTED' &&
      verdictRaw !== 'FAIL' &&
      verdictRaw !== 'FAILED' &&
      verdictRaw !== 'ERROR'
    ) {
      return { valid: false, findings: [] }
    }
    if (parsed.summary !== undefined && typeof parsed.summary !== 'string') return { valid: false, findings: [] }

    const reviewScope = parseReviewScopeObject(parsed.scope)
    const verdict: ReviewVerdict = verdictRaw === 'PASS' ? 'PASS' : verdictRaw === 'ERROR' ? 'ERROR' : 'NEEDS_CHANGES'
    if (parsed.findings === undefined && isNonNegInt(parsed.p0) && isNonNegInt(parsed.p1) && isNonNegInt(parsed.p2)) {
      if (parsed.round !== undefined && (!isNonNegInt(parsed.round) || parsed.round < 1)) return { valid: false, findings: [] }
      if (parsed.blocking !== undefined && typeof parsed.blocking !== 'boolean') return { valid: false, findings: [] }
      const hasBlockingCounts = parsed.p0 > 0 || parsed.p1 > 0
      if (verdict === 'PASS' && (hasBlockingCounts || parsed.blocking === true)) return { valid: false, findings: [] }
      if (verdict === 'NEEDS_CHANGES' && !hasBlockingCounts && parsed.blocking !== true) return { valid: false, findings: [] }
      if (parsed.blocking === false && hasBlockingCounts) return { valid: false, findings: [] }
      return {
        valid: true,
        verdict,
        summary: typeof parsed.summary === 'string' ? parsed.summary : undefined,
        findings: [],
        ...(reviewScope ? { reviewScope } : {}),
        countBlocking: hasBlockingCounts || parsed.blocking === true
      }
    }

    if (!Array.isArray(parsed.findings)) return { valid: false, findings: [] }

    const findings: ReviewFinding[] = []
    for (const item of parsed.findings) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return { valid: false, findings: [] }
      const rec = item as Record<string, unknown>
      if (rec.id !== undefined && typeof rec.id !== 'string') return { valid: false, findings: [] }
      if (typeof rec.severity !== 'string') return { valid: false, findings: [] }
      const sev = normalizeReviewSeverity(rec.severity)
      if (!sev) return { valid: false, findings: [] }
      for (const k of ['title', 'impact', 'evidence', 'suggestion', 'file'] as const) {
        if (rec[k] !== undefined && typeof rec[k] !== 'string') return { valid: false, findings: [] }
      }
      if (rec.resolved !== undefined && typeof rec.resolved !== 'boolean') return { valid: false, findings: [] }
      const rawTitle = typeof rec.title === 'string' ? rec.title.trim() : ''
      const rawImpact = typeof rec.impact === 'string' ? rec.impact.trim() : ''
      if (!VALID_ALPHA_NUM_RE.test(rawTitle) && !VALID_ALPHA_NUM_RE.test(rawImpact)) {
        return { valid: false, findings: [] }
      }
      const explicitId = typeof rec.id === 'string' && /^[A-Za-z0-9_-]{2,24}$/.test(rec.id.trim()) ? rec.id.trim() : ''
      const cleaned: ReviewFinding = {
        id: explicitId || `f-${findings.length + 1}`,
        severity: sev,
        title: sanitizeUiCopy(rawTitle) || `发现问题 ${findings.length + 1}`,
        impact: sanitizeUiCopy(rawImpact) || '需结合上下文评估影响范围',
        evidence: sanitizeUiCopy(typeof rec.evidence === 'string' ? rec.evidence : ''),
        suggestion: sanitizeUiCopy(typeof rec.suggestion === 'string' && rec.suggestion ? rec.suggestion : '建议补齐校验并复核'),
        ...(typeof rec.resolved === 'boolean' ? { resolved: rec.resolved } : {})
      }
      if (typeof rec.file === 'string' && rec.file.trim()) cleaned.file = rec.file.trim()
      if (rec.line !== undefined && rec.line !== null) {
        if (typeof rec.line !== 'number' || !Number.isFinite(rec.line) || !Number.isInteger(rec.line) || rec.line < 1) {
          return { valid: false, findings: [] }
        }
        cleaned.line = rec.line
      }
      findings.push(cleaned)
    }

    return {
      valid: true,
      verdict,
      summary: typeof parsed.summary === 'string' ? parsed.summary : undefined,
      findings,
      ...(reviewScope ? { reviewScope } : {})
    }
  } catch {
    return { valid: false, findings: [] }
  }
}

export function hasAuthoritativeReviewVerdict(rawText: string): boolean {
  const text = String(rawText || '').trim()
  if (!text) return false

  const withoutFences = stripMarkdownCodeFences(text)
  const { closedBlocks, proseClean, proseForFindings } = extractStructuredAndProse(withoutFences)
  if (/<!--\s*ORCA_REVIEW_JSON\b/i.test(proseClean)) return false
  if (closedBlocks.length > 0) {
    return closedBlocks.length === 1 && validateStructuredJsonBlock(closedBlocks[0].rawJson).valid
  }
  if (STANDALONE_VERDICT_LINE_RE.test(proseClean) || ROUND_LEAD_VERDICT_TEST_RE.test(proseClean) || ZH_NATURAL_VERDICT_RE.test(proseClean)) return true
  return /(?:^|\r?\n)[ \t]*#{1,4}[ \t]+P[012]\b/i.test(proseClean) && parseProseFindings(proseForFindings).length > 0
}

function scanProseVerdicts(proseWithoutJson: string): {
  explicitVerdict?: 'PASS' | 'NEEDS_CHANGES' | 'ERROR'
  hasVerdictConflict: boolean
} {
  const found = new Set<'PASS' | 'NEEDS_CHANGES' | 'ERROR'>()
  let last: 'PASS' | 'NEEDS_CHANGES' | 'ERROR' | undefined
  const record = (rawToken: string): void => {
    const raw = rawToken.toUpperCase()
    const mapped: 'PASS' | 'NEEDS_CHANGES' | 'ERROR' = raw === 'PASS' ? 'PASS' : raw === 'ERROR' ? 'ERROR' : 'NEEDS_CHANGES'
    found.add(mapped)
    last = mapped
  }
  for (const m of proseWithoutJson.matchAll(STANDALONE_VERDICT_GLOBAL_RE)) record(m[1] || m[2])
  for (const m of proseWithoutJson.matchAll(ROUND_LEAD_VERDICT_GLOBAL_RE)) record(m[1])
  for (const m of proseWithoutJson.matchAll(ZH_NATURAL_VERDICT_GLOBAL_RE)) {
    const zh = m[1] || ''
    record(zh === '通过' || zh === '已通过' ? 'PASS' : 'NEEDS_CHANGES')
  }
  for (const m of proseWithoutJson.matchAll(INLINE_NEGATIVE_VERDICT_RE)) record(m[1])
  if (found.size > 1) return { explicitVerdict: found.has('ERROR') ? 'ERROR' : 'NEEDS_CHANGES', hasVerdictConflict: true }
  return { explicitVerdict: last, hasVerdictConflict: false }
}

function hasExplicitChineseRejection(proseClean: string): boolean {
  const clauses = proseClean.split(/[。！？!?\r\n；;，,]+/)
  const absencePrefixRe = /(?:未发现|未见|没有|并无|已无|无任何|不存在|无需|不需|不需要|零)/
  const rejectPhraseRe =
    /(?:未通过|不通过|暂不签收|仍需修改|尚需修改|需要修改|(?<!无|不|没|未)需修改|存在[^\r\n，,。；;]{0,8}(?:阻断|阻塞)|阻塞问题|仍有\s*\d+\s*(?:项|处|个)\s*(?:P0|P1|阻断|高风险|未解决|待修))/i
  return clauses.some((raw) => {
    const c = raw.trim()
    if (!c || !rejectPhraseRe.test(c)) return false
    if (absencePrefixRe.test(c) && !/(?:未通过|不通过|暂不签收|仍需修改|尚需修改)/.test(c)) return false
    return true
  })
}

export function parseReviewOutput(
  rawText: string
): { verdict: ReviewVerdict; summary: string; findings: ReviewFinding[]; reviewScope?: ReviewScopeCoverage } {
  const text = String(rawText || '').trim()
  if (!text) return { verdict: 'NEEDS_CHANGES', summary: '审查返回为空', findings: [] }

  const withoutFences = stripMarkdownCodeFences(text)
  const { closedBlocks, proseClean, proseForFindings } = extractStructuredAndProse(withoutFences)
  const { explicitVerdict, hasVerdictConflict } = scanProseVerdicts(proseClean)
  const negativeZh = hasExplicitChineseRejection(proseClean)
  const proseFindings = parseProseFindings(proseForFindings)

  let structuredCorrupted = /<!--\s*ORCA_REVIEW_JSON\b/i.test(proseClean)
  const candidates = closedBlocks.map((b) => b.rawJson)

  if (candidates.length > 0) {
    const checked = candidates.map((raw) => validateStructuredJsonBlock(raw))
    const validBlocks = checked.filter((c) => c.valid)
    if (checked.some((c) => !c.valid)) structuredCorrupted = true

    if (validBlocks.length > 0) {
      let jsonFindings: ReviewFinding[] = []
      for (const blk of validBlocks) jsonFindings = mergeDistinctFindings(jsonFindings, blk.findings)
      const findings = mergeDistinctFindings(jsonFindings, proseFindings)
      const hasBlockingUnresolvedFinding =
        validBlocks.some((b) => b.countBlocking === true) ||
        findings.some((f) => f.resolved !== true && (f.severity === 'P0' || f.severity === 'P1'))
      const hasMultipleBlocks = candidates.length > 1
      const hasErrorBlock = validBlocks.some((b) => b.verdict === 'ERROR')
      const hasChangesBlock = validBlocks.some((b) => b.verdict === 'NEEDS_CHANGES')

      let verdict: ReviewVerdict = 'NEEDS_CHANGES'
      if (explicitVerdict === 'ERROR' || hasErrorBlock) {
        verdict = 'ERROR'
      } else if (
        !hasMultipleBlocks &&
        !structuredCorrupted &&
        !hasVerdictConflict &&
        explicitVerdict !== 'NEEDS_CHANGES' &&
        !negativeZh &&
        !hasChangesBlock &&
        !hasBlockingUnresolvedFinding &&
        validBlocks[0].verdict === 'PASS'
      ) {
        verdict = 'PASS'
      }

      const rawSummary = [...validBlocks].reverse().find((b) => b.summary)?.summary
      const reviewScope = [...validBlocks].reverse().find((b) => b.reviewScope)?.reviewScope
      const baseSummary = sanitizeUiCopy(rawSummary || (verdict === 'PASS' ? '本次审查未发现未解决问题' : '发现待处理问题'))
      const downgradedFromPass = validBlocks.some((b) => b.verdict === 'PASS') && verdict !== 'PASS'
      const conflictNote =
        verdict === 'ERROR' && validBlocks.some((b) => b.verdict === 'PASS')
          ? '（正文或结构化裁决含异常标记，已按异常裁决处理）'
          : downgradedFromPass
            ? '（存在未解决 P0/P1 发现、多块或前后裁决冲突或结构化标记损坏，已降级为需修改）'
            : ''
      return {
        verdict,
        summary: `${baseSummary}${conflictNote}`,
        findings,
        ...(reviewScope ? { reviewScope } : {})
      }
    }
  }

  let verdict: ReviewVerdict = 'NEEDS_CHANGES'
  const hasBlockingProseFinding = proseFindings.some(
    (f) => f.resolved !== true && (f.severity === 'P0' || f.severity === 'P1')
  )
  const hasAuthoritativeProseSection = /(?:^|\r?\n)[ \t]*#{1,4}[ \t]+P[012]\b/i.test(proseClean) && proseFindings.length > 0
  if (explicitVerdict === 'ERROR') verdict = 'ERROR'
  else if (
    !structuredCorrupted &&
    !hasVerdictConflict &&
    !negativeZh &&
    !hasBlockingProseFinding &&
    (explicitVerdict === 'PASS' || (!explicitVerdict && hasAuthoritativeProseSection))
  ) {
    verdict = 'PASS'
  }

  const lines = proseClean.split(/\r?\n/)
  const firstMeaningful =
    lines.find((l) => l.trim().length > 6 && !/^VERDICT\s*:/i.test(l.trim()))?.trim() ||
    (verdict === 'PASS' ? '审查通过' : '已完成审查')
  const suffix = structuredCorrupted ? '（结构化审查 JSON 损坏，已按需修改处理）' : ''
  return { verdict, summary: `${sanitizeUiCopy(firstMeaningful.slice(0, 140))}${suffix}`, findings: proseFindings }
}
