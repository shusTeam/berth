import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import vm from 'node:vm'
import { BOOT_CALL_MARKER, buildWorkspacePrelude, canonicalizePreludeFn, extractLiveEnhancerBundle, hashEnhancerBundle, loadEnhancerScriptBundle } from '../src/cdp-utils.ts'
import { toStrictJson } from '../src/json-safe.ts'
import { createReviewTargetRules } from '../src/review-targets.ts'
import { createSpeedSampler } from '../src/speed-telemetry.ts'
import { buildUsageDashboard, cleanDisplayModelName, scanCodexPrefixContext, usageRecord, type UsageRecord } from '../src/usage-ledger.ts'

const DAY = 86_400_000
const NOW = new Date(2026, 11, 6, 12).getTime()

function writeJsonl(file: string, lines: unknown[]): void {
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, lines.map((l) => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n') + '\n', 'utf8')
}

test('R1-01: Magpie vs CLI dedupe uses 1-to-1 request matching across cold and cached runs', () => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'orca-pt-r101-'))
  try {
    const t0 = NOW - DAY - 600_000
    const sidA = '11111111-1111-4111-8111-111111111111'
    const sidB = '22222222-2222-4222-8222-222222222222'
    writeJsonl(path.join(home, '.config', 'magpie', 'usage.jsonl'), [
      { t: new Date(t0).toISOString(), agent: 'codex', session: sidA, provider: 'sub2api', model: 'gpt-5.2', in: 100, out: 100, ms: 2000, status: 200 }
    ])
    writeJsonl(path.join(home, '.codex', 'sessions', `rollout-${sidA}.jsonl`), [
      { type: 'session_meta', timestamp: new Date(t0 - 1000).toISOString(), payload: { id: sidA } },
      { type: 'turn_context', timestamp: new Date(t0).toISOString(), payload: { model: 'gpt-5.2' } },
      { type: 'event_msg', timestamp: new Date(t0 + 1000).toISOString(), payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 100, cached_input_tokens: 0, output_tokens: 100 }, total_token_usage: { total_tokens: 200 } } } },
      { type: 'event_msg', timestamp: new Date(t0 + 2000).toISOString(), payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 50, cached_input_tokens: 0, output_tokens: 60 }, total_token_usage: { total_tokens: 310 } } } },
      { type: 'turn_context', timestamp: new Date(t0 + DAY).toISOString(), payload: { model: 'gpt-5-mini' } },
      { type: 'event_msg', timestamp: new Date(t0 + DAY + 1000).toISOString(), payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 20, cached_input_tokens: 0, output_tokens: 40 }, total_token_usage: { total_tokens: 370 } } } }
    ])
    writeJsonl(path.join(home, '.codex', 'sessions', `rollout-${sidB}.jsonl`), [
      { type: 'turn_context', timestamp: new Date(t0 + 4000).toISOString(), payload: { model: 'gpt-5.2' } },
      { type: 'event_msg', timestamp: new Date(t0 + 5000).toISOString(), payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 80, cached_input_tokens: 0, output_tokens: 80 }, total_token_usage: { total_tokens: 160 } } } }
    ])
    const sampler = createSpeedSampler()
    for (const run of ['cold', 'cached'] as const) {
      const summary = toStrictJson(sampler.summarizeSpeed(home, NOW))
      const rows = summary.usage?.rows ?? []
      assert.equal(summary.totals.requests, 4, `${run}: 1 Magpie + 3 non-duplicate CLI requests`)
      assert.equal(summary.totals.outputTokens, 280, `${run}: 100 + 60 + 40 + 80`)
      assert.equal(rows.find((r) => r.provider === 'codex' && r.model === 'gpt-5-mini')?.requests, 1, `${run}: next-day model switch kept`)
      assert.equal(rows.find((r) => r.provider === 'codex' && r.model === 'gpt-5.2')?.requests, 2, `${run}: extra same-sid + sidB kept`)
    }
  } finally { rmSync(home, { recursive: true, force: true }) }
})

