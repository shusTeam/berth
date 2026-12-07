import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import type net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createAgentLiveService } from '../src/agent-live.ts'
import { createAiProvidersService } from '../src/ai-providers.ts'
import { createCdpBridge } from '../src/cdp-client.ts'
import { createLauncherHelper } from '../src/launcher-helper.ts'
import { DEFAULT_SETTINGS, type PowertoolsSettings } from '../src/protocol.ts'
import { computeWeeklyPace, createQuotaTelemetryService, resolveSpeedMetrics, robustPeakTps } from '../src/quota-telemetry.ts'
import { createSpeedSampler, type SpeedSample } from '../src/speed-telemetry.ts'
import { createTranslator } from '../src/translator.ts'
import { createPageRpcHandler } from '../src/worker-page-rpc.ts'
import { mergeSettings } from '../src/worker-prefs.ts'

function createMemStores() {
  const storageMap = new Map<string, unknown>()
  const secretMap = new Map<string, string>()
  return {
    storageMap,
    secretMap,
    storage: {
      get: async (k: string) => storageMap.get(k),
      set: async (k: string, v: unknown) => { storageMap.set(k, v) }
    },
    secrets: {
      get: async (k: string) => secretMap.get(k) ?? null,
      set: async (k: string, v: string) => { secretMap.set(k, v) },
      delete: async (k: string) => { secretMap.delete(k) }
    }
  }
}

