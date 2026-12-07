import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { createAiProvidersService } from '../src/ai-providers.ts'
import { createCdpBridge } from '../src/cdp-client.ts'
import { createLauncherHelper } from '../src/launcher-helper.ts'
import { DEFAULT_SETTINGS } from '../src/protocol.ts'
import { createTranslator } from '../src/translator.ts'
import { registerWorkerPanelHandlers } from '../src/worker-bindings.ts'
import { createPageRpcHandler } from '../src/worker-page-rpc.ts'

const STORAGE_KEY = 'aiProviders.v1'
const SECRET = (id: string) => `aiProvider.key.${id}`
type Fetcher = NonNullable<Parameters<typeof createAiProvidersService>[0]['requestJson']>

/** 内存桩：secrets.get 对不存在的键返回 null，与 Orca 实际语义一致。 */
function memory() {
  const values = new Map<string, unknown>()
  const keys = new Map<string, string>()
  const fail = { storageSet: false, secretSet: false, secretGet: false, secretGetThrows: false, secretDelete: false }
  const log: string[] = []
  return {
    values, keys, fail, log,
    storage: {
      get: async (key: string) => values.get(key),
      set: async (key: string, value: unknown) => { if (fail.storageSet) throw new Error('disk full'); values.set(key, value) }
    },
    secrets: {
      get: async (key: string) => {
        if (fail.secretGetThrows) throw new Error('keychain read failed')
        if (fail.secretGet) return null
        return keys.get(key) ?? null
      },
      set: async (key: string, value: string) => { if (fail.secretSet) throw new Error('keychain locked'); keys.set(key, value) },
      delete: async (key: string) => { if (fail.secretDelete) throw new Error('keychain delete failed'); keys.delete(key) }
    }
  }
}

function service(mem: ReturnType<typeof memory>, extra: { requestJson?: Fetcher; homeDir?: string; now?: () => number } = {}) {
  return createAiProvidersService({ storage: mem.storage, secrets: mem.secrets, log: (m) => mem.log.push(m), ...extra })
}

const unexpected = async (): Promise<never> => { throw new Error('unexpected call') }

function pageHandler(mem: ReturnType<typeof memory>, pushFullState: () => Promise<unknown>) {
  const aiProviders = service(mem)
  const getSettings = () => DEFAULT_SETTINGS
  const launcher = createLauncherHelper({ storage: mem.storage, mockMode: true, log: () => {} })
  const cdpBridge = createCdpBridge({ getSettings, onTranslateRequest: unexpected, onOpenOverview() {}, onOpenReviewPanel() {},
    inspectShortcuts: launcher.inspectShortcuts, log() {}, mockMode: true })
  return createPageRpcHandler({ readSnapshot: unexpected, applySettingsPatch: unexpected, pushFullState, updateStatusBar: unexpected,
    aiProviders, launcher, cdpBridge, translator: createTranslator({ getSettings, requestText: unexpected }) })
}

const storedRows = (mem: ReturnType<typeof memory>) => (mem.values.get(STORAGE_KEY) as Array<{ id: string; name: string; hasApiKey: boolean }>) ?? []

test('只填名称和地址即可保存，带密钥时直接写入系统密钥库', async () => {
  const mem = memory()
  const svc = service(mem)
  const bare = await svc.upsertProvider({ name: '无密钥', protocol: 'openai', baseUrl: 'https://bare.example/v1' })
  assert.equal(bare.ok, true)
  assert.equal(bare.provider?.hasApiKey, false)
  assert.equal(bare.provider?.apiKeyMissing, undefined)
  assert.equal(mem.keys.size, 0)
  const keyed = await svc.upsertProvider({ name: '带密钥', protocol: 'anthropic', baseUrl: 'https://keyed.example', apiKey: ' fixture-key ' })
  assert.equal(keyed.ok, true)
  assert.equal(keyed.provider?.hasApiKey, true)
  assert.equal(mem.keys.get(SECRET(keyed.provider!.id)), 'fixture-key')
  assert.equal(JSON.stringify([...mem.values.values()]).includes('fixture-key'), false)
  assert.deepEqual(keyed.providers?.map((p) => p.name), ['无密钥', '带密钥'])
})

