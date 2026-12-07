import http from 'node:http'
import https from 'node:https'
import net from 'node:net'
import tls from 'node:tls'

export class ProxyTransportError extends Error {
  readonly code: 'PROXY_ERROR' | 'NETWORK_ERROR'
  constructor(code: 'PROXY_ERROR' | 'NETWORK_ERROR', message: string) {
    super(message)
    this.code = code
  }
}

export interface HttpTextRequest {
  url: string
  method: 'GET' | 'POST'
  headers?: Record<string, string>
  body?: string
  timeoutMs?: number
  signal?: AbortSignal
}

export interface HttpTextResponse {
  status: number
  headers: Record<string, string>
  body: string
}

function flattenHeaders(raw: http.IncomingHttpHeaders): Record<string, string> {
  const flat: Record<string, string> = {}
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === 'string') flat[k.toLowerCase()] = v
    else if (Array.isArray(v)) flat[k.toLowerCase()] = v.join(', ')
  }
  return flat
}

export function sendViaConnectProxy(
  targetUrl: URL,
  proxyUrl: URL,
  reqOptions: HttpTextRequest,
  caForTest?: string | Buffer
): Promise<HttpTextResponse> {
  return new Promise((resolve, reject) => {
    let settled = false
    const cleanupFns: Array<() => void> = []
    const timeoutMs = reqOptions.timeoutMs ?? 12000

    const fail = (err: Error): void => {
      if (settled) return
      settled = true
      for (const fn of cleanupFns) {
        try {
          fn()
        } catch {}
      }
      reject(err)
    }

    if (reqOptions.signal?.aborted) {
      fail(new ProxyTransportError('NETWORK_ERROR', '请求已取消'))
      return
    }

    const proxyPort = proxyUrl.port ? Number(proxyUrl.port) : proxyUrl.protocol === 'https:' ? 443 : 80
    const targetPort = targetUrl.port ? Number(targetUrl.port) : targetUrl.protocol === 'https:' ? 443 : 80
    const authority = `${targetUrl.hostname}:${targetPort}`

    const connectHeaders: Record<string, string> = { Host: authority }
    if (proxyUrl.username || proxyUrl.password) {
      const creds = `${decodeURIComponent(proxyUrl.username)}:${decodeURIComponent(proxyUrl.password)}`
      connectHeaders['Proxy-Authorization'] = `Basic ${Buffer.from(creds).toString('base64')}`
    }

    const proxyTransport = proxyUrl.protocol === 'https:' ? https : http
    const connectReq = proxyTransport.request({
      host: proxyUrl.hostname,
      port: proxyPort,
      method: 'CONNECT',
      path: authority,
      headers: connectHeaders,
      timeout: timeoutMs
    })
    cleanupFns.push(() => connectReq.destroy())

    const onAbort = (): void => fail(new ProxyTransportError('NETWORK_ERROR', '翻译请求已中止'))
    if (reqOptions.signal) {
      reqOptions.signal.addEventListener('abort', onAbort, { once: true })
      cleanupFns.push(() => reqOptions.signal?.removeEventListener('abort', onAbort))
    }

    connectReq.once('timeout', () => fail(new ProxyTransportError('PROXY_ERROR', `连接代理 ${proxyUrl.host} 超时`)))
    connectReq.once('error', (err) => fail(new ProxyTransportError('PROXY_ERROR', `连接代理 ${proxyUrl.host} 失败: ${err.message}`)))

    connectReq.once('connect', (res, socket, head) => {
      cleanupFns.push(() => socket.destroy())
      if (res.statusCode !== 200) {
        fail(new ProxyTransportError('PROXY_ERROR', `代理隧道建立失败 (HTTP ${res.statusCode ?? 'unknown'})`))
        return
      }
      if (head && head.length > 0) socket.unshift(head)

      let transportSocket: net.Socket | tls.TLSSocket = socket
      if (targetUrl.protocol === 'https:') {
        const tlsOpts: tls.ConnectionOptions = {
          socket,
          servername: targetUrl.hostname,
          ALPNProtocols: ['http/1.1']
        }
        if (caForTest) tlsOpts.ca = caForTest
        const tlsSocket = tls.connect(tlsOpts)
        tlsSocket.once('error', (err) => fail(new ProxyTransportError('PROXY_ERROR', `代理 TLS 握手失败: ${err.message}`)))
        cleanupFns.push(() => tlsSocket.destroy())
        transportSocket = tlsSocket
      }

      const headers: Record<string, string> = {
        Host: targetUrl.host,
        Connection: 'close',
        ...(reqOptions.headers || {})
      }
      if (reqOptions.body !== undefined && !headers['Content-Length']) {
        headers['Content-Length'] = String(Buffer.byteLength(reqOptions.body, 'utf8'))
      }

      const targetReq = http.request({
        hostname: targetUrl.hostname,
        port: targetPort,
        path: `${targetUrl.pathname}${targetUrl.search}`,
        method: reqOptions.method,
        headers,
        createConnection: () => transportSocket
      })
      cleanupFns.push(() => targetReq.destroy())
      targetReq.setTimeout(timeoutMs, () => fail(new ProxyTransportError('NETWORK_ERROR', `经代理请求 ${targetUrl.hostname} 超时`)))
      targetReq.once('error', (err) => fail(new ProxyTransportError('PROXY_ERROR', `经代理发送请求失败: ${err.message}`)))
      targetReq.once('response', (upstreamRes) => {
        const chunks: Buffer[] = []
        upstreamRes.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)))
        upstreamRes.once('aborted', () => fail(new ProxyTransportError('PROXY_ERROR', '代理连接被提前关闭')))
        upstreamRes.once('end', () => {
          if (settled) return
          settled = true
          for (const fn of cleanupFns) {
            try {
              fn()
            } catch {}
          }
          resolve({
            status: upstreamRes.statusCode ?? 0,
            headers: flattenHeaders(upstreamRes.headers),
            body: Buffer.concat(chunks).toString('utf8')
          })
        })
      })

      if (reqOptions.body !== undefined) targetReq.write(reqOptions.body)
      targetReq.end()
    })

    connectReq.end()
  })
}