test('aiProviders isolates secrets, parses models across protocols, imports from agy, and probes independent billing APIs', async () => {
  const tmpHome = mkdtempSync(path.join(os.tmpdir(), 'orca-pt-prov-'))
  const agyDir = path.join(tmpHome, '.gemini', 'antigravity', 'plugin_data', 'agy-powertools')
  mkdirSync(agyDir, { recursive: true })
  writeFileSync(
    path.join(agyDir, 'ai-providers.json'),
    JSON.stringify({
      version: 1,
      providers: [
        { id: 'agy1', name: 'Imported Relay', protocol: 'openai-responses', baseUrl: 'https://relay.example.com/v1', apiKey: 'sk-imported', models: ['gpt-6-relay'] }
      ]
    }),
    'utf8'
  )

  const stores = createMemStores()
  const calls: Array<{ url: string; headers?: Record<string, string> }> = []
  const svc = createAiProvidersService({
    storage: stores.storage,
    secrets: stores.secrets,
    homeDir: tmpHome,
    requestJson: async (url, init) => {
      calls.push({ url, headers: init.headers })
      if (url === 'https://openai.example/v1/models') return { status: 200, bodyText: JSON.stringify({ data: [{ id: 'gpt-5.4-codex' }] }) }
      if (url === 'https://claude.example/v1/models') return { status: 200, bodyText: JSON.stringify({ data: [{ id: 'claude-opus-4-6' }] }) }
      if (url === 'https://gemini.example/v1beta/models') return { status: 200, bodyText: JSON.stringify({ models: [{ name: 'models/gemini-2.5-flash' }] }) }
      if (url === 'https://openrouter.ai/api/v1/credits') return { status: 200, bodyText: JSON.stringify({ data: { total_credits: 50, total_usage: 12.25 } }) }
      if (url === 'https://api.deepseek.com/user/balance') return { status: 200, bodyText: JSON.stringify({ balance_infos: [{ currency: 'CNY', total_balance: '88.50' }] }) }
      if (url === 'https://relay.example.com/v1/usage') return { status: 200, bodyText: JSON.stringify({ balance: 42.5 }) }
      if (url === 'https://bill.example.com/v1/usage') return { status: 404, bodyText: '' }
      if (url === 'https://bill.example.com/v1/dashboard/billing/subscription') return { status: 200, bodyText: JSON.stringify({ hard_limit_usd: 100 }) }
      if (url.startsWith('https://bill.example.com/v1/dashboard/billing/usage')) return { status: 200, bodyText: JSON.stringify({ total_usage: 2550 }) }
      return { status: 404, bodyText: '' }
    }
  })

  try {
    const up = await svc.upsertProvider({
      name: 'Direct OpenAI',
      protocol: 'openai',
      baseUrl: 'https://openai.example/v1/',
      apiKey: 'sk-secret-value',
      models: 'gpt-5.4-codex, custom-m'
    })
    assert.equal(up.ok, true)
    assert.equal(up.provider?.hasApiKey, true)
    const rawStorageJson = JSON.stringify(Array.from(stores.storageMap.values()))
    assert.equal(rawStorageJson.includes('sk-secret-value'), false)
    assert.equal(stores.secretMap.get(`aiProvider.key.${up.provider?.id}`), 'sk-secret-value')

    const list = await svc.listProviders()
    assert.equal(list.length, 1)
    assert.equal('apiKey' in list[0], false)

    const m1 = await svc.fetchModels({ id: up.provider?.id })
    const m2 = await svc.fetchModels({ protocol: 'anthropic', baseUrl: 'https://claude.example', apiKey: 'ak-1' })
    const m3 = await svc.fetchModels({ protocol: 'gemini', baseUrl: 'https://gemini.example', apiKey: 'gk-1' })
    assert.deepEqual(m1.models, ['gpt-5.4-codex'])
    assert.deepEqual(m2.models, ['claude-opus-4-6'])
    assert.deepEqual(m3.models, ['gemini-2.5-flash'])
    assert.equal(calls.find((c) => c.url.includes('claude.example'))?.headers?.['x-api-key'], 'ak-1')
    assert.equal(calls.find((c) => c.url.includes('gemini.example'))?.headers?.['x-goog-api-key'], 'gk-1')

    const imp1 = await svc.importFromAgy()
    const imp2 = await svc.importFromAgy()
    assert.equal(imp1.importedCount, 1)
    assert.equal(imp2.importedCount, 0)

    const qOr = await svc.probeEndpointQuota({ name: 'OR', baseUrl: 'https://openrouter.ai/api/v1', apiKey: 'k1' })
    const qDs = await svc.probeEndpointQuota({ name: 'DS', baseUrl: 'https://api.deepseek.com', apiKey: 'k2' })
    const qRelay = await svc.probeEndpointQuota({ name: 'Relay', baseUrl: 'https://relay.example.com/v1', apiKey: 'k3' })
    const qBill = await svc.probeEndpointQuota({ name: 'Bill', baseUrl: 'https://bill.example.com/v1', apiKey: 'k4' })
    const qMetered = await svc.probeEndpointQuota({ name: 'NoBill', baseUrl: 'https://plain.example.com/v1', apiKey: 'k5' })
    assert.equal(qOr.balanceText, '$37.75')
    assert.equal(qDs.balanceText, '¥88.50')
    assert.equal(qRelay.balanceText, '$42.50')
    assert.equal(qBill.balanceText, '$74.50')
    assert.equal(qMetered.kind, 'metered')

    const delRes = await svc.deleteProvider(up.provider!.id)
    assert.equal(delRes.ok, true)
    assert.equal(stores.secretMap.has(`aiProvider.key.${up.provider!.id}`), false)
  } finally {
    rmSync(tmpHome, { recursive: true, force: true })
  }
})

test('aiProviders blocks HTTPS to HTTP redirect downgrade', async () => {
  const srv = http.createServer((_req, res) => res.writeHead(200).end('{}'))
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r))
  const port = (srv.address() as net.AddressInfo).port
  const originalFetch = globalThis.fetch
  globalThis.fetch = (async () =>
    new Response(null, { status: 302, headers: { location: `http://127.0.0.1:${port}/v1/models` } })) as typeof fetch
  try {
    const stores = createMemStores()
    const svc = createAiProvidersService({ storage: stores.storage, secrets: stores.secrets })
    const res = await svc.fetchModels({ protocol: 'openai', baseUrl: 'https://secure.example.com/v1', apiKey: 'sk-x' })
    assert.equal(res.ok, false)
    assert.match(res.error || '', /HTTPS.*HTTP/)
  } finally {
    globalThis.fetch = originalFetch
    srv.close()
  }
})