test('R1-01 & R2-01: nearest timestamp wins over earlier CLI request and unrecorded 0-token gateway rows never consume CLI usage', () => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'orca-pt-r201-'))
  try {
    const t0 = NOW - 60_000
    const sidMatch = '55555555-5555-4555-8555-555555555555'
    const sidZero = '66666666-6666-4666-8666-666666666666'
    writeJsonl(path.join(home, '.config', 'magpie', 'usage.jsonl'), [
      { t: new Date(t0).toISOString(), agent: 'codex', session: sidMatch, provider: 'sub2api', model: 'gpt-5.2', in: 10, out: 100, ms: 1000, status: 200 },
      { t: new Date(t0).toISOString(), agent: 'codex', session: sidZero, provider: 'sub2api', model: 'gpt-5.2', in: 0, out: 0, ms: 200, status: 200 }
    ])
    writeJsonl(path.join(home, '.codex', 'sessions', `rollout-${sidMatch}.jsonl`), [
      { type: 'turn_context', timestamp: new Date(t0 - 6000).toISOString(), payload: { model: 'gpt-5.2' } },
      { type: 'event_msg', timestamp: new Date(t0 - 5000).toISOString(), payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 10, cached_input_tokens: 0, output_tokens: 30 }, total_token_usage: { total_tokens: 40 } } } },
      { type: 'event_msg', timestamp: new Date(t0).toISOString(), payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 10, cached_input_tokens: 0, output_tokens: 100 }, total_token_usage: { total_tokens: 150 } } } }
    ])
    writeJsonl(path.join(home, '.codex', 'sessions', `rollout-${sidZero}.jsonl`), [
      { type: 'turn_context', timestamp: new Date(t0).toISOString(), payload: { model: 'gpt-5.2' } },
      { type: 'event_msg', timestamp: new Date(t0 + 1000).toISOString(), payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 10, cached_input_tokens: 0, output_tokens: 99 }, total_token_usage: { total_tokens: 109 } } } }
    ])
    const sampler = createSpeedSampler()
    for (const run of ['cold', 'cached'] as const) {
      const summary = toStrictJson(sampler.summarizeSpeed(home, NOW))
      assert.equal(summary.totals.outputTokens, 229, `${run}: 100 (Magpie) + 30 (earlier CLI) + 99 (unconsumed CLI)`)
      assert.equal(summary.usage?.rows.reduce((s, r) => s + r.requests, 0), 3, run)
    }
  } finally { rmSync(home, { recursive: true, force: true }) }
})

test('R1-02: gateway errors missing provider or model still count toward failure telemetry', () => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'orca-pt-r102-'))
  try {
    const iso = (s: number) => new Date(NOW - s * 1000).toISOString()
    writeJsonl(path.join(home, '.config', 'magpie', 'usage.jsonl'), [
      { t: iso(50), ep: '/v1/responses', req: 'gpt-5.2', status: 503 },
      { t: iso(40), ep: '/v1/messages', provider: 'https-gw-space', status: 502 },
      { t: iso(30), provider: 'sub2api', req: 'mystery-model', status: 503 },
      { t: iso(25), ep: '/completions', provider: 'sub2api', req: 'gpt-5.2', status: 503 },
      { t: iso(22), ep: '/v1/completions', provider: 'sub2api', req: 'gpt-5-mini', status: 503 },
      { t: iso(20), ep: '/mcp/magpie/memory', req: 'memory_search', status: 502 },
      { t: iso(10), ep: '/v1/messages', provider: 'sub2api', model: 'gpt-5.2', status: 499, err_type: 'agent_canceled' }
    ])
    const rows = createSpeedSampler().summarizeSpeed(home, NOW).usage?.rows ?? []
    const totalErrors = rows.reduce((sum, r) => sum + r.errors, 0)
    assert.equal(totalErrors, 5)
    assert.equal(rows.find((r) => r.model === 'gpt-5.2' && r.provider === 'magpie')?.errors, 1)
    assert.equal(rows.find((r) => r.model === '未知模型' && r.provider === 'https-gw-space')?.errors, 1)
    assert.equal(rows.find((r) => r.model === 'mystery-model' && r.provider === 'sub2api')?.errors, 1)
    assert.equal(rows.find((r) => r.model === 'gpt-5.2' && r.provider === 'sub2api')?.errors, 1)
    assert.equal(rows.find((r) => r.model === 'gpt-5-mini' && r.provider === 'sub2api')?.errors, 1)
  } finally { rmSync(home, { recursive: true, force: true }) }
})

