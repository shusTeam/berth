import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync } from 'node:fs'
import { createServer } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test, { type TestContext } from 'node:test'
import vm from 'node:vm'
import type { OrcaWorkerApi } from 'orca/worker'
import { createAiProvidersService } from '../src/ai-providers.ts'
import { createCdpBridge } from '../src/cdp-client.ts'
import { fetchLocalJson, parseCdpTargetList } from '../src/cdp-utils.ts'
import { createLauncherHelper } from '../src/launcher-helper.ts'
import { isValidOverviewSnapshot } from '../src/panel.ts'
import { DEFAULT_SETTINGS, type ActiveContextSummary, type OverviewSnapshot, type PowertoolsSettings, type TelemetrySummary } from '../src/protocol.ts'
import { createProxySecretVault, PROXY_AUTH_SECRET_KEY } from '../src/proxy-vault.ts'
import { createQuotaTelemetryService } from '../src/quota-telemetry.ts'
import { createSpeedSampler } from '../src/speed-telemetry.ts'
import { createTranslator, hashCacheKey } from '../src/translator.ts'
import activate, { deactivate } from '../src/worker.ts'
import { createPageRpcHandler } from '../src/worker-page-rpc.ts'

const PREFS_KEY = 'powertoolsPrefs.v2'
const CACHE_KEY = 'translationCacheV2'
const proxyUrl = 'http://127.0.0.1:7890'
const oldProxy = proxyUrl.replace('://', `://${['fixture', 'old'].join(':')}@`)
const newProxy = proxyUrl.replace('://', `://${['fixture', 'new'].join(':')}@`)
const textToTranslate = 'Check the result before closing the conversation.'
const unexpected = async (): Promise<never> => { throw new Error('Unexpected fixture operation') }

function mockStores(t: TestContext) {
  const values = new Map<string, unknown>()
  const keys = new Map<string, string>()
  const blockedWrites = new Set<string>()
  const storage = {
    get: async (key: string) => values.get(key),
    set: async (key: string, value: unknown) => {
      if (blockedWrites.has(key)) throw new Error('fixture disk write failed')
      values.set(key, value)
    },
    delete: async (key: string) => { values.delete(key) }
  }
  const secrets = {
    get: async (key: string) => keys.get(key),
    set: async (key: string, value: string) => { keys.set(key, value) },
    delete: t.mock.fn(async (key: string) => { keys.delete(key) })
  }
  return { storage, secrets, values, keys, blockedWrites }
}

function pageRpcFixture(stores: ReturnType<typeof mockStores>, requestJson?: Parameters<typeof createAiProvidersService>[0]['requestJson']) {
  const aiProviders = createAiProvidersService({ ...stores, requestJson: requestJson ?? unexpected })
  const getSettings = () => DEFAULT_SETTINGS
  const launcher = createLauncherHelper({ storage: stores.storage, mockMode: true, log: () => {} })
  const translator = createTranslator({ getSettings, requestText: unexpected })
  const cdpBridge = createCdpBridge({ getSettings, onTranslateRequest: unexpected, onOpenOverview() {}, onOpenReviewPanel() {},
    inspectShortcuts: launcher.inspectShortcuts, log() {}, mockMode: true })
  return { readSnapshot: unexpected, applySettingsPatch: unexpected,
    pushFullState: unexpected, updateStatusBar: unexpected, aiProviders, launcher, translator, cdpBridge }
}

