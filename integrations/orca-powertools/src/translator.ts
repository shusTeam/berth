import { createHash, randomBytes } from 'node:crypto'
import { toStrictJson } from './json-safe.ts'
import { fireAndForget } from './fire-and-forget.ts'
import type {
  PowertoolsSettings,
  TargetLang,
  TranslateInput,
  TranslateResult
} from './protocol.ts'
import { ProxyTransportError, type HttpTextRequest, type HttpTextResponse } from './proxy.ts'

export interface PersistentCacheStore {
  get(key: string): Promise<unknown>
  set(key: string, value: unknown): Promise<void>
  delete?(key: string): Promise<void>
}

export interface TranslatorDeps {
  requestText: (req: HttpTextRequest) => Promise<HttpTextResponse>
  getSettings: () => PowertoolsSettings
  storage?: PersistentCacheStore
  log?: (msg: string) => void
}

interface MemoryCacheEntry {
  translatedText: string
  engineUsed: 'google' | 'edge'
  expiresAt: number
}

interface PersistedCacheEntry {
  translatedMasked: string
  engineUsed: 'google' | 'edge'
  expiresAt: number
}

interface PersistedCachePayload {
  version: 2
  generation: number
  entries: Record<string, PersistedCacheEntry>
}

export class PlaceholderIntegrityError extends Error {
  constructor(message: string) {
    super(message)
  }
}

const LEGACY_CACHE_KEY_V1 = 'translationCacheV1'
const STORAGE_CACHE_KEY = 'translationCacheV2'
const MEMORY_CACHE_LIMIT = 600
const PERSIST_CACHE_LIMIT = 240
const PERSIST_MAX_BYTES = 180 * 1024
const CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000
const ENGINE_COOLDOWN_MS = 60 * 1000

const CODE_FENCE_RE = /```[\s\S]*?```/g
const INLINE_CODE_RE = /(`+)(?!`)(?:(?!\r?\n\r?\n)[\s\S])+?\1(?!`)/g
const QUOTED_PATH_RE =
  /"(?:(?:[A-Za-z]:[\\/]|\\\\(?:[?.]\\(?:UNC\\|[A-Za-z]:[\\/])?)?)[^"\r\n:*?<>|\0]+|(?:\/(?!\/)|\/{3,})(?=[^"\0]*[^"\0/\s])[^"\0]+)"|'(?:(?:[A-Za-z]:[\\/]|\\\\(?:[?.]\\(?:UNC\\|[A-Za-z]:[\\/])?)?)[^'\r\n:*?<>|\0]+|(?:\/(?!\/)|\/{3,})(?=[^'\0]*[^'\0/\s])[^'\0]+)'/g
const CODE_OR_QUOTED_PATH_RE = new RegExp(`${CODE_FENCE_RE.source}|${INLINE_CODE_RE.source}|${QUOTED_PATH_RE.source}`, 'g')
const URL_RE = /\bhttps?:\/\/[^\s)>"'`]+/g
const SEG_CHAR = `[^\\\\/:*?"<>|\\r\\n\\s,;:!?)\\]}\`'"，。；：！？（）【】「」]`
const SEG_TOK = `${SEG_CHAR}+`
const NON_EXT_TOK = `(?!${SEG_TOK}\\.(?:$|[\\s]))(?!${SEG_TOK}\\.(?:[A-Za-z]{2,8}|[chmrs])(?:$|[\\s,;:!?.)\\]}\`'"，。；：！？（）【】「」]))${SEG_TOK}`
const PROSE_AFTER_EXT =
  '(?:,[ \\t]*|[ \\t]+)(?:please|carefully|before|after|while|when|where|during|because|since|until|then|and|or|but|with|for|from|into|onto|to|in|on|at|by|是|并|和|与|或|在|请)\\b'