test('quotaTelemetry distinguishes direct third-party APIs without Magpie and optionally merges Magpie Devin/Sub2API quotas', async () => {
  const tmpHome = mkdtempSync(path.join(os.tmpdir(), 'orca-pt-tel-'))
  try {
    // 1. Standalone Harness custom API (no ~/.config/magpie directory)
    mkdirSync(path.join(tmpHome, '.codex'), { recursive: true })
    writeFileSync(
      path.join(tmpHome, '.codex', 'config.toml'),
      ['model_provider = "myrelay"', 'model = "gpt-5.4-codex"', '[model_providers.myrelay]', 'base_url = "https://relay-only.example.com/v1"', 'experimental_bearer_token = "sk-relay"'].join('\n'),
      'utf8'
    )
    const standalone = createQuotaTelemetryService({
      mockMode: true,
      homeDir: tmpHome,
      listCustomProviders: async () => [],
      getProviderSecret: async () => '',
      probeEndpointQuota: async () => ({ kind: 'balance', balanceText: '$19.80', windows: [] }),
      runOrcaAccountList: async () => ({
        rateLimits: {
          codex: { status: 'ok', session: { usedPercent: 4, windowMinutes: 300, resetsAt: Date.now() + 3_600_000 } },
          antigravity: {
            status: 'ok',
            buckets: [{ group: 'Gemini Models', windowName: 'Five Hour Limit Remaining', usedPercent: 40, windowMinutes: 300, resetsAt: Date.now() + 3_600_000 }]
          }
        }
      })
    })
    const sum1 = await standalone.buildSummary(true)
    const directCard = sum1.quotas.find((q) => q.source === 'direct-harness')
    const officialCodex = sum1.quotas.find((q) => q.id === 'orca:codex')
    assert.equal(directCard?.balanceText, '$19.80')
    assert.equal(officialCodex?.active, false)
    assert.equal(officialCodex?.routeRole, '闲置官号')
    assert.equal(sum1.quotas.some((q) => q.source === 'magpie'), false)

    // 2. With optional ~/.config/magpie present + speed telemetry logs
    mkdirSync(path.join(tmpHome, '.config', 'magpie'), { recursive: true })
    writeFileSync(
      path.join(tmpHome, '.config', 'magpie', 'applied.json'),
      JSON.stringify({ claude: { fields: { model: 'claude-opus-4-6[1m]' } }, codex: { fields: { model: 'gpt-5.4-codex' } } }),
      'utf8'
    )
    writeFileSync(
      path.join(tmpHome, '.config', 'magpie', 'usage.jsonl'),
      JSON.stringify({ t: '2026-12-03T10:00:00Z', req: 'gpt-5.4-codex', provider: 'sub2api', out: 420, in: 1000, cache_read: 9000, ttft_ms: 1200, flow_ms: 6000, ms: 7200 }) + '\n',
      'utf8'
    )
    const withMagpie = createQuotaTelemetryService({
      mockMode: true,
      homeDir: tmpHome,
      listCustomProviders: async () => [],
      getProviderSecret: async () => '',
      probeEndpointQuota: async () => ({ kind: 'metered', windows: [] }),
      runOrcaAccountList: async () => ({}),
      runMagpieQuota: async () => [
        { provider: 'devin', name: `Devin${String.fromCodePoint(0xb7)}shusfun`, windows: [{ name: '7 days', remaining: 35, resetsAt: '2026-12-06T08:00:00Z' }] },
        { provider: 'sub2api', name: 'Sub2API', balance: '$60182.40', last: true }
      ]
    })
    const sum2 = await withMagpie.buildSummary(true)
    const devinCard = sum2.quotas.find((q) => q.id === 'magpie:devin')
    const subCard = sum2.quotas.find((q) => q.id === 'magpie:sub2api')
    assert.equal(devinCard?.name, 'Devin / shusfun')
    assert.equal(devinCard?.windows[0].remainingPercent, 35)
    assert.equal(devinCard?.windows[0].windowKind, 'weekly')
    assert.equal(subCard?.balanceText, '$60182.40')
    assert.equal(sum2.latestTps, 70)
    assert.equal(sum2.latestCacheHitPercent, 90)
  } finally {
    rmSync(tmpHome, { recursive: true, force: true })
  }
})

