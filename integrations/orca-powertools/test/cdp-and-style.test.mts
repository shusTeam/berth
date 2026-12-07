import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  createCdpBridge,
  ISOLATED_WORLD_NAME,
  isAllowedOrcaRendererUrl
} from '../src/cdp-client.ts'
import { createMorphController, createMorphIcon, interpolateMorphPath } from '../src/morph-icons.ts'
import { DEFAULT_SETTINGS } from '../src/protocol.ts'
import { registerWorkerPanelHandlers } from '../src/worker-bindings.ts'

const PLUGIN_ROOT = path.resolve(import.meta.dirname, '..')
const WORKSPACE_PAGE_TABS = ['overview', 'quotas', 'collab', 'providers', 'settings'] as const

test('工作台 RPC 只接受规范页签，拒绝旧别名和非对象载荷', async () => {
  const handlers = new Map<string, (input: unknown) => Promise<unknown>>()
  const opened: unknown[] = []
  const orca = { panels: { handle(name: string, fn: (input: unknown) => Promise<unknown>) { handlers.set(name, fn); return { dispose() {} } } } }
  const ctx = { disposables: [], collaboration: {}, openWorkspacePage: async (tab: unknown) => { opened.push(tab); return true } }
  registerWorkerPanelHandlers(orca as Parameters<typeof registerWorkerPanelHandlers>[0], ctx as Parameters<typeof registerWorkerPanelHandlers>[1])
  const open = handlers.get('workspacePage.open')!
  for (const tab of WORKSPACE_PAGE_TABS) assert.deepEqual(await open({ tab }), { ok: true, opened: true })
  for (const input of [{ tab: 'reviews' }, { tab: 'translate' }, { tab: 'appearance' }, { tab: 'telemetry' }, { tab: null }, 'settings', false, 0, null, []]) {
    assert.deepEqual(await open(input), { ok: false, opened: false })
  }
  assert.deepEqual(opened, WORKSPACE_PAGE_TABS)
})

function encodeWsTextFrame(payload: string): Buffer {
  const buf = Buffer.from(payload, 'utf8')
  const len = buf.length
  if (len < 126) return Buffer.concat([Buffer.from([0x81, len]), buf])
  const header = Buffer.alloc(4)
  header[0] = 0x81
  header[1] = 126
  header.writeUInt16BE(len, 2)
  return Buffer.concat([header, buf])
}

function decodeWsClientFrames(chunk: Buffer): { messages: string[]; closeRequested: boolean; consumed: number } {
  const messages: string[] = []
  let closeRequested = false
  let offset = 0
  while (offset + 2 <= chunk.length) {
    const opcode = chunk[offset] & 0x0f
    const second = chunk[offset + 1]
    const masked = (second & 0x80) !== 0
    let len = second & 0x7f
    let pos = offset + 2
    if (len === 126) {
      if (pos + 2 > chunk.length) break
      len = chunk.readUInt16BE(pos)
      pos += 2
    } else if (len === 127) {
      if (pos + 8 > chunk.length) break
      len = Number(chunk.readBigUInt64BE(pos))
      pos += 8
    }
    const maskBytes = masked ? chunk.subarray(pos, pos + 4) : null
    if (masked) pos += 4
    if (pos + len > chunk.length) break
    const payload = Buffer.from(chunk.subarray(pos, pos + len))
    if (maskBytes) {
      for (let i = 0; i < payload.length; i += 1) payload[i] ^= maskBytes[i % 4]
    }
    if (opcode === 0x08) closeRequested = true
    else if (opcode === 0x01) messages.push(payload.toString('utf8'))
    offset = pos + len
  }
  return { messages, closeRequested, consumed: offset }
}