const DIR_SEG_TOK = `(?!${SEG_TOK}\\.[A-Za-z0-9]{1,8}(?:$|${PROSE_AFTER_EXT}))${SEG_TOK}`
const WIN_BS_DIR_SEG = `(?:${DIR_SEG_TOK}(?:(?:,[ \\t]*|[ \\t]+)${DIR_SEG_TOK})*\\\\+)`
const WIN_FS_DIR_SEG = `(?:${DIR_SEG_TOK}(?:(?:,[ \\t]*|[ \\t]+)(?!(?:and\\/or|true\\/false|yes\\/no|on\\/off)\\b)${DIR_SEG_TOK})*\\/+)`
const ALWAYS_STOP =
  'vs|is|was|are|were|be|been|has|have|had|will|can|should|must|please|now|carefully|when|where|while|after|before|during|because|since|until|then|this|that|not|--|是|并|和|与|或|在|到|被|把|将|从|已|未|请|是否'
const TITLE_PREP = 'and|or|for|of|in|on|at|to|with|by|as|the|from|into|onto|via'
const BARE_CONT_GUARD =
  `(?!(?:${ALWAYS_STOP})(?:\\b|[\\s,;:!?.)\\]}]|$))(?!(?:${TITLE_PREP})\\b(?![ \\t]+(?![A-Za-z]:|[\\\\/])[A-Z0-9\\u4e00-\\u9fff]))`
const LEAF_SPACE = `(?:(?:${NON_EXT_TOK}[ \\t]+${BARE_CONT_GUARD})*${SEG_TOK})`
const ROOT_UNIX_SINGLE = `(?:(?:${NON_EXT_TOK}[ \\t]+(?!(?:${ALWAYS_STOP}|${TITLE_PREP})\\b))*${SEG_TOK})`
const UNC_PATH_RE = new RegExp(
  `\\\\\\\\(?:\\?\\\\(?:UNC\\\\)?)?${SEG_TOK}(?:[ \\t]+${SEG_TOK})*\\\\(?!\\\\)${WIN_BS_DIR_SEG}*${LEAF_SPACE}?`,
  'g'
)
const WIN_PATH_RE = new RegExp(
  `\\b[A-Za-z]:\\\\(?!\\\\)${WIN_BS_DIR_SEG}+${LEAF_SPACE}?|\\b[A-Za-z]:\\/(?!\\/)${WIN_FS_DIR_SEG}+${LEAF_SPACE}?|\\b[A-Za-z]:[\\\\/](?![\\\\/])${LEAF_SPACE}`,
  'g'
)
const UNIX_PATH_RE = new RegExp(
  `(?:^|(?<=[\\s(\\['"]))(?:\\/(?!\\/)|\\/{3,})${WIN_FS_DIR_SEG}+${LEAF_SPACE}?|(?:^|(?<=[\\s(\\['"]))(?:\\/(?![\\/\\s])|\\/{3,}(?![\\/\\s]))${ROOT_UNIX_SINGLE}`,
  'g'
)
const CLI_FLAG_RE = /(?:^|(?<=\s))--?[a-zA-Z0-9][\w=-]*/g
const TOKEN_ID_RE = /\b(?:task|ctx|run|ses|msg)_[a-zA-Z0-9]{6,}\b/g

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function chooseSafeNonce(text: string): string {
  for (let i = 0; i < 16; i += 1) {
    const nonce = `PTK${randomBytes(4).toString('hex').toUpperCase()}`
    if (!text.includes(nonce)) return nonce
  }
  return `PTK${randomBytes(8).toString('hex').toUpperCase()}`
}

