import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import vm from 'node:vm'
import { createActiveTurnProbe } from '../src/active-turn-probe.ts'
import { createCdpBridge } from '../src/cdp-client.ts'
import { DEFAULT_SETTINGS } from '../src/protocol.ts'
import type { ActiveSessionOverview } from '../src/protocol-session.ts'
import { createPageRpcHandler } from '../src/worker-page-rpc.ts'

const PLUGIN_ROOT = path.resolve(import.meta.dirname, '..')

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
    if (maskBytes) for (let i = 0; i < payload.length; i += 1) payload[i] ^= maskBytes[i % 4]
    if (opcode === 0x08) closeRequested = true
    else if (opcode === 0x01) messages.push(payload.toString('utf8'))
    offset = pos + len
  }
  return { messages, closeRequested, consumed: offset }
}

test('R1-05 multi-target CDP visibility: tracks per target/context and clears on executionContextsCleared & socket close', async (t) => {
  const targetSockets = new Map<string, net.Socket>()
  let ctxCounter = 10

  const server = http.createServer((req, res) => {
    const addr = server.address() as net.AddressInfo
    if (req.url === '/json/list') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify([
        { id: 'main', type: 'page', url: 'file:///C:/OrcaTest/resources/app.asar/out/renderer/index.html', webSocketDebuggerUrl: `ws://127.0.0.1:${addr.port}/devtools/page/main` },
        { id: 'popout', type: 'page', url: 'file:///C:/OrcaTest/resources/app.asar/out/renderer/popout.html', webSocketDebuggerUrl: `ws://127.0.0.1:${addr.port}/devtools/page/popout` }
      ]))
      return
    }
    res.writeHead(404).end()
  })

  server.on('upgrade', (req, socket) => {
    const tid = (req.url || '').endsWith('/popout') ? 'popout' : 'main'
    const key = req.headers['sec-websocket-key']
    const accept = createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64')
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`)
    targetSockets.set(tid, socket)
    socket.once('close', () => { if (targetSockets.get(tid) === socket) targetSockets.delete(tid) })
    let rx = Buffer.alloc(0)
    socket.on('data', (chunk) => {
      rx = Buffer.concat([rx, chunk])
      const { messages, closeRequested, consumed } = decodeWsClientFrames(rx)
      if (consumed > 0) rx = rx.subarray(consumed)
      if (closeRequested) { socket.end(); return }
      for (const raw of messages) {
        const msg = JSON.parse(raw) as { id: number; method: string }
        if (msg.method === 'Page.getFrameTree') {
          socket.write(encodeWsTextFrame(JSON.stringify({ id: msg.id, result: { frameTree: { frame: { id: `frame-${tid}`, url: `file:///C:/OrcaTest/resources/app.asar/out/renderer/${tid === 'popout' ? 'popout' : 'index'}.html` } } } })))
        } else if (msg.method === 'Page.createIsolatedWorld') {
          const eid = tid === 'main' ? 77 : ++ctxCounter
          socket.write(encodeWsTextFrame(JSON.stringify({ id: msg.id, result: { executionContextId: eid } })))
        } else {
          socket.write(encodeWsTextFrame(JSON.stringify({ id: msg.id, result: {} })))
        }
      }
    })
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const addr = server.address() as net.AddressInfo
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'orca-pt-cdpvis-'))
  const portFile = path.join(tmpDir, 'DevToolsActivePort')
  writeFileSync(portFile, `${addr.port}\n/devtools/browser/test\n`, 'utf8')

  const probe = createActiveTurnProbe({ mockMode: false, intervalMs: 250, readProbeStamp: () => 's', onChanged: () => {} })
  t.after(() => { probe.dispose(); rmSync(tmpDir, { recursive: true, force: true }); server.close() })

  const activeSess: ActiveSessionOverview = {
    sessionId: 's1', title: 'S', provider: 'codex', sessionActive: true,
    phase: { phase: 'thinking', label: '思考中', orbMode: 'thinking', sinceAt: 1, lastEventAt: 1 },
    layers: { runningToolCount: 0, activeSubagentCount: 0, activeParallelCount: 0 },
    plan: null, subagents: [], recentTools: []
  }
  probe.syncSession(activeSess)

  let rpc: ReturnType<typeof createPageRpcHandler>
  const bridge = createCdpBridge({
    getSettings: () => ({ ...DEFAULT_SETTINGS }),
    onTranslateRequest: async () => ({ ok: true, translatedText: '', engineUsed: 'google' }),
    onOpenOverview: () => {},
    onOpenReviewPanel: () => {},
    onPageScopeCleared: (prefix) => probe.clearVisibilityPrefix(prefix),
    onAllPagesDetached: () => probe.clearVisibilityPrefix('workspace'),
    onPageRpc: (op, payload, ctx) => rpc(op, payload, ctx),
    inspectShortcuts: async () => ({ patched: false, hasFixedPort: false, fixedPorts: [], paths: [] }),
    log: () => {},
    mockMode: true,
    activePortFilePath: portFile,
    allowedRendererRoots: ['C:/OrcaTest/resources']
  })
  const noop = async () => ({})
  rpc = createPageRpcHandler({
    readSnapshot: noop, applySettingsPatch: noop, pushFullState: noop, updateStatusBar: noop,
    aiProviders: {} as never, translator: {} as never, launcher: {} as never, cdpBridge: bridge,
    onOverviewVisibility: (srcKey, vis) => probe.setVisibility(srcKey, vis)
  })

  try {
    await bridge.start()
    await new Promise((r) => setTimeout(r, 150))
    const sendVis = (sock: net.Socket, eid: number, visible: boolean) => sock.write(encodeWsTextFrame(JSON.stringify({
      method: 'Runtime.bindingCalled',
      params: { name: '__orcaPowertoolsHost', executionContextId: eid, payload: JSON.stringify({ id: `v-${eid}`, op: 'overview.visibility', payload: { source: 'workspace', visible } }) }
    })))

    const status = await bridge.getStatus()
    assert.equal(status.pageCount, 2, `Expected 2 attached targets, got ${status.pageCount}: ${status.lastError || ''}`)
    const mainSock = targetSockets.get('main')!
    const popSock = targetSockets.get('popout')!
    assert.ok(mainSock && popSock)

    sendVis(mainSock, 77, true)
    sendVis(popSock, 11, false)
    await new Promise((r) => setTimeout(r, 40))
    assert.equal(probe.isRunning(), true, 'popout false must not overwrite visible main window')

    // Clear execution contexts on main while popout remains attached
    mainSock.write(encodeWsTextFrame(JSON.stringify({ method: 'Runtime.executionContextsCleared', params: {} })))
    await new Promise((r) => setTimeout(r, 40))
    assert.equal(probe.isRunning(), false, 'clearing main execution contexts must clear its visibility even while popout stays attached')

    // Recreate context on main, set visible true, then close main socket while popout stays mounted
    mainSock.write(encodeWsTextFrame(JSON.stringify({
      method: 'Runtime.executionContextCreated',
      params: { context: { id: 88, name: 'orca-powertools', auxData: { isDefault: false, frameId: 'frame-main' } } }
    })))
    await new Promise((r) => setTimeout(r, 20))
    sendVis(mainSock, 88, true)
    await new Promise((r) => setTimeout(r, 40))
    assert.equal(probe.isRunning(), true)

    mainSock.destroy()
    await new Promise((r) => setTimeout(r, 80))
    assert.equal(probe.isRunning(), false, 'destroying main target must stop polling while popout remains connected')
  } finally {
    await bridge.stop()
  }
})

