// 自定义供应商的网络层：地址规范化、模型列表请求、错误翻译与账单余额探测。
// 供应商存储与写入顺序在 ai-providers.ts，这里只放无状态（或只带内存缓存）的请求逻辑。
import { createHash } from 'node:crypto'
import type { AiProtocol, QuotaAccountCard } from './protocol.ts'

const BILLING_TTL_MS = 90_000

export interface HttpResponseLike {
  status: number
  bodyText: string
  redirectedUrl?: string
}

export type HttpFetcher = (
  url: string,
  init: { method?: string; headers?: Record<string, string>; timeoutMs?: number }
) => Promise<HttpResponseLike>

export type BillingResult = Pick<QuotaAccountCard, 'kind' | 'balanceText' | 'usageSummaryText' | 'windows' | 'error'>

export function hasControlChars(s: string): boolean {
  for (let i = 0; i < s.length; i += 1) {
    const code = s.charCodeAt(i)
    if (code < 0x20 || code === 0x7f) return true
  }
  return false
}

export function normalizeBaseUrl(rawUrl: string): { ok: true; baseUrl: string; origin: string } | { ok: false; error: string } {
  const trimmed = String(rawUrl || '').trim().replace(/\/+$/, '')
  if (!trimmed || hasControlChars(trimmed)) return { ok: false, error: '供应商地址不能为空或包含控制字符' }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return { ok: false, error: '供应商地址格式无效，须为 http:// 或 https://' }
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, error: '仅支持 http:// 或 https:// 协议' }
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: '供应商地址不可内嵌用户名或密码，请填写独立的 API Key' }
  }
  const cleanPath = parsed.pathname.replace(/\/+$/, '')
  return { ok: true, baseUrl: `${parsed.origin}${cleanPath}`, origin: parsed.origin }
}

/** 去重键用的地址：小写并去掉尾部版本段（/v1、/v1beta），同一服务的不同写法视为同一个。 */
export function dedupeUrlKey(baseUrl: string): string {
  return baseUrl.toLowerCase().replace(/\/v\d+(?:beta)?$/i, '')
}

/** 按地址猜协议：与页面表单的自动推断一致。 */
export function inferProtocol(baseUrl: string): AiProtocol {
  const lower = baseUrl.toLowerCase()
  if (lower.includes('anthropic')) return 'anthropic'
  if (lower.includes('generativelanguage')) return 'gemini'
  return 'openai'
}

/** 按协议选择鉴权头：模型列表与账单探测共用。 */
export function authHeaders(protocol: AiProtocol, key: string): Record<string, string> {
  if (protocol === 'gemini') return key ? { 'x-goog-api-key': key } : {}
  if (protocol === 'anthropic') return key ? { 'x-api-key': key, 'anthropic-version': '2023-06-01' } : { 'anthropic-version': '2023-06-01' }
  return key ? { Authorization: `Bearer ${key}` } : {}
}

/** 实际请求的模型列表地址；页面上的地址预览按同一规则计算。 */
export function joinModelsPath(protocol: AiProtocol, baseUrl: string): string {
  const hasVer = /\/v\d+(?:beta)?$/i.test(baseUrl)
  if (hasVer) return `${baseUrl}/models`
  return protocol === 'gemini' ? `${baseUrl}/v1beta/models` : `${baseUrl}/v1/models`
}

export function parseModelIds(bodyText: string): string[] {
  const json = JSON.parse(bodyText) as { data?: Array<{ id?: string }>; models?: Array<{ name?: string; id?: string }> }
  const rawIds: string[] = []
  if (Array.isArray(json?.data)) {
    for (const item of json.data) if (typeof item?.id === 'string') rawIds.push(item.id)
  }
  if (Array.isArray(json?.models)) {
    for (const item of json.models) {
      const val = typeof item?.name === 'string' ? item.name.replace(/^models\//, '') : item?.id
      if (typeof val === 'string') rawIds.push(val)
    }
  }
  return rawIds
}

/** HTTP 状态码翻成用户能看懂的原因。 */
export function describeHttpStatus(status: number): string {
  if (status === 401 || status === 403) return '密钥无效或无权限'
  if (status === 404) return '接口地址不对，未找到模型列表'
  return `HTTP ${status}`
}

/** 网络异常翻成用户能看懂的原因；重定向拦截保留原中文说明。 */
export function describeNetworkError(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err)
  if (/已拦截/.test(message)) return message
  const name = err instanceof Error ? err.name : ''
  const cause = err instanceof Error ? (err as Error & { cause?: { code?: unknown } }).cause : undefined
  const code = typeof cause?.code === 'string' ? cause.code : typeof (err as { code?: unknown })?.code === 'string' ? String((err as { code: string }).code) : ''
  if (name === 'TimeoutError' || name === 'AbortError' || code === 'ETIMEDOUT' || code === 'UND_ERR_CONNECT_TIMEOUT' || /timed? ?out|超时/i.test(message)) return '连接超时'
  if (['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ECONNRESET', 'EHOSTUNREACH', 'ENETUNREACH'].includes(code) || /fetch failed|ENOTFOUND|ECONNREFUSED/i.test(message)) {
    return '无法连接到该地址'
  }
  return message ? `连接失败：${message}` : '无法连接到该地址'
}

