import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import vm from 'node:vm'
import { toStrictJson } from '../src/json-safe.ts'
import { estimateCostUsd, findModelPrice, normalizeModelName } from '../src/model-pricing.ts'
import { createSpeedSampler } from '../src/speed-telemetry.ts'
import { buildUsageDashboard, cleanDisplayModelName, failureRecord, isMagpieNonLlmEntry, usageRecord, type UsageRecord } from '../src/usage-ledger.ts'

const DAY = 86_400_000
const NOW = new Date(2026, 11, 6, 12).getTime()

test('model pricing normalizes names, guards minor versions and never prices unknown models as zero', () => {
  assert.equal(normalizeModelName('claude-opus-4-6[1m]'), 'claude-opus-4-6')
  assert.equal(normalizeModelName('Claude Sonnet 4.5 (Thinking)'), 'claude-sonnet-4-5')
  assert.equal(normalizeModelName('Gemini 2.5 Pro'), 'gemini-2-5-pro')
  assert.equal(normalizeModelName('us.anthropic.claude-opus-4-5@20251101'), 'claude-opus-4-5-20251101')
  assert.deepEqual(findModelPrice('claude-opus-4-20250514'), findModelPrice('claude-opus-4'))
  assert.equal(findModelPrice('claude-opus-4-20250514')?.input, 15)
  assert.equal(findModelPrice('claude-opus-4-5-20251101')?.input, 5)
  assert.equal(findModelPrice('claude-opus-4-9'), null, '未知小版本不能套用 claude-opus-4 的旧价格')
  assert.equal(findModelPrice('gpt-5.1-codex-max')?.output, 10)
  assert.equal(findModelPrice('gpt-5-2025-08-07')?.input, 1.25)
  assert.equal(findModelPrice('gpt-5.2')?.input, 1.75)
  assert.equal(findModelPrice('Gemini 3 Pro (High)')?.output, 12)
  assert.equal(findModelPrice('models/gemini-2.5-flash-lite')?.input, 0.1)
  assert.equal(findModelPrice('deepseek-chat')?.output, 0.42)
  for (const name of ['', 'Claude Code', 'Codex', 'API', 'gpt-5.4-codex', '未知模型']) {
    assert.equal(estimateCostUsd(name, { inputTokens: 1000, outputTokens: 1000, cacheReadTokens: 0, cacheWriteTokens: 0 }), null, name)
  }
  const cost = estimateCostUsd('claude-sonnet-4-5', { inputTokens: 100, cacheWriteTokens: 400, cacheReadTokens: 1000, outputTokens: 300 })
  assert.ok(cost !== null && Math.abs(cost - 0.0066) < 1e-12)
  assert.equal(estimateCostUsd('gpt-5', { inputTokens: 0, cacheWriteTokens: 0, cacheReadTokens: 0, outputTokens: 0 }), 0)
})