async function workerFixture(t: TestContext, initial: Partial<PowertoolsSettings> = {}, proxySecret?: string, testHomeDir?: string, createBridge = createCdpBridge) {
  const homeDir = testHomeDir ?? mkdtempSync(path.join(os.tmpdir(), 'pt-review-worker-'))
  if (!testHomeDir) t.after(() => rmSync(homeDir, { recursive: true, force: true }))
  t.mock.method(os, 'homedir', () => homeDir)
  const stores = mockStores(t)
  stores.values.set(PREFS_KEY, { migratedManifestV1: true, ...initial })
  if (proxySecret) stores.keys.set(PROXY_AUTH_SECRET_KEY, proxySecret)
  const handlers = new Map<string, (input: unknown, context: { signal: AbortSignal }) => unknown>()
  const posts: OverviewSnapshot[] = []
  const dispose = () => ({ dispose() {} })
  const orca = {
    ...stores,
    settings: { get: async () => ({}), onDidChange: dispose },
    panels: { handle(name: string, handler: NonNullable<ReturnType<typeof handlers.get>>) {
      handlers.set(name, handler)
      return dispose()
    }, post(event: string, snapshot: OverviewSnapshot) { if (event === 'state.updated') posts.push(snapshot) } },
    host: { async call(op: string) {
      if (op === 'secrets.protection') return { status: 'os-keyring' }
      if (op === 'agents.list') return { agents: [] }
      if (op === 'workspace.list') return { workspaces: [] }
      return {}
    } },
    events: { on: dispose },
    commands: { register: dispose },
    log() {}
  } as OrcaWorkerApi
  await activate(orca, createBridge)
  t.after(deactivate)
  const request = async <T,>(op: string, input?: unknown): Promise<T> => {
    const handler = handlers.get(op)
    assert.ok(handler, op)
    return await handler(input, { signal: new AbortController().signal }) as T
  }
  const pageRpc = createPageRpcHandler({
    ...pageRpcFixture(stores),
    applySettingsPatch: (patch) => request('settings.patchFast', patch)
  })
  return { ...stores, orca, request, pageRpc, posts }
}

test('reset and clear auth leave the existing keyring secret intact when preferences cannot commit', async (t) => {
  const h = await workerFixture(t, { proxyMode: 'custom', customProxyUrl: proxyUrl }, oldProxy)
  h.blockedWrites.add(PREFS_KEY)
  await assert.rejects(() => h.pageRpc('settings.reset', {}), /fixture disk write failed/)
  await assert.rejects(() => h.pageRpc('updateSettings', { clearProxyAuth: true }), /fixture disk write failed/)
  await assert.rejects(() => h.pageRpc('updateSettings', { customProxyUrl: 'http://127.0.0.1:7891' }), /fixture disk write failed/)
  assert.equal(h.secrets.delete.mock.callCount(), 0)
  assert.equal(h.keys.get(PROXY_AUTH_SECRET_KEY), oldProxy)
  const state = await h.request<OverviewSnapshot>('overview.getState')
  assert.equal(state.settings.customProxyUrl, proxyUrl)
  assert.equal(state.proxy?.hasCredentials, true)

  const vault = createProxySecretVault(h.orca)
  await vault.bootReconcile({}, { customProxyUrl: proxyUrl })
  const staged = await vault.preparePatch({ clearProxyAuth: true }, { ...DEFAULT_SETTINGS, customProxyUrl: proxyUrl })
  await staged.rollback()
  assert.equal(vault.getEffectiveProxy(), oldProxy)
})

for (const previousSecret of [oldProxy, undefined]) {
  test(`a failed settings write ${previousSecret ? 'restores the previous' : 'removes the new'} proxy secret`, async (t) => {
    const h = await workerFixture(t, { proxyMode: 'custom', customProxyUrl: proxyUrl }, previousSecret)
    h.blockedWrites.add(PREFS_KEY)
    await assert.rejects(() => h.pageRpc('updateSettings', { customProxyUrl: newProxy }), /fixture disk write failed/)
    assert.equal(h.keys.get(PROXY_AUTH_SECRET_KEY), previousSecret)
    const state = await h.request<OverviewSnapshot>('overview.getState')
    assert.equal(state.settings.customProxyUrl, proxyUrl)
    assert.equal(state.proxy?.hasCredentials, Boolean(previousSecret))
  })
}

test('cache write failure returns a committed warning and immediately rejects further translations', async (t) => {
  const h = await workerFixture(t, { translateConsent: true })
  h.blockedWrites.add(CACHE_KEY)
  const result = await h.pageRpc('updateSettings', { translateConsent: false }) as { ok: boolean; settings: PowertoolsSettings; warning?: string }
  assert.equal(result.ok, true)
  assert.equal(result.settings.translateConsent, false)
  assert.match(result.warning ?? '', /翻译授权已即时撤销，但磁盘缓存清理失败.*fixture disk write failed/)
  assert.equal((h.values.get(PREFS_KEY) as PowertoolsSettings).translateConsent, false)
  const next = await h.request<{ consentRequired?: boolean }>('translate.text', { text: textToTranslate, targetLang: 'zh-CN' })
  assert.equal(next.consentRequired, true)

  await h.pageRpc('updateSettings', { translateConsent: true })
  const imported = await h.pageRpc('settings.import', { json: '{"translateConsent":false}' }) as { ok: boolean; warning?: string }
  assert.equal(imported.ok, true)
  assert.match(imported.warning ?? '', /磁盘缓存清理失败/)
  await h.pageRpc('updateSettings', { translateConsent: true })
  const reset = await h.pageRpc('settings.reset', {}) as typeof result
  assert.equal(reset.ok, true)
  assert.match(reset.warning ?? '', /磁盘缓存清理失败/)
})