test('R1-03: >4 MiB Codex logs recover latest mid-file turn_context, oversized line 0, and boundary turns', () => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'orca-pt-r103-'))
  try {
    const iso = (m: number) => new Date(NOW - m * 60_000).toISOString()
    const padLine = JSON.stringify({ type: 'event_msg', timestamp: iso(60), payload: { type: 'note', blob: 'x'.repeat(2000) } })
    const makePad = (count: number) => Array.from({ length: count }, () => padLine)

    // (a) 开头 gpt-5.2，超过 256 KiB 后换为 gpt-5-mini，再经 >4.2 MiB 填充到达尾窗
    const sidSwitch = '33333333-3333-4333-8333-333333333333'
    writeJsonl(path.join(home, '.codex', 'sessions', `rollout-${sidSwitch}.jsonl`), [
      { type: 'turn_context', timestamp: iso(90), payload: { model: 'gpt-5.2' } },
      ...makePad(160),
      { type: 'turn_context', timestamp: iso(80), payload: { model: 'gpt-5-mini' } },
      ...makePad(2200),
      { type: 'event_msg', timestamp: iso(5), payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 1000, cached_input_tokens: 0, output_tokens: 123 }, total_token_usage: { total_tokens: 1123 } } } }
    ])

    // (b) 270000 字节超长首行 session_meta（无文件名 UUID）+ 紧随 turn_context + >4.2 MiB 填充
    const sidHead = '44444444-4444-4444-8444-444444444444'
    const bigSessionFile = path.join(home, '.codex', 'sessions', 'no-uuid-filename.jsonl')
    writeJsonl(bigSessionFile, [
      { type: 'session_meta', timestamp: iso(95), payload: { id: sidHead, instructions: 'p'.repeat(270_000) } },
      { type: 'turn_context', timestamp: iso(94), payload: { model: 'gpt-5.2' } },
      ...makePad(2200),
      { type: 'event_msg', timestamp: iso(4), payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 200, cached_input_tokens: 0, output_tokens: 77 }, total_token_usage: { total_tokens: 277 } } } }
    ])

    // (c) turn_context 跨越 tailStart 边界时完整提取且不错位
    const boundaryFile = path.join(home, '.codex', 'sessions', 'boundary-test.jsonl')
    const headBytes = (padLine + '\n').repeat(160)
    const turnStr = JSON.stringify({ type: 'turn_context', timestamp: iso(50), payload: { model: 'gpt-5.1' } }) + '\n'
    const tailBytes = (padLine + '\n').repeat(20)
    mkdirSync(path.dirname(boundaryFile), { recursive: true })
    writeFileSync(boundaryFile, headBytes + turnStr + tailBytes, 'utf8')
    const straddleStart = Buffer.byteLength(headBytes) + Math.floor(Buffer.byteLength(turnStr) / 2)
    const prefix = scanCodexPrefixContext(boundaryFile, straddleStart, false)
    assert.equal(prefix.model, 'gpt-5.1')
    assert.equal(prefix.nextOffset, Buffer.byteLength(headBytes) + Buffer.byteLength(turnStr))

    // (d) 约 5 MiB 单行跨越 4 MiB tailStart，其后紧跟 123 输出 Token 请求不能丢失
    const sidLong = '77777777-7777-4777-8777-777777777777'
    writeJsonl(path.join(home, '.codex', 'sessions', `rollout-${sidLong}.jsonl`), [
      { type: 'turn_context', timestamp: iso(98), payload: { model: 'gpt-5.1' } },
      { type: 'event_msg', timestamp: iso(97), payload: { type: 'note', blob: 'z'.repeat(5_242_880) } },
      { type: 'event_msg', timestamp: iso(3), payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 100, cached_input_tokens: 0, output_tokens: 123 }, total_token_usage: { total_tokens: 223 } } } }
    ])

    const rows = createSpeedSampler().summarizeSpeed(home, NOW).usage?.rows ?? []
    const mini = rows.find((r) => r.provider === 'codex' && r.model === 'gpt-5-mini')
    const r52 = rows.find((r) => r.provider === 'codex' && r.model === 'gpt-5.2')
    const r51 = rows.find((r) => r.provider === 'codex' && r.model === 'gpt-5.1')
    assert.equal(mini?.outputTokens, 123)
    assert.ok(mini && mini.costUsd !== null && Math.abs(mini.costUsd - (1000 * 0.25 + 123 * 2) / 1e6) < 1e-9, '计价必须按 gpt-5-mini')
    assert.equal(r52?.outputTokens, 77, '超大首行后的 turn_context 应归入 gpt-5.2')
    assert.equal(r51?.outputTokens, 123, '5 MiB 单行之后的请求必须完整入账')
    assert.equal(rows.some((r) => r.model === 'Codex'), false)
  } finally { rmSync(home, { recursive: true, force: true }) }
})