test('usage ledger aggregates 53 weeks by day, source and model with honest unknowns', () => {
  const at = (days: number, hour = 9) => new Date(2026, 11, 6 - days, hour).getTime()
  const records = [
    usageRecord({ t: at(0), model: 'claude-sonnet-4-5', provider: 'claude-code', newInputTokens: 500, cacheWriteTokens: 400, cacheReadTokens: 1000, outputTokens: 300, errorTracked: true }),
    failureRecord({ t: at(0, 10), model: 'claude-sonnet-4-5', provider: 'claude-code' }),
    usageRecord({ t: at(1), model: 'mystery', provider: 'gw', newInputTokens: 10, outputTokens: 5, cacheKnown: false }),
    usageRecord({ t: at(371), model: 'mystery', provider: 'gw', newInputTokens: 10, outputTokens: 5 }),
    usageRecord({ t: at(0), model: 'zero', provider: 'gw', outputTokens: 0 }),
    usageRecord({ model: 'no-time', provider: 'gw', outputTokens: 9 })
  ].filter((entry): entry is UsageRecord => entry !== undefined)
  assert.equal(records.length, 4, '零 Token 与无时间戳的请求不记账')
  const samples = [{ t: at(0), provider: 'claude-code', model: 'claude-sonnet-4-5', outputTokens: 300, tpsDurationMs: 6000 }]
  const usage = buildUsageDashboard(records, samples, NOW, (list) => Math.max(...list.map((s) => s.outputTokens * 1000 / s.tpsDurationMs)))
  assert.deepEqual([usage.days, usage.startYmd, usage.endYmd], [371, '2025-12-01', '2026-12-06'])
  assert.deepEqual(usage.rows.map((row) => [row.ymd, row.provider, row.model]), [['2026-12-05', 'gw', 'mystery'], ['2026-12-06', 'claude-code', 'claude-sonnet-4-5']])
  const [gw, claude] = usage.rows
  assert.deepEqual([gw.requests, gw.cacheUnknown, gw.costUsd, gw.pricedRequests, gw.errorTracked, gw.peakTps], [1, 1, null, 0, 0, null])
  assert.deepEqual([claude.requests, claude.success, claude.errors, claude.errorTracked], [2, 1, 1, 2])
  assert.deepEqual([claude.inputTokens, claude.cacheWriteTokens, claude.cacheReadTokens, claude.outputTokens], [100, 400, 1000, 300])
  assert.deepEqual([claude.costUsd, claude.pricedRequests, claude.speedOutputTokens, claude.speedMs, claude.peakTps], [0.0066, 1, 300, 6000, 50])
  assert.deepEqual(usage.health.map((item) => [item.provider, item.recent.map((point) => point.ok), item.errorTracked]),
    [['claude-code', [true, false], true], ['gw', [true], false]])
  assert.doesNotThrow(() => toStrictJson(usage))
  const many = Array.from({ length: 40 }, (_, i) => usageRecord({ t: at(0, 0) + i * 1000, model: 'm', provider: 'p', outputTokens: 1 }))
    .filter((entry): entry is UsageRecord => entry !== undefined)
  assert.equal(buildUsageDashboard(many, [], NOW, () => null).health[0].recent.length, 32)
  assert.deepEqual(buildUsageDashboard([], [], NOW, () => null).rows, [])
})

function jsonl(file: string, lines: unknown[]): void {
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, lines.map((line) => JSON.stringify(line)).join('\n') + '\n', 'utf8')
}