test('a pending translation cache read cannot restore pre-revocation entries', async () => {
  const pending = Promise.withResolvers<unknown>()
  let settings = { ...DEFAULT_SETTINGS, translateConsent: true, translateEngine: 'google' as const }
  const translator = createTranslator({
    storage: { get: () => pending.promise, set: async () => {} }, getSettings: () => settings,
    requestText: async () => ({ status: 200, headers: {}, body: '[[["新译文"]]]' })
  })
  const payload = { text: textToTranslate, targetLang: 'zh-CN' as const }
  const started = translator.translateText(payload)
  settings = { ...settings, translateConsent: false }
  const revoked = translator.revokeConsentAndClear()
  pending.resolve({ generation: 19, entries: {
    [hashCacheKey('google', 'zh-CN', textToTranslate)]: {
      translatedMasked: '旧译文', expiresAt: Date.now() + 30_000, engineUsed: 'google'
    }
  } })
  assert.equal((await started).consentRequired, true)
  await revoked
  settings = { ...settings, translateConsent: true }
  const result = await translator.translateText(payload)
  assert.equal(result.translatedText, '新译文')
  assert.notEqual(result.fromCache, true)
})

test('provider fetchModels RPC uses the saved key only for its original origin', async (t) => {
  const requests: Array<{ url: string; authorization?: string }> = []
  const deps = pageRpcFixture(mockStores(t), async (url, options) => {
    requests.push({ url, authorization: options.headers?.Authorization })
    return { status: 200, bodyText: '{"data":[{"id":"available-model"}]}' }
  })
  const baseUrl = 'https://original.example/v1'
  const saved = await deps.aiProviders.upsertProvider({ name: 'Fixture', protocol: 'openai', baseUrl, apiKey: 'fixture-secret' })
  assert.ok(saved.provider)
  const handle = createPageRpcHandler(deps)
  const input = { id: saved.provider.id, protocol: 'openai', baseUrl }
  const fetched = await handle('providers.fetchModels', input) as { ok: boolean; models: string[] }
  assert.equal(fetched.ok, true)
  assert.deepEqual(fetched.models, ['available-model'])
  assert.deepEqual(requests, [{ url: baseUrl + '/models', authorization: 'Bearer fixture-secret' }])
  const rejected = await handle('providers.fetchModels', { ...input, baseUrl: 'https://changed.example/v1' }) as { ok: boolean; error: string }
  assert.equal(rejected.ok, false)
  assert.match(rejected.error, /重新填写 API Key/)
  assert.equal(requests.length, 1)
})

function varint(value: number): Buffer {
  const bytes: number[] = []
  while (value >= 128) {
    bytes.push(value % 128 + 128)
    value = Math.floor(value / 128)
  }
  return Buffer.from([...bytes, value])
}

function wire(field: number, value: number | Buffer | string): Buffer {
  if (typeof value === 'number') return Buffer.concat([varint(field * 8), varint(value)])
  const bytes = typeof value === 'string' ? Buffer.from(value) : value
  return Buffer.concat([varint(field * 8 + 2), varint(bytes.length), bytes])
}

function generation(model: string, enumId: number, opts: { execution?: number; turn?: string; steps?: Array<number | Buffer>; usedTokens?: number } = {}): Buffer {
  const usage = Buffer.concat([wire(2, 240), wire(3, 100), wire(5, 160)])
  const limits = Buffer.concat([wire(1, opts.usedTokens ?? 600), wire(4, 2000)])
  const chat = Buffer.concat([wire(3, enumId), wire(4, usage), wire(9, wire(10, limits)),
    wire(11, wire(1, 1)), wire(12, wire(1, 2)), wire(19, model.toLowerCase()), wire(21, model)])
  return Buffer.concat([wire(1, chat),
    ...(opts.steps ?? []).map((step) => wire(2, step)),
    ...(opts.execution ? [wire(3, wire(60, wire(1, opts.execution)))] : []),
    ...(opts.turn ? [wire(4, opts.turn)] : [])])
}