export function normalizePlainSegment(masked: string): string {
  return String(masked || '')
    .replace(/\r\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

export function maskProtectedSegments(rawText: string): {
  masked: string
  tokens: string[]
  nonce: string
} {
  const source = String(rawText || '')
  const nonce = chooseSafeNonce(source)
  const rawTokens: string[] = []
  const safeNonce = escapeRegExp(nonce)
  const rawPlaceholderRe = new RegExp(`\\[\\[${safeNonce}_(\\d+)\\]\\]`, 'g')
  const unwind = (val: string): string => {
    let cur = val
    for (let pass = 0; pass < 4 && cur.includes(nonce); pass += 1) {
      cur = cur.replace(rawPlaceholderRe, (full, idxStr: string) => rawTokens[Number(idxStr)] ?? full)
    }
    return cur
  }
  const putRawToken = (raw: string): string => {
    const idx = rawTokens.length
    rawTokens.push(unwind(raw))
    return `[[${nonce}_${idx}]]`
  }

  const splitPlaceholderRe = new RegExp(`(\\[\\[${safeNonce}_\\d+\\]\\])`, 'g')
  const replaceInPlainChunks = (input: string, pattern: RegExp, trimTrailingDots: boolean): string =>
    input
      .split(splitPlaceholderRe)
      .map((chunk, chunkIdx) => {
        if (chunkIdx % 2 === 1) return chunk
        const target = chunkIdx > 0 ? `]${chunk}` : chunk
        const replaced = target.replace(pattern, (match) => {
          if (!trimTrailingDots) return putRawToken(match)
          const clean = match.replace(/\.+$/, '')
          return clean ? `${putRawToken(clean)}${match.slice(clean.length)}` : match
        })
        return chunkIdx > 0 ? replaced.slice(1) : replaced
      })
      .join('')

  let masked = source
  for (const [pattern, trimTrailingDots] of [
    [CODE_OR_QUOTED_PATH_RE, false],
    [URL_RE, false],
    [UNC_PATH_RE, true],
    [WIN_PATH_RE, true],
    [UNIX_PATH_RE, true],
    [TOKEN_ID_RE, false],
    [CLI_FLAG_RE, false]
  ] as const) {
    masked = replaceInPlainChunks(masked, pattern, trimTrailingDots)
  }
  const normalized = normalizePlainSegment(masked)
  const tokens: string[] = []
  const rawToCompact = new Map<number, number>()
  const compact = normalized.replace(rawPlaceholderRe, (full, idxStr: string) => {
    const rawIdx = Number(idxStr)
    const rawVal = rawTokens[rawIdx]
    if (rawVal === undefined) return full
    let nextIdx = rawToCompact.get(rawIdx)
    if (nextIdx === undefined) {
      nextIdx = tokens.length
      rawToCompact.set(rawIdx, nextIdx)
      tokens.push(rawVal)
    }
    return `[[${nonce}_${nextIdx}]]`
  })
  return { masked: compact, tokens, nonce }
}

export function restoreProtectedSegments(
  translated: string,
  tokens: readonly string[],
  nonce: string
): string {
  const safeNonce = escapeRegExp(nonce)
  const damagedRe = nonce === 'SEG' ? /\[\[\s*SEG\b|\bSEG_\w*\]\]/i : new RegExp(safeNonce, 'i')
  if (tokens.length === 0) {
    if (damagedRe.test(translated)) {
      throw new PlaceholderIntegrityError('译文出现意外占位标记')
    }
    return translated
  }

  const counts = new Array<number>(tokens.length).fill(0)
  const tokenRe = new RegExp(`\\[\\[\\s*${safeNonce}_(\\d+)\\s*\\]\\]`, 'gi')
  const restored = translated.replace(tokenRe, (_full, idxStr: string) => {
    const idx = Number(idxStr)
    if (!Number.isInteger(idx) || idx < 0 || idx >= tokens.length) {
      throw new PlaceholderIntegrityError('译文占位索引越界')
    }
    counts[idx] += 1
    return tokens[idx]
  })

  for (let i = 0; i < counts.length; i += 1) {
    if (counts[i] !== 1) {
      throw new PlaceholderIntegrityError(`受保护代码或路径占位缺失或重复 (${i}: ${counts[i]} 次)`)
    }
  }
  const stripped = translated.replace(tokenRe, '')
  if (damagedRe.test(stripped)) {
    throw new PlaceholderIntegrityError('译文残留未还原的损坏占位标记')
  }
  if (nonce !== 'SEG' && new RegExp(safeNonce, 'i').test(restored)) {
    throw new PlaceholderIntegrityError('译文残留内部占位标记')
  }
  return restored
}

export function shouldSkipText(raw: string, targetLang: TargetLang): boolean {
  const maskedInfo = maskProtectedSegments(raw)
  const withoutProtected = maskedInfo.masked
    .replace(new RegExp(`\\[\\[${escapeRegExp(maskedInfo.nonce)}_\\d+\\]\\]`, 'g'), '')
    .trim()
  if (!withoutProtected || withoutProtected.length < 3) return true
  if (/^[\d\s\p{P}\p{S}]+$/u.test(withoutProtected)) return true

  const cjkMatches = withoutProtected.match(/[\u4e00-\u9fff]/g) ?? []
  const latinMatches = withoutProtected.match(/[A-Za-z]/g) ?? []
  if (targetLang === 'zh-CN') {
    if (cjkMatches.length >= 6 && cjkMatches.length > latinMatches.length * 2) return true
  } else if (targetLang === 'en') {
    if (cjkMatches.length === 0 && latinMatches.length >= 4) return true
  }
  return false
}

export function hashCacheKey(engine: 'auto' | 'google' | 'edge', targetLang: TargetLang, text: string): string {
  return createHash('sha256')
    .update(`${engine}\n${targetLang}\n${String(text || '').trim()}`)
    .digest('hex')
    .slice(0, 32)
}

function mapGoogleLang(lang: TargetLang): string {
  return lang === 'zh-CN' ? 'zh-CN' : 'en'
}

function mapEdgeLang(lang: TargetLang): string {
  return lang === 'zh-CN' ? 'zh-Hans' : 'en'
}

export function decodeHtmlEntities(input: string): string {
  return String(input || '')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
}

export function parseGoogleGtxPayload(body: string): string {
  const parsed = JSON.parse(body) as unknown
  if (!Array.isArray(parsed) || !Array.isArray(parsed[0])) throw new Error('Google GTX 返回结构异常')
  const parts: string[] = []
  for (const row of parsed[0]) {
    if (Array.isArray(row) && typeof row[0] === 'string') parts.push(row[0])
  }
  const joined = parts.join('')
  if (!joined.trim()) throw new Error('Google GTX 返回空译文')
  return joined
}

export function parseEdgeBatchPayload(body: string): string[] {
  const parsed = JSON.parse(body) as unknown
  if (!Array.isArray(parsed)) throw new Error('Microsoft Edge 返回结构异常')
  return parsed.map((item) => {
    if (typeof item === 'string') return decodeHtmlEntities(item)
    if (item && typeof item === 'object' && Array.isArray((item as { translations?: unknown[] }).translations)) {
      const first = (item as { translations: Array<{ text?: string }> }).translations[0]
      if (first && typeof first.text === 'string') return decodeHtmlEntities(first.text)
    }
    throw new Error('Microsoft Edge 条目缺少译文文本')
  })
}

export function createTranslator(deps: TranslatorDeps) {
  const memoryCache = new Map<string, MemoryCacheEntry>()
  const persistentCache = new Map<string, PersistedCacheEntry>()
  const inFlightControllers = new Set<AbortController>()
  const cooldownUntil: Record<'google' | 'edge', number> = { google: 0, edge: 0 }
  let stickyEngine: 'google' | 'edge' = 'google'
  let cacheGeneration = 1
  let loadPromise: Promise<void> | null = null
  let persistQueue: Promise<void> = Promise.resolve()

  function ensureLoaded(): Promise<void> {
    if (!deps.storage) return Promise.resolve()
    if (!loadPromise) {
      loadPromise = (async () => {
        try {
          const startGen = cacheGeneration
          const raw = (await deps.storage!.get(STORAGE_CACHE_KEY)) as Partial<PersistedCachePayload> | null
          if (cacheGeneration !== startGen) return
          if (!raw || typeof raw !== 'object' || !raw.entries) return
          if (typeof raw.generation === 'number') cacheGeneration = raw.generation
          const now = Date.now()
          for (const [k, entry] of Object.entries(raw.entries)) {
            if (entry && typeof entry.translatedMasked === 'string' && entry.expiresAt > now) {
              persistentCache.set(k, entry)
            }
          }
        } catch (err) {
          deps.log?.(`读取翻译缓存失败，已忽略: ${err instanceof Error ? err.message : String(err)}`)
        }
      })()
    }
    return loadPromise
  }

  function enqueueStorageOp(task: () => Promise<void>, swallowError: boolean): Promise<void> {
    const next = persistQueue.catch(() => undefined).then(task)
    persistQueue = next.catch((err) => {
      deps.log?.(`翻译缓存磁盘操作失败: ${err instanceof Error ? err.message : String(err)}`)
    })
    return swallowError ? persistQueue : next
  }

  function flushPersisted(): Promise<void> {
    if (!deps.storage) return Promise.resolve()
    const snapshotGen = cacheGeneration
    return enqueueStorageOp(async () => {
      if (snapshotGen !== cacheGeneration) return
      const now = Date.now()
      const pruned: Record<string, PersistedCacheEntry> = {}
      const entries = Array.from(persistentCache.entries()).reverse()
      let count = 0
      for (const [k, v] of entries) {
        if (v.expiresAt <= now) continue
        pruned[k] = v
        count += 1
        const wrapped = toStrictJson({ version: 2, generation: snapshotGen, entries: pruned })
        if (Buffer.byteLength(JSON.stringify(wrapped), 'utf8') > PERSIST_MAX_BYTES || count > PERSIST_CACHE_LIMIT) {
          delete pruned[k]
          break
        }
      }
      await deps.storage!.set(STORAGE_CACHE_KEY, toStrictJson({ version: 2, generation: snapshotGen, entries: pruned }))
    }, true)
  }

  function touchMemory(key: string, entry: MemoryCacheEntry): void {
    if (memoryCache.has(key)) memoryCache.delete(key)
    memoryCache.set(key, entry)
    while (memoryCache.size > MEMORY_CACHE_LIMIT) {
      const oldest = memoryCache.keys().next().value
      if (oldest === undefined) break
      memoryCache.delete(oldest)
    }
  }

  function isConsentAllowed(): boolean {
    return Boolean(deps.getSettings().translateConsent)
  }

  async function translateViaGoogle(maskedText: string, targetLang: TargetLang, signal: AbortSignal): Promise<string> {
    const tl = mapGoogleLang(targetLang)
    const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=${encodeURIComponent(tl)}&dt=t`
    const res = await deps.requestText({
      url,
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36',
        Accept: 'application/json'
      },
      body: `q=${encodeURIComponent(maskedText)}`,
      timeoutMs: 12000,
      signal
    })
    if (signal.aborted) throw new Error('ABORTED')
    if (res.status === 429 || res.status >= 500) throw new Error(`HTTP_${res.status}`)
    if (res.status < 200 || res.status >= 300) throw new Error(`Google GTX HTTP ${res.status}`)
    return parseGoogleGtxPayload(res.body)
  }

  async function translateViaEdge(maskedText: string, targetLang: TargetLang, signal: AbortSignal): Promise<string> {
    const to = mapEdgeLang(targetLang)
    const url = `https://edge.microsoft.com/translate/translatetext?from=&to=${encodeURIComponent(to)}&isEnterpriseClient=false`
    const res = await deps.requestText({
      url,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json; charset=UTF-8',
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36 Edg/134.0.0.0',
        Accept: 'application/json'
      },
      body: JSON.stringify([maskedText]),
      timeoutMs: 12000,
      signal
    })
    if (signal.aborted) throw new Error('ABORTED')
    if (res.status === 429 || res.status >= 500) throw new Error(`HTTP_${res.status}`)
    if (res.status < 200 || res.status >= 300) throw new Error(`Microsoft Edge HTTP ${res.status}`)
    return (parseEdgeBatchPayload(res.body))[0] ?? ''
  }

  async function translateText(input: TranslateInput, outerSignal?: AbortSignal): Promise<TranslateResult> {
    if (outerSignal?.aborted) {
      return toStrictJson({ ok: false, errorCode: 'NETWORK_ERROR', error: '翻译请求已取消' })
    }
    const settings = deps.getSettings()
    const targetLang: TargetLang = input.targetLang ?? settings.targetLang ?? 'zh-CN'
    const rawText = String(input.text || '')
    if (!rawText.trim()) {
      return toStrictJson({ ok: false, errorCode: 'BAD_INPUT', error: '待翻译内容为空' })
    }

    const { masked, tokens, nonce } = maskProtectedSegments(rawText)
    if (!masked) {
      return toStrictJson({ ok: false, errorCode: 'BAD_INPUT', error: '待翻译内容为空' })
    }
    if (shouldSkipText(rawText, targetLang)) {
      return toStrictJson({ ok: true, translatedText: rawText, engineUsed: 'skip', skipped: true })
    }
    if (!isConsentAllowed()) {
      return toStrictJson({
        ok: false,
        consentRequired: true,
        errorCode: 'CONSENT_REQUIRED',
        error: '首次使用谷歌或微软翻译需先在概览面板开启外发授权'
      })
    }

    await ensureLoaded()
    if (outerSignal?.aborted) {
      return toStrictJson({ ok: false, errorCode: 'NETWORK_ERROR', error: '翻译请求已取消' })
    }
    if (!isConsentAllowed()) {
      return toStrictJson({ ok: false, consentRequired: true, errorCode: 'CONSENT_REQUIRED', error: '外发翻译授权已撤回' })
    }

    const pref = settings.translateEngine
    const memKey = hashCacheKey(pref, targetLang, rawText)
    const canonicalMasked = masked.replace(new RegExp(`\\[\\[${escapeRegExp(nonce)}_(\\d+)\\]\\]`, 'g'), '[[SEG_$1]]')
    const diskKey = hashCacheKey(pref, targetLang, canonicalMasked)
    const startGen = cacheGeneration

    if (!input.forceFresh) {
      const memHit = memoryCache.get(memKey)
      if (memHit && memHit.expiresAt > Date.now()) {
        touchMemory(memKey, memHit)
        return toStrictJson({ ok: true, translatedText: memHit.translatedText, engineUsed: memHit.engineUsed, fromCache: true })
      }
      if (!input.ephemeral) {
        const diskHit = persistentCache.get(diskKey)
        if (diskHit && diskHit.expiresAt > Date.now()) {
          try {
            const rebuilt = restoreProtectedSegments(diskHit.translatedMasked, tokens, 'SEG')
            return toStrictJson({ ok: true, translatedText: rebuilt, engineUsed: diskHit.engineUsed, fromCache: true })
          } catch {
            persistentCache.delete(diskKey)
          }
        }
      }
    }

    const controller = new AbortController()
    const onOuterAbort = (): void => controller.abort()
    outerSignal?.addEventListener('abort', onOuterAbort, { once: true })
    if (outerSignal?.aborted) controller.abort()
    inFlightControllers.add(controller)

    const engineOrder: Array<'google' | 'edge'> =
      pref === 'google' ? ['google'] : pref === 'edge' ? ['edge'] : stickyEngine === 'edge' ? ['edge', 'google'] : ['google', 'edge']

    let lastError = ''
    let integrityFailed = false

    try {
      for (const engine of engineOrder) {
        if (outerSignal?.aborted || controller.signal.aborted) {
          return toStrictJson({
            ok: false,
            ...(isConsentAllowed() ? {} : { consentRequired: true }),
            errorCode: isConsentAllowed() ? 'NETWORK_ERROR' : 'CONSENT_REQUIRED',
            error: isConsentAllowed() ? '翻译请求已取消' : '外发翻译授权已撤回，请求已中止'
          })
        }
        if (!isConsentAllowed()) {
          return toStrictJson({ ok: false, consentRequired: true, errorCode: 'CONSENT_REQUIRED', error: '外发翻译授权已撤回' })
        }
        const now = Date.now()
        if (pref === 'auto' && cooldownUntil[engine] > now && engineOrder.length > 1) continue

        try {
          const translatedMasked =
            engine === 'google'
              ? await translateViaGoogle(masked, targetLang, controller.signal)
              : await translateViaEdge(masked, targetLang, controller.signal)

          if (outerSignal?.aborted || controller.signal.aborted) {
            return toStrictJson({ ok: false, errorCode: 'NETWORK_ERROR', error: '翻译请求在响应后已被取消' })
          }
          if (!isConsentAllowed() || cacheGeneration !== startGen) {
            return toStrictJson({ ok: false, consentRequired: !isConsentAllowed(), errorCode: 'CONSENT_REQUIRED', error: '授权已撤回，结果未落盘' })
          }

          const restored = restoreProtectedSegments(translatedMasked, tokens, nonce)
          stickyEngine = engine
          const entry: MemoryCacheEntry = { translatedText: restored, engineUsed: engine, expiresAt: Date.now() + CACHE_TTL_MS }
          touchMemory(memKey, entry)

          const canonicalTranslated = translatedMasked.replace(
            new RegExp(`\\[\\[\\s*${escapeRegExp(nonce)}_(\\d+)\\s*\\]\\]`, 'gi'),
            '[[SEG_$1]]'
          )
          const isEcho = canonicalTranslated.trim() === canonicalMasked.trim()
          if (!input.ephemeral && deps.storage && !isEcho) {
            persistentCache.set(diskKey, { translatedMasked: canonicalTranslated, engineUsed: engine, expiresAt: Date.now() + CACHE_TTL_MS })
            fireAndForget('translator.flushPersisted', flushPersisted())
          }
          return toStrictJson({ ok: true, translatedText: restored, engineUsed: engine, fromCache: false })
        } catch (err) {
          if (err instanceof ProxyTransportError && err.code === 'PROXY_ERROR') {
            return toStrictJson({ ok: false, errorCode: 'PROXY_ERROR', error: err.message })
          }
          if (err instanceof PlaceholderIntegrityError) {
            integrityFailed = true
            lastError = `${engine}: ${err.message}`
            continue
          }
          const msg = err instanceof Error ? err.message : String(err)
          lastError = `${engine}: ${msg}`
          if (msg.includes('HTTP_429') || msg.includes('HTTP_5')) cooldownUntil[engine] = Date.now() + ENGINE_COOLDOWN_MS
        }
      }
    } finally {
      inFlightControllers.delete(controller)
      outerSignal?.removeEventListener('abort', onOuterAbort)
    }

    return toStrictJson({
      ok: false,
      errorCode: integrityFailed ? 'INTEGRITY_ERROR' : lastError.includes('429') ? 'RATE_LIMITED' : 'NETWORK_ERROR',
      error: lastError || '谷歌与微软翻译均不可用，请检查代理或网络连通性'
    })
  }

  async function clearCache(): Promise<number> {
    await ensureLoaded()
    cacheGeneration += 1
    const snapshotGen = cacheGeneration
    const count = Math.max(memoryCache.size, persistentCache.size)
    memoryCache.clear()
    persistentCache.clear()
    if (deps.storage) {
      await enqueueStorageOp(async () => {
        const errors: string[] = []
        try {
          if (typeof deps.storage!.delete === 'function') {
            await deps.storage!.delete(LEGACY_CACHE_KEY_V1)
          } else {
            await deps.storage!.set(LEGACY_CACHE_KEY_V1, toStrictJson({ version: 1, generation: snapshotGen, entries: {} }))
          }
        } catch (err) {
          errors.push(`清理旧版翻译缓存失败: ${err instanceof Error ? err.message : String(err)}`)
        }
        try {
          await deps.storage!.set(STORAGE_CACHE_KEY, toStrictJson({ version: 2, generation: snapshotGen, entries: {} }))
        } catch (err) {
          errors.push(`重置新版翻译缓存失败: ${err instanceof Error ? err.message : String(err)}`)
        }
        if (errors.length > 0) throw new Error(errors.join('; '))
      }, false)
    }
    return count
  }

  async function revokeConsentAndClear(): Promise<void> {
    for (const ctrl of inFlightControllers) {
      try {
        ctrl.abort()
      } catch {}
    }
    inFlightControllers.clear()
    cacheGeneration += 1
    memoryCache.clear()
    persistentCache.clear()
    loadPromise ??= Promise.resolve()
    await clearCache()
  }

  return { translateText, clearCache, revokeConsentAndClear }
}