test('speed sampler records failures, cache writes, deduped Claude chunks and Codex turn models into the ledger', () => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'orca-pt-ov-'))
  try {
    const iso = (hour: number, sec = 0) => new Date(2026, 11, 6, hour, 0, sec).toISOString()
    const usage = { input_tokens: 100, cache_creation_input_tokens: 400, cache_read_input_tokens: 1000, output_tokens: 300 }
    jsonl(path.join(home, '.claude', 'projects', 'p', 's.jsonl'), [
      { type: 'user', timestamp: iso(9) },
      { type: 'assistant', timestamp: iso(9, 5), message: { id: 'm1', model: 'claude-sonnet-4-5-20250929', usage } },
      { type: 'assistant', timestamp: iso(9, 6), message: { id: 'm1', model: 'claude-sonnet-4-5-20250929', usage } },
      { type: 'assistant', timestamp: iso(9, 9), isApiErrorMessage: true, message: { model: '<synthetic>', usage: { input_tokens: 0, output_tokens: 0 } } }
    ])
    const tokenCount = { type: 'event_msg', timestamp: iso(10, 4), payload: { type: 'token_count', info: {
      last_token_usage: { input_tokens: 1000, cached_input_tokens: 800, output_tokens: 100 }, total_token_usage: { total_tokens: 1100 } } } }
    jsonl(path.join(home, '.codex', 'sessions', 's', 'rollout.jsonl'), [
      { type: 'turn_context', timestamp: iso(10), payload: { model: 'gpt-5.1-codex' } },
      tokenCount, { ...tokenCount, timestamp: iso(10, 5) }
    ])
    jsonl(path.join(home, '.config', 'magpie', 'usage.jsonl'), [
      { t: iso(11), req: 'mystery-model', provider: 'sub2api', in: 10, out: 50, ms: 2000, status: 200 },
      { t: iso(11, 30), req: 'mystery-model', provider: 'sub2api', status: 503 },
      { t: new Date(NOW - 400 * DAY).toISOString(), req: 'mystery-model', provider: 'sub2api', in: 10, out: 50, status: 200 },
      { t: iso(11, 45), req: 'https-gw-space/claude-opus-4-6', model: 'claude-opus-4-6', served: 'claude-opus-4-6', provider: 'https-gw-space', in: 1, out: 9, status: 200 }
    ])
    const sampler = createSpeedSampler()
    const summary = toStrictJson(sampler.summarizeSpeed(home, NOW))
    assert.equal('dailyActivity' in summary, false)
    const rows = summary.usage?.rows ?? []
    const row = (provider: string) => rows.find((entry) => entry.provider === provider)
    assert.deepEqual(rows.map((entry) => [entry.ymd, entry.provider, entry.model]), [
      ['2026-12-06', 'claude-code', 'claude-sonnet-4-5-20250929'], ['2026-12-06', 'codex', 'gpt-5.1-codex'], ['2026-12-06', 'https-gw-space', 'claude-opus-4-6'],
      ['2026-12-06', 'sub2api', 'mystery-model']])
    assert.deepEqual([row('claude-code')?.requests, row('claude-code')?.success, row('claude-code')?.errors, row('claude-code')?.cacheWriteTokens], [2, 1, 1, 400])
    assert.equal(row('claude-code')?.costUsd, 0.0066)
    assert.deepEqual([row('codex')?.requests, row('codex')?.inputTokens, row('codex')?.cacheReadTokens, row('codex')?.costUsd, row('codex')?.errorTracked], [1, 200, 800, 0.00135, 0])
    assert.deepEqual([row('sub2api')?.requests, row('sub2api')?.errors, row('sub2api')?.cacheUnknown, row('sub2api')?.costUsd], [2, 1, 1, null])
    const claudePoint = summary.recentRequests?.find((point) => point.provider === 'claude-code')
    assert.deepEqual([claudePoint?.cacheWriteTokens, claudePoint?.costUsd], [400, 0.0066])
    assert.equal(summary.recentRequests?.find((point) => point.provider === 'sub2api')?.costUsd, null)
    assert.equal(summary.recentRequests?.filter((point) => point.provider === 'claude-code').length, 1, '同一 message.id 只计一次')
    assert.doesNotMatch(JSON.stringify(summary), /undefined|NaN/)
  } finally { rmSync(home, { recursive: true, force: true }) }
})

test('parsed file cache is capped at 64 entries and evicts the least recently used files', () => {
  const homes = [mkdtempSync(path.join(os.tmpdir(), 'orca-pt-lru-a-')), mkdtempSync(path.join(os.tmpdir(), 'orca-pt-lru-b-'))]
  try {
    const line = { type: 'user', timestamp: new Date(NOW - DAY).toISOString() }
    for (let i = 0; i < 24; i += 1) {
      jsonl(path.join(homes[0], '.claude', 'projects', 'p', `a${i}.jsonl`), [line])
      jsonl(path.join(homes[0], '.codex', 'sessions', 's', `a${i}.jsonl`), [line])
      jsonl(path.join(homes[1], '.claude', 'projects', 'p', `b${i}.jsonl`), [line])
    }
    const sampler = createSpeedSampler()
    sampler.summarizeSpeed(homes[0], NOW)
    assert.equal(sampler.cachedFileCount(), 48)
    sampler.summarizeSpeed(homes[1], NOW)
    assert.equal(sampler.cachedFileCount(), 64)
  } finally { for (const home of homes) rmSync(home, { recursive: true, force: true }) }
})