const dec3 = new Date(2026, 11, 3, 12)
const dec4 = new Date(2026, 11, 4, 12)

function telemetryFixture(t: TestContext) {
  const homeDir = mkdtempSync(path.join(os.tmpdir(), 'pt-review-r1-'))
  t.after(() => rmSync(homeDir, { recursive: true, force: true }))
  const dir = path.join(homeDir, '.gemini', 'antigravity-cli', 'conversations')
  mkdirSync(dir, { recursive: true })
  function write(id: string, rows: Buffer[], mtime: Date = dec4, steps?: Array<[number, Buffer]>) {
    const file = path.join(dir, id + '.db')
    const db = new DatabaseSync(file)
    try {
      db.exec('CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY, data BLOB)')
      const addRow = db.prepare('INSERT INTO gen_metadata VALUES (?, ?)')
      rows.forEach((row, index) => addRow.run(index, row))
      if (steps) {
        db.exec('CREATE TABLE steps(idx INTEGER PRIMARY KEY, metadata BLOB)')
        const addStep = db.prepare('INSERT INTO steps VALUES (?, ?)')
        for (const [index, metadata] of steps) addStep.run(index, metadata)
      }
    } finally {
      db.close()
    }
    utimesSync(file, mtime, mtime)
  }
  return { homeDir, write }
}

test('Antigravity request timestamps use the earliest referenced step, with packed and repeated indices', (t) => {
  const { homeDir, write } = telemetryFixture(t)
  const sec = dec3.getTime() / 1000
  write('conv-time', [
    generation('Dated', 1, { steps: [130, Buffer.concat([varint(131), varint(99)])] }),
    generation('Untimestamped', 2, { steps: [99] })
  ], dec4, [[130, wire(1, wire(1, sec + 4))],
    [131, Buffer.concat([wire(1, wire(1, 4)), wire(6, Buffer.concat([wire(1, sec), wire(2, 125_000_000)]))])]])
  const snap = createSpeedSampler().summarizeSpeed(homeDir, dec4.getTime())
  assert.deepEqual(snap.usage?.rows.map((row) => [row.ymd, row.model, row.requests]), [['2026-12-03', 'Dated', 1]])
  assert.deepEqual(snap.recentRequests?.map((entry) => entry.t), [dec3.getTime() + 125])
  assert.deepEqual(snap.recentTpsSeries, [50])
  assert.equal(snap.latestModel, 'Dated')
  assert.equal(snap.totals?.totalTokens, 1000)
  assert.equal(snap.totals?.requests, 2)
  assert.equal(snap.byModel?.length, 2)
  assert.equal(snap.activeContext?.model, 'Untimestamped')
  assert.equal(snap.activeContext?.usedTokens, 600)
  assert.equal(snap.activeContext?.maxTokens, 2000)
  assert.equal(snap.activeContext?.usedPercent, 30)
})

test('switching sessions resolves only the mapped context, including outside the recent database window', async (t) => {
  const { homeDir, write } = telemetryFixture(t)
  write('conv-2', [generation('Older target', 2)], dec3)
  for (let i = 0; i < 8; ++i) {
    write(`conv-new-${i}`, [generation(`Recent ${i}`, i + 3)], new Date(dec4.getTime() + i * 1000))
  }
  const sampler = createSpeedSampler()
  const target = { sessionId: 's2', provider: 'antigravity', conversationId: 'conv-2' }
  const sample = (input?: Parameters<typeof sampler.summarizeSpeed>[2]) => sampler.summarizeSpeed(homeDir, dec4.getTime(), input)
  assert.equal(sample().activeContext?.model, 'Recent 7')
  assert.equal(sample(target).activeContext?.model, 'Older target')
  assert.equal(sample(target).totals?.requests, 8)
  assert.equal(sample(target).latestModel, undefined)
  for (const invalid of [{ ...target, provider: 'codex' }, { ...target, conversationId: undefined },
    { ...target, conversationId: 'conv-missing' }, { ...target, conversationId: '../conv-2' }]) {
    assert.equal(sample(invalid).activeContext, undefined)
  }
  let quotaCalls = 0
  const quota = createQuotaTelemetryService({ homeDir, now: () => dec4.getTime(), mockMode: true,
    listCustomProviders: async () => [], getProviderSecret: unexpected, probeEndpointQuota: unexpected,
    runOrcaAccountList: async () => { quotaCalls++; return null } })
  assert.equal((await quota.buildSummary(false, target)).activeContext?.model, 'Older target')
  assert.equal((await quota.buildSummary(false, { ...target, conversationId: 'conv-new-2' })).activeContext?.model, 'Recent 2')
  assert.equal((await quota.buildSummary(false, { ...target, provider: 'codex' })).activeContext, undefined)
  assert.equal(quotaCalls, 1)
})

