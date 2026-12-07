import type { AgentEffort, AgentLaunchAlias, AgentRoleMode, AgentRoleProfile, CostGuardConfig } from './protocol.ts'

const executionBrief = ['在选定的工作树内完成任务并本地提交。', '交付时用 worker_done 报告分支、提交哈希和变更文件。']
export const BUILTIN_ROLES: Record<string, AgentRoleProfile> = {
  frontend: { id: 'frontend', mode: 'implement', label: '前端 / 界面', short: '前', agent: 'antigravity', model: 'gemini-2.5-flash-lite', effort: 'high', worktree: 'new-child', setup: 'inherit', keepOpen: true, whenOrch: 'inline-preferred', nested: { allow: false }, brief: [...executionBrief, '修改界面前遵守项目前端组件与设计变量规范。'] },
  backend: { id: 'backend', mode: 'implement', label: '后端 / 对接', short: '后', agent: 'codex', model: 'gpt-5.4-codex', effort: 'high', worktree: 'new-child', setup: 'inherit', keepOpen: true, whenOrch: 'dispatch', nested: { allow: false }, brief: executionBrief },
  'plan-review': { id: 'plan-review', mode: 'plan-review', label: '方案审查', short: '方', agent: 'claude', model: 'claude-opus-4-6', effort: 'medium' },
  'diff-review': { id: 'diff-review', mode: 'diff-review', label: '改动审查', short: '改', agent: 'codex', model: 'gpt-5.3-codex', effort: 'high' }
}
const agy = (model: string, effort: AgentEffort = 'high'): AgentLaunchAlias => ({ agent: 'antigravity', model, effort })
const codexHigh = { agent: 'codex', model: 'gpt-5.4-codex', effort: 'high' } satisfies AgentLaunchAlias
const codexFast = { agent: 'codex', model: 'gpt-5.3-codex', effort: 'high' } satisfies AgentLaunchAlias
const claudeMid = { agent: 'claude', model: 'claude-opus-4-6', effort: 'medium' } satisfies AgentLaunchAlias
export const BUILTIN_ALIASES: Record<string, AgentLaunchAlias> = {
  codex: codexHigh, 'codex-fast': codexFast, flash: agy('gemini-2.5-flash-lite'),
  orch: agy('gemini-pro-orchestrator', ''), pro: agy('gemini-2.5-pro'), claude: claudeMid
}
export const DEFAULT_COST_GUARD: CostGuardConfig = { premiumAgents: ['claude'], premiumFreeModes: ['plan-review'] }
export const ROLE_ID = /^[a-z][a-z0-9-]{1,31}$/
export const ALIAS_ID = /^[a-z0-9][a-z0-9./-]{0,47}$/
const AGENT_ID = /^[a-z0-9][a-z0-9._-]{0,31}$/
const MODE = ['implement', 'plan-review', 'diff-review'] as const
const EFFORTS = ['', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'] as const
const CONTROL = /[\u0000-\u001f\u007f]/
const IMPLEMENT_FIELDS = ['worktree', 'baseBranch', 'setup', 'keepOpen', 'namePrefix', 'whenOrch', 'nested']

export function record(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null ? value as Record<string, unknown> : undefined
}
export function onlyKeys(raw: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(raw).every(key => keys.includes(key))
}
export function oneOf<T extends string>(raw: unknown, values: readonly T[]): raw is T {
  return values.some(value => value === raw)
}
export function bounded(raw: unknown, max: number, min = 0): raw is string {
  return typeof raw === 'string' && raw.length <= max * 2 && Array.from(raw).length <= max && raw.trim().length >= min && !CONTROL.test(raw)
}
export function isValidAgentId(raw: unknown): raw is string {
  return typeof raw === 'string' && AGENT_ID.test(raw)
}
export function sanitizeModelId(raw: unknown): string | null {
  return bounded(raw, 160) ? raw.trim() : null
}
export function allowedAgentModel(agent: string, model: string): boolean {
  return agent !== 'antigravity' || (!model.includes('/') && !model.includes('\\'))
}
export function isAgentEffort(raw: unknown): raw is AgentEffort { return oneOf(raw, EFFORTS) }
function stringList(raw: unknown, max: number): raw is string[] {
  return Array.isArray(raw) && raw.length <= max && raw.every(item => bounded(item, 300, 1))
}

export function parseRole(id: string, value: unknown): AgentRoleProfile | undefined {
  const raw = record(value)
  if (!raw || !ROLE_ID.test(id) || !onlyKeys(raw, ['id', 'mode', 'label', 'short', 'agent', 'model', 'effort', 'brief', 'inlineBrief', 'premiumAck', ...IMPLEMENT_FIELDS])) return
  if (Object.hasOwn(raw, 'id') && raw.id !== id) return
  const expectedMode = Object.hasOwn(BUILTIN_ROLES, id) ? BUILTIN_ROLES[id].mode : 'implement'
  const { mode, label, short, agent, model, effort, worktree, baseBranch, setup, keepOpen, namePrefix, brief, inlineBrief, whenOrch, premiumAck } = raw
  if (!oneOf(mode, MODE) || mode !== expectedMode || !bounded(label, 11, 1) || !isValidAgentId(agent) || !bounded(model, 160) || !isAgentEffort(effort) || (effort && !model.trim()) || !allowedAgentModel(agent, model)) return
  if ('short' in raw && !bounded(short, 3, 1)) return
  if (mode !== 'implement' && IMPLEMENT_FIELDS.some(key => key in raw)) return
  if ('worktree' in raw && !oneOf(worktree, ['new-child', 'new-top-level', 'current'])) return
  if ('baseBranch' in raw && !bounded(baseBranch, 120)) return
  if ('setup' in raw && !oneOf(setup, ['run', 'skip', 'inherit'])) return
  if ('keepOpen' in raw && typeof keepOpen !== 'boolean') return
  if ('namePrefix' in raw && (typeof namePrefix !== 'string' || !/^[a-z0-9-]{0,15}$/.test(namePrefix))) return
  if ('brief' in raw && !stringList(brief, 12)) return
  if ('inlineBrief' in raw && !stringList(inlineBrief, 12)) return
  if ('whenOrch' in raw && !oneOf(whenOrch, ['inline-only', 'inline-preferred', 'dispatch'])) return
  if ('premiumAck' in raw && typeof premiumAck !== 'boolean') return
  const nested = record(raw.nested)
  if ('nested' in raw && (!nested || !onlyKeys(nested, ['allow', 'maxDepth']) || typeof nested.allow !== 'boolean')) return
  if (nested?.allow === true && (whenOrch === 'inline-only' || (nested.maxDepth !== 1 && nested.maxDepth !== 2))) return
  if (nested?.allow === false && 'maxDepth' in nested) return
  return {
    id, mode, label, short: typeof short === 'string' ? short : Array.from(label)[0], agent, model: model.trim(), effort,
    ...(oneOf(worktree, ['new-child', 'new-top-level', 'current']) ? { worktree } : {}),
    ...(typeof baseBranch === 'string' ? { baseBranch } : {}),
    ...(oneOf(setup, ['run', 'skip', 'inherit']) ? { setup } : {}),
    ...(typeof keepOpen === 'boolean' ? { keepOpen } : {}),
    ...(typeof namePrefix === 'string' ? { namePrefix } : {}),
    ...(stringList(brief, 12) ? { brief } : {}),
    ...(stringList(inlineBrief, 12) ? { inlineBrief } : {}),
    ...(oneOf(whenOrch, ['inline-only', 'inline-preferred', 'dispatch']) ? { whenOrch } : {}),
    ...(nested?.allow === true && typeof nested.maxDepth === 'number' ? { nested: { allow: true, maxDepth: nested.maxDepth } } : nested ? { nested: { allow: false } } : {}),
    ...(typeof premiumAck === 'boolean' ? { premiumAck } : {})
  }
}

export function parseAlias(value: unknown): AgentLaunchAlias | undefined {
  const raw = record(value)
  if (!raw || !onlyKeys(raw, ['agent', 'model', 'effort']) || !isValidAgentId(raw.agent) || !bounded(raw.model, 160, 1) || !allowedAgentModel(raw.agent, raw.model)) return
  if ('effort' in raw && !isAgentEffort(raw.effort)) return
  return { agent: raw.agent, model: raw.model.trim(), ...(isAgentEffort(raw.effort) ? { effort: raw.effort } : {}) }
}
export function parseCostGuard(value: unknown): CostGuardConfig | undefined {
  const raw = record(value)
  if (!raw || !onlyKeys(raw, ['premiumAgents', 'premiumFreeModes'])) return
  const { premiumAgents, premiumFreeModes } = raw
  if (!Array.isArray(premiumAgents) || premiumAgents.length > 8 || !premiumAgents.every(isValidAgentId) || new Set(premiumAgents).size !== premiumAgents.length) return
  if (!Array.isArray(premiumFreeModes) || !premiumFreeModes.every((item): item is AgentRoleMode => oneOf(item, MODE)) || new Set(premiumFreeModes).size !== premiumFreeModes.length) return
  return { premiumAgents, premiumFreeModes }
}
export interface RecentDispatch {
  dispatchId: string
  sessionId?: string
  worktreeId?: string
  agent: string
  model: string
  updatedAt: number
}
export interface RolesFile {
  schemaVersion: 2
  revision: number
  updatedAt: number
  roles: Record<string, AgentRoleProfile>
  aliases: Record<string, AgentLaunchAlias>
  costGuard: CostGuardConfig
  recentDispatches: Record<string, Record<string, RecentDispatch>>
}
function nonnegative(raw: unknown): raw is number { return typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 0 }
function parseRecent(value: unknown): RolesFile['recentDispatches'] | undefined {
  const raw = record(value)
  if (!raw || Object.keys(raw).length > 20) return
  const recent: RolesFile['recentDispatches'] = Object.create(null)
  for (const [scope, entries] of Object.entries(raw)) {
    const byRole = record(entries)
    if (!bounded(scope, 2048, 1) || !byRole || Object.keys(byRole).length > 24) return
    recent[scope] = Object.create(null)
    for (const [key, value] of Object.entries(byRole)) {
      const item = record(value)
      if (!ROLE_ID.test(key) || !item || !onlyKeys(item, ['dispatchId', 'agent', 'model', 'updatedAt', 'sessionId', 'worktreeId'])) return
      const { dispatchId, agent, model, updatedAt, sessionId, worktreeId } = item
      if (!bounded(dispatchId, 256, 1) || !isValidAgentId(agent) || !bounded(model, 160) || !nonnegative(updatedAt)) return
      if (('sessionId' in item && !bounded(sessionId, 2048, 1)) || ('worktreeId' in item && !bounded(worktreeId, 2048, 1))) return
      recent[scope][key] = { dispatchId, agent, model, updatedAt, ...(typeof sessionId === 'string' ? { sessionId } : {}), ...(typeof worktreeId === 'string' ? { worktreeId } : {}) }
    }
  }
  return recent
}
function hasRepeatedJsonKey(source: string): boolean {
  const tokens = /"(?:\\.|[^"\\])*"|[{}\[\]:,]|[^{}\[\]:,"\s]+/g
  const scopes: Array<Set<string> | null> = []
  let previous: string | undefined
  for (const [token] of source.matchAll(tokens)) {
    if (token === '{') scopes.push(new Set())
    else if (token === '[') scopes.push(null)
    else if (token === '}' || token === ']') scopes.pop()
    else if (token === ':' && previous?.startsWith('"')) {
      const current = scopes.at(-1)
      const key: unknown = JSON.parse(previous)
      if (current && typeof key === 'string') {
        if (current.has(key)) return true
        current.add(key)
      }
    }
    previous = token
  }
  return false
}
export function parseRolesFile(value: unknown): { ok: true; value: RolesFile } | { ok: false; code: 'unsupported_version' | 'invalid'; error: string } {
  let input = value
  if (typeof input === 'string') {
    try {
      const source = input
      input = JSON.parse(source)
      if (hasRepeatedJsonKey(source)) return { ok: false, code: 'invalid', error: '角色配置包含重复键' }
    } catch { return { ok: false, code: 'invalid', error: '角色配置的 JSON 无效' } }
  }
  const raw = record(input)
  if (raw && raw.schemaVersion !== 2) return { ok: false, code: 'unsupported_version', error: '角色配置版本不受支持，可重置为内置角色' }
  const invalid = (error: string) => ({ ok: false, code: 'invalid', error } as const)
  if (!raw || !onlyKeys(raw, ['schemaVersion', 'revision', 'updatedAt', 'roles', 'aliases', 'costGuard', 'recentDispatches']) || !nonnegative(raw.revision) || raw.revision < 1 || !nonnegative(raw.updatedAt)) return invalid('角色配置字段无效')
  const roleEntries = record(raw.roles)
  const aliasEntries = record(raw.aliases)
  if (!roleEntries || !aliasEntries || Object.keys(roleEntries).length > 24) return invalid('角色或别名表无效')
  const roles = structuredClone(BUILTIN_ROLES)
  const aliases = structuredClone(BUILTIN_ALIASES)
  for (const [id, value] of Object.entries(roleEntries)) {
    const role = parseRole(id, value)
    if (!role) return invalid('角色无效：' + id)
    Object.defineProperty(roles, id, { value: role, enumerable: true, writable: true, configurable: true })
  }
  if (Object.keys(roles).length > 24) return invalid('角色数超过上限')
  for (const [id, value] of Object.entries(aliasEntries)) {
    const alias = parseAlias(value)
    if (!ALIAS_ID.test(id) || !alias) return invalid('别名无效：' + id)
    Object.defineProperty(aliases, id, { value: alias, enumerable: true, writable: true, configurable: true })
  }
  const costGuard = 'costGuard' in raw ? parseCostGuard(raw.costGuard) : structuredClone(DEFAULT_COST_GUARD)
  const recentDispatches = parseRecent('recentDispatches' in raw ? raw.recentDispatches : {})
  if (!costGuard || !recentDispatches) return invalid('额度配置或近期派发记录无效')
  return { ok: true, value: { schemaVersion: 2, revision: raw.revision, updatedAt: raw.updatedAt, roles, aliases, costGuard, recentDispatches } }
}
export function buildRoleMarker(roleId: string, mode: AgentRoleMode, extraTag?: string): string {
  if (!ROLE_ID.test(roleId) || !oneOf(mode, MODE) || (extraTag && !/^[a-z0-9-]+$/.test(extraTag))) throw new Error('角色标记无效')
  return '[[ORCA_PT_ROLE ' + roleId + ' ' + mode + (extraTag ? ' ' + extraTag : '') + ']]'
}
export function readRoleMarker(text: string): { roleId: string; mode: AgentRoleMode; extraTag?: string } | null {
  const match = /\[\[ORCA_PT_ROLE ([a-z][a-z0-9-]{1,31}) (implement|plan-review|diff-review)(?: ([a-z0-9-]+))?\]\]/.exec(text.slice(0, 400))
  if (!match || !oneOf(match[2], MODE)) return null
  return { roleId: match[1], mode: match[2], ...(match[3] ? { extraTag: match[3] } : {}) }
}
export function buildInlineMarker(roleId: string, token: string): string {
  if (!ROLE_ID.test(roleId) || !/^[a-zA-Z0-9_-]{1,128}$/.test(token)) throw new Error('内联标记无效')
  return '[[ORCA_PT_INLINE ' + roleId + ' ' + token + ']]'
}
export function readInlineMarker(text: string): { roleId: string; token: string } | null {
  const match = /\[\[ORCA_PT_INLINE ([a-z][a-z0-9-]{1,31}) ([a-zA-Z0-9_-]{1,128})\]\]/.exec(text)
  return match ? { roleId: match[1], token: match[2] } : null
}
