import { execFile } from 'node:child_process'
import { existsSync, readFileSync, statSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { toStrictJson } from './json-safe.ts'
import type { AgentCatalogGroup, CatalogModelItem, ModelCatalogSnapshot } from './protocol.ts'
import { resolveOrcaCliPath } from './review-parser.ts'
import { BUILTIN_ROLES } from './agent-roles.ts'
import { REVIEW_AGENT_LABELS } from './review-selection.ts'

const DEFAULT_DIFF_PROFILE = BUILTIN_ROLES['diff-review']
const DEFAULT_PLAN_PROFILE = BUILTIN_ROLES['plan-review']
const SUPPORTED_REVIEW_AGENTS = Object.keys(REVIEW_AGENT_LABELS)

const execFileAsync = promisify(execFile)
const NEGATIVE_CACHE_MS = 60_000

export interface ModelCatalogDeps {
  homeDir?: string
  mockMode?: boolean
  now?: () => number
  log?: (msg: string) => void
  runCliJson?: (args: string[]) => Promise<Record<string, unknown>>
}

interface CodexConfigMeta {
  defaultModel: string
  defaultEffort: string
  catalogPath: string
}

const cleanCopy = (s: unknown): string =>
  String(s || '')
    .replace(/\u00b7/g, ' / ')
    .replace(/\s+/g, ' ')
    .trim()

export function classifyModelGroup(slug: string): { group: string; providerPrefix: string } {
  const slash = slug.indexOf('/')
  if (slash <= 0) return { group: '默认与官方', providerPrefix: '' }
  const prefix = slug.slice(0, slash).trim()
  const low = prefix.toLowerCase()
  if (low === 'auto') return { group: 'Auto 路由组', providerPrefix: prefix }
  if (low === 'sub2api') return { group: 'Sub2API', providerPrefix: prefix }
  if (low === 'devin') return { group: 'Devin', providerPrefix: prefix }
  if (low === 'codex') return { group: 'ChatGPT', providerPrefix: prefix }
  if (low === 'kiro') return { group: 'Kiro', providerPrefix: prefix }
  return { group: prefix, providerPrefix: prefix }
}

function readCodexConfigMeta(homeDir: string): CodexConfigMeta {
  const codexDir = path.join(homeDir, '.codex')
  const cfgPath = path.join(codexDir, 'config.toml')
  let defaultModel = ''
  let defaultEffort = ''
  let catalogPath = path.join(codexDir, 'magpie-models.json')

  if (existsSync(cfgPath)) {
    try {
      let inSection = false
      for (const rawLine of readFileSync(cfgPath, 'utf8').split(/\r?\n/)) {
        const line = rawLine.trim()
        if (!line || line.startsWith('#')) continue
        if (/^\[[^\]]+\]$/.test(line)) { inSection = true; continue }
        if (inSection) continue
        const kv = line.match(/^([a-zA-Z0-9_]+)\s*=\s*"([^"]*)"/)
        if (!kv) continue
        if (kv[1] === 'model') defaultModel = kv[2].trim()
        else if (kv[1] === 'model_reasoning_effort') defaultEffort = kv[2].trim()
        else if (kv[1] === 'model_catalog_json' && kv[2].trim()) {
          catalogPath = path.resolve(codexDir, kv[2].trim())
        }
      }
    } catch {}
  }

  if (!defaultModel) {
    const appliedFile = path.join(homeDir, '.config', 'magpie', 'applied.json')
    if (existsSync(appliedFile)) {
      try {
        const parsed = JSON.parse(readFileSync(appliedFile, 'utf8')) as { codex?: { fields?: { model?: string; effort?: string } } }
        const fm = parsed?.codex?.fields?.model
        const fe = parsed?.codex?.fields?.effort
        if (typeof fm === 'string' && fm.trim()) defaultModel = fm.trim()
        if (!defaultEffort && typeof fe === 'string' && fe.trim()) defaultEffort = fe.trim()
      } catch {}
    }
  }

  return { defaultModel: defaultModel || DEFAULT_DIFF_PROFILE.model, defaultEffort: defaultEffort || DEFAULT_DIFF_PROFILE.effort, catalogPath }
}