class ComposerDomNode {
  tagName: string
  className = ''
  textContent = ''
  children: ComposerDomNode[] = []
  parentElement: ComposerDomNode | null = null
  attrs = new Map<string, string>()
  style = { setProperty: () => {} }
  width = 700
  height = 80
  constructor(tag: string) { this.tagName = tag.toUpperCase() }
  get nextElementSibling() { return this.parentElement?.children[this.parentElement.children.indexOf(this) + 1] }
  get isConnected(): boolean { return this.tagName === 'DOCUMENT' || Boolean(this.parentElement?.isConnected) }
  setAttribute(k: string, v: string) { this.attrs.set(k, v); if (k === 'class') this.className = v }
  getAttribute(k: string) { return this.attrs.get(k) ?? null }
  removeAttribute(k: string) { this.attrs.delete(k) }
  getBoundingClientRect() { return { width: this.width, height: this.height } }
  closest(sel: string): ComposerDomNode | null { return (sel === '.orca-pt-instruments' && this.className === 'orca-pt-instruments') ? this : this.parentElement?.closest(sel) || null }
  addEventListener() {}
  append(...nodes: ComposerDomNode[]) { for (const n of nodes) this.insertBefore(n, null) }
  appendChild(n: ComposerDomNode) { this.insertBefore(n, null); return n }
  after(n: ComposerDomNode) { this.parentElement?.insertBefore(n, this.nextElementSibling || null) }
  insertBefore(n: ComposerDomNode, before: ComposerDomNode | null) {
    n.remove()
    this.children.splice(before ? this.children.indexOf(before) : this.children.length, 0, n)
    n.parentElement = this
  }
  remove() {
    if (!this.parentElement) return
    this.parentElement.children.splice(this.parentElement.children.indexOf(this), 1)
    this.parentElement = null
  }
  replaceChildren(...nodes: ComposerDomNode[]) { this.children.slice().forEach((n) => n.remove()); this.append(...nodes) }
  contains(node?: ComposerDomNode): boolean { return node === this || this.children.some((c) => c.contains(node)) }
  querySelector(sel: string) { return this.querySelectorAll(sel)[0] || null }
  querySelectorAll(sel: string): ComposerDomNode[] {
    const parts = sel.split(', ').map((p) => p.trim())
    const hit = (n: ComposerDomNode, p: string) => {
      if (p.startsWith('.')) return n.className.split(' ').includes(p.slice(1))
      const tag = p.match(/^[a-z]+/i)?.[0]
      if (tag && n.tagName !== tag.toUpperCase()) return false
      for (const m of p.matchAll(/\[([\w-]+)(?:(\*=|=)"([^"]+)")?\]/g)) {
        const v = n.getAttribute(m[1])
        if (m[2] === '*=' ? !v?.includes(m[3]) : m[2] ? v !== m[3] : v === null) return false
      }
      return Boolean(tag || p.startsWith('['))
    }
    const walk = (n: ComposerDomNode): ComposerDomNode[] => n.children.flatMap((c) => [...(parts.some((p) => hit(c, p)) ? [c] : []), ...walk(c)])
    return walk(this)
  }
}

test('composer instruments anchor between model and dictation in new sessions and reuse without jumping during queued edits', () => {
  const doc = new ComposerDomNode('document')
  const shadow = new ComposerDomNode('shadow')
  const hiddenCard = Object.assign(new ComposerDomNode('div'), { className: 'native-chat-composer-card', width: 0, height: 0 })
  const mainCard = Object.assign(new ComposerDomNode('div'), { className: 'native-chat-composer-card' })
  const rightBar = new ComposerDomNode('div')
  const modelCtrl = new ComposerDomNode('div'); modelCtrl.setAttribute('data-composer-control', 'model')
  const dictationCtrl = new ComposerDomNode('div'); dictationCtrl.setAttribute('data-composer-control', 'dictation')
  const sendWrap = new ComposerDomNode('div'); sendWrap.appendChild(new ComposerDomNode('button'))
  rightBar.append(modelCtrl, dictationCtrl, sendWrap)
  mainCard.appendChild(rightBar)
  doc.append(hiddenCard, mainCard)

  const sandbox = vm.createContext({
    document: Object.assign(doc, {
      documentElement: new ComposerDomNode('html'),
      createElementNS: (_ns: string, tag: string) => new ComposerDomNode(tag)
    })
  })
  vm.runInContext(readFileSync(path.join(PLUGIN_ROOT, 'injected/chat-styles.js'), 'utf8'), sandbox)
  vm.runInContext(readFileSync(path.join(PLUGIN_ROOT, 'injected/composer-instruments.js'), 'utf8'), sandbox)
  assert.match(sandbox.__orcaPtStyles.PAGE_CSS, /\.orca-pt-instruments\s*\{[^}]*flex:\s*none/)

  const ctx = {
    ensureShadow: () => shadow, setCurrentCard: () => {}, closePopover: () => {}, isDisposed: () => false,
    clampCoords: (l: number, t: number) => ({ left: l, top: t }),
    makeEl: (tag: string, cls: string, text = '') => Object.assign(new ComposerDomNode(tag), { className: cls, textContent: text })
  }
  const tel = { latestTps: 120, quotas: [{ active: true, windows: [{ windowKind: '5h', remainingPercent: 80, tone: 'ok' }] }] }
  const inst = sandbox.__orcaPtInstruments

  inst.renderComposerInstruments(tel, { enabled: true }, ctx)
  const box = rightBar.querySelector('.orca-pt-instruments')!
  assert.equal(hiddenCard.querySelector('.orca-pt-instruments'), null)
  assert.deepEqual(rightBar.children, [modelCtrl, box, dictationCtrl, sendWrap])
  const btnRef = box.children[0]

  // Simulate queued-message edit where native controls remove dictation & insert cancel/save, then re-add context slot
  dictationCtrl.remove()
  const cancelWrap = new ComposerDomNode('div'); cancelWrap.appendChild(new ComposerDomNode('button'))
  const saveWrap = new ComposerDomNode('div'); saveWrap.appendChild(new ComposerDomNode('button'))
  rightBar.replaceChildren(modelCtrl, cancelWrap, saveWrap)
  inst.renderComposerInstruments(tel, { enabled: true }, ctx)
  assert.equal(rightBar.querySelector('.orca-pt-instruments'), box, 'Box DOM node must be reused cleanly')
  assert.equal(box.children[0], btnRef)
  assert.deepEqual(rightBar.children, [modelCtrl, box, cancelWrap, saveWrap])

  // Native context slot mounts later mid-turn -> box moves cleanly beside hoverWrap without recreating buttons
  const ctxSlot = new ComposerDomNode('div'); ctxSlot.setAttribute('data-composer-control', 'context')
  const hoverWrap = new ComposerDomNode('div')
  const nativeCtx = new ComposerDomNode('button'); nativeCtx.setAttribute('data-native-chat-context-usage', '40')
  hoverWrap.appendChild(nativeCtx); ctxSlot.appendChild(hoverWrap)
  rightBar.replaceChildren(modelCtrl, ctxSlot, dictationCtrl, sendWrap)
  inst.renderComposerInstruments({ ...tel, activeContext: { usedTokens: 4000, maxTokens: 10000 } }, { enabled: true }, ctx)
  assert.equal(box.parentElement, ctxSlot)
  assert.equal(box.children[0], btnRef, 'context placeholder keeps its slot once data arrives')
})

test('attachTarget disposes stale isolated-world enhancer before booting updated bundle', async (t) => {
  const isoVm = vm.createContext({
    disposedOld: false,
    bootedNew: false,
    __orcaPowertoolsBoot: () => {},
    __orcaPowertoolsDispose: () => {
      isoVm.disposedOld = true
      delete (isoVm as Record<string, unknown>).__orcaPowertoolsBoot
      delete (isoVm as Record<string, unknown>).__orcaPowertoolsDispose
    }
  })
  const evalExprs: string[] = []
  const server = http.createServer((req, res) => {
    const addr = server.address() as net.AddressInfo
    if (req.url === '/json/list') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify([
        { id: 'main', type: 'page', url: 'file:///C:/OrcaTest/resources/app.asar/out/renderer/index.html', webSocketDebuggerUrl: `ws://127.0.0.1:${addr.port}/devtools/page/main` }
      ]))
      return
    }
    res.writeHead(404).end()
  })
  server.on('upgrade', (_req, socket) => {
    const accept = createHash('sha1').update(`${_req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64')
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`)
    let rx = Buffer.alloc(0)
    socket.on('data', (chunk) => {
      rx = Buffer.concat([rx, chunk])
      const { messages, closeRequested, consumed } = decodeWsClientFrames(rx)
      if (consumed > 0) rx = rx.subarray(consumed)
      if (closeRequested) { socket.end(); return }
      for (const raw of messages) {
        const msg = JSON.parse(raw) as { id: number; method: string; params?: { contextId?: number; expression?: string } }
        if (msg.method === 'Page.getFrameTree') {
          socket.write(encodeWsTextFrame(JSON.stringify({ id: msg.id, result: { frameTree: { frame: { id: 'frame-main', url: 'file:///C:/OrcaTest/resources/app.asar/out/renderer/index.html' } } } })))
        } else if (msg.method === 'Page.createIsolatedWorld') {
          socket.write(encodeWsTextFrame(JSON.stringify({ id: msg.id, result: { executionContextId: 77 } })))
        } else if (msg.method === 'Runtime.evaluate' && msg.params?.contextId === 77 && typeof msg.params.expression === 'string') {
          evalExprs.push(msg.params.expression)
          vm.runInContext(msg.params.expression, isoVm)
          socket.write(encodeWsTextFrame(JSON.stringify({ id: msg.id, result: { result: { type: 'undefined' } } })))
        } else {
          socket.write(encodeWsTextFrame(JSON.stringify({ id: msg.id, result: {} })))
        }
      }
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const addr = server.address() as net.AddressInfo
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'orca-pt-reboot-'))
  const portFile = path.join(tmpDir, 'DevToolsActivePort')
  const enhancerFile = path.join(tmpDir, 'enhancer.js')
  writeFileSync(portFile, `${addr.port}\n/devtools/browser/test\n`, 'utf8')
  writeFileSync(enhancerFile, 'if (!globalThis.__orcaPowertoolsBoot) { globalThis.__orcaPowertoolsBoot = () => { globalThis.bootedNew = true } }', 'utf8')
  const bridge = createCdpBridge({
    getSettings: () => ({ ...DEFAULT_SETTINGS }),
    onTranslateRequest: async () => ({ ok: true, translatedText: '', engineUsed: 'google' }),
    onOpenOverview: () => {},
    onOpenReviewPanel: () => {},
    inspectShortcuts: async () => ({ patched: false, hasFixedPort: false, fixedPorts: [], paths: [] }),
    log: () => {},
    mockMode: true,
    activePortFilePath: portFile,
    allowedRendererRoots: ['C:/OrcaTest/resources'],
    enhancerScriptPath: enhancerFile
  })
  t.after(async () => { await bridge.stop(); rmSync(tmpDir, { recursive: true, force: true }); server.close() })

  await bridge.start()
  assert.equal(evalExprs.length, 2, 'must evaluate dispose then updated payloadScript in existing isolated context 77')
  assert.ok(evalExprs[0].includes('__orcaPowertoolsDispose'), 'first evaluate in isolated context must dispose prior enhancer')
  assert.ok(evalExprs[1].includes('__orcaPowertoolsBoot'), 'second evaluate must inject updated enhancer bundle')
  assert.equal(isoVm.disposedOld, true)
  assert.equal(isoVm.bootedNew, true)
})