export async function defaultHttpFetch(
  url: string,
  init: { method?: string; headers?: Record<string, string>; timeoutMs?: number }
): Promise<HttpResponseLike> {
  let current = new URL(url)
  const timeoutMs = init.timeoutMs ?? 5000
  for (let hop = 0; hop < 4; hop += 1) {
    const res = await fetch(current.toString(), {
      method: init.method ?? 'GET',
      headers: init.headers,
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs)
    })
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location')
      if (!loc) break
      const next = new URL(loc, current)
      if (current.protocol === 'https:' && next.protocol === 'http:') {
        throw new Error('已拦截从 HTTPS 向 HTTP 的不安全重定向')
      }
      if (next.origin !== current.origin) {
        throw new Error('已拦截跨站重定向以保护 API 凭据')
      }
      current = next
      continue
    }
    const bodyText = await res.text()
    return { status: res.status, bodyText, redirectedUrl: current.toString() }
  }
  return { status: 310, bodyText: '' }
}

function formatMoneyUsd(n: number): string {
  return Number.isFinite(n) ? `$${n.toFixed(2)}` : ''
}

function parseNumericField(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v)) return v
  if (typeof v === 'string') {
    const cleaned = v.replace(/[$,\s]/g, '')
    if (!cleaned) return null
    const num = Number(cleaned)
    return Number.isFinite(num) ? num : null
  }
  return null
}

function extractUsageBalance(data: Record<string, unknown>): string | null {
  const root = (data.data && typeof data.data === 'object' && !Array.isArray(data.data) ? data.data : data) as Record<string, unknown>
  const bal = parseNumericField(root.remaining_balance) ?? parseNumericField(root.balance) ??
    parseNumericField(root.remaining) ?? parseNumericField(root.available_balance)
  if (bal !== null) return formatMoneyUsd(bal)
  const totalQuota = parseNumericField(root.total_available) ?? parseNumericField(root.hard_limit_usd) ?? parseNumericField(root.quota)
  const used = parseNumericField(root.total_used) ?? parseNumericField(root.used_quota) ?? 0
  if (totalQuota === null) return null
  const rem = totalQuota > 1000 && root.quota !== undefined ? (totalQuota - used) / 500000 : Math.max(0, totalQuota - used)
  return formatMoneyUsd(rem)
}

function keyFingerprint(apiKey: string): string {
  return apiKey ? createHash('sha256').update(apiKey).digest('hex').slice(0, 16) : 'nokey'
}