class MockNode {
  readonly nodeName: string
  className = ''
  children: MockNode[] = []
  parentElement: MockNode | null = null
  attributes = new Map<string, string>()
  listeners = new Map<string, Array<() => unknown>>()
  style = Object.assign(new Map<string, string>(), { setProperty(this: Map<string, string>, key: string, value: string) { this.set(key, value) } })
  value = ''
  scope = ''
  type = ''
  disabled = false
  private text = ''
  constructor(nodeName: string) { this.nodeName = nodeName }
  get textContent(): string { return this.text + this.children.map((node) => node.textContent).join('') }
  set textContent(value: string) { this.children = []; this.text = value }
  append(...nodes: MockNode[]) {
    for (const node of nodes) {
      assert.ok(node instanceof MockNode, '只允许追加节点')
      node.parentElement = this
      this.children.push(node)
    }
  }
  replaceChildren() { this.children = []; this.text = '' }
  setAttribute(key: string, value: string) { this.attributes.set(key, String(value)) }
  getAttribute(key: string) { return this.attributes.get(key) ?? null }
  removeAttribute(key: string) { this.attributes.delete(key) }
  addEventListener(type: string, cb: () => unknown) { this.listeners.set(type, [...(this.listeners.get(type) || []), cb]) }
  matches(selector: string) {
    const tag = /^[a-z][a-z-]*/i.exec(selector)?.[0]
    if (tag && this.nodeName !== tag) return false
    for (const [, cls] of selector.matchAll(/\.([\w-]+)/g)) if (!this.className.split(' ').includes(cls)) return false
    for (const [, key, value] of selector.matchAll(/\[([\w-]+)(?:="([^"]*)")?\]/g)) {
      if (!this.attributes.has(key) || value !== undefined && this.getAttribute(key) !== value) return false
    }
    return true
  }
  querySelectorAll(selector: string): MockNode[] {
    return this.children.flatMap((node) => [...(node.matches(selector) ? [node] : []), ...node.querySelectorAll(selector)])
  }
  querySelector(selector: string) { return this.querySelectorAll(selector)[0] || null }
  async emit(type: string) { await Promise.all((this.listeners.get(type) || []).map((cb) => cb())) }
}

function overviewHarness(telemetry: Record<string, unknown>) {
  const context = vm.createContext({ document: {}, __orcaPtStyles: { SHADOW_CSS: '' } })
  for (const name of ['workspace-ui-kit', 'workspace-overview-styles', 'workspace-overview-charts', 'workspace-overview-tab']) {
    vm.runInContext(readFileSync(new URL(`../injected/${name}.js`, import.meta.url), 'utf8'), context, { filename: name + '.js' })
  }
  const el = (tag: string, cls?: string, text?: string) => {
    const node = new MockNode(tag)
    if (cls) node.className = cls
    if (text !== undefined) node.textContent = text
    return node
  }
  const svg = (tag: string, attrs: Record<string, unknown> = {}) => {
    const node = new MockNode(tag)
    for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, String(value))
    return node
  }
  const tip = (node: MockNode, label: string) => { node.setAttribute('data-pt-tip', label); node.setAttribute('aria-label', label); return node }
  const button = (label: string, action: () => unknown) => { const node = el('button', 'pt-btn', label); node.addEventListener('click', action); return node }
  const ui: Record<string, unknown> = { el, svg, tip, button, icon: (name: string) => svg('svg', { 'data-icon': name }),
    select(label: string, _options: unknown, value: string, onChange: (value: string) => void) {
      const node = el('div', 'pt-ws-select')
      node.setAttribute('aria-label', label)
      node.value = value
      node.addEventListener('change', () => onChange(node.value))
      return node
    },
    segmented(label: string, options: [string, string][], current: string, onChange: (value: string) => void) {
      const group = el('div', 'pt-ws-seg')
      group.setAttribute('aria-label', label)
      for (const [key, text] of options) {
        const item = el('button', 'pt-ws-seg-btn', text)
        item.setAttribute('aria-pressed', String(key === current))
        item.addEventListener('click', () => onChange(key))
        group.append(item)
      }
      return group
    } }
  const kit = context.__orcaPtWsKit
  ui.copy = kit.copy
  ui.emptyState = (opts: unknown) => kit.emptyState(ui, opts)
  const root = el('div', 'pt-ws-panel')
  const calls: string[] = []
  const ctx = { ui, snap: { telemetry }, rerender: () => { root.replaceChildren(); context.__orcaPtWsOverview.renderOverviewTab(root, ctx) },
    callRpc: async (op: string) => { calls.push(op); return { ok: true } } }
  ctx.rerender()
  const text = () => root.textContent
  const find = (selector: string) => { const node = root.querySelector(selector); assert.ok(node, selector); return node }
  const buttonByText = (label: string) => { const node = root.querySelectorAll('button').find((item) => item.textContent === label); assert.ok(node, label); return node }
  return { context, root, text, find, buttonByText, calls }
}

