import { ALIAS_ID, ROLE_ID, bounded, isAgentEffort, isValidAgentId, oneOf, onlyKeys, parseAlias, parseCostGuard, parseRole, record } from './agent-roles.ts'
import type { AdoptInput, AgentLaunchAlias, AgentRoleProfile, RolesUpdateInput, SubagentActionInput, SubagentStartInput } from './protocol.ts'

export const REVIEW_SCOPES = ['diff', 'plan', 'audit-perf', 'audit-security', 'audit-arch'] as const
const WORKTREE_MODES = ['new-child', 'new-top-level', 'current'] as const
export const isWorkspaceId = (id: unknown): id is string => bounded(id, 2048, 1) && id.trim() === id
export const isDispatchId = (id: unknown): id is string => typeof id === 'string' && /^ctx_[a-zA-Z0-9_-]{1,120}$/.test(id)
export function isBodyText(raw: unknown, max = 60_000): raw is string {
  return typeof raw === 'string' && raw.length <= max && raw.trim().length > 0 && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(raw)
}
const opt = (raw: Record<string, unknown>, key: string, test: (item: unknown) => boolean) => !Object.hasOwn(raw, key) || test(raw[key])
export function parseSubagentStart(raw: unknown): SubagentStartInput | undefined {
  const obj = record(raw)
  if (!obj || !onlyKeys(obj, ['roleId', 'task', 'worktree', 'name', 'displayName', 'baseBranch', 'aliasName', 'agent', 'model', 'effort', 'callerSessionId', 'allowPremium', 'forceParallel', 'reason', 'dryRun'])) return
  const { roleId, task, worktree, name, displayName, baseBranch, aliasName, agent, model, effort, callerSessionId, allowPremium, forceParallel, reason, dryRun } = obj
  if (typeof roleId !== 'string' || !ROLE_ID.test(roleId) || !isBodyText(task)) return
  const existing = record(worktree)
  const target = existing && onlyKeys(existing, ['worktreeId']) && isWorkspaceId(existing.worktreeId) ? { worktreeId: existing.worktreeId }
    : oneOf(worktree, WORKTREE_MODES) ? worktree : undefined
  if ('worktree' in obj && !target) return
  if (!['name', 'displayName', 'baseBranch'].every(key => opt(obj, key, value => bounded(value, 120, 1) && !value.startsWith('-')))) return
  if (!opt(obj, 'aliasName', value => typeof value === 'string' && ALIAS_ID.test(value))) return
  if (!opt(obj, 'agent', isValidAgentId) || !opt(obj, 'model', value => bounded(value, 160)) || !opt(obj, 'effort', isAgentEffort)) return
  if (!opt(obj, 'callerSessionId', isWorkspaceId) || !opt(obj, 'reason', value => bounded(value, 300))) return
  if (!['allowPremium', 'forceParallel', 'dryRun'].every(key => opt(obj, key, value => typeof value === 'boolean'))) return
  return { roleId, task, ...(target ? { worktree: target } : {}),
    ...(typeof name === 'string' ? { name } : {}), ...(typeof displayName === 'string' ? { displayName } : {}),
    ...(typeof baseBranch === 'string' ? { baseBranch } : {}), ...(typeof aliasName === 'string' ? { aliasName } : {}),
    ...(typeof agent === 'string' ? { agent } : {}), ...(typeof model === 'string' ? { model } : {}),
    ...(isAgentEffort(effort) ? { effort } : {}), ...(typeof callerSessionId === 'string' ? { callerSessionId } : {}),
    ...(typeof allowPremium === 'boolean' ? { allowPremium } : {}), ...(typeof forceParallel === 'boolean' ? { forceParallel } : {}),
    ...(typeof reason === 'string' ? { reason } : {}), ...(typeof dryRun === 'boolean' ? { dryRun } : {}) }
}
export function parseSubagentAction(raw: unknown): SubagentActionInput | undefined {
  const obj = record(raw)
  if (!obj || !onlyKeys(obj, ['dispatchId', 'action', 'text', 'reviewScope', 'questionMessageId', 'allowPremium'])) return
  const { dispatchId, action, text, reviewScope, questionMessageId, allowPremium } = obj
  if (!isDispatchId(dispatchId) || !oneOf(action, ['open', 'review', 'handoff', 'answer', 'stop', 'release'])) return
  if (!opt(obj, 'text', isBodyText) || !opt(obj, 'reviewScope', x => oneOf(x, REVIEW_SCOPES)) ||
      !opt(obj, 'questionMessageId', x => typeof x === 'string' && /^msg_[a-zA-Z0-9_-]{1,120}$/.test(x)) ||
      !opt(obj, 'allowPremium', x => typeof x === 'boolean')) return
  if (action === 'answer' && (!text || !questionMessageId)) return
  return { dispatchId, action, ...(typeof text === 'string' ? { text } : {}),
    ...(oneOf(reviewScope, REVIEW_SCOPES) ? { reviewScope } : {}), ...(typeof questionMessageId === 'string' ? { questionMessageId } : {}),
    ...(typeof allowPremium === 'boolean' ? { allowPremium } : {}) }
}
export function parseCleanupPlan(raw: unknown): { worktreeId: string } | undefined {
  const obj = record(raw)
  return obj && onlyKeys(obj, ['worktreeId']) && isWorkspaceId(obj.worktreeId) ? { worktreeId: obj.worktreeId } : undefined
}
export function parseCleanupExecute(raw: unknown) {
  const obj = record(raw)
  if (!obj || !onlyKeys(obj, ['worktreeId', 'planDigest', 'deleteMergedBranch']) || !isWorkspaceId(obj.worktreeId) ||
      typeof obj.planDigest !== 'string' || !/^[a-f0-9]{64}$/.test(obj.planDigest) ||
      !opt(obj, 'deleteMergedBranch', x => typeof x === 'boolean')) return
  return { worktreeId: obj.worktreeId, planDigest: obj.planDigest, deleteMergedBranch: obj.deleteMergedBranch === true }
}
export function parseAdopt(raw: unknown): AdoptInput | undefined {
  const obj = record(raw)
  if (!obj || !onlyKeys(obj, ['pairs']) || !Array.isArray(obj.pairs) || !obj.pairs.length || obj.pairs.length > 100) return
  const pairs: AdoptInput['pairs'] = []
  const seen = new Set<string>()
  for (const value of obj.pairs) {
    const pair = record(value)
    if (!pair || !onlyKeys(pair, ['childWorktreeId', 'parentWorktreeId']) || !isWorkspaceId(pair.childWorktreeId) ||
        !isWorkspaceId(pair.parentWorktreeId) || pair.childWorktreeId === pair.parentWorktreeId || seen.has(pair.childWorktreeId)) return
    seen.add(pair.childWorktreeId)
    pairs.push({ childWorktreeId: pair.childWorktreeId, parentWorktreeId: pair.parentWorktreeId })
  }
  return { pairs }
}
export function parseRolesUpdate(raw: unknown): RolesUpdateInput | undefined {
  const obj = record(raw)
  if (!obj || !onlyKeys(obj, ['revision', 'roles', 'aliases', 'costGuard']) || typeof obj.revision !== 'number' ||
      !Number.isSafeInteger(obj.revision) || obj.revision < 1 || Object.keys(obj).length === 1) return
  const patch: RolesUpdateInput = { revision: obj.revision }
  if ('roles' in obj) {
    const roles = record(obj.roles)
    if (!roles || Object.keys(roles).length > 24) return
    const entries: Array<[string, AgentRoleProfile]> = []
    for (const [id, value] of Object.entries(roles)) {
      const role = parseRole(id, value)
      if (!role) return
      entries.push([id, role])
    }
    patch.roles = Object.fromEntries(entries)
  }
  if ('aliases' in obj) {
    const aliases = record(obj.aliases)
    if (!aliases) return
    const entries: Array<[string, AgentLaunchAlias]> = []
    for (const [id, value] of Object.entries(aliases)) {
      const alias = parseAlias(value)
      if (!ALIAS_ID.test(id) || !alias) return
      entries.push([id, alias])
    }
    patch.aliases = Object.fromEntries(entries)
  }
  if ('costGuard' in obj) {
    const costGuard = parseCostGuard(obj.costGuard)
    if (!costGuard) return
    patch.costGuard = costGuard
  }
  return patch
}