export function sendDirect(
  targetUrl: URL,
  reqOptions: HttpTextRequest,
  caForTest?: string | Buffer
): Promise<HttpTextResponse> {
  return new Promise((resolve, reject) => {
    let settled = false
    const timeoutMs = reqOptions.timeoutMs ?? 12000
    const lib = targetUrl.protocol === 'https:' ? https : http

    const fail = (err: Error): void => {
      if (settled) return
      settled = true
      reject(err)
    }
    if (reqOptions.signal?.aborted) {
      fail(new ProxyTransportError('NETWORK_ERROR', '请求已取消'))
      return
    }

    const headers: Record<string, string> = { ...(reqOptions.headers || {}) }
    if (reqOptions.body !== undefined && !headers['Content-Length']) {
      headers['Content-Length'] = String(Buffer.byteLength(reqOptions.body, 'utf8'))
    }

    const req = lib.request(
      {
        hostname: targetUrl.hostname,
        port: targetUrl.port ? Number(targetUrl.port) : undefined,
        path: `${targetUrl.pathname}${targetUrl.search}`,
        method: reqOptions.method,
        headers,
        timeout: timeoutMs,
        ...(targetUrl.protocol === 'https:' && caForTest ? { ca: caForTest } : {})
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)))
        res.once('aborted', () => fail(new ProxyTransportError('NETWORK_ERROR', '直连请求被服务端中断')))
        res.once('end', () => {
          if (settled) return
          settled = true
          resolve({
            status: res.statusCode ?? 0,
            headers: flattenHeaders(res.headers),
            body: Buffer.concat(chunks).toString('utf8')
          })
        })
      }
    )

    const onAbort = (): void => {
      req.destroy()
      fail(new ProxyTransportError('NETWORK_ERROR', '请求已中止'))
    }
    if (reqOptions.signal) reqOptions.signal.addEventListener('abort', onAbort, { once: true })
    req.once('timeout', () => {
      req.destroy()
      fail(new ProxyTransportError('NETWORK_ERROR', `直连请求 ${targetUrl.hostname} 超时`))
    })
    req.once('error', (err) => fail(new ProxyTransportError('NETWORK_ERROR', `直连请求失败: ${err.message}`)))
    if (reqOptions.body !== undefined) req.write(reqOptions.body)
    req.end()
  })
}
