import { execFile } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { toStrictJson } from './json-safe.ts'
import type { CustomAiProvider, QuotaAccountCard, QuotaWeeklyPace, QuotaWindowPill, TelemetrySummary } from './protocol.ts'
import { resolveOrcaCliPath } from './review-manager.ts'
import { createSpeedSampler, resolveSpeedMetrics, robustPeakTps, type ActiveContextTarget } from './speed-telemetry.ts'

export { resolveSpeedMetrics, robustPeakTps }

const execFileAsync = promisify(execFile)
const QUOTA_TTL_MS = 55_000
const DAY_MS = 86_400_000
const SEVEN_DAYS_MS = 7 * DAY_MS
const EARLY_MS = 6 * 3_600_000
const EPS = 1e-9
const DEFAULT_MODELS = ['gpt-5.4-codex', 'claude-opus-4-6', 'claude-opus-4-6[1m]', 'claude-sonnet-4-6']

export interface QuotaTelemetryDeps {
  homeDir?: string
  listCustomProviders: () => Promise<CustomAiProvider[]>
  getProviderSecret: (id: string) => Promise<string>
  probeEndpointQuota: (opts: {
    ownerId: string
    name: string
    baseUrl: string
    apiKey: string
    protocol?: CustomAiProvider['protocol']
    billingEndpoint?: string
    forceRefresh?: boolean
  }) => Promise<Pick<QuotaAccountCard, 'kind' | 'balanceText' | 'usageSummaryText' | 'windows' | 'error'>>
  runOrcaAccountList?: () => Promise<Record<string, unknown> | null>
  runAgyUsage?: () => Promise<string | null>
  runMagpieQuota?: () => Promise<Array<Record<string, unknown>> | null>
  mockMode?: boolean
  now?: () => number
  log?: (msg: string) => void
}

interface ParsedHarnessRoutes {
  codexRoute: 'official' | 'custom-api' | 'magpie'
  codexBaseUrl: string
  codexApiKey: string
  codexModel: string
  claudeRoute: 'official' | 'custom-api' | 'magpie'
  claudeBaseUrl: string
  claudeApiKey: string
  claudeModel: string
  magpieDirExists: boolean
  magpieAppliedModels: string[]
  magpieActiveProviders: Set<string>
  /** Magpie 渠道 → 正在承接的客户端（Codex / Claude） */
  magpieRouteClients: Map<string, Set<'Codex' | 'Claude'>>
}

const stripDots = (s: string): string => String(s || '').replace(/\u00b7/g, ' / ')
const clampPct = (value: number): number => Number(Math.max(0, Math.min(100, value)).toFixed(1))
const toneForRem = (rem: number): 'ok' | 'warn' | 'danger' => (rem < 10 ? 'danger' : rem < 25 ? 'warn' : 'ok')

