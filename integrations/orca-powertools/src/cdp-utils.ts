import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import http from 'node:http'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import type { PowertoolsSettings } from './protocol.ts'
import { UI_COPY } from './ui-copy.ts'
import { createReviewTargetRules } from './review-targets.ts'

export interface AttachedSession {
  id: string
  ws: WebSocket
  abortCtrl: AbortController
  nextId: number
  pending: Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>
  targetUrl: string
  topFrameId: string
  isolatedContextIds: Set<number>
  activeContextId?: number
  scriptId?: string
  mainScriptId?: string
  mounted: boolean
}

/** 注入包脚本的唯一清单与顺序：注入与测试共用，新增脚本只改这里。 */
export const ENHANCER_SCRIPT_FILES: readonly string[] = [
  'chat-styles.js', 'sidebar-worktree-styles.js', 'workspace-styles.js', 'workspace-collab-styles.js',
  'workspace-ui-kit.js', 'workspace-ui-select.js', 'workspace-overview-styles.js', 'tooltip.js',
  'composer-instruments.js', 'chat-dom.js', 'chat-scroll-guard.js', 'sidebar-worktree-chips.js',
  'sidebar-worktree-tree.js', 'reasoning-translate.js', 'translation-card.js',
  'composer-model-helpers.js', 'composer-rheostat.js', 'composer-model-picker-list.js', 'composer-model-picker.js',
  'workspace-overview-charts.js', 'workspace-overview-tab.js', 'workspace-quotas-tab.js',
  'workspace-collab-dispatch.js', 'workspace-collab-tree.js', 'workspace-collab-tab.js',
  'workspace-reviews-tab.js', 'workspace-provider-form.js', 'workspace-providers.js',
  'workspace-settings-items.js', 'workspace-settings-roles.js', 'workspace-settings-tab.js',
  'workspace-page.js', 'chat-enhancer.js'
]

/** 工作台页面依赖的注入模块（按注入顺序，不含扩展名）。 */
export const WORKSPACE_PAGE_MODULES: readonly string[] = ENHANCER_SCRIPT_FILES
  .filter((name) => name.startsWith('workspace-'))
  .map((name) => name.slice(0, -3))

export const BOOT_CALL_MARKER = '\n;globalThis.__orcaPowertoolsBoot &&'
const KEYWORDS_BEFORE_PAREN = new Set([
  'if', 'for', 'while', 'switch', 'catch', 'return', 'typeof', 'new', 'in', 'of', 'case', 'throw',
  'await', 'yield', 'else', 'do', 'function', 'delete', 'void', 'async'
])

function normalizeCodeSegment(segment: string, startsAtLineHead: boolean, endsBeforeQuote: boolean): string {
  const withoutComments = segment.replace(/[ \t]*\/\/[^\n]*/g, '')
  const lines = withoutComments.split('\n')
  return lines.map((line, idx) => {
    const keepIndent = idx > 0 || startsAtLineHead
    const match = keepIndent ? /^([ \t]*)(.*)$/.exec(line) : null
    const indent = match ? match[1] : ''
    let body = match ? match[2] : line
    if (idx < lines.length - 1 || !endsBeforeQuote) body = body.replace(/[ \t]+$/, '')
    body = body.replace(/[ \t]+(?=[,);])/g, '').replace(/[ \t]{2,}/g, ' ')
    body = body.replace(/([A-Za-z0-9_$]+)[ \t]+(?=\()/g, (full, word: string) =>
      KEYWORDS_BEFORE_PAREN.has(word) ? `${word} ` : word
    )
    return indent + body
  }).join('\n')
}