function readLocalAppliedAgentFallback(homeDir: string): { claudeModel?: string; claudeEffort?: string } {
  let claudeModel = ''
  let claudeEffort = ''
  const appliedFile = path.join(homeDir, '.config', 'magpie', 'applied.json')
  if (existsSync(appliedFile)) {
    try {
      const parsed = JSON.parse(readFileSync(appliedFile, 'utf8')) as { claude?: { fields?: { model?: string; effort?: string } } }
      if (typeof parsed?.claude?.fields?.model === 'string') claudeModel = parsed.claude.fields.model.trim()
      if (typeof parsed?.claude?.fields?.effort === 'string') claudeEffort = parsed.claude.fields.effort.trim()
    } catch {}
  }
  if (!claudeModel) {
    const claudeSettings = path.join(homeDir, '.claude', 'settings.json')
    if (existsSync(claudeSettings)) {
      try {
        const parsed = JSON.parse(readFileSync(claudeSettings, 'utf8')) as { model?: string }
        if (typeof parsed?.model === 'string') claudeModel = parsed.model.trim()
      } catch {}
    }
  }
  return { ...(claudeModel ? { claudeModel } : {}), ...(claudeEffort ? { claudeEffort } : {}) }
}

function parseCatalogEntries(rawJson: unknown): CatalogModelItem[] {
  const root = rawJson && typeof rawJson === 'object' ? (rawJson as { models?: unknown }) : null
  const rawList = Array.isArray(rawJson) ? rawJson : Array.isArray(root?.models) ? root.models : []
  const seen = new Set<string>()
  const out: CatalogModelItem[] = []

  for (const rawItem of rawList) {
    if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) continue
    const rec = rawItem as Record<string, unknown>
    if (typeof rec.visibility === 'string' && rec.visibility !== 'list') continue
    const slug = typeof rec.slug === 'string' ? rec.slug.trim() : typeof rec.model === 'string' ? rec.model.trim() : ''
    if (!slug || seen.has(slug)) continue
    seen.add(slug)

    const rawDisplay = cleanCopy(rec.display_name || rec.displayName || slug).replace(/\s*\/\s*routing group$/i, '').trim()
    const desc = cleanCopy(rec.description).replace(/\s*via magpie$/i, '').trim()
    const levelsRaw = Array.isArray(rec.supported_reasoning_levels)
      ? rec.supported_reasoning_levels
      : Array.isArray(rec.supportedReasoningEfforts)
        ? rec.supportedReasoningEfforts
        : []
    const efforts: string[] = []
    const effSeen = new Set<string>()
    for (const lv of levelsRaw) {
      if (!lv || typeof lv !== 'object') continue
      const r = lv as { effort?: unknown; reasoningEffort?: unknown }
      const ef = typeof r.effort === 'string' ? r.effort.trim() : typeof r.reasoningEffort === 'string' ? r.reasoningEffort.trim() : ''
      if (ef && !effSeen.has(ef)) { effSeen.add(ef); efforts.push(ef) }
    }

    const defEff =
      typeof rec.default_reasoning_level === 'string'
        ? rec.default_reasoning_level.trim()
        : typeof rec.defaultReasoningEffort === 'string'
          ? rec.defaultReasoningEffort.trim()
          : undefined
    const ctxWin = typeof rec.context_window === 'number' && Number.isFinite(rec.context_window) ? rec.context_window : undefined
    const { group, providerPrefix } = classifyModelGroup(slug)
    out.push({
      slug,
      displayName: rawDisplay || slug,
      group,
      providerPrefix,
      ...(desc ? { description: desc } : {}),
      ...(defEff ? { defaultEffort: defEff } : {}),
      efforts,
      ...(ctxWin ? { contextWindow: ctxWin } : {})
    })
  }
  return out
}

