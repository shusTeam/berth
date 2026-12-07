import { execFile } from 'node:child_process'
import net from 'node:net'
import { promisify } from 'node:util'
import { toStrictJson } from './json-safe.ts'
import type { ProxyMode, ProxyStatus } from './protocol.ts'
import {
  ProxyTransportError,
  sendDirect,
  sendViaConnectProxy,
  type HttpTextRequest,
  type HttpTextResponse
} from './proxy-transport.ts'

export { ProxyTransportError, type HttpTextRequest, type HttpTextResponse } from './proxy-transport.ts'

const execFileAsync = promisify(execFile)

export const DEFAULT_LOCAL_PROXY_PORTS = [7890, 7897, 10808, 10809, 2080, 8888] as const

export const ALLOWED_TRANSLATE_HOSTS = new Set<string>([
  'translate.googleapis.com',
  'edge.microsoft.com'
])

export interface ProxyProbeResult {
  proxyUrl: string
  tried: string[]
  source: 'env' | 'registry' | 'port-probe' | 'custom' | 'none'
}

export interface ProxyRequesterOptions {
  getConfig: () => { mode: ProxyMode; customProxyUrl: string }
  probePorts?: readonly number[]
  probeHosts?: readonly string[]
  probeTimeoutMs?: number
  probeCacheTtlMs?: number
  allowedHosts?: ReadonlySet<string>
  allowInsecureLoopbackForTest?: boolean
  caForTest?: string | Buffer
  mockMode?: boolean
  readRegistryProxy?: () => Promise<string>
  probeProxyPort?: (host: string, port: number, timeoutMs: number) => Promise<boolean>
}

