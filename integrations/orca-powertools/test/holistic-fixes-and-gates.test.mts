import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { createAgentLiveService } from '../src/agent-live.ts'
import { createCdpBridge } from '../src/cdp-client.ts'
import { createModelCatalogService, parseOrcaAgentModelsResponse } from '../src/model-catalog.ts'
import { compactDefined } from '../src/panel-dom.ts'
import { isValidOverviewSnapshot } from '../src/panel.ts'
import { DEFAULT_SETTINGS } from '../src/protocol.ts'
import { launchReviewSessionCli } from '../src/review-cli.ts'
import { createReviewManager } from '../src/review-manager.ts'
import { BUILTIN_ROLES } from '../src/agent-roles.ts'
import { captureWorkspaceSnapshotDetailed } from '../src/review-readonly-guard.ts'
import { parseReviewOutput } from '../src/review-verdict.ts'
import { createPageRpcHandler } from '../src/worker-page-rpc.ts'
import { parseSettingsPatch } from '../src/worker-prefs.ts'

const execFileAsync = promisify(execFile)
const ROOT = path.resolve(new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))

function walkFiles(dir: string): string[] {
  const out: string[] = []
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    if (ent.name === 'node_modules' || ent.name === '.git' || ent.name === 'dist') continue
    const full = path.join(dir, ent.name)
    if (ent.isDirectory()) out.push(...walkFiles(full))
    else if (/\.(ts|mts|mjs|js|css|json)$/.test(ent.name)) out.push(full)
  }
  return out
}