export function parseOrcaAgentModelsResponse(agent: string, rawJson: unknown): {
  defaultModel: string
  defaultEffort: string
  models: CatalogModelItem[]
} {
  const root = rawJson && typeof rawJson === 'object' ? (rawJson as Record<string, unknown>) : {}
  const result = root.result && typeof root.result === 'object' ? (root.result as Record<string, unknown>) : root
  const rawModels = Array.isArray(result.models) ? result.models : []
  const seen = new Set<string>()
  const models: CatalogModelItem[] = []
  let defaultModel = ''
  let defaultEffort = ''

  for (const item of rawModels) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const rec = item as Record<string, unknown>
    const id = typeof rec.id === 'string' ? rec.id.trim() : typeof rec.slug === 'string' ? rec.slug.trim() : ''
    if (!id || seen.has(id)) continue
    seen.add(id)
    const displayName = cleanCopy(rec.label || rec.displayName || id).replace(/\s*\/\s*routing group$/i, '').trim()
    const desc = cleanCopy(rec.description).replace(/\s*via magpie$/i, '').trim()
    const effs: string[] = []
    const effSeen = new Set<string>()
    for (const rawEff of Array.isArray(rec.efforts) ? rec.efforts : []) {
      const val = typeof rawEff === 'string' ? rawEff.trim() : (rawEff && typeof rawEff === 'object' && typeof (rawEff as { value?: unknown }).value === 'string' ? String((rawEff as { value: string }).value).trim() : '')
      if (val && !effSeen.has(val)) { effSeen.add(val); effs.push(val) }
    }
    const defEff = typeof rec.defaultEffort === 'string' ? rec.defaultEffort.trim() : typeof rec.declaredDefaultEffort === 'string' ? rec.declaredDefaultEffort.trim() : undefined
    const { group, providerPrefix } = classifyModelGroup(id)
    models.push({
      slug: id,
      displayName: displayName || id,
      group: providerPrefix ? group : REVIEW_AGENT_LABELS[agent] || agent,
      providerPrefix,
      ...(desc ? { description: desc } : {}),
      ...(defEff ? { defaultEffort: defEff } : {}),
      efforts: effs
    })
    if (rec.isDefault === true && !defaultModel) {
      defaultModel = id
      if (defEff) defaultEffort = defEff
    }
  }
  return { defaultModel, defaultEffort, models }
}

function buildMockSnapshot(nowMs: number): ModelCatalogSnapshot {
  const codexModels: CatalogModelItem[] = [
    { slug: 'gpt-5.4-codex', displayName: 'GPT-5.4 Codex', group: '默认与官方', providerPrefix: '', defaultEffort: 'high', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] },
    { slug: 'gpt-5.3-codex', displayName: 'GPT-5.3 Codex', group: '默认与官方', providerPrefix: '', defaultEffort: 'low', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] },
    { slug: 'gpt-5.4', displayName: 'GPT-5.4', group: '默认与官方', providerPrefix: '', defaultEffort: 'high', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
    { slug: 'codex-auto-review', displayName: 'Codex Auto Review', group: '默认与官方', providerPrefix: '', efforts: [] }
  ]
  const claudeModels: CatalogModelItem[] = [
    { slug: 'claude-opus-4-6', displayName: 'Claude Opus 4.6', group: '默认与官方', providerPrefix: '', defaultEffort: 'medium', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
    { slug: 'claude-sonnet-4-6', displayName: 'Claude Sonnet 4.6', group: '默认与官方', providerPrefix: '', defaultEffort: 'high', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] }
  ]
  const agyModels: CatalogModelItem[] = [
    { slug: 'gemini-2.5-pro', displayName: 'Gemini 2.5 Pro', group: '默认与官方', providerPrefix: '', defaultEffort: 'high', efforts: ['low', 'medium', 'high', 'xhigh'] },
    { slug: 'gemini-2.5-flash', displayName: 'Gemini 2.5 Flash', group: '默认与官方', providerPrefix: '', defaultEffort: 'high', efforts: ['low', 'medium', 'high'] }
  ]
  const agents: AgentCatalogGroup[] = [
    { agent: 'claude', label: 'Claude Code', defaultModel: DEFAULT_PLAN_PROFILE.model, defaultEffort: DEFAULT_PLAN_PROFILE.effort, models: claudeModels },
    { agent: 'codex', label: 'Codex', defaultModel: DEFAULT_DIFF_PROFILE.model, defaultEffort: DEFAULT_DIFF_PROFILE.effort, models: codexModels },
    { agent: 'antigravity', label: 'Antigravity', defaultModel: 'gemini-2.5-pro', defaultEffort: 'high', models: agyModels }
  ]
  return toStrictJson({
    source: 'mock',
    codexDefaultModel: DEFAULT_DIFF_PROFILE.model,
    codexDefaultEffort: DEFAULT_DIFF_PROFILE.effort,
    models: [...codexModels, { slug: 'claude-opus-4-6[1m]', displayName: 'Claude Opus 4.6 1M', group: '默认与官方', providerPrefix: '', defaultEffort: 'medium', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] }],
    agents,
    updatedAt: nowMs
  })
}

