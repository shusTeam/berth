import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  authHeaders, createBillingProbe, dedupeUrlKey, defaultHttpFetch, describeHttpStatus, describeNetworkError,
  hasControlChars, inferProtocol, joinModelsPath, normalizeBaseUrl, parseModelIds,
  type BillingResult, type HttpFetcher
} from './ai-provider-http.ts'
import { toStrictJson } from './json-safe.ts'
import type {
  AiProtocol, AiProviderEndpointInput, AiProviderImportResult, AiProviderTestResult, CustomAiProvider, UpsertAiProviderInput
} from './protocol.ts'

const STORAGE_KEY = 'aiProviders.v1'
const SECRET_PREFIX = 'aiProvider.key.'
const MAX_PROVIDERS = 50
const MAX_MODELS = 500
const MAX_REMEMBERED_REQUESTS = 50
const VALID_PROTOCOLS: ReadonlySet<AiProtocol> = new Set(['openai', 'openai-responses', 'anthropic', 'gemini'])

export interface ProviderStorageLike {
  get(key: string): Promise<unknown>
  set(key: string, value: unknown): Promise<void>
}

/** Orca 的 secrets.get 在键不存在时返回 null。 */
export interface ProviderSecretsLike {
  get(key: string): Promise<string | null | undefined>
  set(key: string, value: string): Promise<void>
  delete(key: string): Promise<void>
}

export interface AiProvidersServiceDeps {
  storage: ProviderStorageLike
  secrets: ProviderSecretsLike
  requestJson?: HttpFetcher
  homeDir?: string
  log?: (msg: string) => void
  mockMode?: boolean
  now?: () => number
}

interface StoredProviderMeta {
  id: string
  name: string
  protocol: AiProtocol
  baseUrl: string
  models: string[]
  discoveredModels?: string[]
  billingEndpoint?: string
  hasApiKey: boolean
  enabled: boolean
  updatedAt: number
}

type UpsertResult = { ok: boolean; provider?: CustomAiProvider; providers?: CustomAiProvider[]; error?: string; field?: string }

const errText = (err: unknown) => (err instanceof Error ? err.message : String(err))

function normalizeModels(raw: string[] | string | undefined): string[] {
  if (raw === undefined) return []
  const parts = Array.isArray(raw) ? raw : String(raw).split(/[\r\n,]+/)
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of parts) {
    if (typeof item !== 'string') continue
    const m = item.trim().slice(0, 160)
    if (!m || hasControlChars(m) || seen.has(m)) continue
    seen.add(m)
    out.push(m)
    if (out.length >= MAX_MODELS) break
  }
  return out
}

function sanitizeStoredRow(raw: unknown): StoredProviderMeta | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  const id = typeof r.id === 'string' ? r.id.trim() : ''
  const name = typeof r.name === 'string' ? r.name.trim().slice(0, 80) : ''
  const protocol = typeof r.protocol === 'string' ? (r.protocol.trim().toLowerCase() as AiProtocol) : 'openai'
  if (!id || !name || hasControlChars(name) || !VALID_PROTOCOLS.has(protocol)) return null
  const ep = normalizeBaseUrl(typeof r.baseUrl === 'string' ? r.baseUrl : '')
  if (!ep.ok) return null
  const models = normalizeModels(Array.isArray(r.models) ? (r.models as string[]) : [])
  const discoveredModels = normalizeModels(Array.isArray(r.discoveredModels) ? (r.discoveredModels as string[]) : [])
  const billingRaw = typeof r.billingEndpoint === 'string' ? r.billingEndpoint.trim() : ''
  const billingEp = billingRaw ? normalizeBaseUrl(billingRaw) : null
  return {
    id,
    name,
    protocol,
    baseUrl: ep.baseUrl,
    models,
    ...(discoveredModels.length > 0 ? { discoveredModels } : {}),
    ...(billingEp && billingEp.ok ? { billingEndpoint: billingEp.baseUrl } : {}),
    hasApiKey: Boolean(r.hasApiKey),
    enabled: r.enabled !== false,
    updatedAt: typeof r.updatedAt === 'number' && Number.isFinite(r.updatedAt) ? r.updatedAt : 0
  }
}