test('quotaTelemetry falls back to agy usage only for unusable Orca windows', async () => {
  const tmpHome = mkdtempSync(path.join(os.tmpdir(), 'orca-pt-agy-'))
  try {
    const now = Date.parse('2026-12-04T06:03:51Z')
    const reset = Date.parse('2026-12-08T06:03:51Z')
    const usage = [
      'Gemini Models\tWeekly Limit Remaining\t40%\t2026-12-08T06:03:51Z',
      'Gemini Models\tFive Hour Limit Remaining\t94%\t2026-12-04T10:28:34Z',
      'Claude and GPT models\tWeekly Limit Remaining\t100%\t1970-01-01T00:00:00Z',
      'Claude and GPT models\tFive Hour Limit Remaining\t92.5%\t1970-01-01T00:00:00Z',
      'Header\tWeekly Limit Remaining\tbad\tnot a date'
    ].join('\r\n')
    let antigravity: Record<string, unknown> = { status: 'unavailable' }
    const service = createQuotaTelemetryService({
      homeDir: tmpHome, now: () => now, mockMode: true,
      listCustomProviders: async () => [], getProviderSecret: async () => '', probeEndpointQuota: async () => ({ kind: 'metered', windows: [] }),
      runAgyUsage: async () => usage,
      runOrcaAccountList: async () => ({ rateLimits: { antigravity, codex: { status: 'ok', weekly: { usedPercent: 20, resetsAt: reset } } } })
    })
    const summary = await service.buildSummary()
    const gemini = summary.quotas.find((card) => card.id === 'orca:agy:Gemini Models')
    const claude = summary.quotas.find((card) => card.id === 'orca:agy:Claude and GPT models')
    assert.equal(gemini?.name, 'Antigravity (Gemini)')
    assert.equal(claude?.name, 'Antigravity (Claude/GPT)')
    assert.deepEqual(gemini?.windows.map(({ label, remainingPercent, windowKind }) => [label, remainingPercent, windowKind]), [['周', 40, 'weekly'], ['5h', 94, '5h']])
    assert.equal(gemini?.windows[0].resetsAt, reset)
    assert.equal(gemini?.windows[0].pace?.status, 'fast')
    assert.equal(gemini?.windows[1].pace, undefined)
    assert.ok(claude?.windows.every((window) => !('resetsAt' in window)))
    assert.equal(claude?.windows[1].remainingPercent, 92.5)
    assert.equal(summary.quotas.find((card) => card.id === 'orca:codex')?.windows[0].pace?.status, 'surplus')
    antigravity = { status: 'ok', buckets: [null, { usedPercent: 'invalid' }] }
    assert.ok((await service.buildSummary(true)).quotas.some((card) => card.id === gemini?.id))
    antigravity = { status: 'ok', buckets: [{ group: 'Gemini Models', windowName: 'Weekly Limit Remaining', usedPercent: 25, resetsAt: reset }] }
    const official = await service.buildSummary(true)
    assert.equal(official.quotas.find((card) => card.id === gemini?.id)?.windows[0].remainingPercent, 75)
    assert.ok(!official.quotas.some((card) => card.id === claude?.id))
  } finally { rmSync(tmpHome, { recursive: true, force: true }) }
})

test('weekly pace classifies all states and handles zero reset horizon', () => {
  const day = 86_400_000
  const reset = Date.parse('2026-12-09T08:00:00Z')
  const check = (percent: number, daysLeft: number) => computeWeeklyPace(percent, reset, reset - daysLeft * day)
  assert.deepEqual([55, 50, 40].map((percent) => check(percent, 3.5)?.status), ['surplus', 'steady', 'fast'])
  assert.equal(check(90, 6.9)?.status, 'early')
  assert.equal(check(99.9, 6.9)?.status, 'untouched')
  assert.equal(check(40, 3.5)?.willLastUntilReset, false)
  assert.equal(check(55, 3.5)?.willLastUntilReset, true)
  assert.deepEqual(check(10, 0.5), { dayIndex: 7, totalCycleDays: 7, expectedRemainingPercent: 7, deltaPercent: 3, status: 'steady', dailyBudgetPercent: 10, projectedDaysLeft: 10 / 100 / (0.9 / 6.5), willLastUntilReset: true, isFinalDay: true })
  assert.equal(check(50, 0), undefined)
  assert.equal(computeWeeklyPace(50, undefined, reset), undefined)
})

function varint(value: number): Buffer {
  const bytes: number[] = []
  while (value >= 128) { bytes.push((value & 127) | 128); value >>>= 7 }
  return Buffer.from([...bytes, value])
}