function hasValidAuthorityPort(hostSection: string): boolean {
  const authority = hostSection.split(/[/?#]/, 1)[0].trim()
  if (!authority) return false
  if (authority.startsWith('[')) {
    const m = /^\[([^\[\]\s/?#@]+)\](?::([1-9]\d{0,4}))?$/.exec(authority)
    return Boolean(m && (!m[2] || Number(m[2]) <= 65535))
  }
  if (authority.includes('[') || authority.includes(']')) return false
  const colonIdx = authority.indexOf(':')
  if (colonIdx === -1) return true
  const host = authority.slice(0, colonIdx)
  const portStr = authority.slice(colonIdx + 1)
  return Boolean(host && /^[1-9]\d{0,4}$/.test(portStr) && Number(portStr) <= 65535)
}

export function redactProxyUrl(raw: string): string {
  const val = String(raw || '').trim()
  if (!val) return ''
  const schemeMatch = /^([a-z][a-z0-9+.-]*):\/\/([\s\S]*)$/i.exec(val)
  if (schemeMatch && schemeMatch[1].toLowerCase() !== 'http' && schemeMatch[1].toLowerCase() !== 'https') {
    return ''
  }
  const protocol = schemeMatch ? `${schemeMatch[1].toLowerCase()}:` : 'http:'
  const rest = (schemeMatch ? schemeMatch[2] : val).trim()
  const atIdx = rest.lastIndexOf('@')
  const hostSection = (atIdx !== -1 ? rest.slice(atIdx + 1) : rest).trim()
  if (!hostSection || /^[/?#@\s]/.test(hostSection) || !hasValidAuthorityPort(hostSection)) {
    return ''
  }
  try {
    const parsed = new URL(`${protocol}//${hostSection}`)
    if ((parsed.protocol === 'http:' || parsed.protocol === 'https:') && !parsed.username && !parsed.password && parsed.host) {
      return `${parsed.protocol}//${parsed.host}`
    }
  } catch {}
  return ''
}

export function hasProxyCredentials(raw: string): boolean {
  const val = String(raw || '').trim()
  if (!val) return false
  const candidate = /^[a-z][a-z0-9+.-]*:\/\//i.test(val) ? val : `http://${val}`
  try {
    const parsed = new URL(candidate)
    if (parsed.username || parsed.password) return true
  } catch {}
  return /:\/\/[^/@\s]+@|^[^/@\s:]+:[^/@\s]+@/i.test(val) || val.includes('@')
}

export function normalizeProxyUrl(raw: string): string {
  const trimmed = String(raw || '').trim()
  if (!trimmed) return ''
  const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`
  const schemeBody = withScheme.replace(/^https?:\/\//i, '')
  const bodyAt = schemeBody.lastIndexOf('@')
  const authorityPart = (bodyAt !== -1 ? schemeBody.slice(bodyAt + 1) : schemeBody).trim()
  let parsed: URL
  try {
    parsed = new URL(withScheme)
  } catch {
    throw new ProxyTransportError('PROXY_ERROR', '代理地址格式无效')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new ProxyTransportError('PROXY_ERROR', `暂不支持的代理协议: ${parsed.protocol}`)
  }
  if (trimmed.includes('@') && (parsed.pathname.includes('@') || parsed.search.includes('@') || parsed.hash.includes('@'))) {
    throw new ProxyTransportError('PROXY_ERROR', '代理鉴权信息包含未编码的保留分隔符')
  }
  if (!parsed.hostname || !hasValidAuthorityPort(authorityPart)) {
    throw new ProxyTransportError('PROXY_ERROR', '代理地址主机或端口格式无效')
  }
  return parsed.toString().replace(/\/$/, '')
}

function parseWindowsProxyServer(raw: string): string {
  const val = String(raw || '').trim()
  if (!val) return ''
  const entries = val.split(';').map((part) => part.trim()).filter(Boolean)
  for (const prefix of ['https=', 'http=']) {
    const found = entries.find((item) => item.toLowerCase().startsWith(prefix))
    if (found) return normalizeProxyUrl(found.slice(prefix.length))
  }
  const plain = entries.find((item) => !item.includes('='))
  return plain ? normalizeProxyUrl(plain) : ''
}

export async function readWindowsInternetProxy(signal?: AbortSignal): Promise<string> {
  if (process.platform !== 'win32') return ''
  if (signal?.aborted) throw new ProxyTransportError('NETWORK_ERROR', '代理探测已取消')
  try {
    const regKey = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'
    const { stdout } = await execFileAsync('reg', ['query', regKey], {
      timeout: 1500,
      windowsHide: true,
      signal
    })
    const enableMatch = /ProxyEnable\s+REG_DWORD\s+0x([0-9a-f]+)/i.exec(stdout)
    const enabled = enableMatch ? parseInt(enableMatch[1], 16) !== 0 : false
    if (!enabled) return ''
    const serverMatch = /ProxyServer\s+REG_SZ\s+([^\r\n]+)/i.exec(stdout)
    return serverMatch ? parseWindowsProxyServer(serverMatch[1]) : ''
  } catch (err) {
    if (signal?.aborted) throw new ProxyTransportError('NETWORK_ERROR', '代理探测已取消')
    return ''
  }
}

export function probeHttpConnectProxy(
  host: string,
  port: number,
  timeoutMs = 450,
  signal?: AbortSignal
): Promise<boolean> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve(false)
      return
    }
    const socket = net.connect({ host, port })
    let settled = false
    let buf = ''
    const finish = (ok: boolean): void => {
      if (settled) return
      settled = true
      signal?.removeEventListener('abort', onAbort)
      socket.destroy()
      resolve(ok)
    }
    const onAbort = (): void => finish(false)
    signal?.addEventListener('abort', onAbort, { once: true })
    socket.setTimeout(timeoutMs)
    socket.once('connect', () => {
      socket.write('CONNECT 127.0.0.1:9 HTTP/1.1\r\nHost: 127.0.0.1:9\r\n\r\n')
    })
    socket.on('data', (chunk) => {
      buf += chunk.toString('utf8')
      const lineEnd = buf.indexOf('\r\n')
      if (lineEnd !== -1) {
        const statusLine = buf.slice(0, lineEnd)
        finish(/^HTTP\/1\.[01]\s+(200|403|407|500|502|503|504)\b/i.test(statusLine))
      }
    })
    socket.once('timeout', () => finish(false))
    socket.once('error', () => finish(false))
    socket.once('end', () => finish(false))
  })
}

export async function detectAutoProxy(options?: {
  ports?: readonly number[]
  hosts?: readonly string[]
  timeoutMs?: number
  mockMode?: boolean
  env?: NodeJS.ProcessEnv
  signal?: AbortSignal
  readRegistryProxy?: (signal?: AbortSignal) => Promise<string>
  probeProxyPort?: (host: string, port: number, timeoutMs: number, signal?: AbortSignal) => Promise<boolean>
}): Promise<ProxyProbeResult> {
  if (options?.signal?.aborted) {
    throw new ProxyTransportError('NETWORK_ERROR', '代理探测已取消')
  }
  const tried: string[] = []
  const envMap = options?.env ?? process.env
  const envRaw =
    envMap.HTTPS_PROXY ||
    envMap.https_proxy ||
    envMap.HTTP_PROXY ||
    envMap.http_proxy ||
    envMap.ALL_PROXY ||
    envMap.all_proxy ||
    ''
  if (envRaw.trim()) {
    try {
      const normalized = normalizeProxyUrl(envRaw)
      if (normalized) {
        tried.push(`env:${redactProxyUrl(normalized)}`)
        return { proxyUrl: normalized, tried, source: 'env' }
      }
    } catch {
      tried.push('env:invalid')
    }
  }

  if (options?.mockMode) return { proxyUrl: '', tried, source: 'none' }

  const readReg = options?.readRegistryProxy ?? readWindowsInternetProxy
  try {
    const regProxy = await readReg(options?.signal)
    if (options?.signal?.aborted) {
      throw new ProxyTransportError('NETWORK_ERROR', '代理探测已取消')
    }
    if (regProxy) {
      tried.push(`registry:${redactProxyUrl(regProxy)}`)
      return { proxyUrl: regProxy, tried, source: 'registry' }
    }
  } catch (err) {
    if (options?.signal?.aborted) {
      throw err instanceof ProxyTransportError ? err : new ProxyTransportError('NETWORK_ERROR', '代理探测已取消')
    }
    tried.push('registry:unavailable')
  }

  if (options?.signal?.aborted) {
    throw new ProxyTransportError('NETWORK_ERROR', '代理探测已取消')
  }

  const hosts = options?.hosts ?? ['127.0.0.1']
  const ports = options?.ports ?? DEFAULT_LOCAL_PROXY_PORTS
  const timeoutMs = options?.timeoutMs ?? 450
  const probeFn = options?.probeProxyPort ?? probeHttpConnectProxy

  const candidates: Array<{ host: string; port: number; url: string }> = []
  for (const port of ports) {
    for (const host of hosts) {
      candidates.push({ host, port, url: `http://${host}:${port}` })
    }
  }

  const results = await Promise.all(
    candidates.map(async (item) => ({
      ...item,
      reachable: await probeFn(item.host, item.port, timeoutMs, options?.signal)
    }))
  )
  if (options?.signal?.aborted) {
    throw new ProxyTransportError('NETWORK_ERROR', '代理探测已取消')
  }
  for (const item of results) {
    tried.push(`${item.url}:${item.reachable ? 'connect-ok' : 'unavailable'}`)
  }
  const hit = results.find((item) => item.reachable)
  return hit ? { proxyUrl: hit.url, tried, source: 'port-probe' } : { proxyUrl: '', tried, source: 'none' }
}

function validateTargetUrl(
  url: URL,
  options: { allowedHosts?: ReadonlySet<string>; allowInsecureLoopbackForTest?: boolean },
  initialOrigin?: string
): void {
  const host = url.hostname.toLowerCase()
  const list = options.allowedHosts ?? ALLOWED_TRANSLATE_HOSTS
  if (!list.has(host)) {
    throw new ProxyTransportError('NETWORK_ERROR', `不允许请求目标域名: ${host}`)
  }

  const isLoopback = host === '127.0.0.1' || host === 'localhost'
  const allowHttpLoopback = Boolean(options.allowInsecureLoopbackForTest && isLoopback)

  if (url.protocol !== 'https:' && !allowHttpLoopback) {
    throw new ProxyTransportError('NETWORK_ERROR', '翻译请求仅允许使用 HTTPS 加密连接')
  }
  if (url.protocol === 'https:' && url.port && url.port !== '443' && !allowHttpLoopback) {
    throw new ProxyTransportError('NETWORK_ERROR', `不允许非标准 HTTPS 端口: ${url.port}`)
  }
  if (initialOrigin && url.origin !== initialOrigin) {
    throw new ProxyTransportError('NETWORK_ERROR', `已拦截跨源或降级重定向 (${url.origin} !== ${initialOrigin})`)
  }
}

export function createProxyRequester(options: ProxyRequesterOptions) {
  let cachedAuto: { result: ProxyProbeResult; expiresAt: number } | null = null
  let lastStatus: ProxyStatus = { mode: 'auto', effectiveProxy: '', customProxyUrl: '', probeTried: [] }

  async function resolveProxy(forceProbe = false, signal?: AbortSignal): Promise<ProxyProbeResult> {
    if (signal?.aborted) {
      throw new ProxyTransportError('NETWORK_ERROR', '代理探测已取消')
    }
    const cfg = options.getConfig()
    const redactedCustom = cfg.customProxyUrl ? redactProxyUrl(cfg.customProxyUrl) : ''
    if (cfg.mode === 'direct') {
      lastStatus = { mode: 'direct', effectiveProxy: '', customProxyUrl: redactedCustom, probeTried: ['direct'] }
      return { proxyUrl: '', tried: ['direct'], source: 'none' }
    }

    if (cfg.mode === 'custom') {
      const normalized = normalizeProxyUrl(cfg.customProxyUrl)
      if (!normalized) {
        const msg = '已选择自定义代理，但尚未填写代理地址'
        lastStatus = { mode: 'custom', effectiveProxy: '', customProxyUrl: '', probeTried: ['custom:empty'], lastError: msg }
        throw new ProxyTransportError('PROXY_ERROR', msg)
      }
      const safeUrl = redactProxyUrl(normalized)
      lastStatus = { mode: 'custom', effectiveProxy: safeUrl, customProxyUrl: safeUrl, probeTried: [`custom:${safeUrl}`] }
      return { proxyUrl: normalized, tried: [`custom:${safeUrl}`], source: 'custom' }
    }

    const ttl = options.probeCacheTtlMs ?? 15000
    if (!forceProbe && cachedAuto && cachedAuto.expiresAt > Date.now()) return cachedAuto.result
    const probe = await detectAutoProxy({
      ports: options.probePorts,
      hosts: options.probeHosts,
      timeoutMs: options.probeTimeoutMs,
      mockMode: options.mockMode,
      signal,
      readRegistryProxy: options.readRegistryProxy,
      probeProxyPort: options.probeProxyPort
    })
    if (!signal?.aborted) {
      cachedAuto = { result: probe, expiresAt: Date.now() + ttl }
    }
    lastStatus = {
      mode: 'auto',
      effectiveProxy: redactProxyUrl(probe.proxyUrl),
      customProxyUrl: redactedCustom,
      probeTried: probe.tried
    }
    return probe
  }

  async function requestText(reqOptions: HttpTextRequest): Promise<HttpTextResponse> {
    if (options.mockMode) {
      throw new ProxyTransportError('NETWORK_ERROR', '模拟模式下禁止发出真实翻译网络请求')
    }
    if (reqOptions.signal?.aborted) {
      throw new ProxyTransportError('NETWORK_ERROR', '翻译请求已取消')
    }

    const initialUrl = new URL(reqOptions.url)
    validateTargetUrl(initialUrl, options)

    let currentUrl = initialUrl
    const resolved = await resolveProxy(false, reqOptions.signal)
    for (let hop = 0; hop <= 3; hop += 1) {
      let response: HttpTextResponse
      try {
        response = resolved.proxyUrl
          ? await sendViaConnectProxy(currentUrl, new URL(resolved.proxyUrl), reqOptions, options.caForTest)
          : await sendDirect(currentUrl, reqOptions, options.caForTest)
      } catch (err) {
        const cfg = options.getConfig()
        const msg = err instanceof Error ? err.message : String(err)
        lastStatus = {
          mode: cfg.mode,
          effectiveProxy: redactProxyUrl(resolved.proxyUrl),
          customProxyUrl: redactProxyUrl(cfg.customProxyUrl),
          probeTried: resolved.tried,
          lastError: redactProxyUrl(msg)
        }
        throw err
      }

      if (response.status >= 300 && response.status < 400 && response.headers.location) {
        if (reqOptions.method === 'POST' && response.status !== 307 && response.status !== 308) {
          throw new ProxyTransportError('NETWORK_ERROR', `已拦截非保方法的 POST 重定向 (HTTP ${response.status})`)
        }
        const nextUrl = new URL(response.headers.location, currentUrl)
        validateTargetUrl(nextUrl, options, initialUrl.origin)
        currentUrl = nextUrl
        continue
      }

      lastStatus = {
        mode: options.getConfig().mode,
        effectiveProxy: redactProxyUrl(resolved.proxyUrl),
        customProxyUrl: redactProxyUrl(options.getConfig().customProxyUrl),
        probeTried: resolved.tried
      }
      return response
    }

    throw new ProxyTransportError('NETWORK_ERROR', '翻译请求重定向次数过多')
  }

  return {
    requestText,
    async inspectStatus(forceProbe = false): Promise<ProxyStatus> {
      try {
        await resolveProxy(forceProbe)
      } catch (err) {
        const cfg = options.getConfig()
        const msg = err instanceof Error ? err.message : String(err)
        lastStatus = {
          mode: cfg.mode,
          effectiveProxy: '',
          customProxyUrl: redactProxyUrl(cfg.customProxyUrl),
          probeTried: lastStatus.probeTried,
          lastError: redactProxyUrl(msg)
        }
      }
      return toStrictJson({ ...lastStatus, probeTried: [...lastStatus.probeTried] })
    },
    invalidateCache(): void {
      cachedAuto = null
    }
  }
}