/** 账单余额探测：按协议选鉴权头，结果按（来源、账单地址、协议、密钥指纹）短期缓存。 */
export function createBillingProbe(deps: { fetcher: HttpFetcher; now: () => number; log?: (msg: string) => void }) {
  const cache = new Map<string, { at: number; result: BillingResult }>()
  const remembered = new Map<string, string>()

  async function queryUrlJson(url: string, protocol: AiProtocol, apiKey: string): Promise<Record<string, unknown> | null> {
    try {
      const res = await deps.fetcher(url, { method: 'GET', headers: authHeaders(protocol, apiKey), timeoutMs: 4500 })
      if (res.status < 200 || res.status >= 300) return null
      const parsed = JSON.parse(res.bodyText) as unknown
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null
    } catch (err) {
      deps.log?.(`[providers] 账单探测失败 ${new URL(url).origin}: ${describeNetworkError(err)}`)
      return null
    }
  }

  async function probe(opts: {
    /** 供应商身份（自定义供应商 id，或直连 harness 的标识）：记住的账单地址只归属于它自己。 */
    ownerId: string
    baseUrl: string
    apiKey: string
    protocol: AiProtocol
    billingEndpoint?: string
    forceRefresh?: boolean
  }): Promise<BillingResult> {
    const ep = normalizeBaseUrl(opts.baseUrl)
    if (!ep.ok) return { kind: 'metered', windows: [], error: ep.error }
    const owner = `${opts.ownerId}@${ep.origin}`
    const cacheKey = `${owner}::${opts.billingEndpoint || ''}::${opts.protocol}::${keyFingerprint(opts.apiKey)}`
    const cached = cache.get(cacheKey)
    if (!opts.forceRefresh && cached && deps.now() - cached.at < BILLING_TTL_MS) return cached.result
    if (!opts.apiKey) return { kind: 'metered', windows: [], usageSummaryText: '未配置密钥，仅统计本地用量' }

    const done = (endpointUsed: string | undefined, result: BillingResult) => {
      if (endpointUsed && !opts.billingEndpoint) remembered.set(owner, endpointUsed)
      cache.set(cacheKey, { at: deps.now(), result })
      return result
    }
    const host = new URL(ep.origin).hostname.toLowerCase()
    const candidateUrls = new Set<string>()
    const preferred = opts.billingEndpoint || remembered.get(owner)
    if (preferred) candidateUrls.add(preferred)
    if (host.includes('openrouter.ai')) candidateUrls.add('https://openrouter.ai/api/v1/credits')
    if (host.includes('deepseek.com')) candidateUrls.add('https://api.deepseek.com/user/balance')
    candidateUrls.add(`${ep.origin}/v1/usage`)

    for (const url of candidateUrls) {
      const data = await queryUrlJson(url, opts.protocol, opts.apiKey)
      if (!data) continue
      if (url.includes('openrouter.ai') && data.data && typeof data.data === 'object') {
        const d = data.data as Record<string, unknown>
        const tot = parseNumericField(d.total_credits)
        const used = parseNumericField(d.total_usage) ?? 0
        if (tot !== null) return done(url, { kind: 'balance', balanceText: formatMoneyUsd(Math.max(0, tot - used)), windows: [] })
      }
      if (url.includes('deepseek.com') && Array.isArray(data.balance_infos)) {
        const info = data.balance_infos[0] as Record<string, unknown> | undefined
        const total = parseNumericField(info?.total_balance)
        const sym = info?.currency === 'CNY' ? '¥' : '$'
        if (total !== null) return done(url, { kind: 'balance', balanceText: `${sym}${total.toFixed(2)}`, windows: [] })
      }
      const balanceText = extractUsageBalance(data)
      if (balanceText) return done(url, { kind: 'balance', balanceText, windows: [] })
    }

    // 兜底：OpenAI / OneAPI 的订阅额度 + 当月用量端点
    const subUrl = `${ep.origin}/v1/dashboard/billing/subscription`
    const sub = await queryUrlJson(subUrl, opts.protocol, opts.apiKey)
    const hardLimit = sub ? parseNumericField(sub.hard_limit_usd) ?? parseNumericField(sub.system_hard_limit_usd) : null
    if (hardLimit !== null) {
      const dNow = new Date(deps.now())
      const startDate = `${dNow.getUTCFullYear()}-${String(dNow.getUTCMonth() + 1).padStart(2, '0')}-01`
      const dNext = new Date(deps.now() + 86_400_000)
      const endDate = `${dNext.getUTCFullYear()}-${String(dNext.getUTCMonth() + 1).padStart(2, '0')}-${String(dNext.getUTCDate()).padStart(2, '0')}`
      const usage = await queryUrlJson(`${ep.origin}/v1/dashboard/billing/usage?start_date=${startDate}&end_date=${endDate}`, opts.protocol, opts.apiKey)
      const totalUsageUsd = usage ? (parseNumericField(usage.total_usage) ?? 0) / 100 : 0
      return done(subUrl, { kind: 'balance', balanceText: formatMoneyUsd(Math.max(0, hardLimit - totalUsageUsd)), windows: [] })
    }
    return done(undefined, { kind: 'metered', windows: [], usageSummaryText: '接口无余额端点，按本地用量计量' })
  }

  return { probe, clear: () => cache.clear() }
}