test('Orchestrator partners require the current execution model and prefer the same turn', (t) => {
  const { homeDir, write } = telemetryFixture(t)
  const planner = generation('Current planner', 1, { execution: 2, turn: 'active-turn' })
  const anotherTurn = generation('Another planner', 3, { execution: 2, turn: 'other-turn' })
  const unrelated = generation('Unrelated planner', 4, { execution: 5, turn: 'active-turn' })
  const executor = generation('Current execution', 2, { execution: 2, turn: 'active-turn' })
  write('conv-pair', [planner, anotherTurn, unrelated, executor])
  write('conv-pending', [planner, anotherTurn, unrelated, generation('New execution', 2, { execution: 2, turn: 'new-turn' })])
  write('conv-normal', [planner, executor, generation('Regular model', 6)])
  const sampler = createSpeedSampler()
  const context = (conversationId: string) => sampler.summarizeSpeed(homeDir, +dec4, { conversationId }).activeContext
  assert.equal(context('conv-normal')?.model, 'Regular model')
  assert.equal(context('conv-normal')?.models, undefined)
  assert.deepEqual(context('conv-pair')?.models?.map(({ fullName, role, isCurrent, maxTokens }) => [fullName, role, isCurrent, maxTokens]), [
    ['Current execution', 'execution', true, 2000], ['Current planner', 'planner', false, 2000]
  ])
  assert.equal(context('conv-pending')?.models?.find((entry) => entry.role === 'planner')?.fullName, 'Another planner')
})

function sessionMappings(t: TestContext, homeDir: string, mappings: string[][]) {
  const dbPath = path.join(homeDir, 'agent-session-domain.db')
  const db = new DatabaseSync(dbPath)
  try {
    db.exec(`
      CREATE TABLE agent_session_records (session_id TEXT PRIMARY KEY, record_json TEXT);
      CREATE TABLE journal_chat_state (session_id TEXT, workspace_id TEXT, last_activity_at INTEGER, last_sequence INTEGER);
      CREATE TABLE journal_items (session_id TEXT, sequence INTEGER, kind TEXT, lifecycle_state TEXT, turn_completed_at INTEGER, payload_json TEXT);
    `)
    const add = db.prepare('INSERT INTO agent_session_records VALUES (?, ?)')
    for (const [id, provider, conversationId] of mappings) {
      add.run(id, JSON.stringify({ provider, providerHandleChain: [{ linkId: conversationId }] }))
    }
  } finally {
    db.close()
  }
  const originalDbPath = process.env.ORCA_PT_SESSION_DB_PATH
  t.after(() => {
    if (originalDbPath === undefined) delete process.env.ORCA_PT_SESSION_DB_PATH
    else process.env.ORCA_PT_SESSION_DB_PATH = originalDbPath
  })
  process.env.ORCA_PT_SESSION_DB_PATH = dbPath
  return dbPath
}