const ymd = (offset: number) => {
  const date = new Date(Date.now() - offset * DAY)
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
}
const row = (over: Record<string, unknown>) => ({ ymd: ymd(0), provider: 'claude-code', model: 'claude-sonnet-4-5', requests: 3, success: 2, errors: 1,
  errorTracked: 3, inputTokens: 1000, cacheReadTokens: 9000, cacheWriteTokens: 0, outputTokens: 500, cacheUnknown: 0, costUsd: 0.0123, pricedRequests: 2,
  speedOutputTokens: 500, speedMs: 10000, peakTps: 61.5, ...over })

test('overview empty state explains missing usage instead of filling the page with dashes', async () => {
  const h = overviewHarness({ quotas: [] })
  assert.ok(h.context.__orcaPtStyles.SHADOW_CSS.includes('.pt-ov-heat-grid'))
  assert.match(h.text(), /暂无用量数据/)
  assert.match(h.text(), /尚未在 Claude Code、Codex、Antigravity 或 Magpie 网关产生过模型请求/)
  assert.doesNotMatch(h.text(), /—|NaN|undefined/)
  assert.equal(h.root.querySelector('.pt-ov-kpi-grid'), null)
  await h.buttonByText('刷新数据').emit('click')
  assert.deepEqual(h.calls, ['telemetry.refresh'])
})

test('overview zero-value and unpriced data render 0 and 未知, never a fake $0', () => {
  const h = overviewHarness({ quotas: [], usage: { rows: [row({ requests: 1, success: 0, errors: 1, inputTokens: 0, cacheReadTokens: 0, outputTokens: 0,
    costUsd: null, pricedRequests: 0, speedOutputTokens: 0, speedMs: 0, peakTps: null })], health: [] } })
  const values = h.root.querySelectorAll('.pt-ov-kpi-value').map((node) => node.textContent)
  assert.deepEqual(values, ['1', '0', '未知'])
  assert.match(h.text(), /0 成功1 错误/)
  assert.match(h.text(), /缓存命中 未知/)
  assert.match(h.text(), /单次均价 未知/)
  assert.match(h.text(), /暂无价格数据/)
  assert.doesNotMatch(h.text(), /\$0\.00|NaN|undefined|Infinity/)
  assert.match(h.text(), /此时间范围内暂无请求/, '没有健康点时健康卡给出说明')
})