test('isAllowedOrcaRendererUrl permits only exact Orca renderer entries under allowed resource root', () => {
  const roots = ['C:\\Program Files\\Orca\\resources']
  assert.equal(
    isAllowedOrcaRendererUrl('file:///C:/Program%20Files/Orca/resources/app.asar/out/renderer/index.html', roots),
    true
  )
  assert.equal(
    isAllowedOrcaRendererUrl('file:///C:/Program%20Files/Orca/resources/app.asar/out/renderer/popout.html', roots),
    true
  )
  assert.equal(
    isAllowedOrcaRendererUrl('file:///C:/Program%20Files/Orca/resources/nested/out/renderer/index.html', roots),
    false
  )
  assert.equal(isAllowedOrcaRendererUrl('https://evil.com/out/renderer/index.html', roots), false)
  assert.equal(isAllowedOrcaRendererUrl('file:///C:/Program%20Files/Orca/other/out/renderer/index.html', roots), false)
  assert.equal(isAllowedOrcaRendererUrl('file:///C:/Temp/out/renderer/index.html', roots), false)
})

test('CDP bridge tracks mountedCount, rejects mismatched WS port & grantConsent, and tears down on navigation', async () => {
  const receivedCalls: Array<{ method: string; params: Record<string, unknown> }> = []
  const wsSockets = new Set<net.Socket>()
  let simulateEvalException = false
  let emitMounted = false
  let latestSocket: net.Socket | null = null

  const server = http.createServer((req, res) => {
    const addr = server.address() as net.AddressInfo
    if (req.url === '/json/list') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(
        JSON.stringify([
          {
            id: 'untrusted',
            type: 'page',
            url: 'https://evil.example/out/renderer/index.html',
            webSocketDebuggerUrl: `ws://127.0.0.1:${addr.port}/devtools/page/untrusted`
          },
          {
            id: 'wrong-port',
            type: 'page',
            url: 'file:///C:/OrcaTest/resources/app.asar/out/renderer/index.html',
            webSocketDebuggerUrl: `ws://127.0.0.1:${addr.port + 1}/devtools/page/wrong-port`
          },
          {
            id: 'trusted',
            type: 'page',
            url: 'file:///C:/OrcaTest/resources/app.asar/out/renderer/index.html',
            webSocketDebuggerUrl: `ws://127.0.0.1:${addr.port}/devtools/page/trusted`
          }
        ])
      )
      return
    }
    res.writeHead(404).end()
  })

  server.on('upgrade', (_req, socket) => {
    const key = _req.headers['sec-websocket-key']
    const accept = createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64')
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`
    )
    wsSockets.add(socket)
    latestSocket = socket
    socket.once('close', () => wsSockets.delete(socket))
    let rxBuffer = Buffer.alloc(0)

    socket.on('data', (chunk) => {
      rxBuffer = Buffer.concat([rxBuffer, chunk])
      const { messages: msgs, closeRequested, consumed } = decodeWsClientFrames(rxBuffer)
      if (consumed > 0) rxBuffer = rxBuffer.subarray(consumed)
      if (closeRequested) {
        socket.end()
        return
      }

      for (const raw of msgs) {
        const msg = JSON.parse(raw) as { id: number; method: string; params?: Record<string, unknown> }
        receivedCalls.push({ method: msg.method, params: msg.params ?? {} })

        if (msg.method === 'Page.getFrameTree') {
          socket.write(
            encodeWsTextFrame(
              JSON.stringify({
                id: msg.id,
                result: {
                  frameTree: {
                    frame: { id: 'frame-top', url: 'file:///C:/OrcaTest/resources/app.asar/out/renderer/index.html' }
                  }
                }
              })
            )
          )
          continue
        }
        if (msg.method === 'Page.createIsolatedWorld') {
          socket.write(encodeWsTextFrame(JSON.stringify({ id: msg.id, result: { executionContextId: 77 } })))
          continue
        }
        if (msg.method === 'Page.addScriptToEvaluateOnNewDocument') {
          socket.write(encodeWsTextFrame(JSON.stringify({ id: msg.id, result: { identifier: 'script-77' } })))
          continue
        }
        if (msg.method === 'Runtime.evaluate' && simulateEvalException) {
          socket.write(
            encodeWsTextFrame(JSON.stringify({ id: msg.id, result: { exceptionDetails: { text: 'Simulated boot error' } } }))
          )
          continue
        }
        const expr = String(msg.params?.expression || '')
        if (msg.method === 'Runtime.evaluate' && !expr.includes('__orcaPowertoolsBoot') && (expr.includes('sortable-tab') || expr.includes('__orcaPowertoolsOpenPage'))) {
          socket.write(encodeWsTextFrame(JSON.stringify({ id: msg.id, result: { result: { value: true } } })))
          continue
        }
        socket.write(encodeWsTextFrame(JSON.stringify({ id: msg.id, result: {} })))

        if (msg.method === 'Runtime.evaluate' && String(msg.params?.expression || '').includes('__orcaPowertoolsBoot')) {
          socket.write(
            encodeWsTextFrame(
              JSON.stringify({
                method: 'Runtime.bindingCalled',
                params: {
                  name: '__orcaPowertoolsHost',
                  executionContextId: 1,
                  payload: JSON.stringify({ id: 'bad-ctx', op: 'translate', payload: { text: 'spoofed' } })
                }
              })
            )
          )
          socket.write(
            encodeWsTextFrame(
              JSON.stringify({
                method: 'Runtime.bindingCalled',
                params: {
                  name: '__orcaPowertoolsHost',
                  executionContextId: 77,
                  payload: JSON.stringify({ id: 'bad-op', op: 'grantConsent', payload: {} })
                }
              })
            )
          )
          if (emitMounted) {
            socket.write(
              encodeWsTextFrame(
                JSON.stringify({
                  method: 'Runtime.bindingCalled',
                  params: {
                    name: '__orcaPowertoolsHost',
                    executionContextId: 77,
                    payload: JSON.stringify({ id: 'mount-1', op: 'mounted', payload: {} })
                  }
                })
              )
            )
          }
          socket.write(
            encodeWsTextFrame(
              JSON.stringify({
                method: 'Runtime.bindingCalled',
                params: {
                  name: '__orcaPowertoolsHost',
                  executionContextId: 77,
                  payload: JSON.stringify({ id: 'good-1', op: 'translate', payload: { text: 'Check lockfile' } })
                }
              })
            )
          )
          socket.write(
            encodeWsTextFrame(
              JSON.stringify({
                method: 'Runtime.bindingCalled',
                params: {
                  name: '__orcaPowertoolsHost',
                  executionContextId: 77,
                  payload: JSON.stringify({ id: 'tab-1', op: 'focusAgentTab', payload: { sessionId: 'sess-99', dispatchId: 'ctx_99', title: '子代理卡片' } })
                }
              })
            )
          )
          socket.write(
            encodeWsTextFrame(
              JSON.stringify({
                method: 'Runtime.bindingCalled',
                params: {
                  name: '__orcaPowertoolsHost',
                  executionContextId: 77,
                  payload: JSON.stringify({ id: 'rpc-1', op: 'getFullState', payload: {} })
                }
              })
            )
          )
          for (const op of ['providers.test', 'providers.reorder']) {
            socket.write(
              encodeWsTextFrame(
                JSON.stringify({
                  method: 'Runtime.bindingCalled',
                  params: { name: '__orcaPowertoolsHost', executionContextId: 77, payload: JSON.stringify({ id: `rpc-${op}`, op, payload: {} }) }
                })
              )
            )
          }
        }
      }
    })
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const addr = server.address() as net.AddressInfo
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'orca-pt-cdp-'))
  const activePortFile = path.join(tmpDir, 'DevToolsActivePort')
  writeFileSync(activePortFile, `${addr.port}\n/devtools/browser/test\n`, 'utf8')

  const translatedInputs: string[] = []
  const focusedTabPayloads: Array<{ sessionId?: string; dispatchId?: string; title?: string }> = []
  const pageRpcCalls: Array<{ op: string; payload: Record<string, unknown> }> = []
  let capturedTranslateSignal: AbortSignal | undefined
  let detachedCount = 0
  const bridge = createCdpBridge({
    getSettings: () => ({ ...DEFAULT_SETTINGS, translateConsent: true }),
    onTranslateRequest: async (p, signal) => {
      translatedInputs.push(p.text)
      capturedTranslateSignal = signal
      return { ok: true, translatedText: '检查锁文件', engineUsed: 'google' }
    },
    onOpenOverview: () => {},
    onOpenReviewPanel: () => {},
    onFocusAgentTab: async (p) => { focusedTabPayloads.push(p); return { ok: true } },
    onAllPagesDetached: () => { detachedCount += 1 },
    onPageRpc: async (op, payload) => { pageRpcCalls.push({ op, payload }); return { ok: true } },
    inspectShortcuts: async () => ({ patched: false, hasFixedPort: false, fixedPorts: [], paths: [] }),
    log: () => {},
    mockMode: true,
    activePortFilePath: activePortFile,
    allowedRendererRoots: ['C:/OrcaTest/resources']
  })

  try {
    await bridge.start()
    await new Promise((r) => setTimeout(r, 120))

    // Attached target without mounted binding must report connected=false & mountedCount=0
    const unmountedStatus = await bridge.getStatus()
    assert.equal(unmountedStatus.pageCount, 1)
    assert.equal(unmountedStatus.mountedCount, 0)
    assert.equal(unmountedStatus.connected, false)

    await bridge.stop()
    assert.equal(detachedCount, 1)
    emitMounted = true
    await bridge.start()
    await new Promise((r) => setTimeout(r, 120))

    const addBinding = receivedCalls.find((c) => c.method === 'Runtime.addBinding')
    assert.equal(addBinding?.params.executionContextName, ISOLATED_WORLD_NAME)
    assert.equal(translatedInputs.includes('spoofed'), false)
    assert.equal(focusedTabPayloads.at(-1)?.sessionId, 'sess-99')
    assert.equal(focusedTabPayloads.at(-1)?.dispatchId, 'ctx_99')

    const status = await bridge.getStatus()
    assert.equal(status.connected, true)
    assert.equal(status.mountedCount, 1)
    assert.equal(status.pageCount, 1)
    const resFocus = await bridge.focusSessionTab({ sessionId: 'sess-tab-1', title: '子任务' })
    assert.equal(resFocus, true)
    assert.equal(pageRpcCalls.some((c) => c.op === 'getFullState'), true)
    assert.equal(pageRpcCalls.some((c) => c.op === 'grantConsent'), false)
    const badOpReply = receivedCalls.find(
      (c) => c.method === 'Runtime.evaluate' && String(c.params?.expression || '').includes('"bad-op"')
    )
    assert.match(String(badOpReply?.params?.expression || ''), /禁止或未声明的操作/)
    // Unregistered context: never routed to handlers, but the waiting page call gets an explicit error reply in its own context
    const badCtxReply = receivedCalls.find(
      (c) => c.method === 'Runtime.evaluate' && String(c.params?.expression || '').includes('"bad-ctx"')
    )
    assert.equal(badCtxReply?.params?.contextId, 1)
    assert.match(String(badCtxReply?.params?.expression || ''), /页面上下文未登记，请刷新 Orca 页面/)
    assert.equal(pageRpcCalls.some((c) => c.op === 'providers.test'), true)
    assert.equal(pageRpcCalls.some((c) => c.op === 'providers.reorder'), true)
    for (const tab of WORKSPACE_PAGE_TABS) {
      assert.equal(await bridge.openWorkspacePage(tab), true)
      assert.equal(receivedCalls.at(-1)?.params.expression, `Boolean(globalThis.__orcaPowertoolsOpenPage?.(${JSON.stringify(tab)}, {}))`)
    }
    assert.equal(await bridge.openWorkspacePage('settings', { category: 'translate', action: 'manualTranslate' }), true)
    assert.equal(receivedCalls.at(-1)?.params.expression,
      'Boolean(globalThis.__orcaPowertoolsOpenPage?.("settings", {"category":"translate","action":"manualTranslate"}))')

    // Navigating top frame away from allowed renderer URL must tear down session and abort translate signal
    assert.equal(capturedTranslateSignal?.aborted, false)
    latestSocket?.write(
      encodeWsTextFrame(
        JSON.stringify({
          method: 'Page.frameNavigated',
          params: { frame: { id: 'frame-top', url: 'https://evil.example/hijack' } }
        })
      )
    )
    await new Promise((r) => setTimeout(r, 80))
    const afterNav = await bridge.getStatus()
    assert.equal(afterNav.connected, false)
    assert.equal(afterNav.pageCount, 0)
    assert.equal(capturedTranslateSignal?.aborted, true)
    assert.equal(detachedCount, 2)

    await bridge.stop()
    assert.equal(receivedCalls.some((c) => c.method === 'Page.removeScriptToEvaluateOnNewDocument'), true)
    assert.equal(receivedCalls.some((c) => c.method === 'Runtime.removeBinding'), true)

    simulateEvalException = true
    await bridge.start()
    const failedStatus = await bridge.getStatus()
    assert.equal(failedStatus.connected, false)
    assert.match(failedStatus.lastError || '', /Simulated boot error/)
    await bridge.stop()
  } finally {
    for (const s of wsSockets) s.destroy()
    server.closeAllConnections?.()
    server.close()
    rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('panel components export cleanly and createMorphController supports mid-animation reversal', async () => {
  const panelHtml = readFileSync(path.join(PLUGIN_ROOT, 'panel.html'), 'utf8')
  const panelSrc = readFileSync(path.join(PLUGIN_ROOT, 'src', 'panel.ts'), 'utf8')
  const ovSrc = readFileSync(path.join(PLUGIN_ROOT, 'src', 'panel-overview-tab.ts'), 'utf8')
  assert.equal(panelHtml.includes('./src/panel.css'), true)
  assert.equal(panelHtml.includes('./src/panel.ts'), true)
  assert.equal(/export\s+function\s+bootstrapHtmlPanel\b/.test(panelSrc), true)
  assert.equal(/export\s+function\s+createOverviewView\b/.test(ovSrc), true)
  assert.equal(panelSrc.includes("['overview', '概览'], ['quota', '额度'], ['review', '审查']"), true)
  assert.match(panelSrc, /review: 'collab', quota: 'quotas'/)
  assert.match(panelSrc, /openWorkspace\('settings'\)/)

  const prevDoc = (globalThis as { document?: unknown }).document
  const prevWin = (globalThis as { window?: unknown }).window
  const prevRaf = (globalThis as { requestAnimationFrame?: unknown }).requestAnimationFrame
  const prevCancelRaf = (globalThis as { cancelAnimationFrame?: unknown }).cancelAnimationFrame

  const attrs = new Map<string, string>()
  const makeFakeEl = (tag: string) => ({
    tag,
    attrs,
    classList: { add: () => {} },
    style: { setProperty: () => {} },
    setAttribute(k: string, v: string) {
      attrs.set(k, v)
    },
    appendChild: () => {},
    textContent: ''
  })
  ;(globalThis as { document?: unknown }).document = {
    createElementNS: (_ns: string, tag: string) => makeFakeEl(tag)
  }
  ;(globalThis as { window?: unknown }).window = {
    matchMedia: () => ({ matches: true })
  }

  try {
    const icon = createMorphIcon('copyCheck', { initialActive: false })
    assert.equal(attrs.get('d'), interpolateMorphPath('copyCheck', 0))
    icon.setState(true)
    assert.equal(attrs.get('d'), interpolateMorphPath('copyCheck', 1))
    icon.dispose()

    // Mid-animation reversal cancels old RAF cleanly and settles at reversed endpoint
    const rafQueue = new Map<number, (ts: number) => void>()
    const cancelled: number[] = []
    let nextRaf = 1
    ;(globalThis as { requestAnimationFrame?: unknown }).requestAnimationFrame = (cb: (ts: number) => void) => {
      const id = nextRaf++
      rafQueue.set(id, cb)
      return id
    }
    ;(globalThis as { cancelAnimationFrame?: unknown }).cancelAnimationFrame = (id: number) => {
      cancelled.push(id)
      rafQueue.delete(id)
    }

    const sampled: number[] = []
    const ctrl = createMorphController('chevron', {
      initialActive: false,
      durationMs: 100,
      onPathChange: (_d, t) => sampled.push(t)
    })
    ctrl.setState(true)
    const firstId = Array.from(rafQueue.keys())[0]
    rafQueue.get(firstId)?.(performance.now() + 30)
    rafQueue.delete(firstId)
    const activeQueuedId = Array.from(rafQueue.keys())[0]
    assert.equal(typeof activeQueuedId, 'number')
    ctrl.setState(false)
    assert.equal(cancelled.includes(activeQueuedId), true)
    const revId = Array.from(rafQueue.keys()).at(-1)!
    rafQueue.get(revId)?.(performance.now() + 200)
    assert.equal(sampled.at(-1), 0)
    ctrl.dispose()
  } finally {
    if (prevDoc === undefined) delete (globalThis as { document?: unknown }).document
    else (globalThis as { document?: unknown }).document = prevDoc
    if (prevWin === undefined) delete (globalThis as { window?: unknown }).window
    else (globalThis as { window?: unknown }).window = prevWin
    if (prevRaf === undefined) delete (globalThis as { requestAnimationFrame?: unknown }).requestAnimationFrame
    else (globalThis as { requestAnimationFrame?: unknown }).requestAnimationFrame = prevRaf
    if (prevCancelRaf === undefined) delete (globalThis as { cancelAnimationFrame?: unknown }).cancelAnimationFrame
    else (globalThis as { cancelAnimationFrame?: unknown }).cancelAnimationFrame = prevCancelRaf
  }
})

function collectFiles(dir: string): string[] {
  const out: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === '.orca' || entry.name === 'node_modules') continue
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) out.push(...collectFiles(full))
    else if (/\.(ts|tsx|js|mjs|mts|css|html|json|md)$/i.test(entry.name)) out.push(full)
  }
  return out
}

test('static policy: <=600 lines, zero middle dots, zero innerHTML, odd px, stable injected DOM hooks', () => {
  const files = collectFiles(PLUGIN_ROOT)
  const forbiddenKeyRe = new RegExp('GOOGLE_HTML_' + 'API_KEY|AIza' + 'Sy[0-9A-Za-z_-]{20,}')
  for (const filePath of files) {
    const text = readFileSync(filePath, 'utf8')
    assert.equal(text.includes('\u00b7'), false, `Found forbidden middle dot in ${filePath}`)
    assert.equal(forbiddenKeyRe.test(text), false, `Found embedded key in ${filePath}`)
    if (/\.(ts|tsx|js|mjs|mts|cjs|css|html)$/i.test(filePath)) {
      const lineCount = text.split(/\r?\n/).length
      assert.equal(lineCount <= 600, true, `${filePath} exceeded 600 lines (${lineCount})`)
      const innerHtmlAssignRe = new RegExp('\\.\\s*inner' + 'HTML\\s*=')
      assert.equal(innerHtmlAssignRe.test(text), false, `Found unsafe assignment in ${filePath}`)
    }
  }

  const enhancer = readFileSync(path.join(PLUGIN_ROOT, 'injected/chat-enhancer.js'), 'utf8')
  assert.equal(enhancer.includes("const HOST_ID = 'orca-powertools-host'"), true)
  assert.equal(enhancer.includes('document.hasFocus()'), true)
  assert.equal(enhancer.includes('isLocationPermitted()'), true)
  const injectedFiles = readdirSync(path.join(PLUGIN_ROOT, 'injected'))
    .filter((f) => f.endsWith('.js'))
    .map((f) => `injected/${f}`)
  const srcUiFiles = readdirSync(path.join(PLUGIN_ROOT, 'src'))
    .filter((f) => /\.(?:ts|tsx)$/.test(f) && !f.endsWith('.test.ts'))
    .map((f) => `src/${f}`)

  for (const injRel of injectedFiles) {
    const inj = readFileSync(path.join(PLUGIN_ROOT, injRel), 'utf8')
    assert.doesNotMatch(inj, /\bscrollbar-width\b/i, `Found forbidden scrollbar-width in ${injRel}`)
    assert.equal(/(?<![\w$)\]])\[\s*id\s*\](?!\s*\)\s*=>)/.test(inj), false, `Found forbidden [id] selector in ${injRel}`)
    assert.equal(/\.\s*innerHTML\b|\.\s*outerHTML\b|insertAdjacentHTML/i.test(inj), false, `Found forbidden HTML string sink in ${injRel}`)
  }

  const panelUiFiles = [...srcUiFiles.filter((f) => /^src\/panel.*\.ts$/.test(f)), 'src/panel.css']
  for (const rel of [...panelUiFiles, ...injectedFiles, 'src/session-inspector.ts', 'src/morph-icons.ts', 'panel.html']) {
    const uiCode = readFileSync(path.join(PLUGIN_ROOT, rel), 'utf8')
    assert.doesNotMatch(uiCode, /\.\s*(?:innerHTML|outerHTML)\b|insertAdjacentHTML/i, 'Forbidden HTML string sink in ' + rel)
    assert.doesNotMatch(uiCode, /\.\s*title\s*=|setAttribute\s*\(\s*['"]title['"]|<title\b|<[^<>]*\s+title\s*=/i, 'Forbidden native title in ' + rel)
  }

  const manifest = JSON.parse(readFileSync(path.join(PLUGIN_ROOT, 'orca-plugin.json'), 'utf8')) as {
    contributes?: { settings?: Array<{ key?: string }> }
  }
  const settingKeys = (manifest.contributes?.settings || []).map((s) => s.key)
  assert.equal(settingKeys.length, 0, 'Native plugin settings must stay empty')
  assert.equal(settingKeys.includes('customProxyUrl'), false)

  const stylesSrc = readFileSync(path.join(PLUGIN_ROOT, 'injected/chat-styles.js'), 'utf8')
  assert.equal(stylesSrc.includes('.native-chat-appearance'), false, 'Agent output appearance must remain 100% native')
  assert.equal(stylesSrc.includes('.orca-pt-worker-card'), false, 'Must not replace worker messages with custom cards')
  assert.equal(stylesSrc.includes('*::-webkit-scrollbar-button'), true, 'Shadow DOM scrollbars must hide arrow buttons')
  for (const rel of [...injectedFiles, ...panelUiFiles]) {
    const code = readFileSync(path.join(PLUGIN_ROOT, rel), 'utf8')
    for (const pm of code.matchAll(/\b(\d+(?:\.\d+)?)px\b/g)) {
      const val = Number(pm[1])
      if (val !== 0 && val !== 1) {
        assert.equal(val % 2, 1, `Expected odd px token in ${rel} (${pm[0]}), got ${val}px`)
      }
    }
  }

  const testFiles = readdirSync(path.join(PLUGIN_ROOT, 'test'))
    .filter((f) => f.endsWith('.test.mts'))
    .map((f) => `test/${f}`)
  const srcTestFiles = readdirSync(path.join(PLUGIN_ROOT, 'src'))
    .filter((f) => f.endsWith('.test.ts'))
    .map((f) => `src/${f}`)
  for (const rel of [...srcUiFiles, ...injectedFiles, ...testFiles, ...srcTestFiles]) {
    const code = readFileSync(path.join(PLUGIN_ROOT, rel), 'utf8')
    const lines = code.split(/\r?\n/).length
    assert.equal(lines <= 600, true, `File ${rel} exceeded 600 lines (${lines})`)
    if (srcUiFiles.includes(rel) || testFiles.includes(rel) || srcTestFiles.includes(rel)) {
      assert.doesNotMatch(code, /\bas\s+unknown\s+as\b/, `Forbidden double cast in ${rel}`)
    }
  }

  // Ensure browser panel entrypoint never pulls node:* built-ins via runtime imports
  const seenBrowser = new Set<string>()
  const walkBrowser = (rel: string): void => {
    if (seenBrowser.has(rel)) return
    seenBrowser.add(rel)
    const src = readFileSync(path.join(PLUGIN_ROOT, 'src', rel), 'utf8')
    for (const m of src.matchAll(/^import\s+(?!type\b)[\s\S]*?from\s+['"]([^'"]+)['"]/gm)) {
      const dep = m[1]
      assert.equal(dep.startsWith('node:'), false, `Browser panel module src/${rel} must not import ${dep}`)
      if (dep.startsWith('./')) walkBrowser(dep.slice(2))
    }
  }
  walkBrowser('panel.ts')
})