test('R1-04: model display cleanup keeps namespaces distinct and rejects bare hosts', () => {
  assert.equal(cleanDisplayModelName('gateway/team-a/model', 'gateway'), 'team-a/model')
  assert.equal(cleanDisplayModelName('gateway/team-b/model', 'gateway'), 'team-b/model')
  assert.equal(cleanDisplayModelName('gateway.de/team-a/model'), 'team-a/model')
  assert.equal(cleanDisplayModelName('team-a/model'), 'team-a/model')
  for (const host of ['gateway.example.com', 'gateway.de', '23423423432.space', 'caowo.fun', '127.0.0.1:8080', '[::1]:8080', '::1', 'localhost:3000', 'https://gw.example.com']) {
    assert.equal(cleanDisplayModelName(host), '', host)
  }
  for (const ver of ['gpt-5.2', 'gpt-5.4-codex', 'claude-3.5-sonnet', 'gemini-2.5-pro', 'us.anthropic.claude-opus-4-5@20251101', 'qwen2.5:14b', 'cohere.command']) {
    assert.equal(cleanDisplayModelName(ver), ver, ver)
  }

  const home = mkdtempSync(path.join(os.tmpdir(), 'orca-pt-r104-'))
  try {
    const t = new Date(NOW - 10_000).toISOString()
    writeJsonl(path.join(home, '.config', 'magpie', 'usage.jsonl'), [
      { t, ep: '/v1/responses', provider: 'gateway', model: 'gateway/team-a/model', in: 10, out: 20, ms: 500, status: 200 },
      { t, ep: '/v1/responses', provider: 'gateway', model: 'gateway/team-b/model', in: 10, out: 30, ms: 500, status: 200 },
      { t, ep: '/v1/responses', provider: 'gateway', model: 'gateway.example.com', in: 10, out: 40, ms: 500, status: 200 },
      { t, ep: '/v1/responses', provider: 'gateway', model: 'gateway.de', in: 10, out: 55, ms: 500, status: 200 },
      { t, ep: '/v1/responses', provider: 'gateway', model: '[::1]:8080', in: 10, out: 66, ms: 500, status: 200 }
    ])
    const rows = createSpeedSampler().summarizeSpeed(home, NOW).usage?.rows ?? []
    assert.deepEqual(rows.map((r) => `${r.provider}:${r.model}:${r.outputTokens}`).sort(), [
      'gateway:team-a/model:20',
      'gateway:team-b/model:30'
    ])
  } finally { rmSync(home, { recursive: true, force: true }) }
})