test('overview renders the full dashboard and filters by range and account', async () => {
  const reset = Date.now() + 2 * DAY
  const h = overviewHarness({
    quotas: [{ id: 'magpie:gw', name: 'Gateway / main', active: true, kind: 'windows', windows: [{ windowKind: 'weekly', resetsAt: reset }] }],
    usage: {
      rows: [row({}), row({ ymd: ymd(3), provider: 'gw', model: 'mystery', costUsd: null, pricedRequests: 0, errorTracked: 0, cacheUnknown: 2 }),
        row({ ymd: ymd(20), model: 'claude-opus-4-5', costUsd: 1.5 })],
      health: [{ provider: 'claude-code', model: 'claude-sonnet-4-5', errorTracked: true,
        recent: [{ t: Date.now() - 1000, ok: true }, { t: Date.now() - 500, ok: false }] }]
    }
  })
  assert.match(h.find('.pt-ov-range').textContent, /重置，按日统计/)
  assert.equal(h.find('.pt-ov-range').getAttribute('data-pt-tip'), 'Gateway / main')
  assert.deepEqual(h.root.querySelectorAll('.pt-ov-kpi-value').map((node) => node.textContent), ['6', '21K', '$0.01'])
  assert.match(h.text(), /4 成功2 错误/)
  assert.equal(h.find('.pt-ov-heat-grid').children.length, 371)
  assert.equal(h.root.querySelectorAll('.pt-ov-heat-cell[data-level="4"]').length >= 1, true)
  assert.equal(h.root.querySelectorAll('.pt-ov-health-cell').length, 32)
  assert.equal(h.root.querySelectorAll('.pt-ov-health-cell[data-state="error"]').length, 1)
  assert.match(h.text(), /50% 成功/)
  assert.equal(h.root.querySelectorAll('.pt-ov-ring').length, 2)
  assert.equal(h.find('.pt-ov-table').querySelector('tbody')?.children.length, 2)
  assert.match(h.text(), /50\.0 tok\/s/)
  assert.match(h.text(), /部分模型没有内置价格/)
  assert.equal(h.root.querySelector('[aria-label="设备"]'), null, '只有本机数据时不显示设备筛选')
  const range = h.find('[aria-label="时间范围"]')
  range.value = 'all'
  await range.emit('change')
  assert.equal(h.find('.pt-ov-table').querySelector('tbody')?.children.length, 3)
  assert.match(h.find('.pt-ov-range').textContent, /全部时间/)
  const account = h.find('[aria-label="账号"]')
  account.value = 'gw'
  await account.emit('change')
  assert.deepEqual(h.root.querySelectorAll('.pt-ov-kpi-value').map((node) => node.textContent), ['3', '10.5K', '未知'])
  assert.match(h.text(), /错误 未知/)
  assert.match(h.text(), /缓存命中 未知/)
  const today = h.find('[aria-label="时间范围"]')
  today.value = 'today'
  await today.emit('change')
  assert.match(h.text(), /此时间范围内暂无请求/)
  assert.equal(h.find('.pt-ov-heat-grid').children.length, 371, '空范围仍保留热力图')
  await h.buttonByText('查看全部时间').emit('click')
  assert.equal(h.find('.pt-ov-table').querySelector('tbody')?.children.length, 1)
  await h.find('.pt-ws-seg').children[2].emit('click')
  assert.equal(h.find('.pt-ws-seg').children[2].getAttribute('aria-pressed'), 'true')
  const tips = h.root.querySelectorAll('.pt-ov-heat-cell').map((cell) => cell.getAttribute('data-pt-tip') || '')
  assert.equal(tips.filter((label) => label.endsWith('：未知')).length, 1, '无价格的日子费用写未知')
  assert.equal(tips.some((label) => /\$0\.00/.test(label) && label.startsWith(ymd(3))), false)
  assert.doesNotMatch(h.text(), /NaN|undefined|Infinity/)
})

test('overview device filter and distribution appear only when rows come from several devices', async () => {
  const h = overviewHarness({ quotas: [], usage: { rows: [row({ device: 'desk' }), row({ device: 'laptop', model: 'gpt-5' })], health: [] } })
  const device = h.find('[aria-label="设备"]')
  assert.match(h.text(), /设备分布/)
  device.value = 'laptop'
  await device.emit('change')
  assert.doesNotMatch(h.text(), /设备分布/)
  assert.equal(h.find('.pt-ov-table').querySelector('tbody')?.children.length, 1)
})