test('worker snapshots and explicit telemetry refresh follow the Orca session mapping', async (t) => {
  const { homeDir, write } = telemetryFixture(t)
  const older = '11111111-1111-1111-1111-111111111111'
  const newer = '22222222-2222-2222-2222-222222222222'
  write(older, [generation('Mapped older', 1)], dec3)
  write(newer, [generation('Mapped newer', 2)], dec4)
  const dbPath = sessionMappings(t, homeDir, [['antigravity-old', 'antigravity', older], ['antigravity-new', 'antigravity', newer],
    ['codex', 'codex', older], ['unmapped', 'antigravity', '']])
  const h = await workerFixture(t, {}, undefined, homeDir)
  for (const [sessionId, model] of [['antigravity-old', 'Mapped older'], ['antigravity-new', 'Mapped newer'],
    ['codex', undefined], ['unmapped', undefined]]) {
    await h.request('session.setActive', { sessionId })
    const snap = await h.request<OverviewSnapshot>('overview.getState')
    assert.equal(snap.activeSession?.sessionId, sessionId)
    assert.equal(snap.telemetry?.activeContext?.model, model)
    const refreshed = await h.request<NonNullable<OverviewSnapshot['telemetry']>>('telemetry.refresh')
    assert.equal(refreshed.activeContext?.model, model)
  }
  const updatedDb = new DatabaseSync(dbPath)
  try {
    updatedDb.prepare('UPDATE agent_session_records SET record_json = ? WHERE session_id = ?').run(
      JSON.stringify({ provider: 'antigravity', providerHandleChain: [{ linkId: newer }] }), 'unmapped'
    )
  } finally {
    updatedDb.close()
  }
  const remapped = await h.request<OverviewSnapshot>('overview.getState')
  assert.equal(remapped.activeSession?.providerConversationId, newer)
  assert.equal(remapped.telemetry?.activeContext?.model, 'Mapped newer')
})

test('switching during a quota refresh fences worker reads, sidebar posts and CDP pushes', { timeout: 5000 }, async (t) => {
  const { homeDir, write } = telemetryFixture(t)
  const convA = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
  const convB = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'
  write(convA, [generation('Session A', 1, { usedTokens: 1000 })])
  write(convB, [generation('Session B', 2, { usedTokens: 250 })])
  sessionMappings(t, homeDir, [['sess-a', 'antigravity', convA], ['sess-b', 'antigravity', convB]])

  const reachedBilling = Promise.withResolvers<void>()
  const releaseBilling = Promise.withResolvers<void>()
  let holdBilling = false
  const server = createServer(async (_req, res) => {
    if (holdBilling) { reachedBilling.resolve(); await releaseBilling.promise }
    res.end(JSON.stringify({ balance: 12 }))
  })
  t.after(() => { releaseBilling.resolve(); server.closeAllConnections(); server.close() })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const baseUrl = `http://127.0.0.1:${address.port}`
  const contexts: Array<ActiveContextSummary | undefined> = []
  const snapshots: OverviewSnapshot[] = []
  const h = await workerFixture(t, {}, undefined, homeDir, (deps) => {
    const bridge = createCdpBridge(deps)
    t.mock.method(bridge, 'pushTelemetryToPages', async (tel: TelemetrySummary) => { contexts.push(tel.activeContext) })
    t.mock.method(bridge, 'pushFullSnapshotToPages', async (snap: OverviewSnapshot) => { snapshots.push(snap) })
    return bridge
  })
  await h.request('session.setActive', { sessionId: 'sess-a' })
  const provider = await h.request<{ ok: boolean }>('providers.upsert', {
    name: 'Local billing fixture', protocol: 'openai', baseUrl, billingEndpoint: baseUrl + '/billing', apiKey: 'fixture-key'
  })
  assert.equal(provider.ok, true)
  const original = await h.request<OverviewSnapshot>('overview.getState')
  assert.equal(original.telemetry?.activeContext?.usedTokens, 1000)
  assert.equal(contexts.at(-1)?.sessionId, 'sess-a')
  const postStart = h.posts.length, telemetryStart = contexts.length, snapshotStart = snapshots.length
  holdBilling = true
  const refresh = h.request<TelemetrySummary>('telemetry.refresh')
  await reachedBilling.promise
  await h.request('session.setActive', { sessionId: 'sess-b' })
  const read = h.request<OverviewSnapshot>('overview.getState')
  releaseBilling.resolve()

  const snap = await read
  assert.equal(snap.activeSession?.sessionId, 'sess-b')
  assert.equal((await refresh).activeContext?.sessionId, 'sess-b')
  const contextValues = (context?: ActiveContextSummary) => [context?.sessionId, context?.usedTokens]
  assert.deepEqual(contextValues(snap.telemetry?.activeContext), ['sess-b', 250])
  assert.deepEqual(h.posts.slice(postStart).map((state) => contextValues(state.telemetry?.activeContext)), [['sess-b', 250]])
  assert.deepEqual(contexts.slice(telemetryStart).map(contextValues), [['sess-b', 250]])
  assert.deepEqual(snapshots.slice(snapshotStart).map((state) => contextValues(state.telemetry?.activeContext)), [['sess-b', 250]])
})