function wire(field: number, value: number | string | Buffer): Buffer {
  if (typeof value === 'number') return Buffer.concat([varint(field * 8), varint(value)])
  const bytes = typeof value === 'string' ? Buffer.from(value) : value
  return Buffer.concat([varint(field * 8 + 2), varint(bytes.length), bytes])
}

function generation(slug: string, name: string, usage: Buffer[], model: number, step: number): Buffer {
  const chat = Buffer.concat([wire(3, model), wire(4, Buffer.concat(usage)), wire(11, wire(1, 1)), wire(12, wire(1, 4)), wire(19, slug), wire(21, name)])
  return Buffer.concat([wire(1, chat), wire(2, step), wire(3, wire(60, wire(1, 2))), wire(4, 'same-turn')])
}

test('SQLite samples feed requests, the 53-week usage ledger, totals and orchestrator context', () => {
  const tmpHome = mkdtempSync(path.join(os.tmpdir(), 'orca-pt-db-'))
  try {
    const conversations = path.join(tmpHome, '.gemini', 'antigravity-cli', 'conversations')
    mkdirSync(conversations, { recursive: true })
    const now = new Date(2026, 11, 4, 12).getTime()
    const planner = generation('gemini-pro-orchestrator', 'Orchestrator (Pro)', [wire(2, 100), wire(5, 900), wire(3, 200)], 1, 0)
    const execution = generation('gemini-flash-worker-agy', 'Gemini 2.5 Flash-Lite (Orchestrator)', [wire(2, 50), wire(5, 450), wire(9, 100), wire(10, 20)], 2, 1)
    const latestPath = path.join(conversations, 'latest.db')
    for (const [dbPath, entries, stamp] of [[latestPath, [planner, execution], now], [path.join(conversations, 'older.db'), [planner], now - 60 * 86_400_000]] as const) {
      const db = new DatabaseSync(dbPath)
      try {
        db.exec('CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY, data BLOB); CREATE TABLE steps(idx INTEGER PRIMARY KEY, metadata BLOB)')
        const insert = db.prepare('INSERT INTO gen_metadata VALUES(?, ?)')
        const insertStep = db.prepare('INSERT INTO steps VALUES(?, ?)')
        entries.forEach((entry, idx) => {
          insert.run(idx, entry)
          insertStep.run(idx, wire(1, wire(1, Math.floor(stamp / 1000) - 2 + idx)))
        })
      } finally { db.close() }
      utimesSync(dbPath, new Date(stamp), new Date(stamp))
    }
    const sampler = createSpeedSampler()
    const summary = sampler.summarizeSpeed(tmpHome, now)
    assert.deepEqual(summary.recentTpsSeries, [50, 50, 30])
    assert.deepEqual(summary.recentRequests?.map(({ source, model, inputTokens, cacheReadTokens, outputTokens, cacheHitPercent }) => [source, model, inputTokens, cacheReadTokens, outputTokens, cacheHitPercent]), [
      ['cli', 'Orchestrator (Pro)', 100, 900, 200, 90], ['cli', 'Orchestrator (Pro)', 100, 900, 200, 90], ['cli', 'Gemini 2.5 Flash-Lite (Orchestrator)', 50, 450, 120, 90]
    ])
    assert.deepEqual([summary.usage?.days, summary.usage?.endYmd], [371, '2026-12-04'])
    assert.deepEqual(summary.usage?.rows.map(({ ymd, model, requests, inputTokens, cacheReadTokens, outputTokens }) => [ymd, model, requests, inputTokens + cacheReadTokens + outputTokens]), [
      ['2026-10-05', 'Orchestrator (Pro)', 1, 1200], ['2026-12-04', 'Gemini 2.5 Flash-Lite (Orchestrator)', 1, 620], ['2026-12-04', 'Orchestrator (Pro)', 1, 1200]
    ])
    assert.equal(summary.usage?.rows.at(-1)?.costUsd, 0.003435)
    assert.deepEqual(summary.totals, { requests: 3, inputTokens: 250, outputTokens: 520, cacheReadTokens: 2250, totalTokens: 3020, cacheHitPercent: 90, avgTps: 43.3, peakTps: 50, avgTtftMs: 1000 })
    assert.equal(summary.byModel.find((row) => row.model === 'Orchestrator (Pro)')?.totalTokens, 2400)
    assert.equal(summary.activeContext?.model, 'Gemini 2.5 Flash-Lite (Orchestrator)')
    assert.equal(summary.activeContext?.usedTokens, 620)
    assert.deepEqual(summary.activeContext?.models?.map(({ key, role, isCurrent, usedTokens }) => [key, role, isCurrent, usedTokens]), [
      ['gemini-flash-worker-agy', 'execution', true, 620], ['gemini-pro-orchestrator', 'planner', false, 1200]
    ])
    const db = new DatabaseSync(latestPath)
    try { db.prepare('INSERT INTO gen_metadata VALUES(?, ?)').run(2, planner) } finally { db.close() }
    utimesSync(latestPath, new Date(now + 1000), new Date(now + 1000))
    assert.equal(sampler.summarizeSpeed(tmpHome, now + 1000).activeContext?.model, 'Orchestrator (Pro)')
  } finally { rmSync(tmpHome, { recursive: true, force: true }) }
})