test('overview sanitizes Magpie MCP/cancel noise, reads oversized Codex header models, and avoids Magpie/CLI double counting', () => {
  assert.equal(cleanDisplayModelName('gpt-5.4-codex'), 'gpt-5.4-codex')
  assert.equal(cleanDisplayModelName('claude-opus-4-6'), 'claude-opus-4-6')
  assert.equal(cleanDisplayModelName('https-23423423432-space/claude-opus-4-6'), 'claude-opus-4-6')
  assert.equal(cleanDisplayModelName('https-23423423432-space'), '')
  assert.equal(cleanDisplayModelName('https://23423423432.space'), '')
  assert.equal(cleanDisplayModelName('claude-sonnet-4-5-20250929'), 'claude-sonnet-4-5-20250929')
  assert.equal(isMagpieNonLlmEntry({ kind: 'mcp', req: 'memory_search', status: 0 }), true)
  assert.equal(isMagpieNonLlmEntry({ ep: '/mcp/magpie/artifacts', operation: 'execute_tool', req: 'publish_artifact', status: 0 }), true)
  assert.equal(isMagpieNonLlmEntry({ provider: 'sub2api', model: 'gpt-5.4-codex', status: 499, err_type: 'agent_canceled' }), true)
  assert.equal(isMagpieNonLlmEntry({ provider: 'sub2api', model: 'gpt-5.4-codex', status: 502 }), false)

  const home = mkdtempSync(path.join(os.tmpdir(), 'orca-pt-clean-'))
  try {
    const iso = (minOffset: number) => new Date(NOW - minOffset * 60_000).toISOString()
    const sidShared = '11111111-2222-4333-8444-555555555555'
    const sidSub = '22222222-3333-4444-8555-666666666666'
    const sidOld = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
    const sidCodexBig = '99999999-8888-4777-8666-555555555555'
    // Magpie 日志含 MCP、499 取消、裸域名错误、真实 502 与有效会话请求
    jsonl(path.join(home, '.config', 'magpie', 'usage.jsonl'), [
      { kind: 'mcp', source: 'mcp', operation: 'execute_tool', ep: '/mcp/magpie/memory', req: 'memory_search', status: 0, in: 0, out: 0, t: iso(30) },
      { operation: 'execute_tool', ep: '/mcp/magpie/artifacts', req: 'publish_artifact', status: 0, in: 0, out: 0, t: iso(29) },
      { provider: 'https-23423423432-space', req: 'https-23423423432-space', status: 499, err_type: 'agent_canceled', t: iso(28) },
      { provider: 'sub2api', agent: 'codex', session: sidShared, model: 'gpt-5.4-codex', req: 'gpt-5.4-codex', served: 'gpt-5.4-codex', in: 100, out: 50, ms: 2000, status: 200, t: iso(10) },
      { provider: 'sub2api', agent: 'codex', session: sidShared, model: 'gpt-5.4-codex', req: 'gpt-5.4-codex', status: 502, t: iso(9) },
      { provider: 'devin', agent: 'claude', session: sidSub, model: 'claude-opus-4-6', req: 'claude-opus-4-6', in: 10, out: 20, ms: 1000, status: 200, t: iso(10) }
    ])
    // Claude 子代理会话（文件名不含 UUID，sessionId 在文件头与各行）：与 Magpie 同会话应一对一去重；独立老会话保留且剥离渠道前缀
    jsonl(path.join(home, '.claude', 'projects', 'p', 'agent-sub1.jsonl'), [
      { type: 'user', sessionId: sidSub, timestamp: iso(11) },
      { type: 'assistant', sessionId: sidSub, timestamp: iso(10), message: { id: 'sub1', model: 'claude-opus-4-6', usage: { input_tokens: 10, output_tokens: 20 } } }
    ])
    jsonl(path.join(home, '.claude', 'projects', 'p', `${sidOld}.jsonl`), [
      { type: 'user', timestamp: iso(120) },
      { type: 'assistant', timestamp: iso(119), message: { id: 'c1', model: 'claude-opus-4-6', usage: { input_tokens: 10, output_tokens: 20 } } }
    ])
    // 同 UUID 被 Magpie 覆盖的 Codex 会话（窗口内）+ 一个 >64KB 仅头部含 turn_context 的独立 Codex 长会话
    jsonl(path.join(home, '.codex', 'sessions', `rollout-${sidShared}.jsonl`), [
      { type: 'turn_context', timestamp: iso(11), payload: { model: 'gpt-5.4-codex' } },
      { type: 'event_msg', timestamp: iso(10), payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 100, cached_input_tokens: 0, output_tokens: 50 }, total_token_usage: { total_tokens: 150 } } } }
    ])
    const padding = Array.from({ length: 900 }, (_, i) => ({ type: 'event_msg', timestamp: iso(80), payload: { type: 'note', pad: `${i}-${'x'.repeat(60)}` } }))
    jsonl(path.join(home, '.codex', 'sessions', `rollout-${sidCodexBig}.jsonl`), [
      { type: 'session_meta', timestamp: iso(90), payload: { id: sidCodexBig } },
      { type: 'turn_context', timestamp: iso(90), payload: { model: 'gpt-5.4-codex' } },
      ...padding,
      { type: 'event_msg', timestamp: iso(79), payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 300, cached_input_tokens: 100, output_tokens: 40 }, total_token_usage: { total_tokens: 340 } } } }
    ])

    const summary = createSpeedSampler().summarizeSpeed(home, NOW)
    const rows = summary.usage?.rows ?? []
    const models = rows.map((r) => `${r.provider}:${r.model}`).sort()
    assert.deepEqual(models, ['claude-code:claude-opus-4-6', 'codex:gpt-5.4-codex', 'devin:claude-opus-4-6', 'sub2api:gpt-5.4-codex'])
    const subRow = rows.find((r) => r.provider === 'sub2api' && r.model === 'gpt-5.4-codex')
    assert.deepEqual([subRow?.requests, subRow?.success, subRow?.errors], [2, 1, 1])
    assert.equal(rows.find((r) => r.provider === 'claude-code' && r.model === 'claude-opus-4-6')?.requests, 1)
    // sidShared 在 codex 的同窗口重复请求已被去重，仅保留长会话 sidCodexBig 的 1 次请求
    const codexRow = rows.find((r) => r.provider === 'codex' && r.model === 'gpt-5.4-codex')
    assert.equal(codexRow?.requests, 1)
    assert.equal(rows.some((r) => /memory_search|publish_artifact|234234|Codex/.test(r.model)), false)
  } finally { rmSync(home, { recursive: true, force: true }) }
})