test('chat enhancement clears the old context on tab mutation and discards late updates', () => {
  let sessionId = 'sess-a'
  let scan: (() => void) | undefined
  let onMutation: ((records: MutationRecord[]) => void) | undefined
  let observedAttributes: string[] | undefined
  const calls: string[] = []
  const rendered: unknown[] = []
  const snapshots: OverviewSnapshot[] = []
  const noop = () => {}
  class MockElement { closest() { return null } }
  const tab = Object.assign(new MockElement(), { getAttribute: () => `structured-agent-session-${sessionId}` })
  const body = { children: [], appendChild: noop }
  const window = { top: {}, setTimeout: (callback: () => void) => { scan = callback; return 1 }, addEventListener: noop }
  window.top = window
  const location = { protocol: 'file:', href: 'file:///orca/out/renderer/index.html' }
  const sandbox = vm.createContext({ window, location, Element: MockElement,
    document: { body, documentElement: { classList: { contains: () => false }, setAttribute: noop, removeAttribute: noop },
      getElementById: () => null, addEventListener: noop, querySelectorAll: () => [],
      querySelector: (selector: string) => selector === '[data-testid="sortable-tab"][data-active="true"]' ? tab : null,
      createElement: () => ({ setAttribute: noop, attachShadow: () => ({ appendChild: noop }) }) },
    MutationObserver: class {
      constructor(callback: typeof onMutation) { onMutation ??= callback }
      observe(target: object, options: MutationObserverInit) { if (target === body) observedAttributes = options.attributeFilter }
    },
    __orcaPtDom: { updateComposerAndStatusBar: (tel: OverviewSnapshot['telemetry']) => { rendered.push(tel?.activeContext?.sessionId) } },
    __orcaPtWorkspace: { updateSnapshot: (snap: OverviewSnapshot) => { snapshots.push(snap) }, syncNavEntries: noop },
    __orcaPowertoolsHost: (input: string) => {
      const { id, op, payload } = JSON.parse(input)
      if (op === 'activeSession') calls.push(payload.sessionId)
      sandbox.__orcaPowertoolsReceive(id, { ok: true })
    }
  })
  const source = readFileSync(new URL('../injected/chat-enhancer.js', import.meta.url), 'utf8')
  vm.runInContext(source, sandbox)
  const telA = { activeContext: { sessionId: 'sess-a', usedTokens: 1000 } }
  const telB = { activeContext: { sessionId: 'sess-b', usedTokens: 250 } }
  sandbox.__orcaPowertoolsBoot({ allowedUrls: [location.href] }, telA)
  scan?.()
  assert.equal(rendered.at(-1), 'sess-a')
  sessionId = 'sess-b'
  assert.ok(observedAttributes?.includes('data-active'))
  assert.ok(onMutation)
  onMutation([{ target: tab, type: 'attributes', attributeName: 'data-active' } as MutationRecord])
  assert.deepEqual(calls, ['sess-a', 'sess-b'])
  assert.equal(rendered.at(-1), undefined)
  sandbox.__orcaPowertoolsUpdateTelemetry(telA)
  assert.equal(rendered.at(-1), undefined)
  sandbox.__orcaPowertoolsUpdateSnapshot({ seq: 100, activeSession: { sessionId: 'sess-a' }, telemetry: telA })
  assert.equal(snapshots.length, 0)
  sandbox.__orcaPowertoolsUpdateSnapshot({ seq: 102, activeSession: { sessionId: 'sess-b' }, telemetry: telA })
  assert.equal(snapshots.at(-1)?.telemetry?.activeContext, undefined)
  sandbox.__orcaPowertoolsUpdateSnapshot({ seq: 101, activeSession: { sessionId: 'sess-b' }, telemetry: telB })
  assert.equal(snapshots.length, 1)
  sandbox.__orcaPowertoolsUpdateTelemetry(telB)
  assert.equal(rendered.at(-1), 'sess-b')
})