test('page RPC validates settings documents and review arguments without leaking proxy auth', async () => {
  const fixtureAuth = ['fixture-user', 'fixture-pass'].join(':')
  let settings: PowertoolsSettings = { ...DEFAULT_SETTINGS, customProxyUrl: `http://${fixtureAuth}@127.0.0.1:7890` }
  const patches: Partial<PowertoolsSettings>[] = []
  const reviewCalls: unknown[] = []
  const unavailable = async (): Promise<never> => { throw new Error('unexpected non-mock call') }
  const memory = createMemStores()
  const launcher = createLauncherHelper({ storage: memory.storage, mockMode: true, log: () => {} })
  const handle = createPageRpcHandler({
    readSnapshot: async () => ({ settings }),
    applySettingsPatch: async (patch, opts) => {
      assert.equal(opts?.fast, true)
      patches.push(patch)
      settings = mergeSettings({ ...settings, ...patch })
      return { ok: true, settings }
    },
    pushFullState: unavailable, updateStatusBar: unavailable,
    aiProviders: createAiProvidersService({ storage: memory.storage, secrets: memory.secrets, requestJson: unavailable }),
    translator: createTranslator({ getSettings: () => settings, requestText: unavailable }), launcher,
    cdpBridge: createCdpBridge({ getSettings: () => settings, onTranslateRequest: unavailable, onOpenOverview: () => {}, onOpenReviewPanel: () => {}, inspectShortcuts: launcher.inspectShortcuts, log: () => {}, mockMode: true }),
    onReviewStart: async (input) => { reviewCalls.push(['start', input.scope, input.focusNote]); return { ok: true } },
    onReviewRereview: async (input) => { reviewCalls.push(['rereview', input.reviewId, input.extraNote]); return { ok: true } },
    onReviewSendToMain: async (input) => { reviewCalls.push(['send', input.findingIds]); return { ok: true } },
    onReviewOpenLocation: async (input) => { reviewCalls.push(['open', input.file, input.line]); return { ok: true } }
  })
  const exported = await handle('settings.export', {}) as { ok: boolean; json: string; strippedProxyAuth: boolean }
  const document = JSON.parse(exported.json)
  assert.equal(document.version, 1)
  assert.equal(document.plugin, 'orca-powertools')
  assert.equal(document.settings.customProxyUrl, 'http://127.0.0.1:7890')
  assert.ok(exported.ok && exported.strippedProxyAuth && !exported.json.includes('fixture-user') && !exported.json.includes('fixture-pass'))
  for (const json of [42, '', '{', 'null', '[1,2]', '{"settings":[]}', '{"effortRheostatStyle":"bad"}', JSON.stringify({ reviewModel: '喵'.repeat(44_000) })]) {
    assert.equal((await handle('settings.import', { json }) as { ok: boolean }).ok, false)
  }
  assert.equal(patches.length, 0)
  const json = JSON.stringify({ settings: { proxyMode: 'custom', customProxyUrl: `https://${fixtureAuth}@proxy.example.com:8888`, effortRheostatStyle: 'minimal', composerQuotaRing: false, composerIndicatorTone: 'wrong', clearProxyAuth: true, ignored: true } })
  assert.deepEqual(await handle('settings.import', { json }), { ok: true, appliedCount: 4, strippedProxyAuth: true })
  assert.deepEqual(patches[0], { proxyMode: 'custom', customProxyUrl: 'https://proxy.example.com:8888', effortRheostatStyle: 'minimal', composerQuotaRing: false })
  assert.deepEqual(await handle('settings.import', { json: '{"composerContextRing":false}' }), { ok: true, appliedCount: 1, strippedProxyAuth: false })
  assert.deepEqual(await handle('settings.reset', {}), { ok: true, settings: DEFAULT_SETTINGS })
  assert.deepEqual(patches.at(-1), { ...DEFAULT_SETTINGS, clearProxyAuth: true })
  for (const [op, invalid, valid] of [
    ['review.start', { scope: 'unsupported' }, { scope: 'diff', focusNote: 'check' }],
    ['review.rereview', { reviewId: 'r1', extraNote: 4 }, { reviewId: 'r1', extraNote: 'again' }],
    ['review.sendToMain', { reviewId: 'r1', findingIds: [3] }, { reviewId: 'r1', findingIds: ['f1'] }],
    ['review.openLocation', { file: 'src/app.ts', line: Infinity }, { file: 'src/app.ts', line: 4 }]
  ] as const) {
    assert.equal((await handle(op, invalid) as { ok: boolean }).ok, false)
    assert.deepEqual(await handle(op, valid), { ok: true })
  }
  assert.deepEqual(reviewCalls, [['start', 'diff', 'check'], ['rereview', 'r1', 'again'], ['send', ['f1']], ['open', 'src/app.ts', 4]])
})