export function computeWeeklyPace(remainingPercent: number, resetsAtMs: number | undefined, nowMs: number): QuotaWeeklyPace | undefined {
  if (resetsAtMs === undefined || !Number.isFinite(resetsAtMs) || !Number.isFinite(nowMs) || !Number.isFinite(remainingPercent) || resetsAtMs <= nowMs) return
  const cycleStartMs = resetsAtMs - SEVEN_DAYS_MS
  const elapsedMs = Math.max(0, Math.min(SEVEN_DAYS_MS, nowMs - cycleStartMs))
  const remainingMs = resetsAtMs - nowMs
  const elapsedDays = elapsedMs / DAY_MS
  const remainingDays = remainingMs / DAY_MS
  const remFrac = Math.max(0, Math.min(1, remainingPercent / 100))
  const usedFrac = 1 - remFrac
  const expected = Math.max(0, Math.min(1, remainingMs / SEVEN_DAYS_MS))
  const delta = remFrac - expected
  const status = remFrac >= 0.999 ? 'untouched' : elapsedMs < EARLY_MS ? 'early' : delta <= -0.10 + EPS ? 'fast' : delta >= 0.05 - EPS ? 'surplus' : 'steady'
  const projected = elapsedMs >= EARLY_MS && usedFrac >= 0.02 - EPS && elapsedDays > 0 ? Math.min(99, remFrac / (usedFrac / elapsedDays)) : undefined
  return {
    dayIndex: Math.min(7, Math.max(1, Math.floor(elapsedDays) + 1)),
    totalCycleDays: 7,
    expectedRemainingPercent: Math.round(expected * 100),
    deltaPercent: Math.round(delta * 100) || 0,
    status,
    dailyBudgetPercent: Number(((remainingDays >= 1 ? remFrac / remainingDays : remFrac) * 100).toFixed(1)),
    ...(projected !== undefined ? { projectedDaysLeft: projected, willLastUntilReset: projected + EPS >= remainingDays } : {}),
    isFinalDay: remainingDays < 1
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

function mapWindowPill(raw: unknown, nowMs: number, kind?: QuotaWindowPill['windowKind']): QuotaWindowPill | undefined {
  const win = asRecord(raw)
  if (!win) return
  const remRaw = typeof win.remainingPercent === 'number' ? win.remainingPercent : typeof win.usedPercent === 'number' ? 100 - win.usedPercent : NaN
  if (!Number.isFinite(remRaw)) return
  const minutes = typeof win.windowMinutes === 'number' ? win.windowMinutes : 0
  const rawLabel = typeof win.label === 'string' ? win.label : ''
  const windowKind = kind ?? (/周|weekly|^7d$/i.test(rawLabel) || minutes === 10080 ? 'weekly'
    : /monthly|^30d$/i.test(rawLabel) || minutes >= 40000 ? 'monthly' : /five hour|^5h$/i.test(rawLabel) || minutes === 300 ? '5h' : 'other')
  const label = rawLabel || (windowKind === 'weekly' ? '周' : windowKind === 'monthly' ? '30d' : windowKind === '5h' ? '5h' : '限额')
  const remainingPercent = clampPct(remRaw)
  const resetsAt = typeof win.resetsAt === 'number' && Number.isFinite(win.resetsAt) && win.resetsAt > DAY_MS ? win.resetsAt : undefined
  const resetText = formatResetCountdown(resetsAt, win.resetDescription, nowMs)
  const pace = windowKind === 'weekly' ? computeWeeklyPace(remRaw, resetsAt, nowMs) : undefined
  return { label, remainingPercent, usedPercent: clampPct(100 - remainingPercent), tone: toneForRem(remainingPercent), windowKind, ...(resetsAt ? { resetsAt } : {}), ...(resetText ? { resetText } : {}), ...(pace ? { pace } : {}) }
}

async function defaultRunAgyUsage(): Promise<string | null> {
  const local = path.join(process.env.LOCALAPPDATA || '', 'agy', 'bin', 'agy.exe')
  const bin = process.platform === 'win32' ? (existsSync(local) ? local : 'agy.exe') : 'agy'
  try {
    const { stdout } = await execFileAsync(bin, ['usage'], { timeout: 6500, windowsHide: true })
    return stdout
  } catch { return null }
}

function agyUsageWindows(stdout: string, nowMs: number): Map<string, QuotaWindowPill[]> {
  const groups = new Map<string, QuotaWindowPill[]>()
  for (const rawLine of stdout.split(/\r?\n/)) {
    const [group = '', limit = '', percent = '', reset = ''] = rawLine.split('\t').map((value) => value.trim())
    const kind = /weekly/i.test(limit) ? 'weekly' : /five hour|5h/i.test(limit) ? '5h' : undefined
    if (!group || !kind || !/^\d+(?:\.\d+)?%$/.test(percent)) continue
    const remainingPercent = Number(percent.slice(0, -1))
    const windowMinutes = kind === 'weekly' ? 10080 : 300
    const pill = mapWindowPill({ remainingPercent, windowMinutes, resetsAt: remainingPercent < 100 ? Date.parse(reset) : undefined }, nowMs, kind)
    if (pill) groups.set(group, [...(groups.get(group) ?? []), pill])
  }
  return groups
}

function isLocalGateway(urlStr: string): boolean {
  try {
    const h = new URL(urlStr).hostname.toLowerCase()
    return h === '127.0.0.1' || h === 'localhost' || h === '::1'
  } catch {
    return false
  }
}

function formatResetCountdown(resetsAtMs: number | undefined, fallbackDesc: unknown, nowMs: number): string | undefined {
  if (typeof resetsAtMs === 'number' && Number.isFinite(resetsAtMs) && resetsAtMs > 0) {
    const diffMin = Math.round((resetsAtMs - nowMs) / 60_000)
    if (diffMin > 0 && diffMin < 1440) {
      const h = Math.floor(diffMin / 60)
      const m = diffMin % 60
      return h > 0 ? `${h}h ${m}m` : `${m}m`
    }
    const d = new Date(resetsAtMs)
    if (!Number.isNaN(d.getTime())) {
      return `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
    }
  }
  return typeof fallbackDesc === 'string' && fallbackDesc.trim() ? stripDots(fallbackDesc.trim()) : undefined
}

export function inspectLocalHarnessRoutes(homeDir: string): ParsedHarnessRoutes {
  const magpieDirExists = existsSync(path.join(homeDir, '.config', 'magpie'))
  let codexRoute: 'official' | 'custom-api' | 'magpie' = 'official'
  let codexBaseUrl = ''
  let codexApiKey = ''
  let codexModel = ''

  const codexCfg = path.join(homeDir, '.codex', 'config.toml')
  if (existsSync(codexCfg)) {
    try {
      let section = '', providerName = '', topBaseUrl = ''
      const providers = new Map<string, { baseUrl: string; token: string; envKey: string }>()
      for (const rawLine of readFileSync(codexCfg, 'utf8').split(/\r?\n/)) {
        const line = rawLine.trim()
        if (!line || line.startsWith('#')) continue
        const secM = line.match(/^\[([^\]]+)\]$/)
        if (secM) { section = secM[1].trim(); continue }
        const kv = line.match(/^([a-zA-Z0-9_]+)\s*=\s*"([^"]*)"/)
        if (!kv) continue
        if (!section) {
          if (kv[1] === 'model_provider') providerName = kv[2].trim()
          if (kv[1] === 'model') codexModel = kv[2].trim()
          if (kv[1] === 'openai_base_url') topBaseUrl = kv[2].trim()
        } else if (section.startsWith('model_providers.')) {
          const id = section.slice('model_providers.'.length)
          const cur = providers.get(id) ?? { baseUrl: '', token: '', envKey: '' }
          if (kv[1] === 'base_url') cur.baseUrl = kv[2].trim()
          if (kv[1] === 'experimental_bearer_token' || kv[1] === 'bearer_token') cur.token = kv[2].trim()
          if (kv[1] === 'env_key') cur.envKey = kv[2].trim()
          providers.set(id, cur)
        }
      }
      const activeProv = providerName ? providers.get(providerName) : undefined
      // 未声明 model_provider 时，顶层 openai_base_url 同样会把 Codex 改道到第三方网关
      const baseUrl = activeProv?.baseUrl || topBaseUrl
      if (baseUrl) {
        codexBaseUrl = baseUrl
        codexApiKey = activeProv?.token || (activeProv?.envKey ? process.env[activeProv.envKey] || '' : '')
        codexRoute = magpieDirExists && isLocalGateway(codexBaseUrl) ? 'magpie' : 'custom-api'
      }
    } catch {}
  }

  let claudeRoute: 'official' | 'custom-api' | 'magpie' = 'official'
  let claudeBaseUrl = '', claudeApiKey = '', claudeModel = ''
  const claudeCfg = path.join(homeDir, '.claude', 'settings.json')
  if (existsSync(claudeCfg)) {
    try {
      const parsed = JSON.parse(readFileSync(claudeCfg, 'utf8')) as { model?: string; env?: Record<string, string> }
      claudeModel = typeof parsed.model === 'string' ? parsed.model.trim() : ''
      const bu = String(parsed.env?.ANTHROPIC_BASE_URL || '').trim()
      claudeApiKey = String(parsed.env?.ANTHROPIC_AUTH_TOKEN || parsed.env?.ANTHROPIC_API_KEY || '').trim()
      if (bu) {
        claudeBaseUrl = bu
        claudeRoute = magpieDirExists && isLocalGateway(bu) ? 'magpie' : 'custom-api'
      }
    } catch {}
  }

  const magpieAppliedModels: string[] = []
  const magpieActiveProviders = new Set<string>()
  const magpieRouteClients = new Map<string, Set<'Codex' | 'Claude'>>()
  const markRoute = (model: string, client: 'Codex' | 'Claude') => {
    const slash = model.indexOf('/')
    if (slash <= 0) return
    const prov = model.slice(0, slash).toLowerCase()
    magpieActiveProviders.add(prov)
    magpieRouteClients.set(prov, new Set([...(magpieRouteClients.get(prov) ?? []), client]))
  }
  if (magpieDirExists) {
    const appliedFile = path.join(homeDir, '.config', 'magpie', 'applied.json')
    if (existsSync(appliedFile)) {
      try {
        const applied = JSON.parse(readFileSync(appliedFile, 'utf8')) as Record<string, { fields?: Record<string, string> }>
        for (const [key, client] of [['codex', 'Codex'], ['claude', 'Claude']] as const) {
          const m = applied?.[key]?.fields?.model
          if (typeof m === 'string' && m.trim()) {
            magpieAppliedModels.push(m.trim())
            markRoute(m.trim(), client)
          }
        }
      } catch {}
    }
    // applied.json 缺项时，以客户端自身配置里的「渠道/模型」为准
    const routed = (client: 'Codex' | 'Claude') => [...magpieRouteClients.values()].some((set) => set.has(client))
    if (codexRoute === 'magpie' && codexModel && !routed('Codex')) markRoute(codexModel, 'Codex')
    if (claudeRoute === 'magpie' && claudeModel && !routed('Claude')) markRoute(claudeModel, 'Claude')
  }

  return { codexRoute, codexBaseUrl, codexApiKey, codexModel, claudeRoute, claudeBaseUrl, claudeApiKey, claudeModel, magpieDirExists, magpieAppliedModels, magpieActiveProviders, magpieRouteClients }
}

/** Magpie 额度缓存文件有两种形态：数组，或 `{ "<渠道>/<账号>": { quota: {...} } }`。 */
export function parseMagpieQuotaCache(raw: unknown): Array<Record<string, unknown>> | null {
  if (Array.isArray(raw)) return raw.map(asRecord).filter((item) => item !== undefined)
  const table = asRecord(raw)
  if (!table) return null
  return Object.values(table).map((entry) => asRecord(asRecord(entry)?.quota)).filter((item) => item !== undefined)
}

type OfficialKey = 'codex' | 'cursor' | 'claude'
const OFFICIAL_LOCAL_DIRS: Record<OfficialKey, string> = { codex: '.codex', claude: '.claude', cursor: '.cursor' }

/** 官方账号是否真实存在：Orca 报告了登录账号，或本机装有对应客户端。 */
function officialSourceExists(provKey: OfficialKey, orcaData: Record<string, unknown> | null, homeDir: string, systemPaths: boolean): boolean {
  const nonEmpty = (value: unknown) => Array.isArray(value) && value.length > 0
  if (nonEmpty(asRecord(orcaData?.[provKey])?.accounts) || nonEmpty(asRecord(orcaData?.accounts)?.[provKey])) return true
  if (existsSync(path.join(homeDir, OFFICIAL_LOCAL_DIRS[provKey]))) return true
  if (!systemPaths || provKey !== 'cursor') return false
  const candidates = process.platform === 'win32'
    ? [path.join(process.env.LOCALAPPDATA || '', 'Programs', 'cursor'), path.join(process.env.APPDATA || '', 'Cursor')]
    : process.platform === 'darwin'
      ? ['/Applications/Cursor.app', path.join(homeDir, 'Library', 'Application Support', 'Cursor')]
      : [path.join(homeDir, '.config', 'Cursor')]
  return candidates.some((dir) => existsSync(dir))
}

export function createQuotaTelemetryService(deps: QuotaTelemetryDeps) {
  const now = deps.now ?? (() => Date.now())
  const speedSampler = createSpeedSampler()
  let cachedQuota: { at: number; quotas: QuotaAccountCard[]; discoveredModels: string[] } | undefined

  function resolveMagpieCliPath(): string | null {
    const localCandidate = path.join(process.env.LOCALAPPDATA || '', 'Programs', 'magpie', 'magpie.com')
    return process.platform === 'win32' ? (existsSync(localCandidate) ? localCandidate : 'magpie.com') : 'magpie'
  }

  async function defaultRunOrcaAccountList(): Promise<Record<string, unknown> | null> {
    if (deps.mockMode) return null
    try {
      const { stdout } = await execFileAsync(resolveOrcaCliPath(), ['account', 'list', '--json'], { timeout: 15000, windowsHide: true })
      const idx = stdout.indexOf('{')
      const parsed = JSON.parse(idx >= 0 ? stdout.slice(idx) : stdout) as { ok?: boolean; result?: Record<string, unknown> }
      return parsed?.ok === true ? asRecord(parsed.result) ?? null : null
    } catch { return null }
  }

  async function defaultRunMagpieQuota(homeDir: string): Promise<Array<Record<string, unknown>> | null> {
    if (deps.mockMode) return null
    const cli = resolveMagpieCliPath()
    if (cli) {
      try {
        // 实测 Magpie 逐个渠道查询要 7 秒左右，超时过短会让 Magpie 渠道整体消失
        const { stdout } = await execFileAsync(cli, ['quota', '--json'], { timeout: 15000, windowsHide: true })
        const idx = stdout.indexOf('[')
        const arr: unknown = JSON.parse(idx >= 0 ? stdout.slice(idx) : stdout)
        if (Array.isArray(arr)) return arr.map(asRecord).filter((item) => item !== undefined)
      } catch {}
    }
    const qFile = path.join(homeDir, '.config', 'magpie', 'quotas.json')
    if (existsSync(qFile)) {
      try {
        const parsed = parseMagpieQuotaCache(JSON.parse(readFileSync(qFile, 'utf8')))
        if (parsed) return parsed
      } catch {}
    }
    return null
  }

  async function probeQuota(homeDir: string, tsNow: number, forceRefresh: boolean): Promise<NonNullable<typeof cachedQuota>> {
    const routes = inspectLocalHarnessRoutes(homeDir)
    const providers = await deps.listCustomProviders()
    const quotas: QuotaAccountCard[] = []
    const coveredOrigins = new Set<string>()

    for (const p of providers.filter((item) => item.enabled)) {
      try { coveredOrigins.add(new URL(p.baseUrl).origin) } catch {}
      const apiKey = await deps.getProviderSecret(p.id)
      const q = await deps.probeEndpointQuota({ ownerId: p.id, name: p.name, baseUrl: p.baseUrl, apiKey, protocol: p.protocol, billingEndpoint: p.billingEndpoint, forceRefresh })
      quotas.push({ id: `custom:${p.id}`, name: p.name, source: 'custom-api', routeRole: '自定义 API', active: true, updatedAt: tsNow, ...q })
    }
    // 未启用的自定义账号不外发探测请求，只作为闲置账号列出
    for (const p of providers.filter((item) => !item.enabled)) {
      quotas.push({ id: `custom:${p.id}`, name: p.name, source: 'custom-api', routeRole: '未启用', active: false, kind: 'metered', windows: [], usageSummaryText: '未启用，不查询额度', updatedAt: tsNow })
    }

    const directCandidates: Array<{ role: string; url: string; key: string }> = []
    if (routes.codexRoute === 'custom-api' && routes.codexBaseUrl) directCandidates.push({ role: 'Codex API', url: routes.codexBaseUrl, key: routes.codexApiKey })
    if (routes.claudeRoute === 'custom-api' && routes.claudeBaseUrl) directCandidates.push({ role: 'Claude API', url: routes.claudeBaseUrl, key: routes.claudeApiKey })
    for (const cand of directCandidates) {
      try {
        const u = new URL(cand.url)
        if (coveredOrigins.has(u.origin)) continue
        coveredOrigins.add(u.origin)
        const q = await deps.probeEndpointQuota({ ownerId: `harness:${u.hostname}`, name: `${cand.role} (${u.hostname})`, baseUrl: cand.url, apiKey: cand.key, forceRefresh })
        quotas.push({ id: `harness:${u.hostname}`, name: `${cand.role} (${u.hostname})`, source: 'direct-harness', routeRole: '当前直连', active: true, updatedAt: tsNow, ...q })
      } catch {}
    }

    const [orcaData, magpieArr, agyUsage] = await Promise.all([
      deps.runOrcaAccountList ? deps.runOrcaAccountList() : defaultRunOrcaAccountList(),
      routes.magpieDirExists
        ? (deps.runMagpieQuota ? deps.runMagpieQuota() : defaultRunMagpieQuota(homeDir))
        : Promise.resolve(null),
      (deps.runAgyUsage ? deps.runAgyUsage() : deps.mockMode ? Promise.resolve(null) : defaultRunAgyUsage()).catch(() => null)
    ])
    const rateLimits = asRecord(orcaData?.rateLimits)
    const agy = asRecord(rateLimits?.antigravity)
    let byGroup = new Map<string, QuotaWindowPill[]>()
    if (agy && agy.status === 'ok') {
      for (const raw of Array.isArray(agy.buckets) ? agy.buckets : []) {
        const b = asRecord(raw)
        if (!b) continue
        const gName = stripDots(String(b.group || 'Antigravity'))
        const winName = String(b.windowName || '')
        const lbl = /weekly/i.test(winName) ? '周' : /five hour|5h/i.test(winName) ? '5h' : undefined
        const pill = mapWindowPill({ ...b, label: lbl }, tsNow)
        if (pill) { const arr = byGroup.get(gName) ?? []; arr.push(pill); byGroup.set(gName, arr) }
      }
      if (byGroup.size === 0) {
        const pills = [mapWindowPill(agy.session, tsNow, '5h'), mapWindowPill(agy.weekly, tsNow, 'weekly')].filter((pill) => pill !== undefined)
        if (pills.length > 0) byGroup.set('Antigravity', pills)
      }
    }
    if (!byGroup.size && agyUsage) byGroup = agyUsageWindows(agyUsage, tsNow)
    for (const [grp, wins] of byGroup) {
      const name = /gemini/i.test(grp) ? 'Antigravity (Gemini)' : /claude/i.test(grp) ? 'Antigravity (Claude/GPT)' : grp
      quotas.push({ id: `orca:agy:${grp}`, name, source: 'orca-official', routeRole: '主对话', active: true, kind: 'windows', windows: wins, updatedAt: tsNow })
    }
    for (const [provKey, display] of [['codex', 'ChatGPT (Codex 官号)'], ['cursor', 'Cursor'], ['claude', 'Claude 官号']] as const) {
      const entry = asRecord(rateLimits?.[provKey])
      if (!entry || entry.status !== 'ok') continue
      const wins = [mapWindowPill(entry.session, tsNow, '5h'), mapWindowPill(entry.weekly, tsNow, 'weekly'), mapWindowPill(entry.monthly, tsNow, 'monthly')].filter((pill) => pill !== undefined)
      if (wins.length === 0) continue
      // 没装、没登录的客户端不显示：Cursor 必须真实存在；Codex / Claude 至少要有用量读数
      const exists = officialSourceExists(provKey, orcaData ?? null, homeDir, deps.homeDir === undefined)
      if (!exists && (provKey === 'cursor' || wins.every((w) => w.remainingPercent >= 100))) continue
      // 客户端已改道到第三方渠道（含 Magpie）时，官号只是闲置账号，不算当前路由
      // Cursor 不承接 Orca 的对话路由：本周期一点没用时同样归入闲置
      const isIdle = (provKey === 'codex' && routes.codexRoute !== 'official') || (provKey === 'claude' && routes.claudeRoute !== 'official')
        || (provKey === 'cursor' && wins.every((w) => w.remainingPercent >= 100))
      quotas.push({ id: `orca:${provKey}`, name: display, source: 'orca-official', routeRole: isIdle ? '闲置官号' : '官号订阅', active: !isIdle, kind: 'windows', windows: wins, updatedAt: tsNow })
    }

    if (routes.magpieDirExists) {
      if (Array.isArray(magpieArr)) {
        const seenIds = new Map<string, number>()
        const hasOfficialCodex = quotas.some((q) => q.id === 'orca:codex')
        for (const raw of magpieArr) {
          const item = asRecord(raw)
          if (!item) continue
          const prov = String(item.provider || '').toLowerCase()
          // Gemini 由 Antigravity 卡片覆盖；Magpie 里的 Codex 账号与 Orca 官号重复时只保留官号
          if (!prov || prov === 'gemini' || item.error || (prov === 'codex' && hasOfficialCodex)) continue
          const clients = routes.magpieRouteClients.get(prov)
          const isActive = Boolean(clients?.size) || item.last === true
          const name = stripDots(String(item.name || prov))
          const routeRole = clients?.size ? `${[...clients].join(' / ')} 路由` : item.last === true ? '最近使用' : '备用渠道'
          const seen = (seenIds.get(prov) ?? 0) + 1
          seenIds.set(prov, seen)
          const id = seen === 1 ? `magpie:${prov}` : `magpie:${prov}:${seen}`
          if (typeof item.balance === 'string' && item.balance.trim()) {
            quotas.push({ id, name, source: 'magpie', routeRole, active: isActive, kind: 'balance', balanceText: item.balance.trim(), windows: [], updatedAt: tsNow })
            continue
          }
          const wins: QuotaWindowPill[] = []
          for (const rawWindow of Array.isArray(item.windows) ? item.windows : []) {
            const w = asRecord(rawWindow)
            if (!w) continue
            if (w.aside && w.display === 'Unknown') continue
            const rawLbl = String(w.name || '')
            const lbl = /7\s*days?/i.test(rawLbl) ? '7d' : /30\s*days?/i.test(rawLbl) ? '30d' : /credits/i.test(rawLbl) ? '积分' : rawLbl || '窗口'
            const resetsAtMs = typeof w.resetsAt === 'string' ? Date.parse(w.resetsAt) : undefined
            const pill = mapWindowPill({ label: lbl, remainingPercent: w.remaining, usedPercent: w.used, resetsAt: resetsAtMs }, tsNow)
            if (pill) wins.push(pill)
          }
          if (wins.length > 0) quotas.push({ id, name, source: 'magpie', routeRole, active: isActive, kind: 'windows', windows: wins, updatedAt: tsNow })
        }
      }
    }

    const discoveredSet = new Set<string>()
    for (const p of providers.filter((x) => x.enabled)) for (const m of p.models) discoveredSet.add(m)
    for (const m of [routes.codexModel, routes.claudeModel, ...routes.magpieAppliedModels, ...DEFAULT_MODELS]) {
      if (m) discoveredSet.add(m)
    }

    return { at: tsNow, quotas, discoveredModels: Array.from(discoveredSet).slice(0, 32) }
  }

  async function buildSummary(forceRefresh = false, activeTarget?: ActiveContextTarget): Promise<TelemetrySummary> {
    const homeDir = deps.homeDir ?? os.homedir()
    const tsNow = now()
    if (forceRefresh || !cachedQuota || tsNow - cachedQuota.at >= QUOTA_TTL_MS) {
      cachedQuota = await probeQuota(homeDir, tsNow, forceRefresh)
    }
    const { quotas, discoveredModels } = cachedQuota
    return toStrictJson({ ...speedSampler.summarizeSpeed(homeDir, tsNow, activeTarget), quotas, discoveredModels, updatedAt: tsNow })
  }

  return { buildSummary }
}