test('CDP target discovery rejects non-array JSON and drops malformed targets', async (t) => {
  let reply: unknown = {}
  const server = createServer((_req, res) => res.end(JSON.stringify(reply)))
  t.after(() => server.close())
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const url = `http://127.0.0.1:${address.port}/json/list`
  const discover = async () => parseCdpTargetList(await fetchLocalJson(url))
  await assert.rejects(discover, /CDP \/json\/list 响应必须是数组/)
  const valid = { id: 'page', type: 'page', url: 'file:///index.html' }
  reply = [null, { ...valid, id: 123 }, { type: 'page', url: valid.url }, { ...valid, id: ' ' },
    { ...valid, url: null }, { ...valid, webSocketDebuggerUrl: {} }, { ...valid, type: 2 }, valid]
  assert.deepEqual(await discover(), [valid])
})

test('panel snapshots validate translation flags, modes and session telemetry ids', () => {
  const snap = {
    updatedAt: 1, workspace: { displayName: 'Fixture' }, cdp: { connected: false },
    settings: { translateMode: 'bilingual' }, agents: [], reviews: [], pendingManualTranslate: true,
    telemetry: { updatedAt: 1, recentTpsSeries: [], byModel: [], quotas: [], activeContext: { sessionId: 'fixture' } },
    activeSession: { sessionId: 'fixture', title: 'Fixture', provider: 'antigravity',
      sessionActive: false, providerConversationId: 'conv-2', plan: null, recentTools: [], subagents: [] }
  }
  assert.ok(isValidOverviewSnapshot(snap))
  assert.ok(!isValidOverviewSnapshot({ ...snap, pendingManualTranslate: 'yes' }))
  assert.ok(!isValidOverviewSnapshot({ ...snap, settings: { translateMode: 'bad' } }))
  assert.ok(!isValidOverviewSnapshot({ ...snap, activeSession: { ...snap.activeSession, providerConversationId: 7 } }))
  assert.ok(!isValidOverviewSnapshot({ ...snap, telemetry: { ...snap.telemetry, activeContext: { sessionId: 7 } } }))
})

test('the rheostat closes its AudioContext once on disposal and recreates it on the next detent', () => {
  const buttons: Array<{ listeners: Map<string, () => void> }> = []
  function el(tag: string) {
    const listeners = new Map<string, () => void>()
    const node = { listeners, append() {}, appendChild() {}, setAttribute() {}, removeAttribute() {}, style: { setProperty() {} },
      addEventListener: (type: string, listener: () => void) => { listeners.set(type, listener) } }
    if (tag === 'button') buttons.push(node)
    return node
  }
  let opened = 0
  let closed = 0
  class AudioContext {
    constructor() { opened++ }
    async close() { closed++ }
  }
  const script = readFileSync(new URL('../injected/composer-rheostat.js', import.meta.url), 'utf8')
  const sandbox = vm.createContext({ document: { createElement: el }, AudioContext })
  vm.runInContext(script, sandbox)
  const api = sandbox.__orcaPtRheostat
  const mount = () => api.createRheostatControl({
    choices: [{ value: 'low', label: 'Low' }, { value: 'high', label: 'High' }], value: 'low',
    config: { effortRheostatSound: true, effortRheostatStyle: 'minimal' }, onCommit: () => true
  })
  mount()
  buttons.at(-1)?.listeners.get('click')?.()
  assert.equal(opened, 1)
  api.dispose()
  api.dispose()
  assert.equal(closed, 1)
  mount()
  buttons.at(-1)?.listeners.get('click')?.()
  api.dispose()
  assert.equal(opened, 2)
  assert.equal(closed, 2)
})

test('light and dark fallback accents meet WCAG AA for text and the switch thumb', () => {
  const css = readFileSync(new URL('../injected/chat-styles.js', import.meta.url), 'utf8')
  const luminance = (hex: string) => {
    const weights = [0.2126, 0.7152, 0.0722]
    return (hex.match(/../g) ?? []).reduce((sum, pair, index) => {
      const srgb = parseInt(pair, 16) / 255
      const linear = srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4
      return sum + weights[index] * linear
    }, 0)
  }
  const themes = [...css.matchAll(/:host(?:\(\[data-theme="dark"\]\))? \{[^}]*--pt-accent: #([0-9a-f]{6}); --pt-accent-fg: #([0-9a-f]{6});/g)]
  assert.equal(themes.length, 2)
  for (const [, accent, foreground] of themes) {
    const colors = [luminance(accent), luminance(foreground)]
    assert.ok((Math.max(...colors) + 0.05) / (Math.min(...colors) + 0.05) >= 4.5)
  }
})