test('R1-05: full bundle hash detects prelude mutations and canonicalizes TS spacing vs esbuild', async () => {
  const bundle = await loadEnhancerScriptBundle()
  const baseHash = hashEnhancerBundle(bundle)
  const mutatedRules = bundle.replace('__orcaPtReviewTargets =', '__orcaPtMutated =')
  const mutatedCopy = bundle.replace('已保存，当前草稿仍有未保存修改', '改写后的提示文案')
  assert.notEqual(mutatedRules, bundle)
  assert.notEqual(hashEnhancerBundle(mutatedRules), baseHash)
  assert.notEqual(mutatedCopy, bundle)
  assert.notEqual(hashEnhancerBundle(mutatedCopy), baseHash)

  const prelude = buildWorkspacePrelude()
  assert.equal(prelude.includes('canonicalize'), false)
  const padded = `function createReviewTargetRules(copy   ) {\n  const x = 'keep  ,  spaces'\n  const s = new Set   ()\n  return [copy, x, s].filter((a   )   => Boolean(a   ))\n}`
  const dense = `function createReviewTargetRules(copy) {\n  const x = 'keep  ,  spaces'\n  const s = new Set()\n  return [copy, x, s].filter((a) => Boolean(a))\n}`
  assert.equal(canonicalizePreludeFn(padded), dense)
  assert.equal(canonicalizePreludeFn(createReviewTargetRules.toString()).includes('new Set()'), true)
  const normalizedBundle = bundle.replace(/\r\n/g, '\n')
  assert.equal(extractLiveEnhancerBundle(bundle + BOOT_CALL_MARKER + '({});'), normalizedBundle)
})

class TinyNode {
  readonly nodeName: string
  className = ''
  children: TinyNode[] = []
  attributes = new Map<string, string>()
  style = Object.assign(new Map<string, string>(), { setProperty(this: Map<string, string>, k: string, v: string) { this.set(k, v) } })
  value = ''
  scope = ''
  private text = ''
  constructor(tag: string) { this.nodeName = tag }
  get textContent(): string { return this.text + this.children.map((n) => n.textContent).join('') }
  set textContent(v: string) { this.children = []; this.text = v }
  append(...nodes: TinyNode[]) { this.children.push(...nodes) }
  setAttribute(k: string, v: string) { this.attributes.set(k, String(v)) }
  getAttribute(k: string) { return this.attributes.get(k) ?? null }
  addEventListener() {}
  matches(sel: string) {
    for (const [, cls] of sel.matchAll(/\.([\w-]+)/g)) if (!this.className.split(' ').includes(cls)) return false
    for (const [, k, val] of sel.matchAll(/\[([\w-]+)(?:="([^"]*)")?\]/g)) {
      if (!this.attributes.has(k) || val !== undefined && this.getAttribute(k) !== val) return false
    }
    return true
  }
  querySelectorAll(sel: string): TinyNode[] {
    return this.children.flatMap((n) => [...(n.matches(sel) ? [n] : []), ...n.querySelectorAll(sel)])
  }
  querySelector(sel: string) { return this.querySelectorAll(sel)[0] || null }
}

function renderOverviewWithTelemetry(telemetry: Record<string, unknown>, fixedNow: number): TinyNode {
  class FixedDate extends Date {
    constructor(value?: number | string | Date, ...rest: number[]) {
      if (value === undefined) super(fixedNow)
      else if (rest.length === 0) super(value)
      else super(Number(value), rest[0], rest[1] ?? 1, rest[2] ?? 0, rest[3] ?? 0, rest[4] ?? 0, rest[5] ?? 0)
    }
    static now() { return fixedNow }
  }
  const ctx = vm.createContext({ document: {}, Date: FixedDate, __orcaPtStyles: { SHADOW_CSS: '' } })
  for (const name of ['workspace-ui-kit', 'workspace-overview-styles', 'workspace-overview-charts', 'workspace-overview-tab']) {
    vm.runInContext(readFileSync(new URL(`../injected/${name}.js`, import.meta.url), 'utf8'), ctx, { filename: name + '.js' })
  }
  const el = (tag: string, cls?: string, text?: string) => { const n = new TinyNode(tag); if (cls) n.className = cls; if (text !== undefined) n.textContent = text; return n }
  const svg = (tag: string, attrs: Record<string, unknown> = {}) => { const n = new TinyNode(tag); for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, String(v)); return n }
  const tip = (n: TinyNode, label: string) => { n.setAttribute('data-pt-tip', label); return n }
  const kit = ctx.__orcaPtWsKit
  const ui = { el, svg, tip, copy: kit.copy, button: (t: string) => el('button', 'pt-btn', t), icon: () => svg('svg'),
    emptyState: (o: unknown) => kit.emptyState(ui, o),
    select(label: string, opts: [string, string][], val: string) {
      const n = el('div', 'pt-ws-select'); n.setAttribute('aria-label', label); n.value = val; n.setAttribute('data-opts', opts.map((o) => o[1]).join('|')); return n
    },
    segmented(label: string) { const n = el('div', 'pt-ws-seg'); n.setAttribute('aria-label', label); return n } }
  const root = el('div', 'pt-ws-panel')
  ctx.__orcaPtWsOverview.renderOverviewTab(root, { ui, snap: { telemetry }, rerender() {} })
  return root
}