/** 规范化注入前导函数文本（剥除 TS 类型抹除遗留的填充空格，保持字符串字面量原样）。 */
export function canonicalizePreludeFn(source: string): string {
  const src = String(source || '').replace(/\r\n/g, '\n')
  let out = ''
  let i = 0
  let segStart = 0
  let segLineHead = true
  while (i < src.length) {
    const ch = src[i]
    if (ch === "'" || ch === '"' || ch === '`') {
      if (i > segStart) out += normalizeCodeSegment(src.slice(segStart, i), segLineHead, true)
      const quote = ch
      let j = i + 1
      while (j < src.length) {
        const c = src[j]
        if (c === '\\') { j += 2; continue }
        if (c === quote) { j += 1; break }
        j += 1
      }
      out += src.slice(i, j)
      segStart = j
      segLineHead = false
      i = j
      continue
    }
    i += 1
  }
  if (segStart < src.length) out += normalizeCodeSegment(src.slice(segStart), segLineHead, false)
  return out
}

export function buildWorkspacePrelude(): string {
  const rulesFn = canonicalizePreludeFn(createReviewTargetRules.toString())
  return `;globalThis.__orcaPtCopy = ${JSON.stringify(UI_COPY)};
globalThis.__orcaPtReviewTargets = (${rulesFn})(globalThis.__orcaPtCopy.reviewSend);`
}

export function extractLiveEnhancerBundle(scriptSource: string): string | null {
  const normalized = String(scriptSource || '').replace(/\r\n/g, '\n')
  if (!normalized.startsWith(';globalThis.__orcaPtCopy = ')) return null
  const markerIdx = normalized.indexOf(BOOT_CALL_MARKER)
  return markerIdx >= 0 ? normalized.slice(0, markerIdx) : normalized
}

export function hashEnhancerBundle(source: string): string {
  return createHash('sha256').update(String(source || '').replace(/\r\n/g, '\n')).digest('hex')
}

export async function loadEnhancerScriptBundle(enhancerScriptPath?: string): Promise<string> {
  if (enhancerScriptPath) return readFile(enhancerScriptPath, 'utf8')
  const here = path.dirname(fileURLToPath(import.meta.url))
  const pick = (name: string): string => {
    const rel = path.resolve(here, `../injected/${name}`)
    return existsSync(rel) ? rel : path.resolve(here, `injected/${name}`)
  }
  const files = ENHANCER_SCRIPT_FILES.map(pick).filter((p) => existsSync(p))
  return [buildWorkspacePrelude(), ...(await Promise.all(files.map((p) => readFile(p, 'utf8'))))].join('\n')
}

export const UNREGISTERED_CONTEXT_ERROR = '页面上下文未登记，请刷新 Orca 页面'

// 仅为给未登记上下文回复错误而读取调用 ID；不解析业务载荷，也不信任其中任何其他字段。
export function peekBindingCallId(rawPayload: unknown): string {
  if (typeof rawPayload !== 'string' || rawPayload.length > 1_000_000) return ''
  try {
    const env: unknown = JSON.parse(rawPayload)
    if (!env || typeof env !== 'object' || Array.isArray(env)) return ''
    const id = (env as { id?: unknown }).id
    return typeof id === 'string' && id.length > 0 && id.length <= 128 ? id : ''
  } catch {
    return ''
  }
}

export async function loadMainSurfaceBridgeCode(): Promise<string> {
  const here = path.dirname(fileURLToPath(import.meta.url))
  const rel = path.resolve(here, '../injected/composer-surface-bridge.js')
  const p = existsSync(rel) ? rel : path.resolve(here, 'injected/composer-surface-bridge.js')
  return existsSync(p) ? readFile(p, 'utf8') : ''
}

export async function installMainSurfaceBridge(session: AttachedSession, code: string): Promise<void> {
  if (!code) return
  const reg = (await sendCdpCommand(session, 'Page.addScriptToEvaluateOnNewDocument', { source: code })) as { identifier?: string } | undefined
  if (typeof reg?.identifier === 'string') session.mainScriptId = reg.identifier
  const res = (await sendCdpCommand(session, 'Runtime.evaluate', { expression: code, silent: true })) as {
    exceptionDetails?: { text?: string; exception?: { description?: string } }
  } | undefined
  if (res?.exceptionDetails) {
    throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text || '主世界桥接脚本执行异常')
  }
}