test('页面 RPC 保存在状态推送永不返回时仍立即回复', async () => {
  const mem = memory()
  let pushes = 0
  const handle = pageHandler(mem, () => { pushes += 1; return new Promise(() => {}) })
  const reply = handle('providers.upsert', { name: '慢推送', protocol: 'openai', baseUrl: 'https://slow.example/v1', apiKey: 'k' })
  const winner = await Promise.race([reply, new Promise((resolve) => setTimeout(() => resolve('timeout'), 500))])
  assert.notEqual(winner, 'timeout')
  assert.equal((winner as { ok: boolean }).ok, true)
  assert.equal(pushes, 1)
  const del = await Promise.race([handle('providers.delete', { id: (winner as { provider: { id: string } }).provider.id }), new Promise((r) => setTimeout(() => r('timeout'), 500))])
  assert.equal((del as { ok: boolean }).ok, true)
  const bad = await handle('providers.upsert', { name: '', protocol: 'openai', baseUrl: 'https://x.example' }) as { ok: boolean; field?: string }
  assert.deepEqual([bad.ok, bad.field], [false, 'name'])
})

test('推送失败只记日志，不影响保存结果', async () => {
  const mem = memory()
  const handle = pageHandler(mem, async () => { throw new Error('push exploded') })
  const res = await handle('providers.upsert', { name: 'A', protocol: 'openai', baseUrl: 'https://a.example' }) as { ok: boolean }
  assert.equal(res.ok, true)
  await new Promise(setImmediate)
})

test('同一提交标识重复提交只产生一个供应商', async () => {
  const mem = memory()
  const handle = pageHandler(mem, async () => ({}))
  const input = { clientRequestId: 'draft-1', name: '重试', protocol: 'openai', baseUrl: 'https://retry.example/v1', apiKey: 'k1' }
  const first = await handle('providers.upsert', input) as { ok: boolean; provider: { id: string } }
  const second = await handle('providers.upsert', { ...input, name: '重试改名' }) as { ok: boolean; provider: { id: string } }
  assert.equal(first.ok && second.ok, true)
  assert.equal(first.provider.id, second.provider.id)
  assert.deepEqual(storedRows(mem).map((row) => row.name), ['重试改名'])
  const other = await handle('providers.upsert', { ...input, clientRequestId: 'draft-2' }) as { provider: { id: string } }
  assert.notEqual(other.provider.id, first.provider.id)
  assert.equal(storedRows(mem).length, 2)
})

test('密钥写入失败时不写列表；列表写入失败时回滚密钥', async () => {
  const mem = memory()
  const svc = service(mem)
  mem.fail.secretSet = true
  const denied = await svc.upsertProvider({ name: 'A', protocol: 'openai', baseUrl: 'https://a.example', apiKey: 'k' })
  assert.equal(denied.ok, false)
  assert.equal(denied.field, 'apiKey')
  assert.equal(mem.values.has(STORAGE_KEY), false)
  mem.fail.secretSet = false

  mem.fail.storageSet = true
  const fresh = await svc.upsertProvider({ name: 'B', protocol: 'openai', baseUrl: 'https://b.example', apiKey: 'new-key' })
  assert.equal(fresh.ok, false)
  assert.equal(mem.keys.size, 0, '新密钥应被删除')
  mem.fail.storageSet = false

  const saved = await svc.upsertProvider({ name: 'C', protocol: 'openai', baseUrl: 'https://c.example', apiKey: 'old-key' })
  const id = saved.provider!.id
  mem.fail.storageSet = true
  const changed = await svc.upsertProvider({ id, name: 'C', protocol: 'openai', baseUrl: 'https://c.example', apiKey: 'replacement' })
  assert.equal(changed.ok, false)
  assert.equal(mem.keys.get(SECRET(id)), 'old-key', '旧密钥应恢复')
  mem.fail.storageSet = false

  const cleared = await svc.upsertProvider({ id, name: 'C', protocol: 'openai', baseUrl: 'https://c.example', clearApiKey: true })
  assert.equal(cleared.ok, true)
  assert.equal(cleared.provider?.hasApiKey, false)
  assert.equal(mem.keys.has(SECRET(id)), false)
  assert.ok(mem.log.some((line) => line.includes('写入供应商列表失败')))
})