function sameOriginUrl(a: string, b: string): boolean {
  try {
    return new URL(a).origin === new URL(b).origin
  } catch {
    return false
  }
}

export function createAiProvidersService(deps: AiProvidersServiceDeps) {
  const now = deps.now ?? (() => Date.now())
  const log = (msg: string) => deps.log?.(`[providers] ${msg}`)
  const fetcher: HttpFetcher = deps.requestJson ?? defaultHttpFetch
  const billing = createBillingProbe({ fetcher, now, log })
  // 最近的提交标识 → 供应商 ID：页面超时重试同一份草稿时按已建供应商更新。
  const recentRequests = new Map<string, string>()
  let writeChain: Promise<unknown> = Promise.resolve()

  function enqueueWrite<T>(fn: () => Promise<T>): Promise<T> {
    const run = writeChain.then(fn, fn)
    writeChain = run.then(() => undefined, () => undefined)
    return run
  }

  function rememberRequest(requestId: string, id: string): void {
    recentRequests.delete(requestId)
    recentRequests.set(requestId, id)
    while (recentRequests.size > MAX_REMEMBERED_REQUESTS) recentRequests.delete(recentRequests.keys().next().value as string)
  }

  async function readAllStrict(): Promise<StoredProviderMeta[]> {
    const list = await deps.storage.get(STORAGE_KEY)
    const seen = new Set<string>()
    const out: StoredProviderMeta[] = []
    for (const item of Array.isArray(list) ? list : []) {
      const clean = sanitizeStoredRow(item)
      if (!clean || seen.has(clean.id)) continue
      seen.add(clean.id)
      out.push(clean)
      if (out.length >= MAX_PROVIDERS) break
    }
    return out
  }

  async function readAllRaw(): Promise<StoredProviderMeta[]> {
    try { return await readAllStrict() } catch (err) {
      log(`读取供应商列表失败: ${errText(err)}`)
      return []
    }
  }

  async function writeAllRaw(list: StoredProviderMeta[]): Promise<void> {
    await deps.storage.set(STORAGE_KEY, toStrictJson(list))
  }

  async function readSecret(id: string): Promise<string> {
    try {
      const v = await deps.secrets.get(`${SECRET_PREFIX}${id}`)
      return typeof v === 'string' ? v.trim() : ''
    } catch (err) {
      log(`读取密钥失败 ${id}: ${errText(err)}`)
      return ''
    }
  }

  /** 写路径专用：读失败直接抛出，返回 null 仅表示“确实没有该密钥”，原样返回不 trim，回滚时可精确恢复。 */
  async function readSecretStrict(id: string): Promise<string | null> {
    const v = await deps.secrets.get(`${SECRET_PREFIX}${id}`)
    return typeof v === 'string' ? v : null
  }

  async function toPublic(p: StoredProviderMeta): Promise<CustomAiProvider> {
    const hasApiKey = Boolean(await readSecret(p.id))
    return toStrictJson({ ...p, hasApiKey, ...(!hasApiKey && p.hasApiKey ? { apiKeyMissing: true } : {}) })
  }

  async function listProviders(): Promise<CustomAiProvider[]> {
    const out: CustomAiProvider[] = []
    for (const p of await readAllRaw()) out.push(await toPublic(p))
    return out
  }

  async function getProviderSecret(id: string): Promise<string> {
    return readSecret(id)
  }

  /** 回滚：把密钥精确恢复到写入前的状态。原值为 null（确实不存在）才删除，原值存在则写回原值。返回是否恢复成功。 */
  async function restoreSecret(secretKey: string, previous: string | null): Promise<boolean> {
    try {
      if (previous === null) await deps.secrets.delete(secretKey)
      else await deps.secrets.set(secretKey, previous)
      return true
    } catch (err) {
      log(`回滚密钥失败 ${secretKey}: ${errText(err)}`)
      return false
    }
  }

  async function upsertProviderLocked(input: UpsertAiProviderInput): Promise<UpsertResult> {
    const fail = (error: string, field?: string): UpsertResult => {
      log(`保存供应商失败: ${error}`)
      return toStrictJson({ ok: false, error, ...(field ? { field } : {}) })
    }
    const name = String(input?.name || '').trim().slice(0, 80)
    if (!name || hasControlChars(name)) return fail('请填写有效的供应商名称', 'name')
    const protocol = (typeof input.protocol === 'string' ? input.protocol.trim().toLowerCase() : 'openai') as AiProtocol
    if (!VALID_PROTOCOLS.has(protocol)) return fail(`不支持的协议: ${String(input.protocol)}`, 'protocol')
    const ep = normalizeBaseUrl(input.baseUrl)
    if (!ep.ok) return fail(ep.error, 'baseUrl')

    let list: StoredProviderMeta[]
    try { list = await readAllStrict() } catch (err) {
      return fail(`读取供应商存储失败，已中止写入以防覆盖旧数据: ${errText(err)}`)
    }
    const requestId = typeof input.clientRequestId === 'string' ? input.clientRequestId.trim() : ''
    const explicitId = typeof input.id === 'string' ? input.id.trim() : ''
    const cleanId = explicitId || (requestId ? recentRequests.get(requestId) || '' : '')
    const existingIdx = cleanId ? list.findIndex((p) => p.id === cleanId) : -1
    const existing = existingIdx >= 0 ? list[existingIdx] : null
    if (!existing && list.length >= MAX_PROVIDERS) return fail(`最多保存 ${MAX_PROVIDERS} 个自定义供应商`)

    let cleanBilling = ''
    if (input.billingEndpoint === undefined) {
      cleanBilling = existing?.billingEndpoint || ''
    } else if (typeof input.billingEndpoint === 'string' && input.billingEndpoint.trim()) {
      const be = normalizeBaseUrl(input.billingEndpoint)
      if (!be.ok) return fail(`账单地址无效: ${be.error}`, 'billingEndpoint')
      cleanBilling = be.baseUrl
    }

    const id = existing ? existing.id : (explicitId || `prov_${randomBytes(5).toString('hex')}`)
    const incomingKey = typeof input.apiKey === 'string' ? input.apiKey.trim() : ''
    if (incomingKey && hasControlChars(incomingKey)) return fail('API 密钥包含非法控制字符', 'apiKey')
    if (!incomingKey && !input.clearApiKey && existing && !sameOriginUrl(ep.baseUrl, existing.baseUrl)) {
      let storedSecret: string | null
      try { storedSecret = await readSecretStrict(id) } catch (err) {
        return fail(`读取系统密钥库失败，未保存任何改动: ${errText(err)}`, 'apiKey')
      }
      if (existing.hasApiKey || storedSecret?.trim()) {
        return fail('修改供应商服务域名时必须重新填写 API Key 或清除旧密钥', 'apiKey')
      }
    }

    const models = input.models !== undefined ? normalizeModels(input.models) : existing ? existing.models : []
    const discoveredModels = input.discoveredModels !== undefined ? normalizeModels(input.discoveredModels) : (existing?.discoveredModels ?? [])
    const nextRow: StoredProviderMeta = {
      id,
      name,
      protocol,
      baseUrl: ep.baseUrl,
      models,
      ...(discoveredModels.length > 0 ? { discoveredModels } : {}),
      ...(cleanBilling ? { billingEndpoint: cleanBilling } : {}),
      hasApiKey: incomingKey ? true : input.clearApiKey ? false : Boolean(existing?.hasApiKey),
      enabled: input.enabled ?? existing?.enabled ?? true,
      updatedAt: now()
    }
    const nextList = [...list]
    if (existingIdx >= 0) nextList[existingIdx] = nextRow
    else nextList.push(nextRow)

    const secretKey = `${SECRET_PREFIX}${id}`
    if (incomingKey || input.clearApiKey) {
      // 写密钥前先严格读取原值：读失败则整体中止，避免之后回滚时把原密钥误删。
      let previous: string | null
      try { previous = await readSecretStrict(id) } catch (err) {
        return fail(`读取系统密钥库失败，未保存任何改动: ${errText(err)}`, 'apiKey')
      }
      if (incomingKey) {
        // 新增或更换密钥：先写密钥，再写列表；列表写失败时恢复到写入前的原值。
        try { await deps.secrets.set(secretKey, incomingKey) } catch (err) {
          return fail(`写入系统密钥库失败，未保存任何改动: ${errText(err)}`, 'apiKey')
        }
      } else {
        // 清除密钥：先删密钥，删除失败则整体不变并返回失败；列表写失败时恢复原值。
        try { await deps.secrets.delete(secretKey) } catch (err) {
          return fail(`清除系统密钥失败，未保存任何改动: ${errText(err)}`, 'apiKey')
        }
      }
      try { await writeAllRaw(nextList) } catch (err) {
        const restored = await restoreSecret(secretKey, previous)
        return fail(`写入供应商列表失败，${restored ? '已撤销密钥改动' : '密钥库回滚失败，请检查系统密钥库'}: ${errText(err)}`)
      }
    } else {
      try { await writeAllRaw(nextList) } catch (err) { return fail(`写入供应商列表失败: ${errText(err)}`) }
    }
    if (requestId) rememberRequest(requestId, id)
    billing.clear()
    const providers = await listProviders()
    return toStrictJson({ ok: true, provider: providers.find((p) => p.id === id) ?? (await toPublic(nextRow)), providers })
  }

  const upsertProvider = (input: UpsertAiProviderInput) => enqueueWrite(() => upsertProviderLocked(input))

  async function deleteProvider(id: string): Promise<{ ok: boolean; providers?: CustomAiProvider[]; error?: string }> {
    return enqueueWrite(async () => {
      const cleanId = String(id || '').trim()
      if (!cleanId) return toStrictJson({ ok: false, error: '缺少供应商 ID' })
      let list: StoredProviderMeta[]
      try { list = await readAllStrict() } catch (err) {
        log(`删除前读取失败: ${errText(err)}`)
        return toStrictJson({ ok: false, error: `读取供应商存储失败，已中止删除: ${errText(err)}` })
      }
      const next = list.filter((p) => p.id !== cleanId)
      if (next.length === list.length) return toStrictJson({ ok: false, error: '未找到指定供应商' })
      const fail = (error: string) => {
        log(`删除供应商失败: ${error}`)
        return toStrictJson({ ok: false, error })
      }
      const secretKey = `${SECRET_PREFIX}${cleanId}`
      let previous: string | null
      try { previous = await readSecretStrict(cleanId) } catch (err) {
        return fail(`读取系统密钥库失败，已中止删除: ${errText(err)}`)
      }
      if (previous !== null) {
        try { await deps.secrets.delete(secretKey) } catch (err) {
          return fail(`删除系统密钥失败，已中止删除: ${errText(err)}`)
        }
      }
      try { await writeAllRaw(next) } catch (err) {
        const restored = previous === null || await restoreSecret(secretKey, previous)
        return fail(`写入供应商列表失败，${restored ? '供应商保持原状' : '密钥库回滚失败，请检查系统密钥库'}: ${errText(err)}`)
      }
      billing.clear()
      return toStrictJson({ ok: true, providers: await listProviders() })
    })
  }

  async function reorderProviders(ids: string[]): Promise<{ ok: boolean; providers?: CustomAiProvider[]; error?: string }> {
    return enqueueWrite(async () => {
      let list: StoredProviderMeta[]
      try { list = await readAllStrict() } catch (err) {
        log(`排序前读取失败: ${errText(err)}`)
        return toStrictJson({ ok: false, error: `读取供应商存储失败，已中止排序: ${errText(err)}` })
      }
      const rank = new Map<string, number>()
      for (const id of ids) if (!rank.has(id)) rank.set(id, rank.size)
      const listed = list.filter((p) => rank.has(p.id)).sort((a, b) => (rank.get(a.id) ?? 0) - (rank.get(b.id) ?? 0))
      const next = [...listed, ...list.filter((p) => !rank.has(p.id))]
      try { await writeAllRaw(next) } catch (err) {
        log(`排序写列表失败: ${errText(err)}`)
        return toStrictJson({ ok: false, error: `写入供应商列表失败: ${errText(err)}` })
      }
      return toStrictJson({ ok: true, providers: await listProviders() })
    })
  }

  /** 解析一次请求要用的地址与密钥：已存供应商换了域名而没重填密钥时拒绝带旧密钥出站。 */
  async function resolveEndpoint(input: AiProviderEndpointInput): Promise<{ ok: true; url: string; headers: Record<string, string> } | { ok: false; error: string }> {
    const list = await readAllRaw()
    const existing = input.id ? list.find((p) => p.id === input.id) : undefined
    const protocol = (input.protocol || existing?.protocol || 'openai') as AiProtocol
    const ep = normalizeBaseUrl(input.baseUrl || existing?.baseUrl || '')
    if (!ep.ok) return { ok: false, error: ep.error }
    const cleanInputKey = typeof input.apiKey === 'string' ? input.apiKey.trim() : ''
    if (existing && !cleanInputKey && !sameOriginUrl(ep.baseUrl, existing.baseUrl)) {
      return { ok: false, error: '修改供应商服务域名后，请重新填写 API Key 再试' }
    }
    const apiKey = cleanInputKey || (existing ? await readSecret(existing.id) : '')
    return { ok: true, url: joinModelsPath(protocol, ep.baseUrl), headers: authHeaders(protocol, apiKey) }
  }

  /** 只读：拉取模型列表供表单挑选，不写存储（发现的模型随保存一起写入）。 */
  async function fetchModels(input: AiProviderEndpointInput): Promise<{ ok: boolean; models: string[]; error?: string }> {
    const spec = await resolveEndpoint(input)
    if (!spec.ok) return toStrictJson({ ok: false, models: [], error: spec.error })
    try {
      const res = await fetcher(spec.url, { method: 'GET', headers: spec.headers, timeoutMs: 5500 })
      if (res.status < 200 || res.status >= 300) {
        log(`获取模型失败 HTTP ${res.status}`)
        return toStrictJson({ ok: false, models: [], error: `获取模型失败：${describeHttpStatus(res.status)}` })
      }
      return toStrictJson({ ok: true, models: normalizeModels(parseModelIds(res.bodyText)) })
    } catch (err) {
      log(`获取模型出错: ${errText(err)}`)
      const reason = err instanceof SyntaxError ? '返回内容不是模型列表' : describeNetworkError(err)
      return toStrictJson({ ok: false, models: [], error: `获取模型失败：${reason}` })
    }
  }

  /** 测试连接：请求一次模型列表，返回延迟与模型数，失败给出人话原因。 */
  async function testConnection(input: AiProviderEndpointInput): Promise<AiProviderTestResult> {
    const spec = await resolveEndpoint(input)
    if (!spec.ok) return toStrictJson({ ok: false, error: spec.error })
    const started = now()
    try {
      const res = await fetcher(spec.url, { method: 'GET', headers: spec.headers, timeoutMs: 8000 })
      const latencyMs = Math.max(0, Math.round(now() - started))
      if (res.status < 200 || res.status >= 300) {
        log(`测试连接失败 HTTP ${res.status}`)
        return toStrictJson({ ok: false, latencyMs, error: describeHttpStatus(res.status) })
      }
      let modelCount: number | undefined
      try { modelCount = normalizeModels(parseModelIds(res.bodyText)).length } catch { modelCount = undefined }
      return toStrictJson({ ok: true, latencyMs, ...(modelCount !== undefined ? { modelCount } : {}) })
    } catch (err) {
      log(`测试连接出错: ${errText(err)}`)
      return toStrictJson({ ok: false, error: describeNetworkError(err) })
    }
  }

  async function importFromAgy(): Promise<AiProviderImportResult> {
    return enqueueWrite(async () => {
      const home = deps.homeDir ?? os.homedir()
      const agyFile = path.join(home, '.gemini', 'antigravity', 'plugin_data', 'agy-powertools', 'ai-providers.json')
      if (!existsSync(agyFile)) {
        return toStrictJson({ ok: true, importedCount: 0, skipped: [], reason: '未找到 Agy 供应商文件', providers: await listProviders() })
      }
      let items: Array<Record<string, unknown>>
      let existing: StoredProviderMeta[]
      try {
        const parsed = JSON.parse(readFileSync(agyFile, 'utf8')) as { providers?: unknown } | unknown[]
        const raw = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.providers) ? parsed.providers : []
        items = raw.map((item) => (item && typeof item === 'object' && !Array.isArray(item) ? (item as Record<string, unknown>) : {}))
        existing = await readAllStrict()
      } catch (err) {
        log(`导入 Agy 失败: ${errText(err)}`)
        return toStrictJson({ ok: false, importedCount: 0, skipped: [], error: `导入失败: ${errText(err)}` })
      }
      const known = new Set(existing.map((p) => `${p.name.toLowerCase()}::${dedupeUrlKey(p.baseUrl)}`))
      let count = existing.length
      let importedCount = 0
      const skipped: Array<{ name: string; reason: string }> = []
      for (const item of items) {
        const name = typeof item.name === 'string' ? item.name.trim() : ''
        const skip = (reason: string) => skipped.push({ name: name || '未命名条目', reason })
        try {
          const protocol = (typeof item.protocol === 'string' ? item.protocol.trim().toLowerCase() : 'openai') as AiProtocol
          const ep = normalizeBaseUrl(typeof item.baseUrl === 'string' ? item.baseUrl : '')
          if (!name) { skip('缺少名称'); continue }
          if (!ep.ok) { skip(ep.error); continue }
          if (!VALID_PROTOCOLS.has(protocol)) { skip(`不支持的协议 ${protocol}`); continue }
          const dedupeKey = `${name.toLowerCase()}::${dedupeUrlKey(ep.baseUrl)}`
          if (known.has(dedupeKey)) { skip('已存在'); continue }
          if (count >= MAX_PROVIDERS) { skip(`已达 ${MAX_PROVIDERS} 个上限`); continue }
          const res = await upsertProviderLocked({
            name,
            protocol,
            baseUrl: ep.baseUrl,
            apiKey: typeof item.apiKey === 'string' ? item.apiKey : '',
            models: Array.isArray(item.models) ? item.models.filter((m): m is string => typeof m === 'string') : [],
            enabled: item.enabled !== false
          })
          if (!res.ok) { skip(res.error || '保存失败'); continue }
          known.add(dedupeKey)
          count += 1
          importedCount += 1
        } catch (err) {
          log(`导入条目失败 ${name}: ${errText(err)}`)
          skip(errText(err))
        }
      }
      return toStrictJson({ ok: true, importedCount, skipped, providers: await listProviders() })
    })
  }

  async function probeEndpointQuota(opts: {
    ownerId: string
    name: string
    baseUrl: string
    apiKey: string
    protocol?: AiProtocol
    billingEndpoint?: string
    forceRefresh?: boolean
  }): Promise<BillingResult> {
    const protocol = opts.protocol ?? inferProtocol(opts.baseUrl)
    return billing.probe({ ownerId: opts.ownerId, baseUrl: opts.baseUrl, apiKey: opts.apiKey, protocol, billingEndpoint: opts.billingEndpoint, forceRefresh: opts.forceRefresh })
  }

  return {
    listProviders,
    getProviderSecret,
    upsertProvider,
    deleteProvider,
    reorderProviders,
    fetchModels,
    testConnection,
    importFromAgy,
    probeEndpointQuota
  }
}