export async function removeMainSurfaceBridge(session: AttachedSession): Promise<void> {
  if (session.mainScriptId) {
    await sendCdpCommand(session, 'Page.removeScriptToEvaluateOnNewDocument', { identifier: session.mainScriptId }).catch(() => undefined)
  }
  await sendCdpCommand(session, 'Runtime.evaluate', {
    expression: 'globalThis.__orcaPtMainSurfaceBridge && globalThis.__orcaPtMainSurfaceBridge.dispose();',
    silent: true
  }).catch(() => undefined)
}

export function buildPublicConfigPayload(cfg: PowertoolsSettings, allowedRendererRoots?: string[], workspacePath?: string): Record<string, unknown> {
  return {
    enabled: cfg.enabled,
    claudeModelPicker: cfg.claudeModelPicker,
    pinnedComposerModels: cfg.pinnedComposerModels,
    sleekScrollbar: cfg.sleekScrollbar,
    autoExpandReasoning: cfg.autoExpandReasoning,
    progressOrb: cfg.progressOrb,
    progressOrbMotion: cfg.progressOrbMotion,
    composerSpeedPill: cfg.composerSpeedPill,
    statusBarQuotas: cfg.statusBarQuotas,
    hideIdleOfficialQuotas: cfg.hideIdleOfficialQuotas,
    effortRheostatStyle: cfg.effortRheostatStyle,
    effortRheostatSound: cfg.effortRheostatSound,
    composerContextRing: cfg.composerContextRing,
    composerQuotaRing: cfg.composerQuotaRing,
    composerIndicatorTone: cfg.composerIndicatorTone,
    composerIndicatorCompact: cfg.composerIndicatorCompact,
    selectionTranslateFab: cfg.selectionTranslateFab,
    translateConsent: cfg.translateConsent,
    autoTranslateReasoning: cfg.autoTranslateReasoning,
    targetLang: cfg.targetLang,
    translateMode: cfg.translateMode,
    workspacePath: workspacePath || '',
    allowedUrls: getAllowedRendererFileUrls(allowedRendererRoots)
  }
}

export function sendCdpCommand(session: AttachedSession, method: string, params?: Record<string, unknown>): Promise<unknown> {
  if (session.ws.readyState !== 1) return Promise.reject(new Error('CDP WebSocket 未连接'))
  const id = session.nextId++
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      if (session.pending.has(id)) {
        session.pending.delete(id)
        reject(new Error(`CDP 命令 ${method} 超时`))
      }
    }, 4500)
    session.pending.set(id, {
      resolve: (val) => { clearTimeout(timer); resolve(val) },
      reject: (err) => { clearTimeout(timer); reject(err) }
    })
    try {
      session.ws.send(JSON.stringify({ id, method, params: params ?? {} }))
    } catch (err) {
      session.pending.delete(id)
      clearTimeout(timer)
      reject(err instanceof Error ? err : new Error(String(err)))
    }
  })
}

export async function evalInIsolatedContext(
  session: AttachedSession,
  expression: string,
  options?: { contextId?: number; returnByValue?: boolean }
): Promise<unknown> {
  const targetCtx = options?.contextId ?? session.activeContextId
  if (!targetCtx) throw new Error('缺少隔离执行上下文 ID')
  const res = (await sendCdpCommand(session, 'Runtime.evaluate', {
    expression,
    contextId: targetCtx,
    silent: false,
    returnByValue: Boolean(options?.returnByValue)
  })) as { exceptionDetails?: { text?: string; exception?: { description?: string } }; result?: { value?: unknown } } | undefined
  if (res?.exceptionDetails) {
    throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text || '页面注入脚本执行异常')
  }
  return res?.result?.value
}

const RENDERER_PREFIXES = [['app.asar', 'out', 'renderer'], ['app.asar.unpacked', 'out', 'renderer'], ['out', 'renderer']] as const
const RENDERER_PAGES = ['index.html', 'popout.html', 'space.html'] as const