test('R1-06, R1-07 & R2-02: health matches table disambiguation at >12 combos under injected fixed clock', () => {
  for (const fixedNow of [NOW, new Date(2027, 5, 15, 12).getTime()]) {
    const recs: UsageRecord[] = []
    for (let i = 0; i < 11; i += 1) {
      const r = usageRecord({ t: fixedNow - (i + 2) * 1000, provider: `p${i}`, model: `unique-${i}`, outputTokens: 200 - i })
      if (r) recs.push(r)
    }
    const newer = usageRecord({ t: fixedNow - 500, provider: 'https-gw-space', model: 'shared-model', outputTokens: 500 })
    const older = usageRecord({ t: fixedNow - 60_000, provider: 'https-api-example-com', model: 'shared-model', outputTokens: 400 })
    const direct = usageRecord({ t: fixedNow - 90_000, provider: 'https://caowo.fun/', model: 'url-only', outputTokens: 100 })
    const named = usageRecord({ t: fixedNow - 95_000, provider: 'https-proxy', model: 'keep-proxy', outputTokens: 100 })
    for (const r of [newer, older, direct, named]) if (r) recs.push(r)

    const usage = buildUsageDashboard(recs, [], fixedNow, () => null)
    assert.equal(usage.health.length, 12, '第 13+ 组合会被健康列表截掉')
    assert.equal(usage.health.some((h) => h.provider === 'https-api-example-com'), false)
    const root = renderOverviewWithTelemetry({ quotas: [], usage }, fixedNow)
    const healthShared = root.querySelectorAll('.pt-ov-health-name').find((n) => n.textContent.startsWith('shared-model'))?.textContent
    const legendShared = root.querySelectorAll('.pt-ov-legend-row')
      .filter((r) => !r.className.split(' ').includes('pt-ov-legend-head'))
      .map((r) => r.querySelector('.pt-ov-ellipsis'))
      .find((n) => n?.textContent.startsWith('shared-model'))?.textContent
    const tableShared = root.querySelector('.pt-ov-table')?.querySelectorAll('.pt-ov-ellipsis').find((n) => n.textContent.startsWith('shared-model'))?.textContent
    assert.equal(healthShared, 'shared-model (gw-space)')
    assert.equal(legendShared, 'shared-model (gw-space)')
    assert.equal(tableShared, 'shared-model (gw-space)')
    const accountOpts = root.querySelector('[aria-label="账号"]')?.getAttribute('data-opts') || ''
    assert.match(accountOpts, /gw-space/)
    assert.match(accountOpts, /api-example-com/)
    assert.match(accountOpts, /caowo\.fun/)
    assert.match(accountOpts, /https-proxy/)
    assert.doesNotMatch(accountOpts, /https-gw-space|https-api-example-com|https:\/\//)
  }
})