export function createModelCatalogService(deps: ModelCatalogDeps = {}) {
  const now = deps.now ?? (() => Date.now())
  let cached: { stamp: string; snap: ModelCatalogSnapshot; cliFetchedAt: number } | null = null
  let inFlight: Promise<ModelCatalogSnapshot> | null = null
  let cachedExtraAgents: { fetchedAt: number; groups: AgentCatalogGroup[] } | null = null
  // 负缓存：CLI 全部失败或目录解析失败后 60s 内不再重跑，避免每次快照都串行等两次 4s CLI 超时。
  let cliFailedAt: number | null = null

  async function runModelsCli(agent: string): Promise<Record<string, unknown> | null> {
    if (deps.runCliJson) {
      return deps.runCliJson(['agent', 'models', '--agent', agent, '--json']).catch(() => null)
    }
    if (deps.mockMode || deps.homeDir) return null
    try {
      const bin = resolveOrcaCliPath()
      const { stdout } = await execFileAsync(bin, ['agent', 'models', '--agent', agent, '--json'], {
        timeout: 4000,
        windowsHide: true,
        maxBuffer: 2 * 1024 * 1024
      })
      return JSON.parse(stdout) as Record<string, unknown>
    } catch {
      return null
    }
  }

  async function loadAgentGroups(homeDir: string, codexMeta: CodexConfigMeta, codexModels: CatalogModelItem[], force: boolean): Promise<AgentCatalogGroup[]> {
    const applied = readLocalAppliedAgentFallback(homeDir)
    const fallbackGroups: AgentCatalogGroup[] = [
      {
        agent: 'codex',
        label: REVIEW_AGENT_LABELS.codex,
        defaultModel: codexMeta.defaultModel,
        defaultEffort: codexMeta.defaultEffort,
        models: codexModels
      },
      {
        agent: 'claude',
        label: REVIEW_AGENT_LABELS.claude,
        defaultModel: applied.claudeModel || DEFAULT_PLAN_PROFILE.model,
        defaultEffort: applied.claudeEffort || DEFAULT_PLAN_PROFILE.effort,
        models: [
          {
            slug: applied.claudeModel || DEFAULT_PLAN_PROFILE.model,
            displayName: applied.claudeModel || DEFAULT_PLAN_PROFILE.model,
            group: classifyModelGroup(applied.claudeModel || DEFAULT_PLAN_PROFILE.model).group,
            providerPrefix: classifyModelGroup(applied.claudeModel || DEFAULT_PLAN_PROFILE.model).providerPrefix,
            defaultEffort: applied.claudeEffort || DEFAULT_PLAN_PROFILE.effort,
            efforts: ['low', 'medium', 'high', 'xhigh', 'max']
          }
        ]
      },
      {
        agent: 'antigravity',
        label: REVIEW_AGENT_LABELS.antigravity,
        defaultModel: 'gemini-2.5-pro',
        defaultEffort: 'high',
        models: [
          { slug: 'gemini-2.5-pro', displayName: 'Gemini 2.5 Pro', group: 'Antigravity', providerPrefix: '', defaultEffort: 'high', efforts: ['low', 'medium', 'high', 'xhigh'] },
          { slug: 'gemini-2.5-flash', displayName: 'Gemini 2.5 Flash', group: 'Antigravity', providerPrefix: '', defaultEffort: 'high', efforts: ['low', 'medium', 'high'] }
        ]
      }
    ]

    const freshEnough = cachedExtraAgents && !force && now() - cachedExtraAgents.fetchedAt < NEGATIVE_CACHE_MS
    let cliExtra = freshEnough ? cachedExtraAgents!.groups : null
    const recentlyFailed = !force && cliFailedAt !== null && now() - cliFailedAt < NEGATIVE_CACHE_MS
    if (!cliExtra && !recentlyFailed && (!deps.mockMode || Boolean(deps.runCliJson))) {
      const queried: AgentCatalogGroup[] = []
      for (const ag of ['claude', 'antigravity'] as const) {
        const res = await runModelsCli(ag)
        if (!res) continue
        const parsed = parseOrcaAgentModelsResponse(ag, res)
        if (parsed.models.length > 0) {
          queried.push({
            agent: ag,
            label: REVIEW_AGENT_LABELS[ag] || ag,
            defaultModel: parsed.defaultModel || (ag === 'claude' ? DEFAULT_PLAN_PROFILE.model : 'gemini-2.5-pro'),
            defaultEffort: parsed.defaultEffort || (ag === 'claude' ? DEFAULT_PLAN_PROFILE.effort : 'high'),
            models: parsed.models
          })
        }
      }
      if (queried.length > 0) {
        cliExtra = queried
        cachedExtraAgents = { fetchedAt: now(), groups: queried }
        cliFailedAt = null
      } else {
        cliFailedAt = now()
        deps.log?.('查询 Orca 代理模型列表失败或为空，60 秒内改用本地回退目录')
      }
    }

    const byAgent = new Map<string, AgentCatalogGroup>()
    for (const g of fallbackGroups) byAgent.set(g.agent, g)
    for (const g of cliExtra ?? []) byAgent.set(g.agent, g)
    for (const ag of SUPPORTED_REVIEW_AGENTS) {
      if (!byAgent.has(ag)) {
        byAgent.set(ag, { agent: ag, label: REVIEW_AGENT_LABELS[ag] || ag, defaultModel: '', defaultEffort: '', models: [] })
      }
    }
    return Array.from(byAgent.values())
  }

  async function readFresh(force: boolean): Promise<ModelCatalogSnapshot> {
    if (deps.mockMode && !deps.homeDir && !deps.runCliJson) {
      if (!force && cached && cached.stamp === 'mock') return cached.snap
      const snap = buildMockSnapshot(now())
      cached = { stamp: 'mock', snap, cliFetchedAt: now() }
      return snap
    }
    const homeDir = deps.homeDir ?? os.homedir()
    const meta = readCodexConfigMeta(homeDir)
    const catExists = existsSync(meta.catalogPath)
    let stamp = `${meta.defaultModel}|${meta.defaultEffort}|missing`
    if (catExists) {
      try {
        const st = statSync(meta.catalogPath)
        stamp = `${meta.defaultModel}|${meta.defaultEffort}|${meta.catalogPath}|${st.mtimeMs}|${st.size}`
      } catch {}
    }
    if (!force && cached && cached.stamp === stamp && (deps.homeDir || deps.mockMode || now() - cached.cliFetchedAt < NEGATIVE_CACHE_MS)) {
      return cached.snap
    }

    if (!catExists) {
      const codexModels: CatalogModelItem[] = [
        {
          slug: meta.defaultModel,
          displayName: meta.defaultModel,
          group: classifyModelGroup(meta.defaultModel).group,
          providerPrefix: classifyModelGroup(meta.defaultModel).providerPrefix,
          defaultEffort: meta.defaultEffort,
          efforts: ['low', 'medium', 'high', 'xhigh']
        }
      ]
      const agents = await loadAgentGroups(homeDir, meta, codexModels, force)
      const snap = toStrictJson({
        source: 'fallback' as const,
        codexDefaultModel: meta.defaultModel,
        codexDefaultEffort: meta.defaultEffort,
        models: codexModels,
        agents,
        updatedAt: now()
      })
      cached = { stamp, snap, cliFetchedAt: now() }
      return snap
    }

    try {
      const parsed = JSON.parse(readFileSync(meta.catalogPath, 'utf8'))
      const models = parseCatalogEntries(parsed)
      const agents = await loadAgentGroups(homeDir, meta, models, force)
      const snap = toStrictJson({
        source: 'magpie-catalog' as const,
        codexDefaultModel: meta.defaultModel,
        codexDefaultEffort: meta.defaultEffort,
        models,
        agents,
        updatedAt: now()
      })
      cached = { stamp, snap, cliFetchedAt: now() }
      return snap
    } catch (err) {
      deps.log?.(`读取 Magpie 模型目录失败: ${err instanceof Error ? err.message : String(err)}`)
      const snap = toStrictJson({
        source: 'fallback' as const,
        codexDefaultModel: meta.defaultModel,
        codexDefaultEffort: meta.defaultEffort,
        models: [],
        updatedAt: now()
      })
      // 同一份损坏文件（stamp 不变）60s 内直接复用回退结果；文件被修好后 mtime/size 变化会立即重读。
      cached = { stamp, snap, cliFetchedAt: now() }
      return snap
    }
  }

  function getCatalog(force = false): Promise<ModelCatalogSnapshot> {
    if (!force && inFlight) return inFlight
    const p = readFresh(force).finally(() => {
      if (inFlight === p) inFlight = null
    })
    if (!force) inFlight = p
    return p
  }

  return { getCatalog }
}