test('resolveSpeedMetrics filters buffered tail spikes and robustPeakTps rejects IQR outliers', () => {
  const buffered = resolveSpeedMetrics({ outputTokens: 600, streamingMs: 2, ttftMs: 5000 })
  assert.equal(buffered.tpsMode, 'whole')
  assert.equal(buffered.tps, 120)

  const samples: SpeedSample[] = [62, 68, 70, 74, 72, 999].map((tps, idx) => ({
    model: 'm', provider: 'p', outputTokens: 200, streamingMs: 3000, durationMs: 4000,
    cacheReadTokens: 0, newInputTokens: 0, tps, tpsMode: 'stream', tpsDurationMs: 3000, t: idx
  }))
  assert.equal(robustPeakTps(samples), 74)
})

test('quotaTelemetry reads Claude JSONL, Codex JSONL, and Antigravity transcript fallback speeds', async () => {
  const tmpHome = mkdtempSync(path.join(os.tmpdir(), 'orca-pt-spd-'))
  try {
    mkdirSync(path.join(tmpHome, '.claude', 'projects', 'p1'), { recursive: true })
    writeFileSync(
      path.join(tmpHome, '.claude', 'projects', 'p1', 's1.jsonl'),
      [
        JSON.stringify({ type: 'user', timestamp: '2026-12-03T10:00:00.000Z' }),
        JSON.stringify({ type: 'assistant', timestamp: '2026-12-03T10:00:05.000Z', message: { model: 'claude-opus-4-6', usage: { output_tokens: 250, input_tokens: 100, cache_read_input_tokens: 900 } } })
      ].join('\n') + '\n',
      'utf8'
    )
    mkdirSync(path.join(tmpHome, '.codex', 'sessions', 's1'), { recursive: true })
    writeFileSync(
      path.join(tmpHome, '.codex', 'sessions', 's1', 'rollout.jsonl'),
      [
        JSON.stringify({ type: 'event_msg', timestamp: '2026-12-03T10:01:00.000Z', payload: { type: 'item_started' } }),
        JSON.stringify({ type: 'event_msg', timestamp: '2026-12-03T10:01:04.000Z', payload: { type: 'token_count', model: 'gpt-5.4-codex', info: { last_token_usage: { output_tokens: 320, input_tokens: 80, cached_input_tokens: 720 } } } })
      ].join('\n') + '\n',
      'utf8'
    )
    mkdirSync(path.join(tmpHome, '.gemini', 'antigravity-cli', 'brain', 'b1', '.system_generated', 'logs'), { recursive: true })
    writeFileSync(
      path.join(tmpHome, '.gemini', 'antigravity-cli', 'brain', 'b1', '.system_generated', 'logs', 'transcript.jsonl'),
      [
        JSON.stringify({ type: 'GENERIC', created_at: '2026-12-03T10:02:00.000Z' }),
        JSON.stringify({ type: 'PLANNER_RESPONSE', model: 'gemini-2.5-flash', created_at: '2026-12-03T10:02:02.000Z', output_tokens: 180, input_tokens: 50, cache_read_tokens: 450 })
      ].join('\n') + '\n',
      'utf8'
    )

    const svc = createQuotaTelemetryService({
      mockMode: true,
      homeDir: tmpHome,
      listCustomProviders: async () => [],
      getProviderSecret: async () => '',
      probeEndpointQuota: async () => ({ kind: 'metered', windows: [] }),
      runOrcaAccountList: async () => ({})
    })
    const sum = await svc.buildSummary(true)
    assert.equal(sum.byModel.some((m) => m.provider === 'claude-code' && m.avgTps === 50), true)
    assert.equal(sum.byModel.some((m) => m.provider === 'codex' && m.avgTps === 80), true)
    assert.equal(sum.byModel.some((m) => m.provider === 'antigravity' && m.avgTps === 90), true)
    assert.equal(sum.latestModel, 'gemini-2.5-flash')
    assert.equal(sum.latestTps, 90)
  } finally {
    rmSync(tmpHome, { recursive: true, force: true })
  }
})