test('static 0-token hard gates: zero middle dots, strict IPC compaction, and no hardcoded codex cli', () => {
  for (const file of walkFiles(ROOT)) {
    const raw = readFileSync(file, 'utf8')
    assert.equal(raw.includes(String.fromCodePoint(0xB7)), false, `${path.relative(ROOT, file)} must not contain U+00B7`)
  }

  const reviewCliSrc = readFileSync(path.join(ROOT, 'src', 'review-cli.ts'), 'utf8')
  assert.equal(/['"]--agent['"]\s*,\s*['"]codex['"]/.test(reviewCliSrc), false)
  const chatStylesSrc = readFileSync(path.join(ROOT, 'injected', 'chat-styles.js'), 'utf8')
  assert.equal(chatStylesSrc.includes(':has(> .orca-pt-model-trigger) > :not(.orca-pt-model-trigger)'), false)

  const compacted = compactDefined({ a: 'x', b: undefined, c: 0, d: '' })
  assert.deepEqual(Object.keys(compacted), ['a', 'c', 'd'])
})


test('cross-agent model catalog and review-cli honor claude/antigravity models and empty effort fallback', async () => {
  const parsed = parseOrcaAgentModelsResponse('claude', {
    agent: 'claude',
    models: [
      { id: 'claude-opus-4-6', label: 'Claude Opus 4.6', isDefault: true, defaultEffort: 'medium', efforts: [{ value: 'low', label: '低' }, { value: 'medium', label: '中' }] },
      { id: 'claude-sonnet-4-6', label: 'Claude Sonnet 4.6', defaultEffort: '', efforts: [] }
    ]
  })
  assert.equal(parsed?.defaultModel, 'claude-opus-4-6')
  assert.equal(parsed?.models[0].defaultEffort, 'medium')

  const catSvc = createModelCatalogService({
    mockMode: true,
    runCliJson: async (args) => args[3] === 'claude'
      ? { agent: 'claude', models: [{ id: 'claude-opus-4-6', label: 'Opus 4.6', isDefault: true, defaultEffort: 'medium', efforts: [{ value: 'medium', label: 'medium' }] }] }
      : { agent: 'antigravity', models: [{ id: 'gemini-2.5-flash', label: 'Gemini 2.5 Flash', isDefault: true, defaultEffort: 'high', efforts: [{ value: 'high', label: 'high' }] }] }
  })
  const cat = await catSvc.getCatalog(true)
  assert.equal(cat.agents?.some((a) => a.agent === 'claude' && a.defaultModel === 'claude-opus-4-6'), true)

  const seenArgs: string[][] = []
  const runCli = async (args: string[]) => {
    seenArgs.push(args)
    return {
      result: {
        worktreeId: 'ws-1',
        outcome: { kind: 'structured', sessionId: 'sess-1' },
        prompt: { outcome: 'submitted' }
      }
    }
  }
  await launchReviewSessionCli(runCli, { selector: 'ws-1', expectedWorkspaceId: 'ws-1', agent: 'claude', model: 'claude-opus-4-6', effort: 'medium', spec: 'hello' })
  await launchReviewSessionCli(runCli, { selector: 'ws-1', expectedWorkspaceId: 'ws-1', agent: 'copilot', model: '', effort: '', spec: 'hello' })
  assert.equal(seenArgs[0].includes('--agent') && seenArgs[0][seenArgs[0].indexOf('--agent') + 1] === 'claude', true)
  assert.equal(seenArgs[1].includes('--model'), false)
  assert.equal(seenArgs[1].includes('--effort'), false)
})

test('PT03, PT12 & closed-tab focus: cross-window session matching, translate openPage, and explicit closedTab result', async () => {
  const encodeWsTextFrame = (payload: string): Buffer => {
    const buf = Buffer.from(payload, 'utf8')
    if (buf.length < 126) return Buffer.concat([Buffer.from([0x81, buf.length]), buf])
    const header = Buffer.alloc(4)
    header[0] = 0x81; header[1] = 126; header.writeUInt16BE(buf.length, 2)
    return Buffer.concat([header, buf])
  }
  const decodeWsClientFrames = (chunk: Buffer): { messages: string[]; consumed: number } => {
    const messages: string[] = []
    let offset = 0
    while (offset + 2 <= chunk.length) {
      const opcode = chunk[offset] & 0x0f, second = chunk[offset + 1]
      const masked = (second & 0x80) !== 0
      let len = second & 0x7f, pos = offset + 2
      if (len === 126) { if (pos + 2 > chunk.length) break; len = chunk.readUInt16BE(pos); pos += 2 }
      const mask = masked ? chunk.subarray(pos, pos + 4) : null
      if (masked) pos += 4
      if (pos + len > chunk.length) break
      const payload = Buffer.from(chunk.subarray(pos, pos + len))
      if (mask) for (let i = 0; i < payload.length; i += 1) payload[i] ^= mask[i % 4]
      if (opcode === 0x01) messages.push(payload.toString('utf8'))
      offset = pos + len
    }
    return { messages, consumed: offset }
  }

  let httpPort = 0
  const rendererRoot = path.join(os.tmpdir(), 'orca-pt-res')
  const rendererUrl = pathToFileURL(path.join(rendererRoot, 'out', 'renderer', 'index.html')).href
  const sockets = new Set<import('node:net').Socket>()
  const server = createServer((req, res) => {
    if (req.url === '/json/list') {
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify([
        { id: 't1', type: 'page', title: 'W1', url: rendererUrl, webSocketDebuggerUrl: `ws://127.0.0.1:${httpPort}/t1` },
        { id: 't2', type: 'page', title: 'W2', url: rendererUrl, webSocketDebuggerUrl: `ws://127.0.0.1:${httpPort}/t2` }
      ]))
      return
    }
    res.statusCode = 404; res.end()
  })
  server.on('upgrade', (req, socket) => {
    const netSock = socket as import('node:net').Socket
    sockets.add(netSock)
    netSock.on('close', () => sockets.delete(netSock))
    const accept = createHash('sha1').update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64')
    netSock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`)
    let rx = Buffer.alloc(0)
    netSock.on('data', (chunk) => {
      rx = Buffer.concat([rx, chunk])
      const decoded = decodeWsClientFrames(rx)
      rx = rx.subarray(decoded.consumed)
      for (const rawMsg of decoded.messages) {
        const msg = JSON.parse(rawMsg)
        if (msg.method === 'Page.getFrameTree') {
          netSock.write(encodeWsTextFrame(JSON.stringify({ id: msg.id, result: { frameTree: { frame: { id: 'f1', url: rendererUrl } } } })))
        } else if (msg.method === 'Page.createIsolatedWorld') {
          netSock.write(encodeWsTextFrame(JSON.stringify({ id: msg.id, result: { executionContextId: 11 } })))
        } else if (msg.method === 'Page.addScriptToEvaluateOnNewDocument') {
          netSock.write(encodeWsTextFrame(JSON.stringify({ id: msg.id, result: { identifier: 's1' } })))
        } else if (msg.method === 'Runtime.evaluate') {
          const expr = String(msg.params?.expression || '')
          if (expr.includes('__orcaPowertoolsBoot')) {
            netSock.write(encodeWsTextFrame(JSON.stringify({
              method: 'Runtime.bindingCalled',
              params: { name: '__orcaPowertoolsHost', executionContextId: 11, payload: JSON.stringify({ id: 'mount-1', op: 'mounted', payload: {} }) }
            })))
          }
          let val: unknown = false
          if (expr.includes('structured-agent-session-')) val = false
          else if (expr.includes('.length;') && expr.includes('data-tab-title')) val = 1
          else if (expr.includes('__orcaPowertoolsOpenPage')) val = expr.includes('"translate"')
          netSock.write(encodeWsTextFrame(JSON.stringify({ id: msg.id, result: { result: { value: val } } })))
        } else {
          netSock.write(encodeWsTextFrame(JSON.stringify({ id: msg.id, result: {} })))
        }
      }
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  httpPort = (server.address() as { port: number }).port
  const enhancerTmp = path.join(os.tmpdir(), `pt-dummy-${Date.now()}.js`)
  const portTmp = path.join(os.tmpdir(), `pt-port-${Date.now()}.txt`)
  writeFileSync(enhancerTmp, 'globalThis.__orcaPowertoolsBoot = () => {}; globalThis.__orcaPowertoolsDispose = () => {};', 'utf8')
  writeFileSync(portTmp, String(httpPort), 'utf8')
  const cdp = createCdpBridge({
    getSettings: () => ({ ...DEFAULT_SETTINGS }),
    enhancerScriptPath: enhancerTmp,
    allowedRendererRoots: [rendererRoot],
    activePortFilePath: portTmp,
    inspectShortcuts: async () => ({ hasFixedPort: true, patched: true, fixedPorts: [httpPort], paths: [] }),
    log: () => {},
    mockMode: false,
    onTranslateRequest: async () => ({ ok: true }),
    onOpenOverview: () => {},
    onOpenReviewPanel: () => {}
  })
  await cdp.scanAndAttach()
  await new Promise((r) => setTimeout(r, 40))
  try {
    assert.equal(await cdp.focusSessionTab({ sessionId: 'nonexistent-sid', title: 'Same Title' }), false)
    assert.equal(await cdp.focusSessionTab({ title: 'Same Title' }), false)
    assert.equal(await cdp.openWorkspacePage('translate'), true)
  } finally {
    await cdp.stop()
    for (const s of sockets) s.destroy()
    server.close()
    rmSync(enhancerTmp, { force: true })
    rmSync(portTmp, { force: true })
  }

  const live = createAgentLiveService({
    mockMode: false,
    log: () => {},
    focusSessionTabHost: async () => false,
    focusTerminalHost: async () => false,
    openWorkspaceHost: async () => true
  })
  const foc = await live.focusAgent({ sessionId: 's-closed', workspaceId: 'ws-1', title: 'Closed Tab' })
  assert.equal(foc.ok, false)
  assert.equal(foc.focused, false)
  assert.equal(foc.closedTab, true)
  assert.equal(foc.workspaceOpened, true)
})

test('PT04, PT05, PT06, PT13 & PT14: external review actions, non-git not_applicable, interrupted starting recovery, and clean location tables', async () => {
  const nonGitDir = mkdtempSync(path.join(os.tmpdir(), 'orca-pt-nongit-'))
  try {
    mkdirSync(path.join(nonGitDir, 'src'), { recursive: true })
    writeFileSync(path.join(nonGitDir, 'src', 'panel.ts'), 'export {}\n', 'utf8')
    const wsId = `repo1::${nonGitDir}`
    const snapRes = await captureWorkspaceSnapshotDetailed(nonGitDir)
    assert.equal(snapRes.status, 'not_applicable')

    const parsed = parseReviewOutput([
      '| 文件 | 行号 | 说明 |',
      '| src/a.ts | 10 | 改动文件列表说明 |',
      '<!-- ORCA_REVIEW_JSON {"verdict":"PASS","summary":"无 P0/P1","findings":[{"severity":"P2","title":"微调","impact":"低","file":"src/c.ts","line":5}]} -->'
    ].join('\n'))
    assert.equal(parsed.verdict, 'PASS')
    assert.equal(parsed.findings.some((f) => f.file === 'src/a.ts'), false)
    assert.equal(parsed.findings.some((f) => f.file === 'src/c.ts'), true)

    let disk: unknown[] = [
      {
        id: 'rev-starting', createdAt: 100, updatedAt: 100, workspaceId: wsId, workspaceKind: 'worktree',
        workspacePath: nonGitDir, branch: 'main', scope: 'diff', scopeLabel: 'Diff', focusNote: '', round: 1, maxRounds: 2,
        roundToken: '[ORCA_PT_R1_STARTFAIL]', status: 'running', launchState: 'starting', verdict: 'PENDING', summary: '启动中',
        agent: 'codex', model: BUILTIN_ROLES['diff-review'].model, effort: 'high', findings: [], source: 'manual'
      },
      { id: '', status: 'broken-record' }
    ]
    let openedFile: unknown = null
    const mgr = createReviewManager({
      orchDeps: { env: {}, sessionDbPath: '', orchestrationDbPath: '' },
      storage: { async get() { return structuredClone(disk) }, async set(_k, v) { disk = structuredClone(v as unknown[]) } },
      getHostAgents: async () => [{
        id: 'ext-agent-1', workspaceId: wsId, title: 'External Codex Diff', roleLabel: '改动审查', roleMode: 'diff-review',
        agent: 'codex', model: BUILTIN_ROLES['diff-review'].model, state: 'done', startedAt: 200, updatedAt: 300,
        latestStepText: 'done', sessionId: 'sess-ext-full', dispatchId: 'ctx-ext-1', kind: 'worker'
      }],
      getWorkspaceContext: async () => ({ workspaceId: wsId, workspaceKind: 'worktree', displayName: 'NonGit', branch: 'main', path: nonGitDir }),
      focusTerminalHost: async () => true,
      openFileHost: async (_wsId, file) => { openedFile = { file }; return true },
      onRunUpdated: () => {},
      log: () => {},
      mockMode: false,
      runCliJson: async (args) => {
        if (args[0] === 'file' && args[1] === 'open') { openedFile = { file: args[2] }; return { ok: true } }
        return args[0] === 'agent' && args[1] === 'read'
          ? {
              ok: true,
              result: {
                entries: [{
                  role: 'assistant',
                  text: '[ORCA_PT_R1_EXT]\nVERDICT: NEEDS_CHANGES\n<!-- ORCA_REVIEW_JSON {"verdict":"NEEDS_CHANGES","summary":"外部发现 P1","findings":[{"id":"EX-01","severity":"P1","title":"边界空指针","impact":"崩溃","file":"src/panel.ts","line":12}]} -->'
                }]
              }
            }
          : { ok: true, result: { messages: [] } }
      }
    })

    const runs = await mgr.listReviews({
      agents: [{
        id: 'ext-agent-1', workspaceId: wsId, title: 'External Codex Diff', roleLabel: '改动审查', roleMode: 'diff-review',
        agent: 'codex', model: BUILTIN_ROLES['diff-review'].model, state: 'done', startedAt: 200, updatedAt: 300,
        latestStepText: 'done', sessionId: 'sess-ext-full', dispatchId: 'ctx-ext-1', kind: 'worker'
      }],
      workspace: { workspaceId: wsId, workspaceKind: 'worktree', path: nonGitDir, branch: 'main' }
    })
    const recovered = runs.find((r) => r.id === 'rev-starting')
    assert.equal(recovered?.status, 'failed')
    assert.equal(runs.some((r) => r.id === ''), false)

    const ext = runs.find((r) => r.id === 'ext-sess-ext-full')
    assert.ok(ext)
    const locRes = await mgr.openLocation({ file: 'src/panel.ts', line: 12, reviewId: ext!.id })
    assert.equal(locRes.ok, true, locRes.error)
    assert.deepEqual(openedFile, { file: path.join(nonGitDir, 'src/panel.ts') })

    assert.equal(isValidOverviewSnapshot({
      workspace: { workspaceId: 'ws', workspaceKind: 'worktree', displayName: 'ws', path: nonGitDir, branch: 'main', dirtyCount: 0 },
      agents: [], reviews: [recovered!], settings: { ...DEFAULT_SETTINGS },
      cdp: { connected: false, mountedCount: 0, pageCount: 0, shortcutPatched: false, activePortFileExists: false },
      updatedAt: Date.now()
    }), true)

    const noop = async () => ({ ok: true })
    const handler = createPageRpcHandler({
      readSnapshot: async () => ({}),
      applySettingsPatch: async (p) => ({ ok: true, settings: { ...DEFAULT_SETTINGS, ...p } }),
      pushFullState: async () => ({}),
      updateStatusBar: async () => {},
      aiProviders: { upsertProvider: noop, deleteProvider: noop, fetchModels: noop, importFromAgy: noop } as never,
      translator: { translateText: noop, clearCache: async () => 0 } as never,
      launcher: { patchShortcuts: noop, restoreShortcuts: noop } as never,
      cdpBridge: { scanAndAttach: noop, getStatus: noop } as never,
    })
    assert.equal((await handler('review.syncProfiles', {})).ok, false)
    assert.deepEqual(parseSettingsPatch({ reviewPlanAgent: 'antigravity', reviewPlanModel: 'gemini-2.5-flash' }), {})
  } finally {
    rmSync(nonGitDir, { recursive: true, force: true })
  }
})