test('记录为已存但读不到密钥时标记为密钥丢失', async () => {
  const mem = memory()
  const svc = service(mem)
  const saved = await svc.upsertProvider({ name: 'K', protocol: 'openai', baseUrl: 'https://k.example', apiKey: 'k' })
  mem.keys.clear()
  const [row] = await svc.listProviders()
  assert.equal(row.hasApiKey, false)
  assert.equal(row.apiKeyMissing, true)
  const edited = await svc.upsertProvider({ id: saved.provider!.id, name: 'K2', protocol: 'openai', baseUrl: 'https://k.example' })
  assert.equal(edited.provider?.apiKeyMissing, true, '不重填密钥时继续提示丢失')
  const refilled = await svc.upsertProvider({ id: saved.provider!.id, name: 'K2', protocol: 'openai', baseUrl: 'https://k.example', apiKey: 'again' })
  assert.equal(refilled.provider?.hasApiKey, true)
  assert.equal(refilled.provider?.apiKeyMissing, undefined)
})

test('测试连接返回延迟与模型数，并把错误翻成人话', async () => {
  let clock = 1000
  const cases: Record<string, () => Promise<{ status: number; bodyText: string }>> = {
    ok: async () => { clock += 42; return { status: 200, bodyText: JSON.stringify({ data: [{ id: 'a' }, { id: 'b' }] }) } },
    s401: async () => ({ status: 401, bodyText: '' }),
    s403: async () => ({ status: 403, bodyText: '' }),
    s404: async () => ({ status: 404, bodyText: '' }),
    s502: async () => ({ status: 502, bodyText: '' }),
    timeout: async () => { throw new DOMException('The operation was aborted due to timeout', 'TimeoutError') },
    dns: async () => { throw new TypeError('fetch failed', { cause: Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' }) }) },
    refused: async () => { throw new TypeError('fetch failed', { cause: Object.assign(new Error('connect'), { code: 'ECONNREFUSED' }) }) },
    redirect: async () => { throw new Error('已拦截跨站重定向以保护 API 凭据') }
  }
  const seen: Array<Record<string, string> | undefined> = []
  const svc = service(memory(), { now: () => clock, requestJson: async (url, init) => { seen.push(init.headers); return cases[new URL(url).hostname.split('.')[0]]() } })
  const run = (host: string, protocol: 'openai' | 'anthropic' | 'gemini' = 'openai') => svc.testConnection({ protocol, baseUrl: `https://${host}.example/v1`, apiKey: 'k' })
  assert.deepEqual(await run('ok'), { ok: true, latencyMs: 42, modelCount: 2 })
  const expectations: Array<[string, string]> = [
    ['s401', '密钥无效或无权限'], ['s403', '密钥无效或无权限'], ['s404', '接口地址不对，未找到模型列表'], ['s502', 'HTTP 502'],
    ['timeout', '连接超时'], ['dns', '无法连接到该地址'], ['refused', '无法连接到该地址'], ['redirect', '已拦截跨站重定向以保护 API 凭据']
  ]
  for (const [host, error] of expectations) {
    const res = await run(host)
    assert.equal(res.ok, false, host)
    assert.equal(res.error, error, host)
  }
  await run('ok', 'anthropic')
  await run('ok', 'gemini')
  assert.equal(seen.at(-2)?.['x-api-key'], 'k')
  assert.equal(seen.at(-1)?.['x-goog-api-key'], 'k')
})

test('获取模型只读，不写存储', async () => {
  const mem = memory()
  const svc = service(mem, { requestJson: async () => ({ status: 200, bodyText: JSON.stringify({ data: [{ id: 'm1' }] }) }) })
  const saved = await svc.upsertProvider({ name: 'R', protocol: 'openai', baseUrl: 'https://r.example/v1', apiKey: 'k' })
  const before = JSON.stringify(mem.values.get(STORAGE_KEY))
  const fetched = await svc.fetchModels({ id: saved.provider!.id })
  assert.deepEqual(fetched, { ok: true, models: ['m1'] })
  assert.equal(JSON.stringify(mem.values.get(STORAGE_KEY)), before)
})

test('排序按给定顺序重排，未列出的保持相对顺序附在末尾', async () => {
  const mem = memory()
  const handle = pageHandler(mem, async () => ({}))
  const ids: string[] = []
  for (const name of ['A', 'B', 'C', 'D']) {
    const res = await handle('providers.upsert', { name, protocol: 'openai', baseUrl: `https://${name.toLowerCase()}.example` }) as { provider: { id: string } }
    ids.push(res.provider.id)
  }
  const res = await handle('providers.reorder', { ids: [ids[2], ids[0], 'missing'] }) as { ok: boolean; providers: Array<{ name: string }> }
  assert.equal(res.ok, true)
  assert.deepEqual(res.providers.map((p) => p.name), ['C', 'A', 'B', 'D'])
  assert.deepEqual(storedRows(mem).map((row) => row.name), ['C', 'A', 'B', 'D'])
  assert.equal((await handle('providers.reorder', { ids: [1] }) as { ok: boolean }).ok, false)
})

test('导入 Agy：文件缺失、首次导入、重复跳过、坏条目跳过与上限', async () => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'orca-pt-agy-'))
  const dir = path.join(home, '.gemini', 'antigravity', 'plugin_data', 'agy-powertools')
  const file = path.join(dir, 'ai-providers.json')
  const write = (providers: unknown[]) => { mkdirSync(dir, { recursive: true }); writeFileSync(file, JSON.stringify({ version: 1, providers }), 'utf8') }
  try {
    const mem = memory()
    const svc = service(mem, { homeDir: home })
    const missing = await svc.importFromAgy()
    assert.deepEqual([missing.ok, missing.importedCount, missing.skipped, missing.reason], [true, 0, [], '未找到 Agy 供应商文件'])

    const entry = { id: 'agy1', name: 'Relay', protocol: 'openai-responses', baseUrl: 'https://relay.example/v1', apiKey: 'sk-agy', models: ['m'], enabled: false, createdAt: 1, updatedAt: 2 }
    write([entry])
    const first = await svc.importFromAgy()
    assert.equal(first.importedCount, 1)
    assert.deepEqual(first.skipped, [])
    assert.equal(first.providers?.[0]?.enabled, false, '保留源条目启用状态')
    assert.equal(first.providers?.[0]?.hasApiKey, true)

    write([{ ...entry, baseUrl: 'https://relay.example' }, { name: '', baseUrl: 'https://x.example' }, { name: 'Bad', baseUrl: 'ftp://x' }, 'junk'])
    const again = await svc.importFromAgy()
    assert.equal(again.importedCount, 0)
    assert.deepEqual(again.skipped.map((s) => s.reason).slice(0, 2), ['已存在', '缺少名称'])
    assert.equal(again.skipped.length, 4)

    write(Array.from({ length: 51 }, (_, i) => ({ name: `P${i}`, protocol: 'openai', baseUrl: `https://p${i}.example/v1` })))
    const bulk = await svc.importFromAgy()
    assert.equal(bulk.importedCount, 49)
    assert.deepEqual(bulk.skipped.map((s) => s.reason), ['已达 50 个上限', '已达 50 个上限'])
    assert.equal(storedRows(mem).length, 50)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('账单探测按协议选鉴权头，缓存键不再用密钥尾号', async () => {
  const seen: Array<{ url: string; headers?: Record<string, string> }> = []
  const svc = service(memory(), { requestJson: async (url, init) => { seen.push({ url, headers: init.headers }); return { status: 200, bodyText: JSON.stringify({ balance: 3 }) } } })
  await svc.probeEndpointQuota({ ownerId: 'a', name: 'A', baseUrl: 'https://api.anthropic.example', apiKey: 'aaaa-same' })
  assert.equal(seen.at(-1)?.headers?.['x-api-key'], 'aaaa-same')
  await svc.probeEndpointQuota({ ownerId: 'a', name: 'A', baseUrl: 'https://api.anthropic.example', apiKey: 'bbbb-same' })
  assert.equal(seen.length, 2, '尾号相同的不同密钥不能共用缓存')
  await svc.probeEndpointQuota({ ownerId: 'g', name: 'G', baseUrl: 'https://generativelanguage.example', apiKey: 'g', protocol: 'gemini' })
  assert.equal(seen.at(-1)?.headers?.['x-goog-api-key'], 'g')
})

const billingBase = 'https://shared.example/v1'
const privateBilling = 'https://billing.example/account-a'

function billingFixture() {
  const urls: string[] = []
  const svc = service(memory(), { requestJson: async (url) => {
    urls.push(url)
    return { status: 200, bodyText: '{"balance":3}' }
  } })
  const probe = (ownerId: string, options = {}) => svc.probeEndpointQuota({
    ownerId, name: ownerId, baseUrl: billingBase, apiKey: 'fixture-secret', ...options
  })
  return { urls, probe }
}

test('账单探测隔离同域双供应商的自定义账单地址', async () => {
  const { urls, probe } = billingFixture()
  await probe('a', { billingEndpoint: privateBilling })
  await probe('b')
  assert.deepEqual(urls, [privateBilling, billingBase + '/usage'])
})

test('清空显式账单地址后自动探测不再请求旧地址', async () => {
  const { urls, probe } = billingFixture()
  await probe('a', { billingEndpoint: privateBilling })
  await probe('a', { forceRefresh: true })
  assert.deepEqual(urls, [privateBilling, billingBase + '/usage'])
})

test('账单探测遇到无密钥或非法地址只返回本地计量，无网络请求', async () => {
  const { urls, probe } = billingFixture()
  assert.match((await probe('a', { apiKey: '' })).usageSummaryText || '', /仅统计本地用量/)
  const invalid = await probe('b', { baseUrl: 'ftp://invalid.example' })
  assert.equal(invalid.kind, 'metered')
  assert.ok(invalid.error)
  assert.deepEqual(urls, [])
})

const providerInput = { id: 'fixture', name: '事务夹具', protocol: 'openai' as const, baseUrl: 'https://fixture.example/v1' }

for (const [label, faults, patch, message] of [
  ['清除时密钥删除失败', { secretDelete: true }, { clearApiKey: true }, /清除系统密钥失败/],
  ['清除时列表写入失败', { storageSet: true }, { clearApiKey: true }, /已撤销密钥改动/],
  ['换密钥时读取失败', { secretGetThrows: true }, { apiKey: 'replacement' }, /读取系统密钥库失败/],
  ['换密钥时列表写入失败', { storageSet: true }, { apiKey: 'replacement' }, /已撤销密钥改动/]
] as const) {
  test(`密钥事务：${label}后保留原密钥和列表`, async () => {
    const mem = memory(), svc = service(mem)
    assert.equal((await svc.upsertProvider({ ...providerInput, apiKey: 'original' })).ok, true)
    const key = SECRET(providerInput.id)
    mem.keys.set(key, ' original ')
    const before = structuredClone(storedRows(mem))
    Object.assign(mem.fail, faults)
    const result = await svc.upsertProvider({ ...providerInput, ...patch })
    assert.equal(result.ok, false)
    assert.match(result.error || '', message)
    assert.equal(mem.keys.get(key), ' original ')
    assert.deepEqual(storedRows(mem), before)
  })
}

test('密钥事务：新建列表写入失败移除刚写入的密钥', async () => {
  const mem = memory(), svc = service(mem)
  mem.fail.storageSet = true
  const result = await svc.upsertProvider({ ...providerInput, apiKey: 'new' })
  assert.equal(result.ok, false)
  assert.equal(mem.keys.has(SECRET(providerInput.id)), false)
  assert.deepEqual(storedRows(mem), [])
})

test('密钥事务：改域以实际密钥库兜底，读失败也会阻止改域', async () => {
  const mem = memory(), svc = service(mem)
  assert.equal((await svc.upsertProvider(providerInput)).ok, true)
  assert.equal(storedRows(mem)[0].hasApiKey, false)
  mem.keys.set(SECRET(providerInput.id), 'legacy-secret')
  const before = structuredClone(storedRows(mem))
  const move = { ...providerInput, baseUrl: 'https://other.example/v1' }
  const guarded = await svc.upsertProvider(move)
  assert.equal(guarded.field, 'apiKey')
  assert.match(guarded.error || '', /必须重新填写/)
  mem.fail.secretGetThrows = true
  const unreadable = await svc.upsertProvider(move)
  assert.equal(unreadable.ok, false)
  assert.match(unreadable.error || '', /读取系统密钥库失败/)
  assert.deepEqual(storedRows(mem), before)
})

test('删除供应商：密钥库失败保留条目，写列表失败恢复密钥，重试清零', async () => {
  const mem = memory(), svc = service(mem)
  const id = providerInput.id
  await svc.upsertProvider({ ...providerInput, apiKey: 'original' })
  mem.fail.secretGetThrows = true
  assert.match((await svc.deleteProvider(id)).error || '', /读取系统密钥库失败/)
  mem.fail.secretGetThrows = false
  mem.fail.secretDelete = true
  assert.match((await svc.deleteProvider(id)).error || '', /删除系统密钥失败/)
  mem.fail.secretDelete = false
  mem.fail.storageSet = true
  assert.match((await svc.deleteProvider(id)).error || '', /写入供应商列表失败/)
  assert.equal(mem.keys.get(SECRET(id)), 'original')
  assert.equal(storedRows(mem).length, 1)
  mem.fail.storageSet = false
  assert.deepEqual(await svc.deleteProvider(id), { ok: true, providers: [] })
  assert.deepEqual(storedRows(mem), [])
  assert.equal(mem.keys.has(SECRET(id)), false)
})

test('面板通道的保存同样经过入参校验并立即返回', async () => {
  const mem = memory()
  const handlers = new Map<string, (input: unknown) => Promise<unknown>>()
  const orca = { log() {}, panels: { handle(name: string, fn: (input: unknown) => Promise<unknown>) { handlers.set(name, fn); return { dispose() {} } } } }
  const ctx = { disposables: [], collaboration: {}, aiProviders: service(mem), pushFullState: () => new Promise(() => {}) }
  registerWorkerPanelHandlers(orca as Parameters<typeof registerWorkerPanelHandlers>[0], ctx as Parameters<typeof registerWorkerPanelHandlers>[1])
  for (const op of ['providers.upsert', 'providers.delete', 'providers.reorder', 'providers.fetchModels', 'providers.test', 'providers.importAgy']) assert.ok(handlers.has(op), op)
  const invalid = await handlers.get('providers.upsert')!({ name: 'X', protocol: 'openai', baseUrl: 'https://x.example', apiKey: 42 }) as { ok: boolean }
  assert.equal(invalid.ok, false)
  assert.equal(mem.values.has(STORAGE_KEY), false)
  const saved = await Promise.race([handlers.get('providers.upsert')!({ name: 'X', protocol: 'openai', baseUrl: 'https://x.example' }), new Promise((r) => setTimeout(() => r('timeout'), 500))])
  assert.equal((saved as { ok: boolean }).ok, true)
})