function getDefaultRendererRoots(): string[] {
  const roots = [path.resolve(path.dirname(process.execPath), 'resources')]
  if (process.env.LOCALAPPDATA) {
    roots.push(path.join(process.env.LOCALAPPDATA, 'Programs', 'orca', 'resources'))
  }
  return Array.from(new Set(roots.map((r) => path.resolve(r))))
}

function buildExactAllowedRendererPaths(allowedRoots?: string[]): string[] {
  const roots =
    allowedRoots && allowedRoots.length > 0
      ? allowedRoots.map((r) => path.resolve(r))
      : getDefaultRendererRoots()
  const out = new Set<string>()
  for (const root of roots) {
    for (const segs of RENDERER_PREFIXES) {
      for (const page of RENDERER_PAGES) {
        out.add(path.resolve(root, ...segs, page))
      }
    }
  }
  return Array.from(out)
}

export function getAllowedRendererFileUrls(allowedRoots?: string[]): string[] {
  return buildExactAllowedRendererPaths(allowedRoots).map((p) => pathToFileURL(p).href.toLowerCase())
}

export function isAllowedOrcaRendererUrl(rawUrl: string, allowedRoots?: string[]): boolean {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    return false
  }
  if (parsed.protocol !== 'file:') return false
  let fsPath: string
  try {
    fsPath = path.resolve(fileURLToPath(parsed)).toLowerCase()
  } catch {
    return false
  }
  const exactSet = new Set(buildExactAllowedRendererPaths(allowedRoots).map((p) => p.toLowerCase()))
  return exactSet.has(fsPath)
}

export interface CdpTargetInfo {
  id: string
  type: string
  url: string
  webSocketDebuggerUrl?: string
}

export function parseCdpTargetList(raw: unknown): CdpTargetInfo[] {
  if (!Array.isArray(raw)) throw new Error('CDP /json/list 响应必须是数组')
  return raw.filter((target: unknown): target is CdpTargetInfo => {
    if (!target || typeof target !== 'object') return false
    const prototype = Object.getPrototypeOf(target)
    if (prototype !== Object.prototype && prototype !== null) return false
    return 'id' in target && typeof target.id === 'string' && Boolean(target.id.trim())
      && 'type' in target && typeof target.type === 'string' && 'url' in target && typeof target.url === 'string'
      && (!('webSocketDebuggerUrl' in target) || target.webSocketDebuggerUrl === undefined || typeof target.webSocketDebuggerUrl === 'string')
  })
}

export function fetchLocalJson(url: string, timeoutMs = 2000, signal?: AbortSignal): Promise<unknown> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('CDP HTTP 请求已取消'))
      return
    }
    let settled = false
    const done = (fn: () => void): void => {
      if (settled) return
      settled = true
      clearTimeout(hardTimer)
      signal?.removeEventListener('abort', onAbort)
      fn()
    }

    const req = http.get(url, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)))
      res.once('aborted', () => done(() => reject(new Error('CDP HTTP 响应被中断'))))
      res.once('error', (err) => done(() => reject(err)))
      res.once('end', () => {
        if ((res.statusCode ?? 0) < 200 || (res.statusCode ?? 0) >= 300) {
          done(() => reject(new Error(`CDP HTTP ${res.statusCode}`)))
          return
        }
        try {
          const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
          done(() => resolve(parsed))
        } catch (err) {
          done(() => reject(err instanceof Error ? err : new Error(String(err))))
        }
      })
    })

    const onAbort = (): void => {
      req.destroy()
      done(() => reject(new Error('CDP HTTP 请求已中止')))
    }
    const hardTimer = setTimeout(() => {
      req.destroy()
      done(() => reject(new Error('CDP HTTP 总超时')))
    }, timeoutMs)

    signal?.addEventListener('abort', onAbort, { once: true })
    req.once('error', (err) => done(() => reject(err)))
  })
}