test('agentLive.focusAgent resolves sessionId from dispatchId and invokes focusSessionTabHost', async () => {
  const focusedCalls: Array<{ sessionId?: string; title?: string }> = []
  let openedWs = ''
  const live = createAgentLiveService({
    mockMode: false,
    focusTerminalHost: async () => false,
    openWorkspaceHost: async (wsId) => { openedWs = wsId; return true },
    focusSessionTabHost: async (opts) => {
      focusedCalls.push(opts)
      return focusedCalls.length >= 2
    },
    runCliJson: async () => ({
      ok: true,
      result: {
        transcript: {
          messages: [
            { role: 'user', blocks: [{ type: 'text', text: 'Your Orca session ID is: orca_session_id:aaaa1111-2222-3333-4444-555566667777' }] }
          ]
        }
      }
    }),
    log: () => {}
  })

  const res = await live.focusAgent({ dispatchId: 'ctx_999', workspaceId: 'ws_demo', title: '子代理核对' })
  assert.equal(res.ok, true)
  assert.equal(res.focused, true)
  assert.equal(openedWs, 'ws_demo')
  assert.equal(focusedCalls[0]?.sessionId, 'aaaa1111-2222-3333-4444-555566667777')
})

test('aiProviders binds saved keys to original baseUrl origin and keeps fetchModels read-only', async () => {
  const stores = createMemStores()
  const svc = createAiProvidersService({
    storage: stores.storage,
    secrets: stores.secrets,
    requestJson: async (url) => {
      if (url === 'https://origin-a.example/v1/models') {
        return { status: 200, bodyText: JSON.stringify({ data: [{ id: 'fetched-only-model' }] }) }
      }
      return { status: 404, bodyText: '' }
    }
  })

  const up = await svc.upsertProvider({
    name: 'Origin A',
    protocol: 'openai',
    baseUrl: 'https://origin-a.example/v1',
    apiKey: 'sk-origin-a',
    models: 'saved-model-1'
  })
  assert.equal(up.ok, true)
  const id = up.provider!.id

  const fetched = await svc.fetchModels({ id })
  assert.equal(fetched.ok, true)
  assert.deepEqual(fetched.models, ['fetched-only-model'])

  // fetchModels must not overwrite persisted models metadata
  const afterFetch = await svc.listProviders()
  assert.deepEqual(afterFetch[0]?.models, ['saved-model-1'])

  // Changing baseUrl to a different origin without re-entering apiKey must be rejected
  const crossFetch = await svc.fetchModels({ id, baseUrl: 'https://evil-b.example/v1' })
  assert.equal(crossFetch.ok, false)
  assert.match(crossFetch.error || '', /重新填写 API Key/)

  const crossUp = await svc.upsertProvider({
    id,
    name: 'Origin A',
    protocol: 'openai',
    baseUrl: 'https://evil-b.example/v1'
  })
  assert.equal(crossUp.ok, false)
  assert.match(crossUp.error || '', /重新填写 API Key/)
})