test('overview disambiguates same model across multiple providers without adding suffixes to single-source models', () => {
  const now = Date.now()
  const h = overviewHarness({
    quotas: [{ id: 'magpie:devin', name: 'Devin', active: true, kind: 'windows', windows: [] }],
    usage: {
      rows: [
        row({ provider: 'devin', model: 'claude-opus-4-6' }),
        row({ provider: 'claude-code', model: 'claude-opus-4-6' }),
        row({ provider: 'sub2api', model: 'gpt-5.4-codex', costUsd: null, pricedRequests: 0 })
      ],
      health: [
        { provider: 'devin', model: 'claude-opus-4-6', errorTracked: true, recent: [{ t: now - 2000, ok: true }] },
        { provider: 'claude-code', model: 'claude-opus-4-6', errorTracked: true, recent: [{ t: now - 1000, ok: false }] },
        { provider: 'sub2api', model: 'gpt-5.4-codex', errorTracked: true, recent: [{ t: now - 500, ok: true }] }
      ]
    }
  })
  const healthNames = h.root.querySelectorAll('.pt-ov-health-name').map((n) => n.textContent)
  assert.deepEqual(healthNames, ['claude-opus-4-6 (Devin)', 'claude-opus-4-6 (Claude Code)', 'gpt-5.4-codex'])
  const legendNames = h.root.querySelectorAll('.pt-ov-legend-row')
    .filter((n) => !n.className.split(' ').includes('pt-ov-legend-head'))
    .map((n) => n.querySelector('.pt-ov-ellipsis')?.textContent || '')
  assert.deepEqual(legendNames.sort(), ['claude-opus-4-6 (Claude Code)', 'claude-opus-4-6 (Devin)', 'gpt-5.4-codex'])
  const tableNames = h.find('.pt-ov-table').querySelector('tbody')?.querySelectorAll('.pt-ov-ellipsis').map((n) => n.textContent) ?? []
  assert.deepEqual(tableNames.sort(), ['claude-opus-4-6 (Claude Code)', 'claude-opus-4-6 (Devin)', 'gpt-5.4-codex'])
})
